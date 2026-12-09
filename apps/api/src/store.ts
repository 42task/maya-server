import mysql, { type Pool, type RowDataPacket, type PoolConnection } from 'mysql2/promise';
import { randomBytes } from 'node:crypto';
import { ApiError, GAME_ID, avatarPath, sameMetrics, weekWindow, type CampaignLeaderboard, type CampaignRank, type Metrics, type Period, type PersonalRun, type Rank, type Run, type Session, type SessionToken, type ShareCard, type SocialMetric, type SocialRank, type Store, type User, type WeeklyResult } from './domain.ts';
import { campaignConflict, campaignMutationHash, campaignUpdate, emptyCampaign, type CampaignProgress, type CampaignState, type CampaignUpdate } from './campaign.ts';

type Row = RowDataPacket & Record<string, any>;
const iso = (value: string) => new Date(value.replace(' ', 'T') + (value.endsWith('Z') ? '' : 'Z')).toISOString();
const sqlDate = (value: string) => value.slice(0, 23).replace('T', ' ');
export const userRow = (r: Row): User => ({ id: String(r.id), nickname: r.nickname, phone: r.phone, createdAt: iso(r.created_at), avatarUrl: avatarPath(r.avatar_hash, String(r.id)) });
const metricRow = (r: Row): Metrics => ({ score: Number(r.score), attempted: Number(r.attempted), cleared: Number(r.cleared), bossCleared: Number(r.boss_cleared ?? 0), maxCombo: Number(r.max_combo), perfects: Number(r.perfects), durationMs: Number(r.duration_ms) });
const runRow = (r: Row): Run => ({ id: r.id, userId: String(r.user_id), sessionHash: r.session_hash, gameId: r.game_id, status: r.status,
  ...metricRow(r), createdAt: iso(r.created_at), ...(r.finished_at ? { finishedAt: iso(r.finished_at) } : {}), nickname: r.nickname, avatarUrl: avatarPath(r.avatar_hash, String(r.user_id)) });
const rankRow = (r: Row): Rank => ({ rank: Number(r.rank), userId: String(r.user_id), nickname: r.nickname, score: Number(r.score), avatarUrl: avatarPath(r.avatar_hash, String(r.user_id)) });
const socialRankRow = (r: Row): SocialRank => ({ rank: Number(r.rank), userId: String(r.user_id), nickname: r.nickname, count: Number(r.count), avatarUrl: avatarPath(r.avatar_hash, String(r.user_id)) });
const rokidConflict = () => new ApiError(409, 'ROKID_ALREADY_BOUND', '这个微信或乐奇账号已绑定，请先解除原绑定');
const rokidNotBound = () => new ApiError(404, 'ROKID_NOT_BOUND', '当前账号尚未建立乐奇绑定');
const deviceConflict = () => new ApiError(409, 'DEVICE_ALREADY_BOUND', '眼镜已有绑定，请先在原微信账号解除绑定');
const deviceNotBound = () => new ApiError(404, 'DEVICE_NOT_BOUND', '当前账号尚未建立眼镜绑定');
const campaignRow = (row: Row): CampaignProgress => ({ revision: Number(row.revision),
  state: (typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : row.snapshot) as CampaignState,
  mutationId: row.last_mutation_id, updatedAt: iso(row.updated_at) });
const campaignRankRow = (row: Row): CampaignRank => ({ rank: Number(row.rank), userId: String(row.user_id), nickname: row.nickname,
  avatarUrl: avatarPath(row.avatar_hash, String(row.user_id)), loop: Number(row.loop_number), chapter: Number(row.chapter_number), offset: Number(row.offset_count) });

