import { randomBytes } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import { ApiError, type User } from './domain.ts';
import { MysqlStore, userRow } from './store.ts';

export interface AvatarUploadIntent {
  id: string; userId: string; objectKey: string; size: number; expiresAt: string; nickname?: string;
}
export type AvatarUploadClaim = { status: 'processing'; intent: AvatarUploadIntent; token: string } |
  { status: 'complete'; intent: AvatarUploadIntent; user: User };
const iso = (value: string) => new Date(value.replace(' ', 'T') + (value.endsWith('Z') ? '' : 'Z')).toISOString();
const notFound = () => new ApiError(404, 'AVATAR_UPLOAD_NOT_FOUND', '头像上传不存在，请重新选择');
const expired = () => new ApiError(422, 'AVATAR_UPLOAD_EXPIRED', '头像上传已过期，请重新选择');
const busy = () => new ApiError(503, 'AVATAR_BUSY', '头像处理繁忙，请稍后重试');
const conflict = () => new ApiError(409, 'AVATAR_UPLOAD_CONFLICT', '头像上传状态已变化，请重试');
function identity(userId: string, id?: string) {
  if (!/^[1-9][0-9]{0,19}$/.test(userId) || (id !== undefined && !/^[a-f0-9]{32}$/.test(id))) throw notFound();
}
const intentDto = (row: Record<string, any>): AvatarUploadIntent => ({ id: row.id, userId: String(row.user_id), objectKey: row.object_key,
  size: Number(row.expected_size), expiresAt: iso(row.expires_at), ...(row.nickname === null ? {} : { nickname: row.nickname }) });

/** Durable intent/lease state; object storage and signing remain separate. */
export class AvatarUploadStore {
  private readonly store: MysqlStore;
  constructor(store: MysqlStore) { this.store = store; }
  private async owner(db: PoolConnection, userId: string) {
    const row = (await this.store.rows('SELECT * FROM game_user WHERE id=? FOR UPDATE', [userId], db))[0];
    if (!row) throw new ApiError(401, 'LOGIN_REQUIRED', '账号不存在，请重新登录');
    return row;
  }
  private async intent(db: PoolConnection, userId: string, id: string) {
    const row = (await this.store.rows(`SELECT *,expires_at<=UTC_TIMESTAMP(3) AS expired,
      lease_until>UTC_TIMESTAMP(3) AS lease_active FROM game_avatar_upload_intent WHERE id=? AND user_id=? FOR UPDATE`, [id, userId], db))[0];
    if (!row || row.object_key !== 'avatar-uploads/' + userId + '/' + id) throw notFound();
    return row;
  }
  async create(userId: string, size: number, nickname?: string): Promise<AvatarUploadIntent> {
    identity(userId);
    if (!Number.isSafeInteger(size) || size <= 0) throw new ApiError(422, 'INVALID_AVATAR', '头像文件大小无效');
    if (size > 2 * 1024 * 1024) throw new ApiError(413, 'AVATAR_TOO_LARGE', '头像文件不得超过 2 MiB');
    if (nickname !== undefined) {
      if (typeof nickname !== 'string' || nickname.length > 128) throw new ApiError(422, 'INVALID_NICKNAME', '昵称须为 1–24 个字符');
      nickname = nickname.trim();
      if (!nickname || [...nickname].length > 24 || /[\p{Cc}\p{Cf}]/u.test(nickname)) throw new ApiError(422, 'INVALID_NICKNAME', '昵称须为 1–24 个字符');
    }
    // Keep idempotent-completion records for a day; never issue an unbounded purge.
    await this.store.pool.execute('DELETE FROM game_avatar_upload_intent WHERE expires_at<UTC_TIMESTAMP(3)-INTERVAL 24 HOUR ORDER BY expires_at LIMIT 100');
    return this.store.transaction(async db => {
      await this.owner(db, userId);
      const id = randomBytes(16).toString('hex'), objectKey = 'avatar-uploads/' + userId + '/' + id;
      await db.execute(`INSERT INTO game_avatar_upload_intent(id,user_id,object_key,expected_size,nickname,expires_at)
        VALUES (?,?,?,?,?,UTC_TIMESTAMP(3)+INTERVAL 5 MINUTE)`, [id, userId, objectKey, size, nickname ?? null]);
      return intentDto(await this.intent(db, userId, id));
    });
  }
  async claim(userId: string, id: string): Promise<AvatarUploadClaim> {
    identity(userId, id);
    return this.store.transaction(async db => {
      const owner = await this.owner(db, userId), row = await this.intent(db, userId, id);
      if (row.status === 'complete') return { status: 'complete', intent: intentDto(row), user: userRow(owner) };
      if (Number(row.expired)) throw expired();
      if (row.status === 'processing' && Number(row.lease_active)) throw busy();
      const other = await this.store.rows(`SELECT id FROM game_avatar_upload_intent WHERE user_id=? AND id<>?
        AND status='processing' AND lease_until>UTC_TIMESTAMP(3) LIMIT 1`, [userId, id], db);
      if (other.length) throw busy();
      const token = randomBytes(32).toString('hex');
      await db.execute(`UPDATE game_avatar_upload_intent SET status='processing',lease_token=?,lease_until=UTC_TIMESTAMP(3)+INTERVAL 90 SECOND WHERE id=?`, [token, id]);
      return { status: 'processing', intent: intentDto(row), token };
    });
  }
  async finalize(userId: string, id: string, token: string, digest: string, objectKey: string): Promise<{ user: User; previousObjectKey: string | null }> {
    identity(userId, id);
    if (!/^[a-f0-9]{64}$/.test(token) || !/^[a-f0-9]{64}$/.test(digest) || objectKey !== 'avatars/' + userId + '/' + digest + '.webp') throw conflict();
    return this.store.transaction(async db => {
      const owner = await this.owner(db, userId), row = await this.intent(db, userId, id);
      if (row.status === 'complete') return { user: userRow(owner), previousObjectKey: null };
      if (Number(row.expired)) throw expired();
      if (row.status !== 'processing' || row.lease_token !== token || !Number(row.lease_active)) throw conflict();
      await db.execute('UPDATE game_user SET avatar_hash=?,avatar_object_key=?' + (row.nickname === null ? '' : ',nickname=?') + ' WHERE id=?',
        row.nickname === null ? [digest, objectKey, userId] : [digest, objectKey, row.nickname, userId]);
      await db.execute(`UPDATE game_avatar_upload_intent SET status='complete',completed_at=UTC_TIMESTAMP(3),lease_token=NULL,lease_until=NULL WHERE id=?`, [id]);
      const saved = (await this.store.rows('SELECT * FROM game_user WHERE id=?', [userId], db))[0];
      return { user: userRow(saved), previousObjectKey: owner.avatar_object_key ?? null };
    });
  }
  async release(userId: string, id: string, token: string): Promise<void> {
    identity(userId, id);
    if (!/^[a-f0-9]{64}$/.test(token)) throw conflict();
    await this.store.pool.execute(`UPDATE game_avatar_upload_intent SET status='pending',lease_token=NULL,lease_until=NULL
      WHERE id=? AND user_id=? AND status='processing' AND lease_token=?`, [id, userId, token]);
  }
}
