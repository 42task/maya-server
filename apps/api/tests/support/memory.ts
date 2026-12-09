// Test-only adapters. Production always uses MySQL, Redis and WeChatHttp.
import { randomBytes } from 'node:crypto';
import { ApiError, GAME_ID, avatarPath, sameMetrics, weekWindow, type CampaignLeaderboard, type SocialMetric, type SocialRank, type Binding, type Metrics, type Period, type PersonalRun, type Rank, type Run, type Session, type SessionToken, type Store, type Tickets, type User, type WeChat, type WeeklyResult } from '../../src/domain.ts';
import type { AdminAuthority } from '../../src/admin-login-store.ts';
import { campaignConflict, campaignMutationHash, campaignUpdate, emptyCampaign, type CampaignProgress, type CampaignUpdate } from '../../src/campaign.ts';

export class MemoryStore implements Store {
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
  campaignParticipants = new Set<string>();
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
  async socialLeaderboard(userId: string | null, limit: number, metric: SocialMetric, period: 'all' | 'week' = 'all') {
    const window = weekWindow(), start = Date.parse(window.start), end = Date.parse(window.end);
    const counts = new Map<string, number>();
    const events = metric === 'likes'
      ? [...this.shareLikes.values()].map(like => ({ ownerId: like.ownerId, at: like.createdAt }))
      : [...this.referrals.values()].filter(referral => referral.qualifiedAt).map(referral => ({ ownerId: referral.inviterId, at: referral.qualifiedAt! }));
    for (const event of events) {
      if ([...this.adminAuthorities.values()].some(authority => authority.userId === event.ownerId && authority.appId === this.accountApps.get(event.ownerId))) continue;
      const at = Date.parse(event.at);
      if (period === 'all' || (at >= start && at < end)) counts.set(event.ownerId, (counts.get(event.ownerId) ?? 0) + 1);
    }
    const sorted = [...counts].sort((a, b) => b[1] - a[1] || Number(a[0]) - Number(b[0]));
    const ranked: SocialRank[] = sorted.map(([id, count]) => ({ rank: sorted.filter(([, value]) => value > count).length + 1,
      userId: id, nickname: this.accounts.get(id)!.nickname, avatarUrl: this.accounts.get(id)!.avatarUrl ?? null, count }));
    return { items: ranked.slice(0, limit), me: ranked.find(row => row.userId === userId) ?? null };
  }
  async user(id: string) { return this.accounts.get(id) ?? null; }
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
  async campaignLeaderboard(appId: string, userId: string | null, limit: number): Promise<CampaignLeaderboard> {
    if (userId !== null && this.accountApps.get(userId) !== appId) throw new ApiError(401, 'LOGIN_REQUIRED', '请重新登录');
    const candidates = [];
    for (const participant of this.campaignParticipants) {
      const user = this.accounts.get(participant), progress = this.campaigns.get(participant)?.progress.state;
      if (!user?.phone || !progress || this.accountApps.get(participant) !== appId || this.adminAuthorities.get(appId)?.userId === participant) continue;
      const { loop, chapter, offset } = progress;
      candidates.push({ userId: user.id, nickname: user.nickname, avatarUrl: user.avatarUrl ?? null, loop, chapter, offset });
    }
    const byProgress = (a: typeof candidates[number], b: typeof candidates[number]) => b.loop - a.loop || b.chapter - a.chapter || b.offset - a.offset;
    candidates.sort((a, b) => byProgress(a, b) || Number(a.userId) - Number(b.userId));
    let rank = 0;
    const rows = candidates.map((row, i) => {
      if (!i || byProgress(candidates[i - 1], row)) rank = i + 1;
      return { ...row, rank };
    });
    return { items: rows.slice(0, limit), me: rows.find(row => row.userId === userId) ?? null,
      participating: userId !== null && this.campaignParticipants.has(userId) };
  }
  async setCampaignLeaderboardParticipation(appId: string, userId: string, actor: Session, joined: boolean) {
    const owner = this.accounts.get(userId), session = this.sessions.get(actor.hash);
    if (!owner || this.accountApps.get(userId) !== appId || actor.kind !== 'mini' || actor.userId !== userId ||
        session?.userId !== userId || session.kind !== 'mini' || Date.parse(session.expiresAt) <= Date.now()) {
      throw new ApiError(401, 'LOGIN_REQUIRED', '请重新登录');
    }
    if (!joined) {
      this.campaignParticipants.delete(userId);
      return { joined };
    }
    if (!owner.phone) throw new ApiError(403, 'PHONE_REQUIRED', '请先授权微信手机号');
    if (this.adminAuthorities.get(appId)?.userId === userId) throw new ApiError(403, 'CAMPAIGN_LEADERBOARD_STAFF', '管理员账号不参与战役排行榜');
    this.campaignParticipants.add(userId);
    return { joined };
  }
  async createRun(userId: string, sessionHash: string) {
    const id = randomBytes(16).toString('hex');
    this.attempts.set(id, { id, userId, sessionHash, gameId: GAME_ID, status: 'started', createdAt: new Date().toISOString(), score: 0, attempted: 0, cleared: 0, bossCleared: 0, maxCombo: 0, perfects: 0, durationMs: 0 });
    return id;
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
  private scoreRanks(period: Period, window: { start: string; end: string }): Rank[] {
    const monday = Date.parse(window.start), nextMonday = Date.parse(window.end);
    const best = new Map<string, number>();
    for (const run of this.attempts.values()) {
      if ([...this.adminAuthorities.values()].some(authority => authority.userId === run.userId && authority.appId === this.accountApps.get(run.userId))) continue;
      const finishedAt = run.finishedAt ? Date.parse(run.finishedAt) : NaN;
      if (run.gameId === GAME_ID && run.status === 'finished' && (period === 'all' || (finishedAt >= monday && finishedAt < nextMonday))) best.set(run.userId, Math.max(best.get(run.userId) ?? 0, run.score));
    }
    const sorted = [...best].sort((a, b) => b[1] - a[1] || Number(a[0]) - Number(b[0]));
    return sorted.map(([id, score]) => ({ rank: sorted.filter(([, value]) => value > score).length + 1, userId: id, nickname: this.accounts.get(id)!.nickname, avatarUrl: this.accounts.get(id)!.avatarUrl ?? null, score }));
  }
  async leaderboard(userId: string | null, limit: number, period: 'all' | 'week' = 'all') {
    const window = weekWindow();
    const ranked = this.scoreRanks(period, window);
    const own = ranked.find(rank => rank.userId === userId);
    const me = own ? { ...own, ...(period === 'week' ? { beatenUsers: ranked.filter(row => row.score < own.score).length } : {}) } : null;
    return { period, items: ranked.slice(0, limit), me, ...(period === 'week' ? { window } : {}) };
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
  async users(limit: number) { return [...this.accounts.values()].reverse().slice(0, limit).map(user => ({ ...user, invitedCount: [...this.referrals.values()].filter(referral => referral.inviterId === user.id && referral.qualifiedAt).length })); }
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