function scoreRanking(period: Period, window: { start: string; end: string }) {
  const params: any[] = period === 'week' ? [GAME_ID, sqlDate(window.start), sqlDate(window.end)] : [GAME_ID];
  const source = period === 'week'
    ? "SELECT user_id,MAX(score) AS score FROM game_run WHERE game_id=? AND status='finished' AND finished_at>=? AND finished_at<? GROUP BY user_id"
    : 'SELECT user_id,score FROM game_best WHERE game_id=?';
  // Filter staff before ranking/counting. Revoked authority rows intentionally
  // remain ineligible, matching the public leaderboard's existing contract.
  const beaten = period === 'week' ? ',RANK() OVER (ORDER BY score ASC)-1 AS beaten_users' : '';
  const ranked = 'WITH scores AS (' + source + '), eligible AS (' +
    'SELECT s.* FROM scores s JOIN game_user u ON u.id=s.user_id ' +
    'WHERE NOT EXISTS (SELECT 1 FROM game_admin_authority a WHERE a.user_id=s.user_id AND a.appid=u.appid)' +
    '), ranked AS (SELECT RANK() OVER (ORDER BY score DESC) AS `rank`,user_id,score' + beaten + ' FROM eligible) ';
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
    const r = (await this.rows('SELECT * FROM game_session WHERE token_hash=? AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(3)', [tokenHash]))[0];
    return r ? { hash: r.token_hash, kind: r.kind, userId: r.user_id == null ? null : String(r.user_id), agentDeviceId: r.agent_device_id,
      expiresAt: iso(r.expires_at), ...(r.rokid_binding_id ? { rokidBindingId: r.rokid_binding_id } : {}),
      ...(r.device_binding_id ? { deviceBindingId: r.device_binding_id } : {}) } : null;
  }
  async revoke(tokenHash: string) { await this.pool.execute('UPDATE game_session SET revoked_at=UTC_TIMESTAMP(3) WHERE token_hash=?', [tokenHash]); }
  async hasRokidBinding(userId: string) {
    return (await this.rows('SELECT 1 FROM game_rokid_binding WHERE user_id=?', [userId])).length > 0;
  }
  async hasDeviceBinding(userId: string) {
    return (await this.rows('SELECT 1 FROM game_device_binding WHERE user_id=?', [userId])).length > 0;
  }
  private async verifiedRokidOwner(userId: string, db: PoolConnection) {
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
    if (!/^[a-f0-9]{64}$/.test(deviceHash)) throw new ApiError(422, 'INVALID_INPUT', '眼镜设备标识格式无效');
    return this.transaction(async db => {
      // The owner lock also serializes Rokid claim/recovery/unbind. Replacing a
      // binding therefore cannot leave a second active credential for this user.
      const owner = await this.verifiedRokidOwner(userId, db);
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
      return owner;
    });
  }
  async unbindDevice(userId: string, actor: Session) {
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
  async saveCampaign(userId: string, actor: Session, value: CampaignUpdate): Promise<CampaignProgress> {
    const update = campaignUpdate(value), digest = campaignMutationHash(update);
    return this.transaction(async db => {
      await this.campaignActor(userId, actor, db);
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
  async campaignLeaderboard(appId: string, userId: string | null, limit: number): Promise<CampaignLeaderboard> {
    // Read consent and ranks in one statement so a concurrent participation
    // change cannot produce a mismatched viewer flag and personal row.
    const rows = await this.rows(`WITH eligible AS (
      SELECT u.id AS user_id,u.nickname,u.avatar_hash,
        CAST(JSON_UNQUOTE(JSON_EXTRACT(p.snapshot,'$.loop')) AS UNSIGNED) AS loop_number,
        CAST(JSON_UNQUOTE(JSON_EXTRACT(p.snapshot,'$.chapter')) AS UNSIGNED) AS chapter_number,
        CAST(JSON_UNQUOTE(JSON_EXTRACT(p.snapshot,'$.offset')) AS UNSIGNED) AS offset_count
      FROM game_campaign_leaderboard_participation c
      JOIN game_campaign_progress p ON p.user_id=c.user_id AND p.game_id=c.game_id
      JOIN game_user u ON u.id=c.user_id
      WHERE c.game_id=? AND u.appid=? AND u.phone IS NOT NULL AND u.phone_verified_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM game_admin_authority a WHERE a.appid=u.appid AND a.user_id=u.id)
    ), ranked AS (
      SELECT eligible.*,
        RANK() OVER (ORDER BY loop_number DESC,chapter_number DESC,offset_count DESC) AS \`rank\`,
        ROW_NUMBER() OVER (ORDER BY loop_number DESC,chapter_number DESC,offset_count DESC,user_id ASC) AS display_order
      FROM eligible
    ), viewer AS (
      SELECT u.id,c.user_id IS NOT NULL AS participating FROM game_user u
      LEFT JOIN game_campaign_leaderboard_participation c ON c.user_id=u.id AND c.game_id=?
      WHERE u.appid=? AND u.id=?
    )
    SELECT r.*,v.id AS viewer_id,COALESCE(v.participating,0) AS participating
    FROM (SELECT 1) anchor LEFT JOIN viewer v ON TRUE
    LEFT JOIN ranked r ON r.display_order<=? OR r.user_id=v.id
    ORDER BY r.display_order`, [GAME_ID, appId, GAME_ID, appId, userId, limit]);
    if (userId !== null && rows[0].viewer_id === null) throw new ApiError(401, 'LOGIN_REQUIRED', '请重新登录');
    const items = rows.filter(row => row.user_id !== null && Number(row.display_order) <= limit).map(campaignRankRow);
    const own = userId === null ? undefined : rows.find(row => row.user_id !== null && String(row.user_id) === userId);
    return { items, me: own ? campaignRankRow(own) : null, participating: Boolean(Number(rows[0].participating)) };
  }
  async setCampaignLeaderboardParticipation(appId: string, userId: string, actor: Session, joined: boolean) {
    return this.transaction(async db => {
      const [owner] = await this.rows('SELECT phone,phone_verified_at FROM game_user WHERE id=? AND appid=? FOR UPDATE', [userId, appId], db);
      if (!owner || actor.kind !== 'mini' || actor.userId !== userId) throw new ApiError(401, 'LOGIN_REQUIRED', '请重新登录');
      const [session] = await this.rows(`SELECT 1 FROM game_session WHERE token_hash=? AND user_id=? AND kind='mini'
        AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(3) FOR UPDATE`, [actor.hash, userId], db);
      if (!session) throw new ApiError(401, 'LOGIN_REQUIRED', '请重新登录');
      if (!joined) {
        await db.execute('DELETE FROM game_campaign_leaderboard_participation WHERE user_id=? AND game_id=?', [userId, GAME_ID]);
        return { joined };
      }
      if (!owner.phone || !owner.phone_verified_at) throw new ApiError(403, 'PHONE_REQUIRED', '请先授权微信手机号');
      const [staff] = await this.rows('SELECT 1 FROM game_admin_authority WHERE appid=? AND user_id=?', [appId, userId], db);
      if (staff) throw new ApiError(403, 'CAMPAIGN_LEADERBOARD_STAFF', '管理员账号不参与战役排行榜');
      await db.execute(`INSERT INTO game_campaign_leaderboard_participation (user_id,game_id) VALUES (?,?)
        ON DUPLICATE KEY UPDATE user_id=user_id`, [userId, GAME_ID]);
      return { joined };
    });
  }
  async createRun(userId: string, sessionHash: string) {
    const id = randomBytes(16).toString('hex');
    await this.pool.execute('INSERT INTO game_run(id,user_id,session_hash,game_id) VALUES (?,?,?,?)', [id, userId, sessionHash, GAME_ID]); return id;
  }
  async finishRun(id: string, userId: string, sessionHash: string, value: Metrics) {
    return this.transaction(async db => {
      // The per-user lock serializes submissions and administrative recalculation.
      await this.rows('SELECT id FROM game_user WHERE id=? FOR UPDATE', [userId], db);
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
  async leaderboard(userId: string | null, limit: number, period: Period = 'all') {
    const window = weekWindow();
    const { ranked, params } = scoreRanking(period, window);
    const rows = await this.rows(ranked + 'SELECT r.*,u.nickname,u.avatar_hash FROM ranked r JOIN game_user u ON u.id=r.user_id ORDER BY r.score DESC,r.user_id ASC LIMIT ' + limit, params);
    const me = userId ? await this.rankedMe(userId, period, window) : null;
    return { items: rows.map(rankRow), me, ...(period === 'week' ? { window } : {}) };
  }
  private async rankedMe(userId: string, period: Period, window: { start: string; end: string }, db: Pool | PoolConnection = this.pool): Promise<Rank | null> {
    const { ranked, params } = scoreRanking(period, window);
    const own = (await this.rows(ranked + 'SELECT r.*,u.nickname,u.avatar_hash FROM ranked r JOIN game_user u ON u.id=r.user_id WHERE r.user_id=?', [...params, userId], db))[0];
    return own ? { ...rankRow(own), ...(period === 'week' ? { beatenUsers: Number(own.beaten_users) } : {}) } : null;
  }
  async socialLeaderboard(userId: string | null, limit: number, metric: SocialMetric, period: Period = 'all') {
    const window = weekWindow();
    const params: any[] = period === 'week' ? [sqlDate(window.start), sqlDate(window.end)] : [];
    const owner = metric === 'likes' ? 'owner_id' : 'inviter_id';
    const table = metric === 'likes' ? 'game_share_like' : 'game_referral';
    const timestamp = metric === 'likes' ? 'created_at' : 'qualified_at';
    const source = `SELECT ${owner} AS user_id,COUNT(*) AS count FROM ${table} WHERE ${timestamp} IS NOT NULL` +
      (period === 'week' ? ` AND ${timestamp}>=? AND ${timestamp}<?` : '') + ` GROUP BY ${owner}`;
    // The same permanent staff exclusion applies to all public competition.
    // Zero-count users have no entry; ties share a competition rank.
    const ranked = 'WITH counts AS (' + source + '), eligible AS (' +
      'SELECT c.* FROM counts c JOIN game_user u ON u.id=c.user_id ' +
      'WHERE NOT EXISTS (SELECT 1 FROM game_admin_authority a WHERE a.user_id=c.user_id AND a.appid=u.appid)' +
      '), ranked AS (SELECT RANK() OVER (ORDER BY count DESC) AS `rank`,user_id,count FROM eligible) ';
    const rows = await this.rows(ranked + 'SELECT r.*,u.nickname,u.avatar_hash FROM ranked r JOIN game_user u ON u.id=r.user_id ORDER BY r.count DESC,r.user_id ASC LIMIT ' + limit, params);
    const own = userId ? (await this.rows(ranked + 'SELECT r.*,u.nickname,u.avatar_hash FROM ranked r JOIN game_user u ON u.id=r.user_id WHERE r.user_id=?', [...params, userId]))[0] : null;
    return { items: rows.map(socialRankRow), me: own ? socialRankRow(own) : null };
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
  async users(limit: number) { return (await this.rows('SELECT u.*,(SELECT COUNT(*) FROM game_referral r WHERE r.inviter_id=u.id AND r.qualified_at IS NOT NULL) AS invited_count FROM game_user u ORDER BY u.id DESC LIMIT ' + limit)).map(r => ({ ...userRow(r), invitedCount: Number(r.invited_count) })); }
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
