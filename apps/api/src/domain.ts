import { createHash, randomBytes } from 'node:crypto';
import type { CampaignProgress, CampaignSummary, CampaignUpdate } from './campaign.ts';
import type { MinigameRecord } from './minigames.ts';
import type { CampaignRecord, CampaignRecordUpdate } from './campaign-record.ts';

export const GAME_ID = 'leqi-manufacturing';
export const AVATAR_ORIGIN = 'https://maya-avatars-1251022382.cos.ap-nanjing.myqcloud.com';
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const secret = () => randomBytes(32).toString('hex');
export class ApiError extends Error {
  status: number; code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}
export interface User { id: string; nickname: string; phone: string | null; createdAt: string; invitedCount?: number; avatarUrl?: string | null; minigameRecords?: MinigameRecord[] }
export interface InviteStats { inviteCode: string; invitedCount: number }
export interface ShareCard { shareCode: string; userId: string; nickname: string; likeCount: number; invitedCount: number; likedByMe: boolean; avatarUrl?: string | null }
export type SocialMetric = 'likes' | 'invites';
export interface PersonalStats { hasPublicOutfit?: true; likeCount: number; campaignProgress: CampaignSummary | null; campaignRecord: CampaignRecord | null }
export interface SocialRank { rank: number; userId: string; nickname: string; count: number; avatarUrl?: string | null }
export interface Session { hash: string; kind: 'mini' | 'device' | 'admin'; userId: string | null; agentDeviceId: string | null; expiresAt: string; rokidBindingId?: string; deviceBindingId?: string; deviceSigning?: boolean }
export type SessionToken = Pick<Session, 'hash' | 'expiresAt'>;
export interface Metrics { score: number; attempted: number; cleared: number; bossCleared?: number; maxCombo: number; perfects: number; durationMs: number }
export interface Run extends Metrics { id: string; userId: string; sessionHash: string; gameId: string; status: 'started' | 'finished' | 'void'; createdAt: string; finishedAt?: string; nickname?: string; avatarUrl?: string | null }
export interface PersonalRun extends Metrics { runId: string; rank: number; finishedAt: string }
export interface GrowthStats {
  runs: number; activeDays: number; cleared: number; bossCleared: number; perfects: number; maxCombo: number; bestScore: number;
}
export interface Growth {
  all: GrowthStats; week: GrowthStats; weekStartsAt: string;
  checkIn: { today: number; days: boolean[] };
}

export function weeklyCheckIn(now: number, start: string, dayMask: number): Growth['checkIn'] {
  return {
    today: Math.floor((now - Date.parse(start)) / 86_400_000),
    days: Array.from({ length: 7 }, (_, day) => (dayMask & (1 << day)) !== 0),
  };
}
export interface Cartridge extends Pick<GrowthStats, 'runs' | 'activeDays' | 'bossCleared' | 'maxCombo' | 'bestScore'> {
  monday: string;
}
export const CARTRIDGE_PAGE_SIZE = 8;
export function cartridgePage(rows: Cartridge[]) {
  const items = rows.slice(0, CARTRIDGE_PAGE_SIZE);
  return { items, nextBefore: rows.length > items.length ? items[items.length - 1].monday : null };
}
export type Period = 'all' | 'week';
// Asia/Shanghai has a fixed UTC+08 offset. Weeks start Monday 00:00 local time.
export function weekWindow(now = Date.now()) {
  const local = new Date(now + 8 * 3_600_000);
  const monday = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - (local.getUTCDay() + 6) % 7) - 8 * 3_600_000;
  return { start: new Date(monday).toISOString(), end: new Date(monday + 7 * 86_400_000).toISOString() };
}
export interface Rank { rank: number; userId: string; nickname: string; score: number; beatenUsers?: number; title?: string; outfit?: string; avatarUrl?: string | null }
export interface WeeklyResult {
  period: 'week'; start: string; end: string; score: number; rank: number | null;
  previousBestScore: number; improved: boolean; beatenUsers: number;
}
export const avatarPath = (digest: unknown, userId: string): string | null => typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest) && /^[1-9][0-9]{0,19}$/.test(userId) ? '/avatars/' + userId + '/' + digest + '.webp' : null;
export interface Binding { userId: string; expiresAt: string }
export function normalizePhone(value: string): string | null {
  const clean = value.replace(/[\s()-]/g, '');
  const normal = /^1\d{10}$/.test(clean) ? '+86' + clean : clean;
  return /^\+[1-9]\d{6,14}$/.test(normal) ? normal : null;
}
// Mask historical nicknames at public display time, including forum snapshots.
// Preserve ordinary digits, punctuation and the owner's editable profile.
export function publicNickname(nickname: string): string {
  const gap = String.raw`[\s().（）．\p{Pd}]*`;
  const digit = '[0-9０-９]';
  const international = '[+＋]' + gap + '[1-9１-９](?:' + gap + digit + '){6,14}';
  const mobile = '[1１]' + gap + '[3-9３-９](?:' + gap + digit + '){9}';
  return nickname.replace(new RegExp(international + '|' + mobile, 'gu'), candidate =>
    '****' + candidate.normalize('NFKC').replace(/\D/g, '').slice(-4));
}

