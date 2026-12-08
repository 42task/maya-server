import mysql, { type Pool, type RowDataPacket, type PoolConnection } from 'mysql2/promise';
import { randomBytes } from 'node:crypto';
import { ApiError, GAME_ID, sameMetrics, weekWindow, type Metrics, type Period, type Rank, type Run, type Session, type Store, type User } from './domain.ts';

type Row = RowDataPacket & Record<string, any>;
const iso = (value: string) => new Date(value.replace(' ', 'T') + (value.endsWith('Z') ? '' : 'Z')).toISOString();
const userRow = (r: Row): User => ({ id: String(r.id), nickname: r.nickname, phone: r.phone, createdAt: iso(r.created_at) });
const runRow = (r: Row): Run => ({ id: r.id, userId: String(r.user_id), sessionHash: r.session_hash, gameId: r.game_id, status: r.status,
  score: Number(r.score), attempted: Number(r.attempted), cleared: Number(r.cleared), maxCombo: Number(r.max_combo), perfects: Number(r.perfects), durationMs: Number(r.duration_ms), createdAt: iso(r.created_at), ...(r.finished_at ? { finishedAt: iso(r.finished_at) } : {}), nickname: r.nickname });
const rankRow = (r: Row): Rank => ({ rank: Number(r.rank), userId: String(r.user_id), nickname: r.nickname, score: Number(r.score) });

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
  async user(id: string) { const rows = await this.rows('SELECT * FROM game_user WHERE id=?', [id]); return rows[0] ? userRow(rows[0]) : null; }
  async updatePhone(id: string, phone: string) { await this.pool.execute('UPDATE game_user SET phone=?,phone_verified_at=UTC_TIMESTAMP(3) WHERE id=?', [phone, id]); return (await this.user(id))!; }
  async updateNickname(id: string, nickname: string) { await this.pool.execute('UPDATE game_user SET nickname=? WHERE id=?', [nickname, id]); return (await this.user(id))!; }
  async createSession(s: Session) { await this.pool.execute('INSERT INTO game_session(token_hash,kind,user_id,agent_device_id,expires_at) VALUES (?,?,?,?,?)', [s.hash, s.kind, s.userId, s.agentDeviceId, s.expiresAt.slice(0, 23).replace('T', ' ')]); }
  async session(tokenHash: string): Promise<Session | null> {
    const r = (await this.rows('SELECT * FROM game_session WHERE token_hash=? AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(3)', [tokenHash]))[0];
    return r ? { hash: r.token_hash, kind: r.kind, userId: r.user_id == null ? null : String(r.user_id), agentDeviceId: r.agent_device_id, expiresAt: iso(r.expires_at) } : null;
  }
  async revoke(tokenHash: string) { await this.pool.execute('UPDATE game_session SET revoked_at=UTC_TIMESTAMP(3) WHERE token_hash=?', [tokenHash]); }
  async createRun(userId: string, sessionHash: string) {
    const id = randomBytes(16).toString('hex');
    await this.pool.execute('INSERT INTO game_run(id,user_id,session_hash,game_id) VALUES (?,?,?,?)', [id, userId, sessionHash, GAME_ID]); return id;
  }
  async finishRun(id: string, userId: string, sessionHash: string, value: Metrics) {
    await this.transaction(async db => {
      // The per-user lock serializes submissions and administrative recalculation.
      await this.rows('SELECT id FROM game_user WHERE id=? FOR UPDATE', [userId], db);
      const row = (await this.rows('SELECT * FROM game_run WHERE id=? AND user_id=? AND session_hash=? FOR UPDATE', [id, userId, sessionHash], db))[0];
      if (!row) throw new ApiError(404, 'RUN_NOT_FOUND', '本次挑战不存在');
      const run = runRow(row);
      if (run.status === 'void') throw new ApiError(409, 'RUN_VOID', '本次成绩已作废');
      if (run.status === 'finished') { if (!sameMetrics(run, value)) throw new ApiError(409, 'RESULT_CONFLICT', '本次挑战已经结算'); return; }
      if (value.durationMs > Date.now() - Date.parse(run.createdAt) + 30_000) throw new ApiError(422, 'INVALID_DURATION', '挑战时长无效');
      await db.execute("UPDATE game_run SET status='finished',score=?,attempted=?,cleared=?,max_combo=?,perfects=?,duration_ms=?,finished_at=UTC_TIMESTAMP(3) WHERE id=?", [value.score, value.attempted, value.cleared, value.maxCombo, value.perfects, value.durationMs, id]);
      await db.execute('INSERT INTO game_best(game_id,user_id,score) VALUES (?,?,?) ON DUPLICATE KEY UPDATE score=GREATEST(score,?)', [GAME_ID, userId, value.score, value.score]);
      // An invitation counts once, on the first authenticated device result
      // after verified phone authorization. Voiding later scores does not undo
      // this historical first-entry event.
      await db.execute("UPDATE game_referral r JOIN game_user u ON u.id=r.invitee_id JOIN game_session s ON s.user_id=u.id AND s.token_hash=? AND s.kind='device' SET r.qualified_at=UTC_TIMESTAMP(3) WHERE r.invitee_id=? AND u.phone IS NOT NULL AND r.qualified_at IS NULL", [sessionHash, userId]);
    });
  }
  async leaderboard(userId: string | null, limit: number, period: Period = 'all') {
    const window = weekWindow();
    const params: any[] = period === 'week' ? [GAME_ID, window.start.slice(0, 23).replace('T', ' '), window.end.slice(0, 23).replace('T', ' ')] : [GAME_ID];
    const source = period === 'week'
      ? "SELECT user_id,MAX(score) AS score FROM game_run WHERE game_id=? AND status='finished' AND finished_at>=? AND finished_at<? GROUP BY user_id"
      : 'SELECT user_id,score FROM game_best WHERE game_id=?';
    const ranked = 'WITH scores AS (' + source + '), ranked AS (SELECT RANK() OVER (ORDER BY score DESC) AS `rank`,user_id,score FROM scores) ';
    const rows = await this.rows(ranked + 'SELECT r.*,u.nickname FROM ranked r JOIN game_user u ON u.id=r.user_id ORDER BY r.score DESC,r.user_id ASC LIMIT ' + limit, params);
    const own = userId ? (await this.rows(ranked + 'SELECT r.*,u.nickname FROM ranked r JOIN game_user u ON u.id=r.user_id WHERE r.user_id=?', [...params, userId]))[0] : null;
    return { items: rows.map(rankRow), me: own ? rankRow(own) : null };
  }
  async overview() {
    const r = (await this.rows("SELECT (SELECT COUNT(*) FROM game_user) AS users,(SELECT COUNT(*) FROM game_user WHERE phone IS NOT NULL) AS verifiedUsers,(SELECT COUNT(*) FROM game_session WHERE kind='device' AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(3)) AS boundDevices,(SELECT COUNT(*) FROM game_run WHERE status IN ('finished','void')) AS submittedRuns"))[0];
    return { users: Number(r.users), verifiedUsers: Number(r.verifiedUsers), boundDevices: Number(r.boundDevices), submittedRuns: Number(r.submittedRuns) };
  }
  async users(limit: number) { return (await this.rows('SELECT u.*,(SELECT COUNT(*) FROM game_referral r WHERE r.inviter_id=u.id AND r.qualified_at IS NOT NULL) AS invited_count FROM game_user u ORDER BY u.id DESC LIMIT ' + limit)).map(r => ({ ...userRow(r), invitedCount: Number(r.invited_count) })); }
  async runs(limit: number) { return (await this.rows("SELECT r.*,u.nickname FROM game_run r JOIN game_user u ON u.id=r.user_id WHERE r.status IN ('finished','void') ORDER BY r.created_at DESC,r.id LIMIT " + limit)).map(runRow); }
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
