import { timingSafeEqual } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { ApiError, normalizePhone } from './domain.ts';

export type AdminLoginStatus = 'pending' | 'scanned' | 'confirmed' | 'cancelled' | 'consumed' | 'expired';
export interface AdminAuthority { appId: string; userId: string; active: boolean; createdAt: string }
export interface AdminChallenge {
  id: string; appId: string; origin: string; confirmationCode: string;
  status: AdminLoginStatus; userId: string | null; expiresAt: string;
}
export interface CachedAdminQr { bytes: Buffer; contentType: 'image/png' | 'image/jpeg' }
export interface CreateAdminChallenge {
  id: string; browserHash: string; appId: string; origin: string; confirmationCode: string;
}
export interface ConsumeAdminChallenge {
  id: string; browserHash: string; appId: string; origin: string; sessionHash: string; expiresAt: string; previousSessionHash?: string;
}
type Row = RowDataPacket & Record<string, any>;
const sqlDate = (iso: string) => iso.slice(0, 23).replace('T', ' ');
const iso = (value: string | Date) => value instanceof Date ? value.toISOString() : new Date(value.replace(' ', 'T') + (value.endsWith('Z') ? '' : 'Z')).toISOString();
const input = () => new ApiError(422, 'ADMIN_INVALID_INPUT', '管理登录参数无效');
const required = () => new ApiError(403, 'ADMIN_REQUIRED', '当前微信账号无权登录管理后台');
const conflict = () => new ApiError(409, 'ADMIN_CHALLENGE_CONFLICT', '当前登录二维码无法继续，请刷新后重试');
const expired = () => new ApiError(410, 'ADMIN_CHALLENGE_EXPIRED', '登录二维码已过期，请刷新后重试');

function app(value: string) { if (typeof value !== 'string' || !/^wx[0-9a-f]{16}$/i.test(value)) throw input(); }
function user(value: string) { if (typeof value !== 'string' || !/^[1-9][0-9]{0,19}$/.test(value)) throw input(); }
function id(value: string) { if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) throw input(); }
function digest(value: string) { if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw input(); }
function origin(value: string) {
  try {
    const parsed = new URL(value);
    if (parsed.origin !== value || value.length > 255 || parsed.username || parsed.password ||
      (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)))) throw input();
  } catch { throw input(); }
}
const authorityDto = (row: Row): AdminAuthority => ({ appId: row.appid, userId: String(row.user_id), active: !!Number(row.active), createdAt: iso(row.created_at) });
const challengeDto = (row: Row): AdminChallenge => ({
  id: row.id, appId: row.appid, origin: row.origin, confirmationCode: row.confirmation_code,
  status: row.status, userId: row.user_id == null ? null : String(row.user_id), expiresAt: iso(row.expires_at),
});

