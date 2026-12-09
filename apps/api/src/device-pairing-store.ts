import { randomInt } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import { ApiError, type Session, type SessionToken } from './domain.ts';
import { DEVICE_PAIRING_TTL, type DevicePairingRepository, type DeviceRequestSource, type PendingDeviceRequest } from './device-security.ts';
import { MysqlStore } from './store.ts';

const expired = () => new ApiError(410, 'DEVICE_PAIRING_EXPIRED', '绑定申请已失效，请重新发起');
const conflict = () => new ApiError(409, 'DEVICE_PAIRING_CHANGED', '绑定状态已变化，请重新发起');
const sqlDate = (value: string) => value.slice(0, 23).replace('T', ' ');
const iso = (value: string) => new Date(value.replace(' ', 'T') + 'Z').toISOString();

export class DevicePairingStore implements DevicePairingRepository {
  private store: MysqlStore;

  constructor(store: MysqlStore) {
    this.store = store;
  }

  private async pruneExpired() {
    await this.store.pool.execute('DELETE FROM game_secure_device_request WHERE expires_at<=UTC_TIMESTAMP(3) LIMIT 100');
    await this.store.pool.execute('DELETE FROM game_secure_device_ticket WHERE expires_at<=UTC_TIMESTAMP(3) LIMIT 100');
  }

  async createSecureDeviceTicket(userId: string, ticketHash: string, expiresAt: string) {
    await this.pruneExpired();
    await this.store.pool.execute('INSERT INTO game_secure_device_ticket(ticket_hash,user_id,expires_at) VALUES (?,?,?)',
      [ticketHash, userId, sqlDate(expiresAt)]);
  }

  private async activeBinding(userId: string, db: PoolConnection) {
    return (await this.store.rows(`SELECT b.id,s.request_id AS signing_request FROM game_device_binding b
      LEFT JOIN game_device_signature s ON s.binding_id=b.id WHERE b.user_id=?`, [userId], db))[0];
  }

  private async activeSession(userId: string, bindingId: string, tokenHash: string, db: PoolConnection) {
    return (await this.store.rows(`SELECT expires_at FROM game_session WHERE token_hash=? AND user_id=? AND kind='device'
      AND device_binding_id=? AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(3) FOR UPDATE`,
      [tokenHash, userId, bindingId], db))[0];
  }

  async createDeviceRequest(requestId: string, claimHash: string, deviceHash: string, source: DeviceRequestSource) {
    await this.pruneExpired();
    const ticketHash = 'ticketHash' in source ? source.ticketHash : null;
    const session = 'session' in source ? source.session : null;
    const ticketOwner = ticketHash && (await this.store.rows(
      'SELECT user_id FROM game_secure_device_ticket WHERE ticket_hash=?', [ticketHash],
    ))[0]?.user_id;
    const userId = session?.userId ?? (ticketOwner ? String(ticketOwner) : null);
    if (!userId) throw expired();

    return this.store.transaction(async db => {
      await this.store.verifiedRokidOwner(userId, db);
      let expiresAt: string;
      let baseBindingId: string | null = null;
      if (ticketHash) {
        const ticket = (await this.store.rows(`SELECT expires_at FROM game_secure_device_ticket
          WHERE ticket_hash=? AND user_id=? AND request_id IS NULL AND expires_at>UTC_TIMESTAMP(3) FOR UPDATE`,
          [ticketHash, userId], db))[0];
        if (!ticket) throw expired();
        expiresAt = ticket.expires_at;
      } else {
        const binding = await this.activeBinding(userId, db);
        if (!session?.deviceBindingId || session.deviceBindingId !== binding?.id || session.agentDeviceId !== deviceHash ||
          binding.signing_request || !await this.activeSession(userId, binding.id, session.hash, db)) throw conflict();
        baseBindingId = binding.id;
        const [clock] = await this.store.rows(`SELECT DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${DEVICE_PAIRING_TTL} SECOND) AS expires_at`, [], db);
        expiresAt = clock.expires_at;
      }
      const live = await this.store.rows(`SELECT confirmation_code FROM game_secure_device_request
        WHERE user_id=? AND expires_at>UTC_TIMESTAMP(3)`, [userId], db);
      if (live.length >= 50) throw new ApiError(429, 'TOO_MANY_REQUESTS', '待确认的绑定过多，请稍后重试');
      const codes = new Set(live.map(row => row.confirmation_code));
      let confirmationCode: string;
      do { confirmationCode = String(randomInt(1_000_000)).padStart(6, '0'); } while (codes.has(confirmationCode));
      await db.execute(`INSERT INTO game_secure_device_request
        (id,claim_hash,confirmation_code,ticket_hash,user_id,device_hash,upgrade_session_hash,base_binding_id,expires_at)
        VALUES (?,?,?,?,?,?,?,?,?)`, [requestId, claimHash, confirmationCode, ticketHash, userId, deviceHash, session?.hash ?? null, baseBindingId, expiresAt]);
      return { requestId, confirmationCode, expiresAt: iso(expiresAt), kind: ticketHash ? 'bind' : 'upgrade' } satisfies PendingDeviceRequest;
    });
  }

