import { challengeStatus, resolveChallenge } from './weekly-challenge.ts';
import { album, checkTitle, equippedOutfit } from './achievements.ts';
import { workshop, install, rooms, visibleRoom, glassesRequired, type WorkshopAction, type Progress } from './workshop.ts';
import mysql, { type Pool, type RowDataPacket, type PoolConnection } from 'mysql2/promise';
import { randomBytes } from 'node:crypto';
import { ApiError, GAME_ID, CARTRIDGE_PAGE_SIZE, cartridgePage, avatarPath, sameMetrics, weeklyCheckIn, weekWindow, type Metrics, type Period, type Growth, type GrowthStats, type PersonalRun, type PersonalStats, type Rank, type Run, type Session, type SessionToken, type ShareCard, type SocialMetric, type SocialRank, type Store, type User, type WeeklyResult } from './domain.ts';
import { signatureRequired } from './device-security.ts';
import { campaignConflict, campaignMutationHash, campaignSummary, campaignUpdate, emptyCampaign, type CampaignProgress, type CampaignState, type CampaignUpdate } from './campaign.ts';
import { minigameCatalog, minigameRecord, minigameScore, registeredMinigame, type MinigameRecord } from './minigames.ts';
import { campaignRecordUpdate, type CampaignRecord, type CampaignRecordUpdate } from './campaign-record.ts';

type Row = RowDataPacket & Record<string, any>;
const iso = (value: string) => new Date(value.replace(' ', 'T') + (value.endsWith('Z') ? '' : 'Z')).toISOString();
const sqlDate = (value: string) => value.slice(0, 23).replace('T', ' ');
export const userRow = (r: Row): User => ({ id: String(r.id), nickname: r.nickname, phone: r.phone, createdAt: iso(r.created_at), avatarUrl: avatarPath(r.avatar_hash, String(r.id)) });
const metricRow = (r: Row): Metrics => ({ score: Number(r.score), attempted: Number(r.attempted), cleared: Number(r.cleared), bossCleared: Number(r.boss_cleared ?? 0), maxCombo: Number(r.max_combo), perfects: Number(r.perfects), durationMs: Number(r.duration_ms) });
const runRow = (r: Row): Run => ({ id: r.id, userId: String(r.user_id), sessionHash: r.session_hash, gameId: r.game_id, status: r.status,
  ...metricRow(r), createdAt: iso(r.created_at), ...(r.finished_at ? { finishedAt: iso(r.finished_at) } : {}), nickname: r.nickname, avatarUrl: avatarPath(r.avatar_hash, String(r.user_id)) });
const rankRow = (r: Row): Rank => {
  return { rank: Number(r.rank), userId: String(r.user_id), nickname: r.nickname, score: Number(r.score),
    avatarUrl: avatarPath(r.avatar_hash, String(r.user_id)), ...equippedOutfit(r.title_id) };
};
const socialRankRow = (r: Row): SocialRank => ({ rank: Number(r.rank), userId: String(r.user_id), nickname: r.nickname, count: Number(r.count), avatarUrl: avatarPath(r.avatar_hash, String(r.user_id)) });
const rokidConflict = () => new ApiError(409, 'ROKID_ALREADY_BOUND', '这个微信或乐奇账号已绑定，请先解除原绑定');
const rokidNotBound = () => new ApiError(404, 'ROKID_NOT_BOUND', '当前账号尚未建立乐奇绑定');
const deviceConflict = () => new ApiError(409, 'DEVICE_ALREADY_BOUND', '眼镜已有绑定，请先在原微信账号解除绑定');
const deviceNotBound = () => new ApiError(404, 'DEVICE_NOT_BOUND', '当前账号尚未建立眼镜绑定');
const campaignRow = (row: Row): CampaignProgress => ({ revision: Number(row.revision),
  state: (typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : row.snapshot) as CampaignState,
  mutationId: row.last_mutation_id, updatedAt: iso(row.updated_at) });
const campaignRecordRow = (row: Row, updatedAt = row.updated_at): CampaignRecord => ({
  maxStageReached: Number(row.max_stage_reached), maxCleared: Number(row.max_cleared), updatedAt: iso(updatedAt) });

// The public exclusion survives revocation. A private mini view may add only
// its own active, phone-verified authority in the current AppID.
const rankEligibility = `LEFT JOIN game_admin_authority a ON a.user_id=u.id AND a.appid=u.appid
  WHERE a.user_id IS NULL OR (a.user_id=? AND a.appid=? AND a.active=1 AND u.phone IS NOT NULL AND u.phone_verified_at IS NOT NULL)`;

function scoreRanking(period: Period, window: { start: string; end: string }, userId: string | null = null, includeSelfForAppId?: string) {
  const dates = period === 'week' ? [sqlDate(window.start), sqlDate(window.end)] : [];
  const params = [GAME_ID, ...dates, userId, includeSelfForAppId ?? null];
  const source = period === 'week'
    ? "SELECT user_id,MAX(score) AS score FROM game_run WHERE game_id=? AND status='finished' AND finished_at>=? AND finished_at<? GROUP BY user_id"
    : 'SELECT user_id,score FROM game_best WHERE game_id=?';
  const beaten = period === 'week' ? ',RANK() OVER (ORDER BY score ASC)-1 AS beaten_users' : '';
  const ranked = 'WITH scores AS (' + source + '), eligible AS (' +
    'SELECT s.*,a.user_id IS NOT NULL AS is_admin FROM scores s JOIN game_user u ON u.id=s.user_id ' + rankEligibility +
    '), ranked AS (SELECT RANK() OVER (ORDER BY score DESC) AS `rank`,user_id,score,is_admin' + beaten + ' FROM eligible) ';
  return { ranked, params };
}