/** Durable authorization and browser-bound login; no raw credential enters this adapter. */
export class AdminLoginStore {
  private readonly pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }

  private async rows(db: Pool | PoolConnection, sql: string, values: any[] = []): Promise<Row[]> {
    const [rows] = await db.execute<Row[]>(sql, values);
    return rows;
  }
  private async transaction<T>(operation: (db: PoolConnection) => Promise<T>, isolation: 'READ COMMITTED' | 'REPEATABLE READ' = 'READ COMMITTED'): Promise<T> {
    const db = await this.pool.getConnection();
    let reusable = true;
    try {
      await db.query('SET TRANSACTION ISOLATION LEVEL ' + isolation);
      await db.beginTransaction();
      const result = await operation(db);
      await db.commit();
      return result;
    } catch (error) {
      try { await db.rollback(); }
      catch (rollbackError) {
        reusable = false;
        db.destroy();
        throw new AggregateError([error, rollbackError], 'Admin transaction and rollback both failed');
      }
      throw error;
    } finally { if (reusable) db.release(); }
  }

  async authority(appId: string): Promise<AdminAuthority | null> {
    app(appId);
    const row = (await this.rows(this.pool, 'SELECT * FROM game_admin_authority WHERE appid=?', [appId]))[0];
    return row ? authorityDto(row) : null;
  }

  async bootstrap(appId: string, rootPhone?: string): Promise<AdminAuthority | null> {
    app(appId);
    if (rootPhone === undefined) return this.authority(appId);
    // Formatting belongs to configuration. This adapter accepts only an exact
    // normalized verified value, never handwritten profile or request metadata.
    if (!/^\+[1-9][0-9]{6,14}$/.test(rootPhone)) throw new ApiError(503, 'ADMIN_CONFIGURATION', 'ROOT_PHONE 配置无效');
    return this.transaction(async db => {
      // The no-op UPDATE obtains an exclusive guard lock without upgrading the
      // shared duplicate-key locks of INSERT IGNORE under concurrent bootstraps.
      await db.execute('INSERT INTO game_admin_guard(appid) VALUES (?) ON DUPLICATE KEY UPDATE appid=appid', [appId]);
      // The per-AppID guard already serializes bootstrap. A plain read avoids
      // locking the empty authority table's entire gap for unrelated AppIDs.
      const existing = (await this.rows(db, 'SELECT * FROM game_admin_authority WHERE appid=?', [appId]))[0];
      // Keep revoked rows as tombstones. Changing ROOT_PHONE cannot transfer an
      // established authority or reactivate one that was explicitly revoked.
      if (existing) return authorityDto(existing);
      // Phone has no unique index. RR shared next-key/record locks on this AppID
      // range block matching inserts/phone updates until the grant commits.
      // Shared locks also permit a concurrent invited login to finish its FK
      // read of the inviter; exclusive range locks could deadlock that login.
      const matches = await this.rows(db,
        'SELECT id FROM game_user FORCE INDEX (uq_wechat_identity) WHERE appid=? AND phone=? AND phone_verified_at IS NOT NULL FOR SHARE', [appId, rootPhone]);
      if (matches.length > 1) throw new ApiError(409, 'ADMIN_PHONE_AMBIGUOUS', '已验证手机号对应多个账号，请由部署管理员核实');
      if (!matches.length) return null;
      const userId = String(matches[0].id);
      await db.execute('INSERT INTO game_admin_authority(appid,user_id) VALUES (?,?)', [appId, userId]);
      await db.execute("INSERT INTO game_admin_authority_audit(appid,user_id,action) VALUES (?,?,'root-phone-bootstrap')", [appId, userId]);
      return authorityDto((await this.rows(db, 'SELECT * FROM game_admin_authority WHERE appid=?', [appId]))[0]);
    }, 'REPEATABLE READ');
  }

  private async requireAdmin(db: Pool | PoolConnection, appId: string, userId: string, lock = false): Promise<string> {
    const rows = await this.rows(db,
      'SELECT u.openid FROM game_admin_authority a JOIN game_user u ON u.id=a.user_id WHERE a.appid=? AND a.user_id=? AND a.active=1 AND u.appid=? AND u.phone IS NOT NULL AND u.phone_verified_at IS NOT NULL' + (lock ? ' FOR UPDATE' : ''),
      [appId, userId, appId]);
    if (!rows.length) throw required();
    return rows[0].openid;
  }

  async lockRootOpenId(appId: string, userId: string, db: PoolConnection) {
    app(appId); user(userId);
    return this.requireAdmin(db, appId, userId, true);
  }

  async assertAdmin(appId: string, userId: string): Promise<void> {
    app(appId); user(userId);
    await this.requireAdmin(this.pool, appId, userId);
  }

  async leaderboardPlayerPhones(appId: string, callerId: string, targetIds: readonly string[]): Promise<Map<string, string>> {
    app(appId); user(callerId);
    const phones = new Map<string, string>();
    if (!targetIds.length) return phones;
    for (const targetId of targetIds) user(targetId);
    const placeholders = targetIds.map(() => '?').join(',');
    // Read the verified targets and the caller's still-active grant in one statement.
    const rows = await this.rows(this.pool, `SELECT target.id, target.phone FROM game_admin_authority a
      JOIN game_user caller ON caller.id=a.user_id AND caller.appid=a.appid
      JOIN game_user target ON target.appid=a.appid AND target.id<>caller.id
      WHERE a.appid=? AND a.user_id=? AND a.active=1
        AND caller.phone IS NOT NULL AND caller.phone_verified_at IS NOT NULL
        AND target.phone IS NOT NULL AND target.phone_verified_at IS NOT NULL
        AND target.id IN (${placeholders})`, [appId, callerId, ...targetIds]);
    for (const row of rows) {
      const phone = typeof row.phone === 'string' ? normalizePhone(row.phone) : null;
      if (phone) phones.set(String(row.id), phone);
    }
    return phones;
  }

  async leaderboardPlayerPhone(appId: string, callerId: string, targetId: string): Promise<string | null> {
    return (await this.leaderboardPlayerPhones(appId, callerId, [targetId])).get(targetId) ?? null;
  }

  async revokeAdmin(appId: string, userId: string): Promise<void> {
    app(appId); user(userId);
    await this.transaction(async db => {
      const row = (await this.rows(db, 'SELECT * FROM game_admin_authority WHERE appid=? AND user_id=? FOR UPDATE', [appId, userId]))[0];
      if (!row) throw required();
      if (!Number(row.active)) return;
      await db.execute('UPDATE game_admin_authority SET active=0,revoked_at=UTC_TIMESTAMP(3) WHERE appid=? AND user_id=?', [appId, userId]);
      await db.execute("INSERT INTO game_admin_authority_audit(appid,user_id,action) VALUES (?,?,'revoke')", [appId, userId]);
    });
  }

  async createChallenge(value: CreateAdminChallenge): Promise<AdminChallenge> {
    app(value.appId); id(value.id); digest(value.browserHash); origin(value.origin);
    if (!/^[0-9]{6}$/.test(value.confirmationCode)) throw input();
    // Retain terminal states for a day while bounding cleanup work and old QR
    // blobs. Never touch another AppID, authority records or browser sessions.
    await this.pool.execute('DELETE FROM game_admin_login_challenge WHERE appid=? AND expires_at<UTC_TIMESTAMP(3)-INTERVAL 1 DAY ORDER BY expires_at,id LIMIT 100', [value.appId]);
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    await this.pool.execute('INSERT INTO game_admin_login_challenge(id,browser_hash,appid,origin,confirmation_code,expires_at) VALUES (?,?,?,?,?,?)',
      [value.id, value.browserHash, value.appId, value.origin, value.confirmationCode, sqlDate(expiresAt)]);
    return { id: value.id, appId: value.appId, origin: value.origin, confirmationCode: value.confirmationCode, status: 'pending', userId: null, expiresAt };
  }

  private async loadChallenge(db: PoolConnection, challengeId: string, appId: string, browserHash?: string, publicOrigin?: string): Promise<Row> {
    const row = (await this.rows(db, 'SELECT * FROM game_admin_login_challenge WHERE id=? AND appid=? FOR UPDATE', [challengeId, appId]))[0];
    if (!row) throw new ApiError(404, 'ADMIN_CHALLENGE_NOT_FOUND', '登录二维码不存在');
    if (browserHash !== undefined && (!timingSafeEqual(Buffer.from(browserHash, 'hex'), Buffer.from(row.browser_hash, 'hex')) || row.origin !== publicOrigin))
      throw new ApiError(401, 'ADMIN_BROWSER_MISMATCH', '请在生成二维码的浏览器继续登录');
    if (Date.parse(iso(row.expires_at)) <= Date.now() && ['pending', 'scanned', 'confirmed'].includes(row.status)) {
      await db.execute("UPDATE game_admin_login_challenge SET status='expired' WHERE id=?", [challengeId]);
      row.status = 'expired';
    }
    return row;
  }

  async challenge(challengeId: string, browserHash: string, appId: string, publicOrigin: string): Promise<AdminChallenge> {
    id(challengeId); digest(browserHash); app(appId); origin(publicOrigin);
    return this.transaction(async db => challengeDto(await this.loadChallenge(db, challengeId, appId, browserHash, publicOrigin)));
  }

  async cacheQr(challengeId: string, browserHash: string, appId: string, publicOrigin: string, qr?: CachedAdminQr): Promise<CachedAdminQr | null> {
    id(challengeId); digest(browserHash); app(appId); origin(publicOrigin);
    if (qr && (!Buffer.isBuffer(qr.bytes) || !qr.bytes.length || qr.bytes.length > 2 * 1024 * 1024 || !['image/png', 'image/jpeg'].includes(qr.contentType))) throw input();
    const result = await this.transaction(async db => {
      const row = await this.loadChallenge(db, challengeId, appId, browserHash, publicOrigin);
      if (row.status === 'expired') return { expired: true, qr: null };
      if (!['pending', 'scanned', 'confirmed'].includes(row.status)) throw conflict();
      if (qr && !row.qr_image) {
        await db.execute('UPDATE game_admin_login_challenge SET qr_image=?,qr_content_type=? WHERE id=?', [qr.bytes, qr.contentType, challengeId]);
        row.qr_image = qr.bytes; row.qr_content_type = qr.contentType;
      }
      return { expired: false, qr: row.qr_image ? { bytes: Buffer.from(row.qr_image), contentType: row.qr_content_type as CachedAdminQr['contentType'] } : null };
    });
    if (result.expired) throw expired();
    return result.qr;
  }

  async scan(challengeId: string, userId: string, appId: string): Promise<AdminChallenge> {
    id(challengeId); user(userId); app(appId);
    const result = await this.transaction(async db => {
      const row = await this.loadChallenge(db, challengeId, appId);
      if (row.status === 'expired') return challengeDto(row);
      await this.requireAdmin(db, appId, userId, true);
      if (row.user_id != null && String(row.user_id) !== userId) throw conflict();
      if (row.status === 'pending') {
        await db.execute("UPDATE game_admin_login_challenge SET status='scanned',user_id=? WHERE id=?", [userId, challengeId]);
        row.status = 'scanned'; row.user_id = userId;
      } else if (!['scanned', 'confirmed'].includes(row.status)) throw conflict();
      return challengeDto(row);
    });
    if (result.status === 'expired') throw expired();
    return result;
  }

  async confirm(challengeId: string, userId: string, appId: string, approved: boolean): Promise<AdminChallenge> {
    id(challengeId); user(userId); app(appId);
    if (typeof approved !== 'boolean') throw input();
    const result = await this.transaction(async db => {
      const row = await this.loadChallenge(db, challengeId, appId);
      if (row.status === 'expired') return challengeDto(row);
      await this.requireAdmin(db, appId, userId, true);
      if (row.user_id == null || String(row.user_id) !== userId) throw conflict();
      const desired = approved ? 'confirmed' : 'cancelled';
      if (row.status === 'scanned') {
        await db.execute('UPDATE game_admin_login_challenge SET status=? WHERE id=?', [desired, challengeId]);
        row.status = desired;
      } else if (row.status !== desired) throw conflict();
      return challengeDto(row);
    });
    if (result.status === 'expired') throw expired();
    return result;
  }

  async consume(value: ConsumeAdminChallenge): Promise<{ userId: string; expiresAt: string }> {
    id(value.id); digest(value.browserHash); app(value.appId); origin(value.origin); digest(value.sessionHash);
    if (value.previousSessionHash !== undefined) digest(value.previousSessionHash);
    const now = Date.now(), expiresAt = Date.parse(value.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + 8 * 60 * 60_000 + 1000 || new Date(expiresAt).toISOString() !== value.expiresAt) throw input();
    const result = await this.transaction(async db => {
      const row = await this.loadChallenge(db, value.id, value.appId, value.browserHash, value.origin);
      if (row.status === 'expired') return null;
      if (row.status !== 'confirmed' || row.user_id == null) throw conflict();
      const userId = String(row.user_id);
      await this.requireAdmin(db, value.appId, userId, true);
      if (value.previousSessionHash) await db.execute(
        "UPDATE game_session SET revoked_at=UTC_TIMESTAMP(3) WHERE token_hash=? AND kind='admin' AND (user_id=? OR user_id IS NULL) AND revoked_at IS NULL",
        [value.previousSessionHash, userId]);
      await db.execute("INSERT INTO game_session(token_hash,kind,user_id,expires_at) VALUES (?,'admin',?,?)", [value.sessionHash, userId, sqlDate(value.expiresAt)]);
      await db.execute("UPDATE game_admin_login_challenge SET status='consumed',consumed_at=UTC_TIMESTAMP(3) WHERE id=?", [value.id]);
      return { userId, expiresAt: value.expiresAt };
    });
    if (!result) throw expired();
    return result;
  }
}