  async listDeviceRequests(userId: string, ticketHash?: string) {
    const params = ticketHash ? [userId, ticketHash] : [userId];
    const rows = await this.store.rows(`SELECT r.id,r.confirmation_code,r.expires_at,r.ticket_hash
      FROM game_secure_device_request r LEFT JOIN game_secure_device_ticket t ON t.ticket_hash=r.ticket_hash
      WHERE r.user_id=? AND r.confirmed_at IS NULL AND r.expires_at>UTC_TIMESTAMP(3)
        AND (r.ticket_hash IS NULL OR (t.ticket_hash IS NOT NULL AND t.request_id IS NULL))
        ${ticketHash ? 'AND r.ticket_hash=?' : ''}
      ORDER BY r.expires_at DESC,r.id LIMIT 50`, params);
    return rows.map(row => ({
      requestId: row.id, confirmationCode: row.confirmation_code, expiresAt: iso(row.expires_at),
      kind: row.ticket_hash ? 'bind' : 'upgrade',
    } satisfies PendingDeviceRequest));
  }

  async confirmDeviceRequest(userId: string, requestId: string) {
    await this.store.transaction(async db => {
      await this.store.verifiedRokidOwner(userId, db);
      const request = (await this.store.rows(`SELECT * FROM game_secure_device_request
        WHERE id=? AND user_id=? AND expires_at>UTC_TIMESTAMP(3) FOR UPDATE`, [requestId, userId], db))[0];
      if (!request) throw expired();
      if (request.confirmed_at) return;
      const binding = await this.activeBinding(userId, db);
      if (request.ticket_hash) {
        const [selection] = await db.execute<import('mysql2/promise').ResultSetHeader>(`UPDATE game_secure_device_ticket SET request_id=?
          WHERE ticket_hash=? AND user_id=? AND request_id IS NULL AND expires_at>UTC_TIMESTAMP(3)`, [requestId, request.ticket_hash, userId]);
        if (selection.affectedRows !== 1) throw conflict();
      } else if (!binding || binding.id !== request.base_binding_id || binding.signing_request ||
        !await this.activeSession(userId, binding.id, request.upgrade_session_hash, db)) {
        throw conflict();
      }
      await db.execute(`UPDATE game_secure_device_request SET base_binding_id=?,confirmed_at=UTC_TIMESTAMP(3),
        expires_at=DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${DEVICE_PAIRING_TTL} SECOND) WHERE id=?`, [binding?.id ?? null, requestId]);
    });
  }

  async redeemDeviceRequest(requestId: string, claimHash: string, newToken: SessionToken, upgradeSession: Session | null) {
    const initial = (await this.store.rows('SELECT user_id FROM game_secure_device_request WHERE id=? AND claim_hash=?',
      [requestId, claimHash]))[0];
    if (!initial) throw expired();
    const userId = String(initial.user_id);

    return this.store.transaction(async db => {
      const user = await this.store.verifiedRokidOwner(userId, db);
      const request = (await this.store.rows(`SELECT * FROM game_secure_device_request
        WHERE id=? AND user_id=? AND claim_hash=? AND expires_at>UTC_TIMESTAMP(3) FOR UPDATE`, [requestId, userId, claimHash], db))[0];
      if (!request) throw expired();
      const kind = request.ticket_hash ? 'bind' as const : 'upgrade' as const;
      if (kind === 'upgrade' && (upgradeSession?.hash !== request.upgrade_session_hash || upgradeSession?.userId !== userId)) {
        throw conflict();
      }
      if (!request.confirmed_at) return { status: 'pending' as const };
      const binding = await this.activeBinding(userId, db);
      const tokenHash = kind === 'bind' ? newToken.hash : request.upgrade_session_hash;
      if (request.binding_id) {
        if (binding?.id !== request.binding_id || binding.signing_request !== requestId) throw conflict();
        const active = await this.activeSession(userId, binding.id, tokenHash, db);
        if (!active) throw conflict();
        return { status: 'confirmed' as const, kind, user, bindingId: binding.id, expiresAt: iso(active.expires_at) };
      }
      if ((binding?.id ?? null) !== request.base_binding_id) throw conflict();

      let bindingId: string;
      let expiresAt: string;
      if (kind === 'upgrade') {
        if (!binding || binding.signing_request) throw conflict();
        const active = await this.activeSession(userId, binding.id, tokenHash, db);
        if (!active) throw conflict();
        bindingId = binding.id;
        expiresAt = iso(active.expires_at);
      } else {
        bindingId = await this.store.replaceDeviceBinding(db, userId, request.device_hash, newToken);
        expiresAt = newToken.expiresAt;
      }
      await db.execute('INSERT INTO game_device_signature(binding_id,request_id) VALUES (?,?)', [bindingId, requestId]);
      await db.execute('UPDATE game_secure_device_request SET binding_id=? WHERE id=?', [bindingId, requestId]);
      return { status: 'confirmed' as const, kind, user, bindingId, expiresAt };
    });
  }
}