export function publicUser(user: User) {
  const phone = user.phone;
  return { id: user.id, nickname: user.nickname, avatarUrl: user.avatarUrl ?? null, phoneVerified: !!phone,
    phoneMasked: phone ? phone.length >= 7 ? phone.slice(0, 3) + '****' + phone.slice(-4) : '****' : null };
}
export function stringField(value: unknown, name: string, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new ApiError(422, 'INVALID_INPUT', `${name}格式无效`);
  return value.trim();
}
export function metrics(body: Record<string, unknown>): Metrics {
  const names = ['score', 'attempted', 'cleared', 'maxCombo', 'perfects', 'durationMs'] as const;
  for (const key of names) if (!Number.isSafeInteger(body[key]) || Number(body[key]) < 0) throw new ApiError(422, 'INVALID_SCORE', '成绩字段须为非负整数');
  const bossCleared = body.bossCleared === undefined ? 0 : body.bossCleared;
  if (!Number.isSafeInteger(bossCleared) || Number(bossCleared) < 0) throw new ApiError(422, 'INVALID_SCORE', 'Boss过关数须为非负整数');
  const value = { ...Object.fromEntries(names.map(key => [key, body[key]])), bossCleared } as unknown as Metrics;
  const { score, attempted, cleared, maxCombo, perfects } = value;
  // Normal wins add one point and boss wins add three. BigInt keeps the
  // comparison exact at the safe-integer boundary without capping run length.
  if (attempted < 1 || cleared > attempted || perfects > cleared || maxCombo > cleared || (cleared > 0 && maxCombo === 0)
    || Number(bossCleared) > cleared || BigInt(Number(bossCleared)) > BigInt(attempted) / 12n
    || BigInt(score) !== BigInt(cleared) + 2n * BigInt(Number(bossCleared))) {
    throw new ApiError(422, 'INVALID_SCORE', '成绩与闯关记录不一致');
  }
  return value;
}
export const sameMetrics = (a: Metrics, b: Metrics) => (['score', 'attempted', 'cleared', 'maxCombo', 'perfects', 'durationMs'] as const).every(k => a[k] === b[k]) && (a.bossCleared ?? 0) === (b.bossCleared ?? 0);

export interface Store {
  ping(): Promise<void>;
  login(appId: string, openid: string, inviteCode?: string): Promise<User>;
  invites(userId: string): Promise<InviteStats>;
  shareCard(shareCode: string, viewerId: string | null): Promise<ShareCard | null>;
  likeShare(shareCode: string, userId: string): Promise<ShareCard>;
  socialLeaderboard(userId: string | null, limit: number, metric: SocialMetric, period?: Period, includeSelfForAppId?: string): Promise<{ items: SocialRank[]; me: SocialRank | null; privateView?: true }>;
  user(id: string): Promise<User | null>;
  personalStats(userId: string): Promise<PersonalStats>;
  updatePhone(id: string, phone: string): Promise<User>;
  updateNickname(id: string, nickname: string): Promise<User>;
  saveAvatar(userId: string, digest: string, objectKey: string, nickname?: string): Promise<{ user: User; previousObjectKey: string | null }>;
  avatar(digest: string): Promise<{ objectKey: string } | null>;
  avatarObjectInUse(objectKey: string): Promise<boolean>;
  createSession(session: Session): Promise<void>;
  session(tokenHash: string): Promise<Session | null>;
  revoke(tokenHash: string, signed?: boolean): Promise<void>;
  hasRokidBinding(userId: string): Promise<boolean>;
  bindRokid(userId: string, accountHash: string, token: SessionToken): Promise<User>;
  recoverRokid(accountHash: string, token: SessionToken): Promise<User>;
  unbindRokid(userId: string, actor: Session): Promise<void>;
  hasDeviceBinding(userId: string): Promise<boolean>;
  bindDevice(userId: string, deviceHash: string, token: SessionToken): Promise<User>;
  unbindDevice(userId: string, actor: Session, signed?: boolean): Promise<void>;
  campaign(userId: string, actor: Session): Promise<CampaignProgress>;
  saveCampaign(userId: string, actor: Session, update: CampaignUpdate, signed?: boolean): Promise<CampaignProgress>;
  campaignRecord(userId: string): Promise<CampaignRecord | null>;
  saveCampaignRecord(userId: string, actor: Session, update: CampaignRecordUpdate, signed?: boolean): Promise<CampaignRecord>;
  minigames(userId: string): Promise<MinigameRecord[]>;
  saveMinigameRecord(userId: string, actor: Session, minigameId: string, score: number, signed?: boolean): Promise<MinigameRecord>;
  createRun(userId: string, sessionHash: string, signed?: boolean): Promise<string>;
  finishRun(id: string, userId: string, sessionHash: string, result: Metrics, signed?: boolean): Promise<WeeklyResult>;
  personalRuns(userId: string, limit: number, period: Period): Promise<PersonalRun[]>;
  cartridges(userId: string, beforeUtc: string): Promise<ReturnType<typeof cartridgePage>>;
  resultChallenge(userId: string, runId: string, window: WeeklyResult): Promise<import('./weekly-challenge.ts').Challenge | null>;
  growth(userId: string): Promise<Growth>;
  progress(userId: string, action?: import('./workshop.ts').WorkshopAction): Promise<import('./workshop.ts').Progress | { titleId: null }>;

  bestScore(userId: string): Promise<number>;
  leaderboard(userId: string | null, limit: number, period?: Period, includeSelfForAppId?: string): Promise<{ items: Rank[]; me: Rank | null; nextHigherScore?: number; privateView?: true; window?: { start: string; end: string } }>;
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
  checkText?(content: string, openid: string): Promise<'pass' | 'review' | 'risky'>;
}
export interface RokidVerifier {
  verify(accountId: string, accountCode: string): Promise<boolean>;
}
