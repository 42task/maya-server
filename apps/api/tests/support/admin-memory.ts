import type { AdminLoginRepository } from '../../src/admin-auth.ts';
import type { AdminAuthority, AdminChallenge, CachedAdminQr, ConsumeAdminChallenge, CreateAdminChallenge } from '../../src/admin-login-store.ts';
import { ApiError, normalizePhone } from '../../src/domain.ts';
import type { MemoryStore } from './memory.ts';

type Entry = AdminChallenge & { browserHash: string; qr?: CachedAdminQr };
const conflict = () => new ApiError(409, 'ADMIN_CHALLENGE_CONFLICT', '登录二维码无法继续');
const expired = () => new ApiError(410, 'ADMIN_CHALLENGE_EXPIRED', '登录二维码已过期');

/** HTTP-test adapter; durable and transactional behavior is tested against MySQL separately. */
export class MemoryAdminLogin implements AdminLoginRepository {
  authorities: Map<string, AdminAuthority>;
  challenges = new Map<string, Entry>();
  asserted: { appId: string; userId: string }[] = [];
  private consuming = new Set<string>();
  private store: MemoryStore;
  constructor(store: MemoryStore) { this.store = store; this.authorities = store.adminAuthorities; }

  async authority(appId: string) { return this.authorities.get(appId) ?? null; }
  async bootstrap(appId: string, phone?: string) {
    const existing = this.authorities.get(appId);
    if (existing || !phone) return existing ?? null;
    const matches = [...this.store.accounts.values()].filter(user => this.store.accountApps.get(user.id) === appId && user.phone === phone);
    if (matches.length > 1) throw new ApiError(409, 'ADMIN_PHONE_AMBIGUOUS', '已验证手机号对应多个账号');
    if (!matches.length) return null;
    const value = { appId, userId: matches[0].id, active: true, createdAt: new Date().toISOString() };
    this.authorities.set(appId, value); return value;
  }
  async assertAdmin(appId: string, userId: string) {
    this.asserted.push({ appId, userId });
    const authority = this.authorities.get(appId), user = this.store.accounts.get(userId);
    if (!authority?.active || authority.userId !== userId || !user?.phone || this.store.accountApps.get(userId) !== appId) {
      throw new ApiError(403, 'ADMIN_REQUIRED', '当前微信账号无权登录管理后台');
    }
  }
  async leaderboardPlayerPhones(appId: string, callerId: string, targetIds: readonly string[]): Promise<Map<string, string>> {
    const phones = new Map<string, string>();
    const authority = this.authorities.get(appId);
    if (!authority?.active || authority.userId !== callerId || this.store.accountApps.get(callerId) !== appId ||
        !this.store.accounts.get(callerId)?.phone) return phones;
    for (const targetId of targetIds) {
      if (targetId === callerId || this.store.accountApps.get(targetId) !== appId) continue;
      const verifiedPhone = this.store.accounts.get(targetId)?.phone;
      const phone = verifiedPhone ? normalizePhone(verifiedPhone) : null;
      if (phone) phones.set(targetId, phone);
    }
    return phones;
  }
  async leaderboardPlayerPhone(appId: string, callerId: string, targetId: string): Promise<string | null> {
    return (await this.leaderboardPlayerPhones(appId, callerId, [targetId])).get(targetId) ?? null;
  }
  async createChallenge(value: CreateAdminChallenge): Promise<AdminChallenge> {
    const entry: Entry = { ...value, userId: null, status: 'pending', expiresAt: new Date(Date.now() + 300_000).toISOString() };
    this.challenges.set(value.id, entry); return this.dto(entry);
  }
  private dto(entry: Entry): AdminChallenge {
    const { browserHash: _binding, qr: _qr, ...value } = entry; return { ...value };
  }
  private load(id: string, appId: string, browserHash?: string, origin?: string) {
    const entry = this.challenges.get(id);
    if (!entry || entry.appId !== appId) throw new ApiError(404, 'ADMIN_CHALLENGE_NOT_FOUND', '登录二维码不存在');
    if (browserHash !== undefined && (entry.browserHash !== browserHash || entry.origin !== origin)) {
      throw new ApiError(401, 'ADMIN_BROWSER_MISMATCH', '请在生成二维码的浏览器继续登录');
    }
    if (Date.parse(entry.expiresAt) <= Date.now() && ['pending', 'scanned', 'confirmed'].includes(entry.status)) entry.status = 'expired';
    return entry;
  }
  async challenge(id: string, browserHash: string, appId: string, origin: string) {
    return this.dto(this.load(id, appId, browserHash, origin));
  }
  async cacheQr(id: string, browserHash: string, appId: string, origin: string, qr?: CachedAdminQr) {
    const entry = this.load(id, appId, browserHash, origin);
    if (entry.status === 'expired') throw expired();
    if (!['pending', 'scanned', 'confirmed'].includes(entry.status)) throw conflict();
    if (!entry.qr && qr) entry.qr = { bytes: Buffer.from(qr.bytes), contentType: qr.contentType };
    return entry.qr ?? null;
  }
  async scan(id: string, userId: string, appId: string) {
    const entry = this.load(id, appId);
    if (entry.status === 'expired') throw expired();
    await this.assertAdmin(appId, userId);
    if (entry.userId !== null && entry.userId !== userId) throw conflict();
    if (entry.status === 'pending') { entry.userId = userId; entry.status = 'scanned'; }
    else if (!['scanned', 'confirmed'].includes(entry.status)) throw conflict();
    return this.dto(entry);
  }
  async confirm(id: string, userId: string, appId: string, approved: boolean) {
    const entry = this.load(id, appId);
    if (entry.status === 'expired') throw expired();
    await this.assertAdmin(appId, userId);
    if (entry.userId !== userId) throw conflict();
    const desired = approved ? 'confirmed' : 'cancelled';
    if (entry.status === 'scanned') entry.status = desired;
    else if (entry.status !== desired) throw conflict();
    return this.dto(entry);
  }
  async consume(value: ConsumeAdminChallenge) {
    if (this.consuming.has(value.id)) throw conflict();
    this.consuming.add(value.id);
    try {
      const entry = this.load(value.id, value.appId, value.browserHash, value.origin);
      if (entry.status === 'expired') throw expired();
      if (entry.status !== 'confirmed' || !entry.userId) throw conflict();
      const userId = entry.userId;
      await this.assertAdmin(value.appId, userId);
      const previous = value.previousSessionHash ? this.store.sessions.get(value.previousSessionHash) : undefined;
      if (previous?.kind === 'admin' && (previous.userId === null || previous.userId === userId)) await this.store.revoke(previous.hash);
      await this.store.createSession({ hash: value.sessionHash, kind: 'admin', userId, agentDeviceId: null, expiresAt: value.expiresAt });
      entry.status = 'consumed'; return { userId, expiresAt: value.expiresAt };
    } finally { this.consuming.delete(value.id); }
  }
}
