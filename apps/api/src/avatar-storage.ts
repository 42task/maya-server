import { createHash, randomBytes } from 'node:crypto';
import { ApiError, type User } from './domain.ts';

export interface AvatarStorage {
  signUpload(key: string, size: number, expiresAt: string): Promise<{ url: string; formFields: Record<string, string> }>;
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
}

interface AvatarProfileStore {
  saveAvatar(userId: string, digest: string, objectKey: string, nickname?: string): Promise<{ user: User; previousObjectKey: string | null }>;
  avatarObjectInUse(objectKey: string): Promise<boolean>;
}

const CLEANUP_MESSAGE = 'Avatar object cleanup did not complete.';

/** Upload bytes must already have passed the trusted image normalizer. The
 * basic size/signature guard also prevents accidental use with raw uploads. */
export async function saveAvatarProfile(userId: string, data: Buffer, nickname: string | undefined, {
  store, storage, log = console.warn,
}: { store: AvatarProfileStore; storage: AvatarStorage; log?: (message: string) => void }): Promise<User> {
  if (!/^[1-9][0-9]{0,19}$/.test(userId) || !Buffer.isBuffer(data) || data.length < 12 || data.length > 256 * 1024 ||
    data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WEBP')
    throw new ApiError(422, 'INVALID_AVATAR', '头像无效，请重新选择图片');

  // A publication key is never reused, even for the same image or a reclaimed
  // intent lease. An older cleanup can therefore never delete a later upload.
  const digest = createHash('sha256').update(userId).update('\0').update(randomBytes(32)).update('\0').update(data).digest('hex');
  const prefix = 'avatars/' + userId + '/';
  const key = prefix + digest + '.webp';
  const warn = () => {
    // Neither provider error objects nor object keys/credentials reach logs.
    // A logger failure must not change the result of a database transaction.
    try { log(CLEANUP_MESSAGE); } catch { /* Logging is best effort. */ }
  };
  const removeIfUnused = async (objectKey: string) => {
    try {
      if (!await store.avatarObjectInUse(objectKey)) await storage.delete(objectKey);
    } catch { warn(); }
  };

  try { await storage.put(key, data); }
  catch { throw new ApiError(503, 'AVATAR_UNAVAILABLE', '头像存储暂不可用，请稍后重试'); }

  let saved: { user: User; previousObjectKey: string | null };
  try { saved = await store.saveAvatar(userId, digest, key, nickname); }
  catch (error) {
    // A failed/ambiguous commit or a same-image retry can already reference the
    // new key. Check before deletion and preserve the original database error.
    await removeIfUnused(key);
    throw error;
  }

  // A lease may finish elsewhere while this worker is waiting. The repository
  // returns the current profile on completion replay; discard our unique orphan.
  if (saved.user.avatarUrl !== '/' + key) {
    await removeIfUnused(key);
    return saved.user;
  }

  const previous = saved.previousObjectKey;
  if (previous && previous !== key) {
    // Never use an unexpected database value to delete another user's object
    // or an unrelated key in the configured bucket.
    if (previous.startsWith(prefix) && /^[a-f0-9]{64}\.webp$/.test(previous.slice(prefix.length))) await removeIfUnused(previous);
    else warn();
  }
  return saved.user;
}
