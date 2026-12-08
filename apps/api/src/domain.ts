import { createHash, randomBytes } from 'node:crypto';

export const GAME_ID = 'leqi-manufacturing';
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const secret = () => randomBytes(32).toString('hex');
export class ApiError extends Error {
  status: number; code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}
export interface User { id: string; nickname: string; phone: string | null; createdAt: string; invitedCount?: number }
export interface InviteStats { inviteCode: string; invitedCount: number }
export interface ShareCard { shareCode: string; userId: string; nickname: string; likeCount: number; invitedCount: number; likedByMe: boolean }
export type SocialMetric = 'likes' | 'invites';
export interface SocialRank { rank: number; userId: string; nickname: string; count: number }
export interface Session { hash: string; kind: 'mini' | 'device' | 'admin'; userId: string | null; agentDeviceId: string | null; expiresAt: string; rokidBindingId?: string }
export type SessionToken = Pick<Session, 'hash' | 'expiresAt'>;
export interface Metrics { score: number; attempted: number; cleared: number; maxCombo: number; perfects: number; durationMs: number }
export interface Run extends Metrics { id: string; userId: string; sessionHash: string; gameId: string; status: 'started' | 'finished' | 'void'; createdAt: string; finishedAt?: string; nickname?: string }
export interface PersonalRun extends Metrics { runId: string; rank: number; finishedAt: string }
export type Period = 'all' | 'week';
// Asia/Shanghai has a fixed UTC+08 offset. Weeks start Monday 00:00 local time.
export function weekWindow(now = Date.now()) {
  const local = new Date(now + 8 * 3_600_000);
  const monday = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - (local.getUTCDay() + 6) % 7) - 8 * 3_600_000;
  return { start: new Date(monday).toISOString(), end: new Date(monday + 7 * 86_400_000).toISOString() };
}
export interface Rank { rank: number; userId: string; nickname: string; score: number }
export interface Binding { userId: string; expiresAt: string }
export function publicUser(user: User) {
  const phone = user.phone;
  return { id: user.id, nickname: user.nickname, phoneVerified: !!phone,
    phoneMasked: phone ? phone.length >= 7 ? phone.slice(0, 3) + '****' + phone.slice(-4) : '****' : null };
}
export function stringField(value: unknown, name: string, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new ApiError(422, 'INVALID_INPUT', `${name}格式无效`);
  return value.trim();
}
export function metrics(body: Record<string, unknown>): Metrics {
  const names = ['score', 'attempted', 'cleared', 'maxCombo', 'perfects', 'durationMs'] as const;
  for (const key of names) if (!Number.isSafeInteger(body[key]) || Number(body[key]) < 0) throw new ApiError(422, 'INVALID_SCORE', '成绩字段须为非负整数');
  const value = Object.fromEntries(names.map(key => [key, body[key]])) as unknown as Metrics;
  const { score, attempted, cleared, maxCombo, perfects, durationMs } = value;
  if (attempted < 1 || attempted > 12 || cleared > attempted || perfects > cleared || perfects > 11 || maxCombo > cleared || (cleared > 0 && maxCombo === 0)
    || score < cleared * 100 + perfects * 30 || score > cleared * 1250 + perfects * 30 || score > 2880 || (score - perfects * 30) % 25 !== 0 || durationMs > 7 * 86_400_000) {
    throw new ApiError(422, 'INVALID_SCORE', '成绩与闯关记录不一致');
  }
  return value;
}
export const sameMetrics = (a: Metrics, b: Metrics) => (['score', 'attempted', 'cleared', 'maxCombo', 'perfects', 'durationMs'] as const).every(k => a[k] === b[k]);

export interface Store {
  ping(): Promise<void>;
  login(appId: string, openid: string, inviteCode?: string): Promise<User>;
  invites(userId: string): Promise<InviteStats>;
  shareCard(shareCode: string, viewerId: string | null): Promise<ShareCard | null>;
  likeShare(shareCode: string, userId: string): Promise<ShareCard>;
  socialLeaderboard(userId: string | null, limit: number, metric: SocialMetric, period?: Period): Promise<{ items: SocialRank[]; me: SocialRank | null }>;
  user(id: string): Promise<User | null>;
  updatePhone(id: string, phone: string): Promise<User>;
  updateNickname(id: string, nickname: string): Promise<User>;
  createSession(session: Session): Promise<void>;
  session(tokenHash: string): Promise<Session | null>;
  revoke(tokenHash: string): Promise<void>;
  hasRokidBinding(userId: string): Promise<boolean>;
  bindRokid(userId: string, accountHash: string, token: SessionToken): Promise<User>;
  recoverRokid(accountHash: string, token: SessionToken): Promise<User>;
  unbindRokid(userId: string, actor: Session): Promise<void>;
  createRun(userId: string, sessionHash: string): Promise<string>;
  finishRun(id: string, userId: string, sessionHash: string, result: Metrics): Promise<void>;
  personalRuns(userId: string, limit: number, period: Period): Promise<PersonalRun[]>;
  bestScore(userId: string): Promise<number>;
  leaderboard(userId: string | null, limit: number, period?: Period): Promise<{ items: Rank[]; me: Rank | null }>;
  overview(): Promise<{ users: number; verifiedUsers: number; boundDevices: number; submittedRuns: number }>;
  users(limit: number): Promise<User[]>;
  runs(limit: number): Promise<Run[]>;
  voidRun(id: string, reason: string, actor: string): Promise<void>;
  revokeDevices(userId: string): Promise<void>;
}
export interface Tickets {
  ping(): Promise<void>;
  put(ticketHash: string, binding: Binding, ttl: number): Promise<void>;
  take(ticketHash: string): Promise<Binding | null>;
  limit(key: string, count: number, seconds: number): Promise<void>;
}
export interface WeChat {
  login(code: string): Promise<{ openid: string }>;
  phone(code: string): Promise<string>;
}
export interface RokidVerifier {
  verify(accountId: string, accountCode: string): Promise<boolean>;
}
