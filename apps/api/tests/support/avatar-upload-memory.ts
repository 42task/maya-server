import { randomBytes } from 'node:crypto';
import { ApiError } from '../../src/domain.ts';
import type { AvatarUploadRepository } from '../../src/app.ts';
import type { AvatarUploadIntent, AvatarUploadClaim } from '../../src/avatar-upload-store.ts';
import type { MemoryStore } from './memory.ts';

export class MemoryAvatarUploads implements AvatarUploadRepository {
  intents = new Map<string, AvatarUploadIntent & { status: 'pending' | 'processing' | 'complete'; token?: string }>();
  private readonly store: MemoryStore;
  constructor(store: MemoryStore) { this.store = store; }
  async create(userId: string, size: number, nickname?: string) {
    const id = randomBytes(16).toString('hex');
    const row = { id, userId, size, nickname, objectKey: 'avatar-uploads/' + userId + '/' + id,
      expiresAt: new Date(Date.now() + 300000).toISOString(), status: 'pending' as const };
    this.intents.set(id, row); return row;
  }
  async claim(userId: string, id: string): Promise<AvatarUploadClaim> {
    const row = this.intents.get(id);
    if (!row || row.userId !== userId) throw new ApiError(404, 'AVATAR_UPLOAD_NOT_FOUND', '上传不存在');
    if (row.status === 'complete') return { status: 'complete', intent: row, user: (await this.store.user(userId))! };
    if (Date.parse(row.expiresAt) <= Date.now()) throw new ApiError(422, 'AVATAR_UPLOAD_EXPIRED', '上传已过期');
    if ([...this.intents.values()].some(other => other.userId === userId && other.status === 'processing')) throw new ApiError(503, 'AVATAR_BUSY', '处理繁忙');
    row.status = 'processing'; row.token = randomBytes(32).toString('hex');
    return { status: 'processing', intent: row, token: row.token };
  }
  async finalize(userId: string, id: string, token: string, digest: string, objectKey: string) {
    const row = this.intents.get(id);
    if (!row || row.userId !== userId || row.status !== 'processing' || row.token !== token) throw new ApiError(409, 'AVATAR_UPLOAD_CONFLICT', '上传状态已变化');
    const saved = await this.store.saveAvatar(userId, digest, objectKey, row.nickname);
    row.status = 'complete'; delete row.token;
    return saved;
  }
  async release(userId: string, id: string, token: string) {
    const row = this.intents.get(id);
    if (row?.userId === userId && row.status === 'processing' && row.token === token) { row.status = 'pending'; delete row.token; }
  }
}
