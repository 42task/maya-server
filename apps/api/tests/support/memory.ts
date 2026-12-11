// Test-only adapters. Production always uses MySQL, Redis and WeChatHttp.
import { randomBytes } from 'node:crypto';
import { ApiError, GAME_ID, cartridgePage, avatarPath, sameMetrics, weeklyCheckIn, weekWindow, type SocialMetric, type SocialRank, type Binding, type Metrics, type Period, type Growth, type GrowthStats, type PersonalRun, type Rank, type Run, type Session, type SessionToken, type Store, type Tickets, type User, type WeChat, type WeeklyResult } from '../../src/domain.ts';
import type { AdminAuthority } from '../../src/admin-login-store.ts';
import { campaignConflict, campaignMutationHash, campaignSummary, campaignUpdate, emptyCampaign, type CampaignProgress, type CampaignUpdate } from '../../src/campaign.ts';
import { minigameCatalog, minigameRecord, minigameScore, registeredMinigame, type MinigameRecord } from '../../src/minigames.ts';
import { signatureRequired } from '../../src/device-security.ts';
import { campaignRecordUpdate, type CampaignRecord, type CampaignRecordUpdate } from '../../src/campaign-record.ts';

import { resolveChallenge, type Choice } from '../../src/weekly-challenge.ts';
import { album, checkTitle, equippedOutfit } from '../../src/achievements.ts';
import { workshop, install, rooms, visibleRoom, glassesRequired, type Room, type WorkshopAction } from '../../src/workshop.ts';
export class MemoryStore implements Store {
  roomChoices = new Map<string, Room>();
  titles = new Map<string, string>();
  builds = new Map<string, string>();
  achievements = new Map<string, Map<string, string>>();
  forum = new Map<string, { author: number; neighbor: number }>();
  challenges = new Map<string, Choice>();
  async resultChallenge(id: string, runId: string, window: WeeklyResult) {
    const run = this.attempts.get(runId), saved = this.challenges.get(id);
    if (!saved || saved.weekStartsAt !== window.start || run?.userId !== id || run.gameId !== GAME_ID
      || run.status !== 'finished' || !run.finishedAt || run.finishedAt < window.start || run.finishedAt >= window.end) return null;
    return resolveChallenge(await this.growth(id), saved);
  }
  async progress(id: string, action?: WorkshopAction) {
    if (!this.deviceBindings.has(id) && !this.rokidBindings.has(id)) {
      if (!action || !('titleId' in action) || action.titleId !== null) throw glassesRequired();
      this.titles.set(id, null);
      return { titleId: null };
    }
    const growth = await this.growth(id);
    const edit = action && 'challenge' in action ? action.challenge : undefined;
    const challenge = resolveChallenge(growth, this.challenges.get(id), edit);
    if (edit?.kind) this.challenges.set(id, edit);
    else if (edit) this.challenges.delete(id);
    let builds = this.builds.get(id) ?? '';
    if (action && 'part' in action) builds = install(workshop(growth, builds), action.previous, action.part);
    const forum = this.forum.get(id) ?? { author: 0, neighbor: 0 };
    const unlocked = new Map(this.achievements.get(id));
    const newlyUnlocked = album(growth.all, builds, unlocked, forum).filter(a => !a.unlockedAt && a.value >= a.goal).map(a => a.id);
    for (const key of newlyUnlocked) unlocked.set(key, new Date().toISOString());
    if (action && 'titleId' in action) {
      checkTitle(action.titleId, unlocked);
      if (action.titleId) this.titles.set(id, action.titleId);
      else this.titles.delete(id);
    }
    const state = workshop(growth, builds);
    const requested = action && 'room' in action ? action.room : undefined;
    const room = visibleRoom(state.level, this.roomChoices.get(id) ?? 'home', requested);
    if (requested) this.roomChoices.set(id, requested);
    this.achievements.set(id, unlocked);
    this.builds.set(id, builds);
    const recent = growth.week.runs === 0 && growth.all.runs >= 3 && !challenge
      ? (await this.cartridges(id, growth.weekStartsAt)).items[0] : undefined;
    const previousWeekBest = recent ? { monday: recent.monday, bestScore: recent.bestScore } : null;
    return { ...growth, challenge, previousWeekBest, room, rooms, workshop: state, achievements: album(growth.all, builds, unlocked, forum),
      titleId: this.titles.get(id) ?? null, newlyUnlocked };
  }
  avatarObjects = new Map<string, string>();
  accounts = new Map<string, User>();
  identities = new Map<string, string>();
  accountApps = new Map<string, string>();
  inviteCodes = new Map<string, string>();
  referrals = new Map<string, { inviterId: string; qualifiedAt: string | null }>();
  shareLikes = new Map<string, { ownerId: string; likerId: string; createdAt: string }>();
  sessions = new Map<string, Session>();
  rokidBindings = new Map<string, { id: string; accountHash: string }>();
  deviceBindings = new Map<string, { id: string; deviceHash: string }>();
  attempts = new Map<string, Run>();
  campaigns = new Map<string, { progress: CampaignProgress; digest: string }>();
  minigameRecords = new Map<string, MinigameRecord>();
  campaignRecords = new Map<string, CampaignRecord>();
  adminAuthorities = new Map<string, AdminAuthority>();
  audit: { id: string; reason: string; actor: string }[] = [];
  failPing = false;
  async ping() { if (this.failPing) throw new Error('test DB failure'); }
  async login(appId: string, openid: string, inviteCode?: string) {
    const key = appId + ':' + openid;
    const existing = this.identities.get(key);
    if (existing) return this.accounts.get(existing)!;
    const user = { id: String(this.accounts.size + 1), nickname: '', phone: null, createdAt: new Date().toISOString() };
    this.accounts.set(user.id, user); this.identities.set(key, user.id); this.accountApps.set(user.id, appId);
    if (inviteCode && /^[a-f0-9]{32}$/.test(inviteCode)) {
      const inviterId = [...this.inviteCodes].find(([, code]) => code === inviteCode)?.[0];
      if (inviterId && inviterId !== user.id && this.accountApps.get(inviterId) === appId) this.referrals.set(user.id, { inviterId, qualifiedAt: null });
    }
    return user;
  }
  async invites(userId: string) {
    if (!this.inviteCodes.has(userId)) this.inviteCodes.set(userId, randomBytes(16).toString('hex'));
    return { inviteCode: this.inviteCodes.get(userId)!, invitedCount: [...this.referrals.values()].filter(referral => referral.inviterId === userId && referral.qualifiedAt).length };
  }
  async shareCard(shareCode: string, viewerId: string | null) {
    const ownerId = [...this.inviteCodes].find(([, code]) => code === shareCode)?.[0];
    const owner = ownerId ? this.accounts.get(ownerId) : null;
    if (!owner || (viewerId && this.accountApps.get(viewerId) !== this.accountApps.get(owner.id))) return null;
    return { shareCode, userId: owner.id, nickname: owner.nickname, avatarUrl: owner.avatarUrl ?? null,
      likeCount: [...this.shareLikes.values()].filter(like => like.ownerId === owner.id).length,
      invitedCount: [...this.referrals.values()].filter(referral => referral.inviterId === owner.id && referral.qualifiedAt).length,
      likedByMe: viewerId ? this.shareLikes.has(owner.id + ':' + viewerId) : false };
  }
  async likeShare(shareCode: string, userId: string) {
    const card = await this.shareCard(shareCode, userId);
    if (!card) throw new ApiError(404, 'SHARE_NOT_FOUND', '分享卡片不存在');
    if (card.userId === userId) throw new ApiError(422, 'SELF_LIKE', '不能给自己点赞');
    const key = card.userId + ':' + userId;
    if (!this.shareLikes.has(key)) this.shareLikes.set(key, { ownerId: card.userId, likerId: userId, createdAt: new Date().toISOString() });
    return (await this.shareCard(shareCode, userId))!;
  }
  private canRank(userId: string, viewerId: string | null, includeSelfForAppId?: string) {
    const appId = this.accountApps.get(userId);
    const authority = appId ? this.adminAuthorities.get(appId) : undefined;
    return authority?.userId !== userId || (userId === viewerId && authority.active &&
      appId === includeSelfForAppId && !!this.accounts.get(userId)?.phone);
  }
  async socialLeaderboard(userId: string | null, limit: number, metric: SocialMetric, period: 'all' | 'week' = 'all', includeSelfForAppId?: string) {
    const window = weekWindow(), start = Date.parse(window.start), end = Date.parse(window.end);
    const counts = new Map<string, number>();
    const events = metric === 'likes'
      ? [...this.shareLikes.values()].map(like => ({ ownerId: like.ownerId, at: like.createdAt }))
      : [...this.referrals.values()].filter(referral => referral.qualifiedAt).map(referral => ({ ownerId: referral.inviterId, at: referral.qualifiedAt! }));
    for (const event of events) {
      if (!this.canRank(event.ownerId, userId, includeSelfForAppId)) continue;
      const at = Date.parse(event.at);
      if (period === 'all' || (at >= start && at < end)) counts.set(event.ownerId, (counts.get(event.ownerId) ?? 0) + 1);
    }
    const sorted = [...counts].sort((a, b) => b[1] - a[1] || Number(a[0]) - Number(b[0]));
    const ranked: SocialRank[] = sorted.map(([id, count]) => ({ rank: sorted.filter(([, value]) => value > count).length + 1,
      userId: id, nickname: this.accounts.get(id)!.nickname, avatarUrl: this.accounts.get(id)!.avatarUrl ?? null, count }));
    const me = ranked.find(row => row.userId === userId) ?? null;
    const view = me && includeSelfForAppId && this.adminAuthorities.get(includeSelfForAppId)?.userId === me.userId ? { privateView: true as const } : {};
    return { items: ranked.slice(0, limit), me, ...view };
  }
  async user(id: string) { return this.accounts.get(id) ?? null; }
  async personalStats(userId: string) {
    const progress = this.campaigns.get(userId)?.progress;
    return { likeCount: [...this.shareLikes.values()].filter(like => like.ownerId === userId).length,
      ...(equippedOutfit(this.titles.get(userId)).outfit ? { hasPublicOutfit: true as const } : {}),
      campaignProgress: campaignSummary(progress?.state ?? null, progress?.mutationId), campaignRecord: await this.campaignRecord(userId) };
  }
  async updatePhone(id: string, phone: string) { const user = this.accounts.get(id)!; user.phone = phone; return user; }
  async updateNickname(id: string, nickname: string) { const user = this.accounts.get(id)!; user.nickname = nickname; return user; }
  async saveAvatar(userId: string, digest: string, objectKey: string, nickname?: string) {
    const owner = this.accounts.get(userId);
    if (!owner) throw new ApiError(401, 'LOGIN_REQUIRED', '账号不存在，请重新登录');
    const previousObjectKey = this.avatarObjects.get(userId) ?? null;
    this.avatarObjects.set(userId, objectKey);
    owner.avatarUrl = avatarPath(digest, userId);
    if (nickname !== undefined) owner.nickname = nickname;
    return { user: owner, previousObjectKey };
  }
  async avatar(digest: string) {
    for (const [userId, objectKey] of this.avatarObjects) if (this.accounts.get(userId)?.avatarUrl === avatarPath(digest, userId)) return { objectKey };
    return null;
  }
  async avatarObjectInUse(objectKey: string) { return [...this.avatarObjects.values()].includes(objectKey); }
  private qualifyBinding(userId: string) {
    const referral = this.referrals.get(userId);
    if (referral && !referral.qualifiedAt && this.accounts.get(userId)?.phone) referral.qualifiedAt = new Date().toISOString();
  }
  async createSession(session: Session) {
    this.sessions.set(session.hash, { ...session });
    if (session.kind === 'device' && session.userId) this.qualifyBinding(session.userId);
  }
  async session(tokenHash: string) {
    const session = this.sessions.get(tokenHash);
    return session && Date.parse(session.expiresAt) > Date.now() ? session : null;
  }
  async revoke(tokenHash: string) { this.sessions.delete(tokenHash); }
  async hasRokidBinding(userId: string) { return this.rokidBindings.has(userId); }
  async hasDeviceBinding(userId: string) { return this.deviceBindings.has(userId); }
  private verifiedRokidOwner(userId: string) {
    const user = this.accounts.get(userId);
    if (!user?.phone) throw new ApiError(403, 'PHONE_REQUIRED', '请先授权微信手机号');
    return user;
  }
  private rokidSession(userId: string, bindingId: string, token: SessionToken) {
    this.sessions.set(token.hash, { ...token, kind: 'device', userId, agentDeviceId: null, rokidBindingId: bindingId });
    this.qualifyBinding(userId);
  }
  async bindRokid(userId: string, accountHash: string, token: SessionToken) {
    const user = this.verifiedRokidOwner(userId);
    if (this.deviceBindings.has(userId)) throw new ApiError(409, 'DEVICE_ALREADY_BOUND', '眼镜已有绑定，请先解除原绑定');
    let binding = this.rokidBindings.get(userId);
    if (binding?.accountHash !== accountHash) {
      if (binding || [...this.rokidBindings.values()].some(entry => entry.accountHash === accountHash)) {
        throw new ApiError(409, 'ROKID_ALREADY_BOUND', '账号已有绑定，请先解除原绑定');
      }
      binding = { id: randomBytes(16).toString('hex'), accountHash };
      this.rokidBindings.set(userId, binding);
    }
    this.rokidSession(userId, binding.id, token);
    return user;
  }
  async recoverRokid(accountHash: string, token: SessionToken) {
    const entry = [...this.rokidBindings].find(([, binding]) => binding.accountHash === accountHash);
    if (!entry) throw new ApiError(404, 'ROKID_NOT_BOUND', '该 Rokid 账号尚未绑定');
    const [userId, binding] = entry;
    const user = this.verifiedRokidOwner(userId);
    this.rokidSession(userId, binding.id, token);
    return user;
  }
  async unbindRokid(userId: string, actor: Session) {
    const binding = this.rokidBindings.get(userId);
    if (!binding || (actor.kind === 'device' && actor.rokidBindingId !== binding.id)) {
      throw new ApiError(404, 'ROKID_NOT_BOUND', '当前账号尚未绑定');
    }
    if (actor.kind === 'device' && this.sessions.get(actor.hash)?.rokidBindingId !== binding.id) {
      throw new ApiError(401, 'LOGIN_REQUIRED', '请先登录');
    }
    for (const [hash, session] of this.sessions) if (session.rokidBindingId === binding.id) this.sessions.delete(hash);
    this.rokidBindings.delete(userId);
  }
  async bindDevice(userId: string, deviceHash: string, token: SessionToken) {
    if (!/^[a-f0-9]{64}$/.test(deviceHash)) throw new ApiError(422, 'INVALID_INPUT', '眼镜设备标识格式无效');
    const user = this.verifiedRokidOwner(userId);
    if ([...this.deviceBindings].some(([ownerId, binding]) => ownerId !== userId && binding.deviceHash === deviceHash)) {
      throw new ApiError(409, 'DEVICE_ALREADY_BOUND', '眼镜已有绑定，请先解除原绑定');
    }
    for (const [hash, session] of this.sessions) if (session.kind === 'device' && session.userId === userId) this.sessions.delete(hash);
    this.rokidBindings.delete(userId);
    const id = randomBytes(16).toString('hex');
    this.deviceBindings.set(userId, { id, deviceHash });
    this.sessions.set(token.hash, { ...token, kind: 'device', userId, agentDeviceId: deviceHash, deviceBindingId: id });
    this.qualifyBinding(userId);
    return user;
  }
  async unbindDevice(userId: string, actor: Session) {
    const binding = this.deviceBindings.get(userId);
    if (!binding || (actor.kind === 'device' && actor.deviceBindingId !== binding.id)) {
      throw new ApiError(404, 'DEVICE_NOT_BOUND', '当前账号尚未绑定眼镜');
    }
    const session = this.sessions.get(actor.hash);
    if (!session || session.userId !== userId || session.kind !== actor.kind || Date.parse(session.expiresAt) <= Date.now() ||
        !(session.kind === 'mini' || (session.kind === 'device' && session.deviceBindingId === binding.id))) {
      throw new ApiError(401, 'LOGIN_REQUIRED', '请重新登录或扫码绑定');
    }
    for (const [hash, session] of this.sessions) if (session.deviceBindingId === binding.id) this.sessions.delete(hash);
    this.deviceBindings.delete(userId);
  }
  private campaignActor(userId: string, actor: Session) {
    const owner = this.accounts.get(userId), session = this.sessions.get(actor.hash);
    if (!owner || actor.kind !== 'device' || actor.userId !== userId || !session || session.userId !== userId
      || session.kind !== 'device' || Date.parse(session.expiresAt) <= Date.now()) throw new ApiError(401, 'LOGIN_REQUIRED', '请重新登录或扫码绑定');
    if (!owner.phone) throw new ApiError(403, 'PHONE_REQUIRED', '请先授权微信手机号');
    const device = session.deviceBindingId && this.deviceBindings.get(userId)?.id === session.deviceBindingId;
    const rokid = session.rokidBindingId && this.rokidBindings.get(userId)?.id === session.rokidBindingId;
    if (!device && !rokid) throw new ApiError(403, 'DEVICE_REQUIRED', '请先扫码绑定眼镜');
  }
  async campaign(userId: string, actor: Session): Promise<CampaignProgress> {
    this.campaignActor(userId, actor);
    return structuredClone(this.campaigns.get(userId)?.progress ?? emptyCampaign());
  }
  async saveCampaign(userId: string, actor: Session, value: CampaignUpdate): Promise<CampaignProgress> {
    // No awaits between checking and replacing: this models the database CAS.
    this.campaignActor(userId, actor);
    const update = campaignUpdate(value), digest = campaignMutationHash(update), existing = this.campaigns.get(userId);
    if (existing?.progress.mutationId === update.mutationId) {
      if (existing.digest !== digest) throw campaignConflict();
      return structuredClone(existing.progress);
    }
    const revision = existing?.progress.revision ?? 0;
    if (update.revision !== revision || !Number.isSafeInteger(revision + 1)) throw campaignConflict();
    const progress: CampaignProgress = { revision: revision + 1, state: structuredClone(update.state),
      mutationId: update.mutationId, updatedAt: new Date().toISOString() };
    this.campaigns.set(userId, { progress, digest });
    return structuredClone(progress);
  }
  async createRun(userId: string, sessionHash: string) {
    const id = randomBytes(16).toString('hex');
    this.attempts.set(id, { id, userId, sessionHash, gameId: GAME_ID, status: 'started', createdAt: new Date().toISOString(), score: 0, attempted: 0, cleared: 0, bossCleared: 0, maxCombo: 0, perfects: 0, durationMs: 0 });
    return id;
  }
  async campaignRecord(userId: string): Promise<CampaignRecord | null> {
    return structuredClone(this.campaignRecords.get(userId) ?? null);
  }
  async saveCampaignRecord(userId: string, actor: Session, value: CampaignRecordUpdate, signed?: boolean): Promise<CampaignRecord> {
    const update = campaignRecordUpdate(value);
    this.campaignActor(userId, actor);
    if (this.sessions.get(actor.hash)?.deviceSigning && !signed) throw signatureRequired();
    const previous = this.campaignRecords.get(userId);
    if (previous && previous.maxCleared >= update.maxCleared) return structuredClone(previous);
    const record = { ...update, updatedAt: new Date().toISOString() };
    this.campaignRecords.set(userId, record);
    return structuredClone(record);
  }
  async minigames(userId: string): Promise<MinigameRecord[]> {
    return minigameCatalog.map(item => structuredClone(this.minigameRecords.get(userId + ':' + item.id)
      ?? minigameRecord(item.id, null, null)));
  }
  async saveMinigameRecord(userId: string, actor: Session, minigameId: string, value: number, signed?: boolean): Promise<MinigameRecord> {
    const item = registeredMinigame(minigameId), score = minigameScore({ score: value });
    this.campaignActor(userId, actor);
    if (this.sessions.get(actor.hash)?.deviceSigning && !signed) throw signatureRequired();
    const key = userId + ':' + item.id, previous = this.minigameRecords.get(key);
    const record = minigameRecord(item.id, Math.max(previous?.bestScore ?? 0, score), previous?.unlockedAt ?? new Date().toISOString());
    this.minigameRecords.set(key, record);
    return structuredClone(record);
  }
  async finishRun(id: string, userId: string, sessionHash: string, result: Metrics) {
    const run = this.attempts.get(id);
    if (!run || run.userId !== userId || run.sessionHash !== sessionHash) throw new ApiError(404, 'RUN_NOT_FOUND', '本次挑战不存在');
    if (run.status === 'void') throw new ApiError(409, 'RUN_VOID', '本次成绩已作废');
    const replayed = run.status === 'finished';
    if (replayed && !sameMetrics(run, result)) throw new ApiError(409, 'RESULT_CONFLICT', '本次挑战已经结算');
    const now = Date.now(), window = weekWindow(now);
    const previousBestScore = Math.max(0, ...[...this.attempts.values()]
      .filter(attempt => attempt.userId === userId && attempt.gameId === GAME_ID && attempt.status === 'finished'
        && Date.parse(attempt.finishedAt || '') >= Date.parse(window.start) && Date.parse(attempt.finishedAt || '') < Date.parse(window.end))
      .map(attempt => attempt.score));
    if (!replayed) {
      if (result.durationMs > now - Date.parse(run.createdAt) + 30_000) throw new ApiError(422, 'INVALID_DURATION', '挑战时长无效');
      Object.assign(run, result, { status: 'finished', finishedAt: new Date(now).toISOString() });
    }
    const ranked = this.scoreRanks('week', window);
    const me = ranked.find(row => row.userId === userId);
    return { period: 'week', ...window, previousBestScore,
      score: replayed ? previousBestScore : Math.max(previousBestScore, result.score),
      rank: me?.rank ?? null, beatenUsers: me ? ranked.filter(row => row.score < me.score).length : 0,
      improved: !replayed && !!me && result.score > previousBestScore } satisfies WeeklyResult;
  }
  async cartridges(userId: string, beforeUtc: string) {
    if (!this.deviceBindings.has(userId) && !this.rokidBindings.has(userId)) throw glassesRequired();
    const weeks = new Map<string, PersonalRun[]>();
    const localDay = (iso: string) => new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().slice(0, 10);
    for (const run of await this.personalRuns(userId, Number.MAX_SAFE_INTEGER, 'all')) {
      if (run.finishedAt >= beforeUtc) continue;
      const monday = localDay(weekWindow(Date.parse(run.finishedAt)).start);
      const rows = weeks.get(monday) ?? [];
      rows.push(run);
      weeks.set(monday, rows);
    }
    return cartridgePage([...weeks.keys()].sort().reverse().map(monday => {
      const rows = weeks.get(monday)!;
      return {
        monday, runs: rows.length, activeDays: new Set(rows.map(r => localDay(r.finishedAt))).size,
        maxCombo: rows.reduce((n, r) => Math.max(n, r.maxCombo), 0), bestScore: rows[0].score,
        bossCleared: Math.min(Number.MAX_SAFE_INTEGER, rows.reduce((n, r) => n + (r.bossCleared ?? 0), 0)),
      };
    }));
  }
  async growth(userId: string): Promise<Growth> {
    const now = Date.now(), { start, end } = weekWindow(now);
    const runs = await this.personalRuns(userId, Number.MAX_SAFE_INTEGER, 'all');
    const bucket = (items: PersonalRun[]): GrowthStats => {
      const sum = (key: 'cleared' | 'bossCleared' | 'perfects') =>
        Math.min(Number.MAX_SAFE_INTEGER, items.reduce((n, item) => n + (item[key] ?? 0), 0));
      return {
        runs: items.length, activeDays: new Set(items.map(item => Math.floor((Date.parse(item.finishedAt) + 28_800_000) / 86_400_000))).size,
        cleared: sum('cleared'), bossCleared: sum('bossCleared'), perfects: sum('perfects'),
        maxCombo: items.reduce((n, item) => Math.max(n, item.maxCombo), 0), bestScore: items[0]?.score ?? 0,
      };
    };
    const week = runs.filter(r => r.finishedAt >= start && r.finishedAt < end);
    const monday = Date.parse(start);
    const mask = week.reduce((days, run) => days | (1 << Math.floor((Date.parse(run.finishedAt) - monday) / 86_400_000)), 0);
    return { all: bucket(runs), week: bucket(week), weekStartsAt: start, checkIn: weeklyCheckIn(now, start, mask) };
  }
  async personalRuns(userId: string, limit: number, period: Period): Promise<PersonalRun[]> {
    const { start, end } = weekWindow();
    const own = [...this.attempts.values()]
      .filter(run => run.userId === userId && run.gameId === GAME_ID && run.status === 'finished' && run.finishedAt &&
        (period === 'all' || (run.finishedAt >= start && run.finishedAt < end)))
      .sort((a, b) => b.score - a.score || b.finishedAt!.localeCompare(a.finishedAt!) || a.id.localeCompare(b.id));
    let rank = 1;
    return own.slice(0, limit).map(({ id, score, attempted, cleared, bossCleared = 0, maxCombo, perfects, durationMs, finishedAt }, index) => {
      if (index && score !== own[index - 1].score) rank = index + 1;
      return { runId: id, rank, score, attempted, cleared, bossCleared, maxCombo, perfects, durationMs, finishedAt: finishedAt! };
    });
  }
  async bestScore(userId: string) {
    return Math.max(0, ...[...this.attempts.values()].filter(run => run.userId === userId && run.status === 'finished').map(run => run.score));
  }
  private scoreRanks(period: Period, window: { start: string; end: string }, userId: string | null = null, includeSelfForAppId?: string): Rank[] {
    const monday = Date.parse(window.start), nextMonday = Date.parse(window.end);
    const best = new Map<string, number>();
    for (const run of this.attempts.values()) {
      if (!this.canRank(run.userId, userId, includeSelfForAppId)) continue;
      const finishedAt = run.finishedAt ? Date.parse(run.finishedAt) : NaN;
      if (run.gameId === GAME_ID && run.status === 'finished' && (period === 'all' || (finishedAt >= monday && finishedAt < nextMonday))) best.set(run.userId, Math.max(best.get(run.userId) ?? 0, run.score));
    }
    const sorted = [...best].sort((a, b) => b[1] - a[1] || Number(a[0]) - Number(b[0]));
    return sorted.map(([id, score]) => ({ rank: sorted.filter(([, value]) => value > score).length + 1, userId: id, nickname: this.accounts.get(id)!.nickname, avatarUrl: this.accounts.get(id)!.avatarUrl ?? null, score }));
  }
  async leaderboard(userId: string | null, limit: number, period: 'all' | 'week' = 'all', includeSelfForAppId?: string) {
    const window = weekWindow();
    const ranked = this.scoreRanks(period, window, userId, includeSelfForAppId)
      .map(row => ({ ...row, ...equippedOutfit(this.titles.get(row.userId)) }));
    const own = ranked.find(rank => rank.userId === userId);
    const me = own ? { ...own, ...(period === 'week' ? { beatenUsers: ranked.filter(row => row.score < own.score).length } : {}) } : null;
    const view = me && includeSelfForAppId && this.adminAuthorities.get(includeSelfForAppId)?.userId === me.userId ? { privateView: true as const } : {};
    const higher = own && includeSelfForAppId ? ranked.findLast(row => row.score > own.score) : undefined;
    return { period, items: ranked.slice(0, limit), me, ...(higher ? { nextHigherScore: higher.score } : {}), ...view, ...(period === 'week' ? { window } : {}) };
  }
  async overview() {
    const boundOwners = new Set([...this.rokidBindings.keys(), ...this.deviceBindings.keys()]);
    for (const session of this.sessions.values()) {
      if (session.kind === 'device' && !session.rokidBindingId && !session.deviceBindingId && session.userId && this.accounts.get(session.userId)?.phone && Date.parse(session.expiresAt) > Date.now()) {
        boundOwners.add(session.userId);
      }
    }
    return { users: this.accounts.size, verifiedUsers: [...this.accounts.values()].filter(user => user.phone).length,
      boundDevices: boundOwners.size,
      submittedRuns: [...this.attempts.values()].filter(run => run.status !== 'started').length };
  }
  async users(limit: number) { return Promise.all([...this.accounts.values()].reverse().slice(0, limit).map(async user => ({ ...user, invitedCount: [...this.referrals.values()].filter(referral => referral.inviterId === user.id && referral.qualifiedAt).length,
    minigameRecords: (await this.minigames(user.id)).filter(item => item.unlocked) }))); }
  async runs(limit: number) { return [...this.attempts.values()].filter(run => run.status !== 'started').reverse().slice(0, limit).map(run => ({ ...run, nickname: this.accounts.get(run.userId)!.nickname, avatarUrl: this.accounts.get(run.userId)!.avatarUrl ?? null })); }
  async voidRun(id: string, reason: string, actor: string) {
    const run = this.attempts.get(id);
    if (!run) throw new ApiError(404, 'RUN_NOT_FOUND', '成绩不存在');
    if (run.status === 'void') return;
    if (run.status !== 'finished') throw new ApiError(409, 'RUN_NOT_FINISHED', '挑战尚未结算');
    run.status = 'void'; this.audit.push({ id, reason, actor });
  }
  async revokeDevices(userId: string) {
    for (const [key, session] of this.sessions) if (session.kind === 'device' && session.userId === userId) this.sessions.delete(key);
  }
}