export class MysqlStore implements Store {
  pool: Pool;
  constructor(pool?: Pool) {
    this.pool = pool ?? mysql.createPool({ host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'leqi', password: process.env.MYSQL_PASSWORD,
      database: process.env.MYSQL_DATABASE || 'leqi', charset: 'utf8mb4', timezone: 'Z', dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, connectionLimit: 10, connectTimeout: 5000 });
  }
  async rows(sql: string, params: any[] = [], db: Pool | PoolConnection = this.pool): Promise<Row[]> { const [r] = await db.execute<Row[]>(sql, params); return r; }
  async transaction<T>(fn: (db: PoolConnection) => Promise<T>): Promise<T> {
    const db = await this.pool.getConnection();
    // A user row lock serializes best-score changes. READ COMMITTED also ensures
    // MAX(score) sees a finish committed while a void operation waited for it.
    try { await db.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED'); await db.beginTransaction(); const value = await fn(db); await db.commit(); return value; }
    catch (error) { await db.rollback(); throw error; } finally { db.release(); }
  }
  async progress(userId: string, action?: WorkshopAction): Promise<Progress | { titleId: null }> {
    return this.transaction(async db => {
      // Serialize with result settlement, voids and other devices. Historical achievements
      // receive their first sync time, without adding work to the glasses settlement path.
      await this.rows('SELECT id FROM game_user WHERE id=? FOR UPDATE', [userId], db);
      // Binding changes take this same account lock. After unlinking, the
      // owner can still remove their public title without syncing the album.
      if (!await this.hasGlassesBinding(userId, db)) {
        if (!action || !('titleId' in action) || action.titleId !== null) throw glassesRequired();
        await db.execute('UPDATE game_workshop SET title_id=NULL WHERE user_id=?', [userId]);
        return { titleId: null };
      }
      // Read database time after acquiring the lock, as in finishRun. A queued
      // Sunday edit must not overwrite Monday's selection.
      // Start both existence checks at this account's covering index. Scanning
      // the board or joining all replies to their parents would hold up saves.
      const saved = (await this.rows(`SELECT UTC_TIMESTAMP(3) AS stamp,w.builds,w.title_id,w.room,c.week_start,c.kind,c.goal,
        EXISTS (SELECT 1 FROM game_design_feedback f FORCE INDEX (ix_feedback_achievement)
          WHERE f.user_id=u.id AND f.status='approved' AND f.deleted_at IS NULL
            AND f.parent_id IS NULL AND f.published_at IS NOT NULL) AS has_topic,
        EXISTS (SELECT STRAIGHT_JOIN 1 FROM game_design_feedback f FORCE INDEX (ix_feedback_achievement)
          JOIN game_design_feedback p ON p.id=f.parent_id
          JOIN game_user owner ON owner.id=p.user_id AND owner.appid=u.appid
          WHERE f.user_id=u.id AND f.status='approved' AND f.deleted_at IS NULL AND f.published_at IS NOT NULL
            AND f.parent_id IS NOT NULL AND p.user_id<>u.id AND p.parent_id IS NULL
            AND p.status='approved' AND p.deleted_at IS NULL AND p.published_at IS NOT NULL) AS has_reply
        FROM game_user u LEFT JOIN game_workshop w ON w.user_id=u.id
        LEFT JOIN game_weekly_challenge c ON c.user_id=u.id WHERE u.id=?`, [userId], db))[0];
      const forum = { author: Number(saved.has_topic), neighbor: Number(saved.has_reply) };
      const growth = await this.growth(userId, db, Date.parse(iso(saved.stamp)));
      const edit = action && 'challenge' in action ? action.challenge : undefined;
      const challenge = resolveChallenge(growth, saved.kind ? {
        kind: saved.kind, goal: Number(saved.goal), weekStartsAt: iso(saved.week_start),
      } : undefined, edit);
      if (edit && challenge) {
        const values = [sqlDate(challenge.weekStartsAt), challenge.kind, challenge.goal];
        await db.execute(
          'INSERT INTO game_weekly_challenge(user_id,week_start,kind,goal) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE week_start=?,kind=?,goal=?',
          [userId, ...values, ...values]);
      } else if (edit) await db.execute('DELETE FROM game_weekly_challenge WHERE user_id=?', [userId]);
      let builds: string = saved?.builds ?? '';
      if (action && 'part' in action) builds = install(workshop(growth, builds), action.previous, action.part);
      const rows = await this.rows('SELECT achievement_id,unlocked_at FROM game_achievement WHERE user_id=?', [userId], db);
      const unlocked = new Map<string, string>(rows.map(row => [row.achievement_id, iso(row.unlocked_at)]));
      const newlyUnlocked = album(growth.all, builds, unlocked, forum)
        .filter(item => !item.unlockedAt && item.value >= item.goal).map(item => item.id);
      if (newlyUnlocked.length) {
        const now = iso((await this.rows('SELECT UTC_TIMESTAMP(3) AS stamp', [], db))[0].stamp);
        await db.execute('INSERT INTO game_achievement(user_id,achievement_id,unlocked_at) VALUES ' +
          newlyUnlocked.map(() => '(?,?,?)').join(','), newlyUnlocked.flatMap(id => [userId, id, sqlDate(now)]));
        for (const id of newlyUnlocked) unlocked.set(id, now);
      }
      let titleId: string | null = unlocked.has(saved?.title_id) ? saved.title_id : null;
      if (action && 'titleId' in action) {
        checkTitle(action.titleId, unlocked);
        titleId = action.titleId;
      }
      const state = workshop(growth, builds);
      const requested = action && 'room' in action ? action.room : undefined;
      const room = visibleRoom(state.level, saved.room ?? 'home', requested);
      if (action && !edit) {
        const values = [builds, titleId, requested ?? saved.room ?? 'home'];
        await db.execute(
          'INSERT INTO game_workshop (user_id,builds,title_id,room) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE builds=?,title_id=?,room=?',
          [userId, ...values, ...values]);
      }
      const previousWeekBest = growth.week.runs === 0 && growth.all.runs >= 3 && !challenge
        ? await this.previousWeekBest(userId, growth.weekStartsAt, db) : null;
      return { ...growth, challenge, previousWeekBest, room, rooms, workshop: state, achievements: album(growth.all, builds, unlocked, forum), titleId, newlyUnlocked };
    });
  }
  async ping() { await this.rows('SELECT 1'); }
  async login(appId: string, openid: string, inviteCode?: string) {
    return this.transaction(async db => {
      let created = false;
      try { await db.execute('INSERT INTO game_user(appid,openid) VALUES (?,?)', [appId, openid]); created = true; }
      catch (error: any) { if (error?.code !== 'ER_DUP_ENTRY') throw error; }
      // Concurrent first logins wait on the unique identity index. Only the
      // successful INSERT may attribute the new account, in this transaction.
      // The INSERT already holds the new row exclusively. Existing identities
      // need only a read: upgrading duplicate-key shared locks to FOR UPDATE
      // deadlocks when several login requests reach the same account at once.
      const user = userRow((await this.rows('SELECT * FROM game_user WHERE appid=? AND openid=?', [appId, openid], db))[0]);
      if (created && inviteCode && /^[a-f0-9]{32}$/.test(inviteCode)) {
        const inviter = (await this.rows('SELECT u.id FROM game_invite_code c JOIN game_user u ON u.id=c.user_id WHERE c.code=? AND u.appid=? AND u.id<>? LIMIT 1', [inviteCode, appId, user.id], db))[0];
        if (inviter) await db.execute('INSERT INTO game_referral(invitee_id,inviter_id) VALUES (?,?)', [user.id, inviter.id]);
      }
      return user;
    });
  }
  async invites(userId: string) {
    // One stable public code per account. A random-code collision cannot replace
    // another account's code; retry until this user's row can be read.
    let code: string | undefined;
    for (let attempt = 0; attempt < 3 && !code; attempt++) {
      await this.pool.execute('INSERT INTO game_invite_code(user_id,code) VALUES (?,?) ON DUPLICATE KEY UPDATE user_id=user_id', [userId, randomBytes(16).toString('hex')]);
      code = (await this.rows('SELECT code FROM game_invite_code WHERE user_id=?', [userId]))[0]?.code;
    }
    if (!code) throw new Error('Unable to allocate invite code');
    const count = (await this.rows('SELECT COUNT(*) AS invited_count FROM game_referral WHERE inviter_id=? AND qualified_at IS NOT NULL', [userId]))[0];
    return { inviteCode: code, invitedCount: Number(count.invited_count) };
  }
  async shareCard(shareCode: string, viewerId: string | null): Promise<ShareCard | null> {
    if (!/^[a-f0-9]{32}$/.test(shareCode)) return null;
    const row = (await this.rows(`SELECT c.code,u.id,u.nickname,u.avatar_hash,
      (SELECT COUNT(*) FROM game_share_like l WHERE l.owner_id=u.id) AS like_count,
      (SELECT COUNT(*) FROM game_referral r WHERE r.inviter_id=u.id AND r.qualified_at IS NOT NULL) AS invited_count,
      EXISTS (SELECT 1 FROM game_share_like l WHERE l.owner_id=u.id AND l.liker_id=?) AS liked_by_me
      FROM game_invite_code c JOIN game_user u ON u.id=c.user_id WHERE c.code=?
        AND (? IS NULL OR EXISTS (SELECT 1 FROM game_user viewer WHERE viewer.id=? AND viewer.appid=u.appid))`,
    [viewerId, shareCode, viewerId, viewerId]))[0];
    return row ? { shareCode: row.code, userId: String(row.id), nickname: row.nickname, avatarUrl: avatarPath(row.avatar_hash, String(row.id)),
      likeCount: Number(row.like_count), invitedCount: Number(row.invited_count), likedByMe: !!Number(row.liked_by_me) } : null;
  }
  async likeShare(shareCode: string, userId: string): Promise<ShareCard> {
    const card = await this.shareCard(shareCode, userId);
    if (!card) throw new ApiError(404, 'SHARE_NOT_FOUND', '分享卡片不存在');
    if (card.userId === userId) throw new ApiError(422, 'SELF_LIKE', '不能给自己的分享卡片点赞');
    // The pair is the durable idempotency key. Repeated/concurrent clicks keep
    // the first timestamp, so a later repeat cannot move a like into this week.
    await this.pool.execute('INSERT INTO game_share_like(owner_id,liker_id,created_at) VALUES (?,?,UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE owner_id=owner_id', [card.userId, userId]);
    return (await this.shareCard(shareCode, userId))!;
  }
  async user(id: string) { const rows = await this.rows('SELECT * FROM game_user WHERE id=?', [id]); return rows[0] ? userRow(rows[0]) : null; }
  async personalStats(userId: string): Promise<PersonalStats> {
    const row = (await this.rows(`SELECT
      (SELECT COUNT(*) FROM game_share_like l WHERE l.owner_id=u.id) AS like_count,
      JSON_UNQUOTE(JSON_EXTRACT(p.snapshot, '$.loop')) AS campaign_loop,
      JSON_UNQUOTE(JSON_EXTRACT(p.snapshot, '$.chapter')) AS campaign_chapter,
      JSON_UNQUOTE(JSON_EXTRACT(p.snapshot, '$.offset')) AS campaign_offset,
      p.last_mutation_id AS campaign_mutation_id,
      cr.max_stage_reached,cr.max_cleared,cr.updated_at AS record_updated_at, w.title_id
      FROM game_user u LEFT JOIN game_campaign_progress p ON p.user_id=u.id AND p.game_id=?
      LEFT JOIN game_campaign_record cr ON cr.user_id=u.id AND cr.game_id=?
      LEFT JOIN game_workshop w ON w.user_id=u.id
      WHERE u.id=?`, [GAME_ID, GAME_ID, userId]))[0];
    const campaignProgress = row?.campaign_loop != null && row.campaign_chapter != null && row.campaign_offset != null
      ? { loop: Number(row.campaign_loop), chapter: Number(row.campaign_chapter), offset: Number(row.campaign_offset) }
      : null;
    return { likeCount: Number(row?.like_count ?? 0), campaignProgress: campaignSummary(campaignProgress, row?.campaign_mutation_id),
      campaignRecord: row?.max_stage_reached != null ? campaignRecordRow(row, row.record_updated_at) : null,
      ...(equippedOutfit(row?.title_id).outfit ? { hasPublicOutfit: true } : {}) };
  }
  async updatePhone(id: string, phone: string) { await this.pool.execute('UPDATE game_user SET phone=?,phone_verified_at=UTC_TIMESTAMP(3) WHERE id=?', [phone, id]); return (await this.user(id))!; }
  async updateNickname(id: string, nickname: string) { await this.pool.execute('UPDATE game_user SET nickname=? WHERE id=?', [nickname, id]); return (await this.user(id))!; }
  async saveAvatar(userId: string, digest: string, objectKey: string, nickname?: string): Promise<{ user: User; previousObjectKey: string | null }> {
    if (!/^[1-9][0-9]{0,19}$/.test(userId) || !/^[a-f0-9]{64}$/.test(digest) || objectKey !== 'avatars/' + userId + '/' + digest + '.webp') throw new ApiError(422, 'INVALID_AVATAR', '头像图片无效');
    return this.transaction(async db => {
      const owner = (await this.rows('SELECT id,avatar_object_key FROM game_user WHERE id=? FOR UPDATE', [userId], db))[0];
      if (!owner) throw new ApiError(401, 'LOGIN_REQUIRED', '账号不存在，请重新登录');
      await db.execute('UPDATE game_user SET avatar_hash=?,avatar_object_key=?' + (nickname === undefined ? '' : ',nickname=?') + ' WHERE id=?',
        nickname === undefined ? [digest, objectKey, userId] : [digest, objectKey, nickname, userId]);
      return { user: userRow((await this.rows('SELECT * FROM game_user WHERE id=?', [userId], db))[0]), previousObjectKey: owner.avatar_object_key ?? null };
    });
  }
  async avatar(digest: string): Promise<{ objectKey: string } | null> {
    if (!/^[a-f0-9]{64}$/.test(digest)) return null;
    const row = (await this.rows('SELECT id,avatar_object_key FROM game_user WHERE avatar_hash=? LIMIT 1', [digest]))[0];
    return row && row.avatar_object_key === 'avatars/' + row.id + '/' + digest + '.webp' ? { objectKey: row.avatar_object_key } : null;
  }
  async avatarObjectInUse(objectKey: string): Promise<boolean> {
    const match = /^avatars\/([1-9][0-9]{0,19})\/([a-f0-9]{64})\.webp$/.exec(objectKey);
    if (!match) return false;
    // Wait for an in-flight save, including an ambiguous commit response, before
    // deciding whether its unique publication object can be safely removed.
    return this.transaction(async db => {
      const owner = (await this.rows('SELECT avatar_hash,avatar_object_key FROM game_user WHERE id=? FOR UPDATE', [match[1]], db))[0];
      return !!owner && owner.avatar_hash === match[2] && owner.avatar_object_key === objectKey;
    });
  }
  async createSession(s: Session, db: Pool | PoolConnection = this.pool): Promise<void> {
    // Both Rokid binding/recovery and legacy device pairing commit the device
    // credential and the first-binding invitation event together.
    if (s.kind === 'device' && s.userId) {
      if (db === this.pool) return this.transaction(connection => this.createSession(s, connection));
      // Lock before the FK insert; parallel device sessions must not upgrade
      // shared user locks after inserting and deadlock each other.
      await this.rows('SELECT id FROM game_user WHERE id=? FOR UPDATE', [s.userId], db);
    }
    await db.execute('INSERT INTO game_session(token_hash,kind,user_id,agent_device_id,expires_at,rokid_binding_id,device_binding_id) VALUES (?,?,?,?,?,?,?)',
      [s.hash, s.kind, s.userId, s.agentDeviceId, s.expiresAt.slice(0, 23).replace('T', ' '), s.rokidBindingId ?? null, s.deviceBindingId ?? null]);
    if (s.kind === 'device' && s.userId) {
      await db.execute(`UPDATE game_referral r JOIN game_user u ON u.id=r.invitee_id
        SET r.qualified_at=UTC_TIMESTAMP(3)
        WHERE r.invitee_id=? AND r.qualified_at IS NULL
          AND u.phone IS NOT NULL AND u.phone_verified_at IS NOT NULL`, [s.userId]);
    }
  }
  async session(tokenHash: string): Promise<Session | null> {
    const r = (await this.rows(`SELECT s.*,sig.binding_id AS signed_binding_id
      FROM game_session s LEFT JOIN game_device_signature sig ON sig.binding_id=s.device_binding_id
      WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>UTC_TIMESTAMP(3)`, [tokenHash]))[0];
    return r ? { hash: r.token_hash, kind: r.kind, userId: r.user_id == null ? null : String(r.user_id), agentDeviceId: r.agent_device_id,
      expiresAt: iso(r.expires_at), ...(r.rokid_binding_id ? { rokidBindingId: r.rokid_binding_id } : {}),
      ...(r.device_binding_id ? { deviceBindingId: r.device_binding_id } : {}),
      ...(r.signed_binding_id ? { deviceSigning: true } : {}) } : null;
  }
  async revoke(tokenHash: string, signed?: boolean) {
    if (signed === undefined) {
      await this.pool.execute('UPDATE game_session SET revoked_at=UTC_TIMESTAMP(3) WHERE token_hash=?', [tokenHash]);
      return;
    }
    await this.transaction(async db => {
      const session = (await this.rows('SELECT user_id FROM game_session WHERE token_hash=?', [tokenHash], db))[0];
      if (!session?.user_id) return;
      const userId = String(session.user_id);
      await this.rows('SELECT id FROM game_user WHERE id=? FOR UPDATE', [userId], db);
      await this.assertDeviceWrite(db, userId, tokenHash, signed);
      await db.execute('UPDATE game_session SET revoked_at=UTC_TIMESTAMP(3) WHERE token_hash=?', [tokenHash]);
    });
  }
  async hasGlassesBinding(userId: string, db: Pool | PoolConnection = this.pool) {
    const [row] = await this.rows(`SELECT EXISTS (SELECT 1 FROM game_device_binding WHERE user_id=?)
      OR EXISTS (SELECT 1 FROM game_rokid_binding WHERE user_id=?) AS bound`, [userId, userId], db);
    return Boolean(Number(row.bound));
  }

  async hasRokidBinding(userId: string) {
    return (await this.rows('SELECT 1 FROM game_rokid_binding WHERE user_id=?', [userId])).length > 0;
  }
  async hasDeviceBinding(userId: string) {
    return (await this.rows('SELECT 1 FROM game_device_binding WHERE user_id=?', [userId])).length > 0;
  }
  async verifiedRokidOwner(userId: string, db: PoolConnection) {
    const row = (await this.rows('SELECT * FROM game_user WHERE id=? FOR UPDATE', [userId], db))[0];
    if (!row?.phone || !row.phone_verified_at) throw new ApiError(403, 'PHONE_REQUIRED', '账号尚未授权手机号');
    return userRow(row);
  }
  private async rokidBinding(userId: string, db: PoolConnection) {
    return (await this.rows('SELECT id,account_hash FROM game_rokid_binding WHERE user_id=? FOR UPDATE', [userId], db))[0];
  }
  private async issueRokidSession(db: PoolConnection, userId: string, bindingId: string, token: SessionToken) {
    await this.createSession({ ...token, kind: 'device', userId, agentDeviceId: null, rokidBindingId: bindingId }, db);
  }
  async bindRokid(userId: string, accountHash: string, token: SessionToken) {
    return this.transaction(async db => {
      const owner = await this.verifiedRokidOwner(userId, db);
      if ((await this.rows('SELECT 1 FROM game_device_binding WHERE user_id=?', [userId], db)).length) throw deviceConflict();
      const existing = await this.rokidBinding(userId, db);
      if (existing && existing.account_hash !== accountHash) throw rokidConflict();
      const id: string = existing?.id ?? randomBytes(16).toString('hex');
      if (!existing) {
        try {
          await db.execute('INSERT INTO game_rokid_binding(id,account_hash,user_id) VALUES (?,?,?)', [id, accountHash, userId]);
        } catch (error: any) {
          if (error?.code === 'ER_DUP_ENTRY') throw rokidConflict();
          throw error;
        }
      }
      await this.issueRokidSession(db, userId, id, token);
      return owner;
    });
  }
  async recoverRokid(accountHash: string, token: SessionToken) {
    return this.transaction(async db => {
      // Take locks in the same user → binding order as claim and unbind.
      const start = (await this.rows('SELECT user_id FROM game_rokid_binding WHERE account_hash=?', [accountHash], db))[0];
      if (!start) throw rokidNotBound();
      const userId = String(start.user_id);
      const owner = await this.verifiedRokidOwner(userId, db);
      const binding = await this.rokidBinding(userId, db);
      if (binding?.account_hash !== accountHash) throw rokidNotBound();
      await this.issueRokidSession(db, userId, binding.id, token);
      return owner;
    });
  }
  async unbindRokid(userId: string, actor: Session) {
    if (actor.kind === 'device' && !actor.rokidBindingId) throw rokidNotBound();
    await this.transaction(async db => {
      await this.rows('SELECT id FROM game_user WHERE id=? FOR UPDATE', [userId], db);
      const binding = await this.rokidBinding(userId, db);
      if (!binding || (actor.kind === 'device' && actor.rokidBindingId !== binding.id)) throw rokidNotBound();
      const session = (await this.rows(`SELECT kind,rokid_binding_id FROM game_session WHERE token_hash=? AND user_id=?
        AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(3) FOR UPDATE`, [actor.hash, userId], db))[0];
      if (!session || session.kind !== actor.kind || !(session.kind === 'mini' || (session.kind === 'device' && session.rokid_binding_id === binding.id))) {
        throw new ApiError(401, 'LOGIN_REQUIRED', '请重新登录或扫码绑定');
      }
      await db.execute('UPDATE game_session SET revoked_at=UTC_TIMESTAMP(3) WHERE rokid_binding_id=? AND revoked_at IS NULL', [binding.id]);
      await db.execute('DELETE FROM game_rokid_binding WHERE id=?', [binding.id]);
    });
  }
  async bindDevice(userId: string, deviceHash: string, token: SessionToken) {
    return this.transaction(async db => {
      // The owner lock also serializes Rokid claim/recovery/unbind. Replacing a
      // binding therefore cannot leave a second active credential for this user.
      const owner = await this.verifiedRokidOwner(userId, db);
      if ((await this.rows(`SELECT 1 FROM game_device_binding b JOIN game_device_signature s
        ON s.binding_id=b.id WHERE b.user_id=?`, [userId], db)).length) throw signatureRequired();
      await this.replaceDeviceBinding(db, userId, deviceHash, token);
      return owner;
    });
  }
  // Caller holds the verified owner's row lock until commit.
  async replaceDeviceBinding(db: PoolConnection, userId: string, deviceHash: string, token: SessionToken) {
    if (!/^[a-f0-9]{64}$/.test(deviceHash)) throw new ApiError(422, 'INVALID_INPUT', '眼镜设备标识格式无效');
    const occupied = (await this.rows('SELECT user_id FROM game_device_binding WHERE device_hash=?', [deviceHash], db))[0];
    if (occupied && String(occupied.user_id) !== userId) throw deviceConflict();
    await db.execute("UPDATE game_session SET revoked_at=UTC_TIMESTAMP(3) WHERE user_id=? AND kind='device' AND revoked_at IS NULL", [userId]);
    await db.execute('DELETE FROM game_rokid_binding WHERE user_id=?', [userId]);
    await db.execute('DELETE FROM game_device_binding WHERE user_id=?', [userId]);
    const id = randomBytes(16).toString('hex');
    try {
      // The unique hash arbitrates claims by different owners without taking
      // the other owner's row lock (which would deadlock simultaneous swaps).
      await db.execute('INSERT INTO game_device_binding(id,device_hash,user_id) VALUES (?,?,?)', [id, deviceHash, userId]);
    } catch (error: any) {
      if (error?.code === 'ER_DUP_ENTRY') throw deviceConflict();
      throw error;
    }
    await this.createSession({ ...token, kind: 'device', userId, agentDeviceId: deviceHash, deviceBindingId: id }, db);
    return id;
  }
  async unbindDevice(userId: string, actor: Session, signed?: boolean) {
    if (actor.kind === 'device' && !actor.deviceBindingId) throw deviceNotBound();
    await this.transaction(async db => {
      await this.rows('SELECT id FROM game_user WHERE id=? FOR UPDATE', [userId], db);
      const binding = (await this.rows('SELECT id FROM game_device_binding WHERE user_id=? FOR UPDATE', [userId], db))[0];
      if (!binding || (actor.kind === 'device' && actor.deviceBindingId !== binding.id)) throw deviceNotBound();
      const session = (await this.rows(`SELECT kind,device_binding_id FROM game_session WHERE token_hash=? AND user_id=?
        AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(3) FOR UPDATE`, [actor.hash, userId], db))[0];
      if (!session || session.kind !== actor.kind || !(session.kind === 'mini' || (session.kind === 'device' && session.device_binding_id === binding.id))) {
        throw new ApiError(401, 'LOGIN_REQUIRED', '请重新登录或扫码绑定');
      }
      if (actor.kind === 'device' && signed !== undefined) await this.assertDeviceWrite(db, userId, actor.hash, signed);
      await db.execute('UPDATE game_session SET revoked_at=UTC_TIMESTAMP(3) WHERE device_binding_id=? AND revoked_at IS NULL', [binding.id]);
      await db.execute('DELETE FROM game_device_binding WHERE id=?', [binding.id]);
    });
  }
  private async campaignActor(userId: string, actor: Session, db: PoolConnection) {
    // Lock the owner before the credential, matching binding replacement and
    // unlink. The same lock also serializes first inserts and later CAS saves.
    const owner = (await this.rows('SELECT phone,phone_verified_at FROM game_user WHERE id=? FOR UPDATE', [userId], db))[0];
    if (!owner || actor.kind !== 'device' || actor.userId !== userId) throw new ApiError(401, 'LOGIN_REQUIRED', '请重新登录或扫码绑定');
    const session = (await this.rows(`SELECT device_binding_id,rokid_binding_id FROM game_session
      WHERE token_hash=? AND user_id=? AND kind='device' AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(3) FOR UPDATE`, [actor.hash, userId], db))[0];
    if (!session) throw new ApiError(401, 'LOGIN_REQUIRED', '请重新登录或扫码绑定');
    if (!owner.phone || !owner.phone_verified_at) throw new ApiError(403, 'PHONE_REQUIRED', '请先授权微信手机号');
    const device = session.device_binding_id && (await this.rows('SELECT 1 FROM game_device_binding WHERE id=? AND user_id=?', [session.device_binding_id, userId], db)).length;
    const rokid = session.rokid_binding_id && (await this.rows('SELECT 1 FROM game_rokid_binding WHERE id=? AND user_id=?', [session.rokid_binding_id, userId], db)).length;
    if (!device && !rokid) throw new ApiError(403, 'DEVICE_REQUIRED', '请先扫码绑定眼镜');
  }
  async campaign(userId: string, actor: Session): Promise<CampaignProgress> {
    return this.transaction(async db => {
      await this.campaignActor(userId, actor, db);
      const row = (await this.rows('SELECT * FROM game_campaign_progress WHERE user_id=? AND game_id=?', [userId, GAME_ID], db))[0];
      return row ? campaignRow(row) : emptyCampaign();
    });
  }
  async saveCampaign(userId: string, actor: Session, value: CampaignUpdate, signed?: boolean): Promise<CampaignProgress> {
    const update = campaignUpdate(value), digest = campaignMutationHash(update);
    return this.transaction(async db => {
      await this.campaignActor(userId, actor, db);
      if (signed !== undefined) await this.assertDeviceWrite(db, userId, actor.hash, signed);
      const row = (await this.rows('SELECT * FROM game_campaign_progress WHERE user_id=? AND game_id=? FOR UPDATE', [userId, GAME_ID], db))[0];
      if (row?.last_mutation_id === update.mutationId) {
        if (row.last_mutation_hash !== digest) throw campaignConflict();
        return campaignRow(row);
      }
      const revision = row ? Number(row.revision) : 0;
      if (revision !== update.revision || !Number.isSafeInteger(revision + 1)) throw campaignConflict();
      const snapshot = JSON.stringify(update.state);
      if (row) await db.execute(`UPDATE game_campaign_progress SET revision=?,snapshot=?,last_mutation_id=?,last_mutation_hash=?,updated_at=UTC_TIMESTAMP(3)
        WHERE user_id=? AND game_id=?`, [revision + 1, snapshot, update.mutationId, digest, userId, GAME_ID]);
      else await db.execute(`INSERT INTO game_campaign_progress(user_id,game_id,revision,snapshot,last_mutation_id,last_mutation_hash,updated_at)
        VALUES (?,?,?,?,?,?,UTC_TIMESTAMP(3))`, [userId, GAME_ID, 1, snapshot, update.mutationId, digest]);
      return campaignRow((await this.rows('SELECT * FROM game_campaign_progress WHERE user_id=? AND game_id=?', [userId, GAME_ID], db))[0]);
    });
  }
  async campaignRecord(userId: string): Promise<CampaignRecord | null> {
    const row = (await this.rows('SELECT max_stage_reached,max_cleared,updated_at FROM game_campaign_record WHERE user_id=? AND game_id=?', [userId, GAME_ID]))[0];
    return row ? campaignRecordRow(row) : null;
  }
  async saveCampaignRecord(userId: string, actor: Session, value: CampaignRecordUpdate, signed?: boolean): Promise<CampaignRecord> {
    const update = campaignRecordUpdate(value);
    return this.transaction(async db => {
      await this.campaignActor(userId, actor, db);
      await this.assertDeviceWrite(db, userId, actor.hash, signed ?? false);
      await db.execute(`INSERT INTO game_campaign_record(user_id,game_id,max_stage_reached,max_cleared,updated_at)
        VALUES (?,?,?,?,UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE
          updated_at=IF(? > max_cleared,UTC_TIMESTAMP(3),updated_at),
          max_stage_reached=GREATEST(max_stage_reached,?),max_cleared=GREATEST(max_cleared,?)`,
      [userId, GAME_ID, update.maxStageReached, update.maxCleared, update.maxCleared, update.maxStageReached, update.maxCleared]);
      return campaignRecordRow((await this.rows('SELECT max_stage_reached,max_cleared,updated_at FROM game_campaign_record WHERE user_id=? AND game_id=?', [userId, GAME_ID], db))[0]);
    });
  }
  async minigames(userId: string): Promise<MinigameRecord[]> {
    const rows = await this.rows('SELECT minigame_id,best_score,unlocked_at FROM game_minigame_record WHERE user_id=? AND game_id=?', [userId, GAME_ID]);
    return minigameCatalog.map(item => {
      const row = rows.find(row => row.minigame_id === item.id);
      return minigameRecord(item.id, row ? Number(row.best_score) : null, row ? iso(row.unlocked_at) : null);
    });
  }
  async saveMinigameRecord(userId: string, actor: Session, minigameId: string, value: number, signed?: boolean): Promise<MinigameRecord> {
    const item = registeredMinigame(minigameId), score = minigameScore({ score: value });
    return this.transaction(async db => {
      // Use the same owner -> live credential -> binding lock order as unlink
      // and replacement, so a revoked device cannot win a record-write race.
      await this.campaignActor(userId, actor, db);
      await this.assertDeviceWrite(db, userId, actor.hash, signed ?? false);
      await db.execute(`INSERT INTO game_minigame_record(user_id,game_id,minigame_id,best_score,unlocked_at)
        VALUES (?,?,?,?,UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE best_score=GREATEST(best_score,?)`,
      [userId, GAME_ID, item.id, score, score]);
      const row = (await this.rows(`SELECT best_score,unlocked_at FROM game_minigame_record
        WHERE user_id=? AND game_id=? AND minigame_id=?`, [userId, GAME_ID, item.id], db))[0];
      return minigameRecord(item.id, Number(row.best_score), iso(row.unlocked_at));
    });
  }
  private async assertDeviceWrite(db: PoolConnection, userId: string, sessionHash: string, signed: boolean) {
    const active = (await this.rows(`SELECT sig.binding_id FROM game_session s LEFT JOIN game_device_signature sig ON sig.binding_id=s.device_binding_id
      WHERE s.user_id=? AND s.token_hash=? AND s.kind='device' AND s.revoked_at IS NULL AND s.expires_at>UTC_TIMESTAMP(3) FOR UPDATE`,
      [userId, sessionHash], db))[0];
    if (!active) throw new ApiError(401, 'LOGIN_REQUIRED', '请重新登录或扫码绑定');
    if (active.binding_id && !signed) throw signatureRequired();
  }
  async createRun(userId: string, sessionHash: string, signed?: boolean) {
    return this.transaction(async db => {
      await this.rows('SELECT id FROM game_user WHERE id=? FOR UPDATE', [userId], db);
      if (signed !== undefined) await this.assertDeviceWrite(db, userId, sessionHash, signed);
      const id = randomBytes(16).toString('hex');
      await db.execute('INSERT INTO game_run(id,user_id,session_hash,game_id) VALUES (?,?,?,?)', [id, userId, sessionHash, GAME_ID]);
      return id;
    });
  }
  async finishRun(id: string, userId: string, sessionHash: string, value: Metrics, signed?: boolean) {
    return this.transaction(async db => {
      // The per-user lock serializes submissions and administrative recalculation.
      await this.rows('SELECT id FROM game_user WHERE id=? FOR UPDATE', [userId], db);
      if (signed !== undefined) await this.assertDeviceWrite(db, userId, sessionHash, signed);
      const row = (await this.rows('SELECT * FROM game_run WHERE id=? AND user_id=? AND session_hash=? FOR UPDATE', [id, userId, sessionHash], db))[0];
      if (!row) throw new ApiError(404, 'RUN_NOT_FOUND', '本次挑战不存在');
      const run = runRow(row);
      if (run.status === 'void') throw new ApiError(409, 'RUN_VOID', '本次成绩已作废');
      const replayed = run.status === 'finished';
      if (replayed && !sameMetrics(run, value)) throw new ApiError(409, 'RESULT_CONFLICT', '本次挑战已经结算');
      // Use one database clock reading for the week window and completion time,
      // including a request that waits for the user lock across Monday midnight.
      const clock = (await this.rows('SELECT UTC_TIMESTAMP(3) AS now_at', [], db))[0];
      const finishedAt = iso(clock.now_at);
      const window = weekWindow(Date.parse(finishedAt));
      const previous = (await this.rows("SELECT MAX(score) AS score FROM game_run WHERE user_id=? AND game_id=? AND status='finished' AND finished_at>=? AND finished_at<?",
        [userId, GAME_ID, sqlDate(window.start), sqlDate(window.end)], db))[0];
      const previousBestScore = Number(previous?.score ?? 0);
      if (!replayed) {
        if (value.durationMs > Date.now() - Date.parse(run.createdAt) + 30_000) throw new ApiError(422, 'INVALID_DURATION', '挑战时长无效');
        await db.execute("UPDATE game_run SET status='finished',score=?,attempted=?,cleared=?,boss_cleared=?,max_combo=?,perfects=?,duration_ms=?,finished_at=? WHERE id=?", [value.score, value.attempted, value.cleared, value.bossCleared ?? 0, value.maxCombo, value.perfects, value.durationMs, sqlDate(finishedAt), id]);
        await db.execute('INSERT INTO game_best(game_id,user_id,score) VALUES (?,?,?) ON DUPLICATE KEY UPDATE score=GREATEST(score,?)', [GAME_ID, userId, value.score, value.score]);
      }
      const me = await this.rankedMe(userId, 'week', window, db);
      return {
        period: 'week', ...window, previousBestScore,
        score: replayed ? previousBestScore : Math.max(previousBestScore, value.score),
        rank: me?.rank ?? null, beatenUsers: me?.beatenUsers ?? 0,
        improved: !replayed && me !== null && value.score > previousBestScore,
      } satisfies WeeklyResult;
    });
  }
  private async previousWeekBest(userId: string, before: string, db: PoolConnection): Promise<Progress['previousWeekBest']> {
    // Under the account lock, seek directly to the last settlement, then scan
    // just that week's covering-index range. Empty weeks cost no extra queries.
    const [latest] = await this.rows(`SELECT /*+ INDEX(game_run ix_runs_growth) */ finished_at FROM game_run
      WHERE user_id=? AND game_id=? AND status='finished' AND finished_at<?
      ORDER BY finished_at DESC LIMIT 1`, [userId, GAME_ID, sqlDate(before)], db);
    if (!latest) return null;
    const { start, end } = weekWindow(Date.parse(iso(latest.finished_at)));
    const [row] = await this.rows(`SELECT /*+ INDEX(game_run ix_runs_growth) */ MAX(score) AS best FROM game_run
      WHERE user_id=? AND game_id=? AND status='finished' AND finished_at>=? AND finished_at<?`,
      [userId, GAME_ID, sqlDate(start), sqlDate(end)], db);
    const monday = new Date(Date.parse(start) + 8 * 3_600_000).toISOString().slice(0, 10);
    return row.best === null ? null : { monday, bestScore: Number(row.best) };
  }
  async cartridges(userId: string, beforeUtc: string) {
    return this.transaction(async db => {
      await this.rows('SELECT id FROM game_user WHERE id=? FOR SHARE', [userId], db);
      if (!await this.hasGlassesBinding(userId, db)) throw glassesRequired();
      return this.readCartridges(db, userId, beforeUtc);
    });
  }
  private async readCartridges(db: PoolConnection, userId: string, beforeUtc: string) {
    // Filter the UTC column directly, then group Beijing dates by their actual
    // Monday (also across New Year). One extra week signals another page.
    const rows = await this.rows(`WITH settled AS (
      SELECT DATE(finished_at + INTERVAL 8 HOUR) AS local_day, max_combo, boss_cleared, score
      FROM game_run WHERE user_id=? AND game_id=? AND status='finished' AND finished_at<?
    ) SELECT DATE_SUB(local_day, INTERVAL WEEKDAY(local_day) DAY) AS monday,
      COUNT(*) AS runs, COUNT(DISTINCT local_day) AS active_days, MAX(max_combo) AS combo,
      SUM(boss_cleared) AS bosses, MAX(score) AS best
      FROM settled GROUP BY monday ORDER BY monday DESC LIMIT ?`,
      [userId, GAME_ID, sqlDate(beforeUtc), CARTRIDGE_PAGE_SIZE + 1], db);
    return cartridgePage(rows.map(row => ({
      monday: row.monday, runs: Number(row.runs), activeDays: Number(row.active_days),
      maxCombo: Number(row.combo), bossCleared: Math.min(Number.MAX_SAFE_INTEGER, Number(row.bosses)), bestScore: Number(row.best),
    })));
  }
  async resultChallenge(userId: string, runId: string, window: WeeklyResult) {
    // The choice and triggering run are primary-key lookups. Without both,
    // no week is aggregated. A replay from a previous week cannot qualify.
    const row = (await this.rows(`SELECT /*+ MAX_EXECUTION_TIME(200) */ c.kind,c.goal,
        MAX(r.score) AS best, MAX(r.max_combo) AS combo, SUM(r.boss_cleared) AS bosses
      FROM game_weekly_challenge c
      JOIN game_run settled ON settled.id=? AND settled.user_id=c.user_id AND settled.game_id=? AND settled.status='finished'
        AND settled.finished_at>=c.week_start AND settled.finished_at<?
      JOIN game_run r ON r.user_id=c.user_id AND r.game_id=settled.game_id AND r.status='finished'
        AND r.finished_at>=c.week_start AND r.finished_at<?
      WHERE c.user_id=? AND c.week_start=? AND UTC_TIMESTAMP(3)>=c.week_start AND UTC_TIMESTAMP(3)<?
      GROUP BY c.kind,c.goal`, [runId, GAME_ID, sqlDate(window.end), sqlDate(window.end),
        userId, sqlDate(window.start), sqlDate(window.end)]))[0];
    return row ? challengeStatus({ kind: row.kind, goal: Number(row.goal), weekStartsAt: window.start }, {
      bestScore: Number(row.best), maxCombo: Number(row.combo), bossCleared: Math.min(Number.MAX_SAFE_INTEGER, Number(row.bosses)),
    }) : null;
  }
  async growth(userId: string, db: Pool | PoolConnection = this.pool, now = Date.now()): Promise<Growth> {
    const { start, end } = weekWindow(now);
    // Both periods share a statement snapshot, including when a result is voided.
    // finished_at is UTC. A fixed offset works without MySQL timezone tables.
    // During the user lock, keep the lifetime scan on the covering index.
    // MySQL may otherwise prefer ix_runs_user and fetch every full row.
    const aggregate = `COUNT(*) AS runs,
      SUM(cleared) AS cleared, SUM(boss_cleared) AS bosses, SUM(perfects) AS perfects,
      MAX(max_combo) AS combo, MAX(score) AS best`;
    const rows = await this.rows(`WITH settled AS (
      SELECT /*+ INDEX(game_run ix_runs_growth) */ finished_at,cleared,boss_cleared,perfects,max_combo,score FROM game_run
      WHERE user_id=? AND game_id=? AND status='finished' AND finished_at IS NOT NULL
    ) SELECT 'all' AS period, ${aggregate}, COUNT(DISTINCT DATE(finished_at + INTERVAL 8 HOUR)) AS active_days, 0 AS day_mask
      FROM settled
      UNION ALL SELECT 'week' AS period, ${aggregate}, 0 AS active_days,
        BIT_OR(1 << WEEKDAY(finished_at + INTERVAL 8 HOUR)) AS day_mask
      FROM settled WHERE finished_at>=? AND finished_at<?`,
      [userId, GAME_ID, sqlDate(start), sqlDate(end)], db);
    const total = (value: unknown) => Math.min(Number.MAX_SAFE_INTEGER, Number(value ?? 0));
    const bucket = (row: Row, activeDays: number): GrowthStats => ({
      runs: total(row.runs), activeDays, cleared: total(row.cleared),
      bossCleared: total(row.bosses), perfects: total(row.perfects), maxCombo: total(row.combo), bestScore: total(row.best),
    });
    const all = rows.find(r => r.period === 'all')!, week = rows.find(r => r.period === 'week')!;
    // The weekly badge and stamps count the same dates, including zero-score runs.
    const checkIn = weeklyCheckIn(now, start, Number(week.day_mask));
    return { all: bucket(all, total(all.active_days)), week: bucket(week, checkIn.days.filter(Boolean).length),
      weekStartsAt: start, checkIn };
  }
  async personalRuns(userId: string, limit: number, period: Period): Promise<PersonalRun[]> {
    const params: (string | number)[] = [userId, GAME_ID];
    let timeFilter = '';
    if (period === 'week') {
      const { start, end } = weekWindow();
      timeFilter = ' AND finished_at>=? AND finished_at<?';
      params.push(sqlDate(start), sqlDate(end));
    }
    const rows = await this.rows(`SELECT RANK() OVER (ORDER BY score DESC) AS \`rank\`,
      id, score, attempted, cleared, boss_cleared, max_combo, perfects, duration_ms, finished_at
      FROM game_run WHERE user_id=? AND game_id=? AND status='finished' AND finished_at IS NOT NULL${timeFilter}
      ORDER BY score DESC, finished_at DESC, id ASC LIMIT ?`, [...params, limit]);
    return rows.map(row => ({ rank: Number(row.rank), runId: row.id, finishedAt: iso(row.finished_at), ...metricRow(row) }));
  }
  async bestScore(userId: string) {
    const row = (await this.rows('SELECT score FROM game_best WHERE game_id=? AND user_id=?', [GAME_ID, userId]))[0];
    return row ? Number(row.score) : 0;
  }
  private async leaderboardRows(ranked: string, params: (string | null)[], value: 'score' | 'count', limit: number, userId: string | null, withTarget = false) {
    // Only the viewer needs a target. Search the same eligible snapshot before
    // truncation, skipping all peers tied with the viewer.
    const target = withTarget && value === 'score'
      ? ', CASE WHEN r.user_id=? THEN (SELECT MIN(h.score) FROM ranked h WHERE h.score>r.score) END AS next_higher_score'
      : '';
    // Join cosmetics after ranking. Only the equipped catalogue label and matching outfit code are public.
    const titleColumn = value === 'score' ? ',w.title_id' : '';
    const titleJoin = value === 'score' ? 'LEFT JOIN game_workshop w ON w.user_id=r.user_id' : '';
    const args = target ? [...params, userId, limit, userId] : [...params, limit, userId];
    const rows = await this.rows(`${ranked}, positioned AS (
      SELECT r.*,ROW_NUMBER() OVER (ORDER BY r.${value} DESC,r.user_id ASC) AS board_position FROM ranked r
    ) SELECT r.*,u.nickname,u.avatar_hash${titleColumn}${target} FROM positioned r JOIN game_user u ON u.id=r.user_id ${titleJoin}
      WHERE r.board_position<=? OR r.user_id=? ORDER BY r.board_position`, args);
    const own = rows.find(row => String(row.user_id) === userId);
    const view = Number(own?.is_admin) === 1 ? { privateView: true as const } : {};
    return { items: rows.filter(row => Number(row.board_position) <= limit), own, view };
  }
  async leaderboard(userId: string | null, limit: number, period: Period = 'all', includeSelfForAppId?: string) {
    const window = weekWindow();
    const { ranked, params } = scoreRanking(period, window, userId, includeSelfForAppId);
    const { items, own, view } = await this.leaderboardRows(ranked, params, 'score', limit, userId, Boolean(includeSelfForAppId));
    const me = own ? { ...rankRow(own), ...(period === 'week' ? { beatenUsers: Number(own.beaten_users) } : {}) } : null;
    const target = own?.next_higher_score != null ? { nextHigherScore: Number(own.next_higher_score) } : {};
    return { items: items.map(rankRow), me, ...target, ...view, ...(period === 'week' ? { window } : {}) };
  }
  private async rankedMe(userId: string, period: Period, window: { start: string; end: string }, db: Pool | PoolConnection = this.pool): Promise<Rank | null> {
    const { ranked, params } = scoreRanking(period, window);
    const own = (await this.rows(ranked + 'SELECT r.*,u.nickname,u.avatar_hash FROM ranked r JOIN game_user u ON u.id=r.user_id WHERE r.user_id=?', [...params, userId], db))[0];
    return own ? { ...rankRow(own), ...(period === 'week' ? { beatenUsers: Number(own.beaten_users) } : {}) } : null;
  }
  async socialLeaderboard(userId: string | null, limit: number, metric: SocialMetric, period: Period = 'all', includeSelfForAppId?: string) {
    const window = weekWindow();
    const dates = period === 'week' ? [sqlDate(window.start), sqlDate(window.end)] : [];
    const params = [...dates, userId, includeSelfForAppId ?? null];
    const owner = metric === 'likes' ? 'owner_id' : 'inviter_id';
    const table = metric === 'likes' ? 'game_share_like' : 'game_referral';
    const timestamp = metric === 'likes' ? 'created_at' : 'qualified_at';
    const source = `SELECT ${owner} AS user_id,COUNT(*) AS count FROM ${table} WHERE ${timestamp} IS NOT NULL` +
      (period === 'week' ? ` AND ${timestamp}>=? AND ${timestamp}<?` : '') + ` GROUP BY ${owner}`;
    const ranked = 'WITH counts AS (' + source + '), eligible AS (' +
      'SELECT c.*,a.user_id IS NOT NULL AS is_admin FROM counts c JOIN game_user u ON u.id=c.user_id ' + rankEligibility +
      '), ranked AS (SELECT RANK() OVER (ORDER BY count DESC) AS `rank`,user_id,count,is_admin FROM eligible) ';
    const { items, own, view } = await this.leaderboardRows(ranked, params, 'count', limit, userId);
    return { items: items.map(socialRankRow), me: own ? socialRankRow(own) : null, ...view };
  }
  async overview() {
    const r = (await this.rows(`SELECT
      (SELECT COUNT(*) FROM game_user) AS users,
      (SELECT COUNT(*) FROM game_user WHERE phone IS NOT NULL) AS verifiedUsers,
      (SELECT COUNT(*) FROM (
        SELECT user_id FROM game_rokid_binding
        UNION
        SELECT user_id FROM game_device_binding
        UNION
        SELECT s.user_id FROM game_session s JOIN game_user u ON u.id=s.user_id
        WHERE s.kind='device' AND s.rokid_binding_id IS NULL AND s.device_binding_id IS NULL AND s.revoked_at IS NULL
          AND s.expires_at>UTC_TIMESTAMP(3) AND u.phone IS NOT NULL AND u.phone_verified_at IS NOT NULL
      ) AS bound_owners) AS boundDevices,
      (SELECT COUNT(*) FROM game_run WHERE status IN ('finished','void')) AS submittedRuns`))[0];
    return { users: Number(r.users), verifiedUsers: Number(r.verifiedUsers), boundDevices: Number(r.boundDevices), submittedRuns: Number(r.submittedRuns) };
  }
  async users(limit: number) {
    const users = (await this.rows('SELECT u.*,(SELECT COUNT(*) FROM game_referral r WHERE r.inviter_id=u.id AND r.qualified_at IS NOT NULL) AS invited_count FROM game_user u ORDER BY u.id DESC LIMIT ' + limit))
      .map(r => ({ ...userRow(r), invitedCount: Number(r.invited_count), minigameRecords: [] as MinigameRecord[] }));
    if (!users.length) return users;
    const records = await this.rows(`SELECT user_id,minigame_id,best_score,unlocked_at FROM game_minigame_record
      WHERE game_id=? AND user_id IN (${users.map(() => '?').join(',')})`, [GAME_ID, ...users.map(user => user.id)]);
    const byUser = new Map(users.map(user => [user.id, user]));
    for (const row of records) {
      if (!minigameCatalog.some(item => item.id === row.minigame_id)) continue;
      byUser.get(String(row.user_id))?.minigameRecords.push(minigameRecord(row.minigame_id, Number(row.best_score), iso(row.unlocked_at)));
    }
    return users;
  }
  async runs(limit: number) { return (await this.rows("SELECT r.*,u.nickname,u.avatar_hash FROM game_run r JOIN game_user u ON u.id=r.user_id WHERE r.status IN ('finished','void') ORDER BY r.created_at DESC,r.id LIMIT " + limit)).map(runRow); }
  async voidRun(id: string, reason: string, actor: string) {
    await this.transaction(async db => {
      const owner = (await this.rows('SELECT user_id FROM game_run WHERE id=?', [id], db))[0];
      if (!owner) throw new ApiError(404, 'RUN_NOT_FOUND', '成绩不存在');
      await this.rows('SELECT id FROM game_user WHERE id=? FOR UPDATE', [owner.user_id], db);
      const r = (await this.rows('SELECT * FROM game_run WHERE id=? FOR UPDATE', [id], db))[0];
      if (r.status === 'void') return;
      if (r.status !== 'finished') throw new ApiError(409, 'RUN_NOT_FINISHED', '挑战尚未结算');
      await db.execute("UPDATE game_run SET status='void' WHERE id=?", [id]);
      const best = (await this.rows("SELECT MAX(score) AS score FROM game_run WHERE user_id=? AND game_id=? AND status='finished'", [r.user_id, r.game_id], db))[0];
      if (best.score == null) await db.execute('DELETE FROM game_best WHERE game_id=? AND user_id=?', [r.game_id, r.user_id]);
      else await db.execute('INSERT INTO game_best(game_id,user_id,score) VALUES (?,?,?) ON DUPLICATE KEY UPDATE score=?', [r.game_id, r.user_id, best.score, best.score]);
      await db.execute("INSERT INTO game_admin_audit(actor_session,action,target_id,reason) VALUES (?,'void-run',?,?)", [actor, id, reason]);
    });
  }
  async revokeDevices(userId: string) { await this.pool.execute("UPDATE game_session SET revoked_at=UTC_TIMESTAMP(3) WHERE user_id=? AND kind='device' AND revoked_at IS NULL", [userId]); }
}