export class MemoryTickets implements Tickets {
  bindings = new Map<string, { binding: Binding; until: number }>();
  counts = new Map<string, { used: number; until: number }>();
  failPing = false;
  async ping() { if (this.failPing) throw new Error('test Redis failure'); }
  async put(key: string, binding: Binding, ttl: number) { this.bindings.set(key, { binding, until: Date.now() + ttl * 1000 }); }
  async take(key: string) {
    // Delete synchronously before resolving: tests exercise the atomic take contract.
    const entry = this.bindings.get(key); this.bindings.delete(key);
    return entry && entry.until > Date.now() ? entry.binding : null;
  }
  async limit(key: string, count: number, seconds: number) {
    let entry = this.counts.get(key);
    if (!entry || entry.until <= Date.now()) { entry = { used: 0, until: Date.now() + seconds * 1000 }; this.counts.set(key, entry); }
    entry.used++;
    if (entry.used > count) throw new ApiError(429, 'TOO_MANY_REQUESTS', '操作太频繁，请稍后重试');
  }
}

export class TestWeChat implements WeChat {
  phoneCodes: string[] = [];
  async login(code: string) {
    if (!code.startsWith('wx-')) throw new ApiError(401, 'WECHAT_LOGIN_FAILED', '微信登录失败');
    return { openid: code.slice(3) };
  }
  async phone(code: string) {
    this.phoneCodes.push(code);
    if (code !== 'wx-phone-authorized') throw new ApiError(422, 'PHONE_AUTH_FAILED', '手机号授权失败');
    return '+8613800138000';
  }
}
