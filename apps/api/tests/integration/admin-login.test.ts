import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { before, after, test } from 'node:test';
import mysql from 'mysql2/promise';
import { AdminLoginStore, type CreateAdminChallenge } from '../../src/admin-login-store.ts';
import { ApiError, hash } from '../../src/domain.ts';
import { migrate } from '../../src/migrate.ts';
import { MysqlStore } from '../../src/store.ts';

const host = process.env.TEST_MYSQL_HOST || '127.0.0.1';
const database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
const port = Number(process.env.TEST_MYSQL_PORT || 13316);
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host));
assert.equal(database, 'leqi_test');
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const pool = mysql.createPool({ host, port, database,
  user: process.env.TEST_MYSQL_USER || 'leqi_test', password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password',
  charset: 'utf8mb4', timezone: 'Z', dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, connectionLimit: 12, connectTimeout: 2000,
});
const store = new MysqlStore(pool), login = new AdminLoginStore(pool);
const appId = 'wx' + randomBytes(8).toString('hex'), wrongAppId = 'wx' + randomBytes(8).toString('hex');
const publicOrigin = 'https://admin.integration.test';
const userIds: string[] = [], challengeIds: string[] = [], sessionHashes: string[] = [];
let initialized = false;
const errorCode = (code: string) => (error: unknown) => error instanceof ApiError && error.code === code;

before(async () => {
  assert.equal((await store.rows('SELECT DATABASE() AS db'))[0].db, 'leqi_test');
  await migrate(store);
  initialized = true;
});
after(async () => {
  try {
    if (initialized) {
      if (challengeIds.length) await pool.execute('DELETE FROM game_admin_login_challenge WHERE id IN (' + challengeIds.map(() => '?').join(',') + ')', challengeIds);
      if (sessionHashes.length) await pool.execute('DELETE FROM game_session WHERE token_hash IN (' + sessionHashes.map(() => '?').join(',') + ')', sessionHashes);
      await pool.execute('DELETE FROM game_admin_authority_audit WHERE appid=?', [appId]);
      await pool.execute('DELETE FROM game_admin_authority WHERE appid=?', [appId]);
      await pool.execute('DELETE FROM game_admin_guard WHERE appid=?', [appId]);
      if (userIds.length) {
        const placeholders = userIds.map(() => '?').join(',');
        await pool.execute('DELETE FROM game_referral WHERE invitee_id IN (' + placeholders + ') OR inviter_id IN (' + placeholders + ')', [...userIds, ...userIds]);
        await pool.execute('DELETE FROM game_invite_code WHERE user_id IN (' + placeholders + ')', userIds);
        await pool.execute('DELETE FROM game_user WHERE id IN (' + placeholders + ')', userIds);
      }
    }
  } finally { await pool.end(); }
});

async function player(name: string, phone?: string, inviteCode?: string) {
  const value = await store.login(appId, 'admin-login-test-' + name, inviteCode);
  userIds.push(value.id);
  if (phone) await store.updatePhone(value.id, phone);
  return value;
}
async function challenge(): Promise<CreateAdminChallenge> {
  const value = { id: randomBytes(16).toString('hex'), browserHash: hash(randomBytes(32).toString('hex')), appId, origin: publicOrigin, confirmationCode: '004271' };
  challengeIds.push(value.id);
  const created = await login.createChallenge(value);
  assert.equal(created.status, 'pending');
  assert.ok(Date.parse(created.expiresAt) > Date.now() && Date.parse(created.expiresAt) <= Date.now() + 5 * 60_000);
  assert.equal('browserHash' in created, false);
  return value;
}
function claim(value: CreateAdminChallenge) {
  const sessionHash = hash(randomBytes(32).toString('hex'));
  sessionHashes.push(sessionHash);
  return { ...value, sessionHash, expiresAt: new Date(Date.now() + 8 * 60 * 60_000).toISOString() };
}

test('real MySQL admin bootstrap and browser-bound approval remain explicit, one-use and revocable', async () => {
  const configuredPhone = '+8613800138000', otherPhone = '+8613900139000';
  const alice = await player('alice', configuredPhone), bob = await player('bob', configuredPhone);
  assert.equal(await login.bootstrap(appId), null);
  await assert.rejects(login.bootstrap(appId, ''), errorCode('ADMIN_CONFIGURATION'));
  await assert.rejects(login.bootstrap(appId, configuredPhone), errorCode('ADMIN_PHONE_AMBIGUOUS'));
  assert.equal(await login.authority(appId), null);
  await store.updatePhone(bob.id, otherPhone);
  const invite = await store.invites(alice.id);
  // Invited logins hold their new user row and then need an FK shared lock on
  // Alice. The bootstrap's shared AppID range must let those transactions finish
  // while still excluding a concurrent duplicate verified-phone grant.
  const [first, joined] = await Promise.all([
    Promise.all(Array.from({ length: 4 }, () => login.bootstrap(appId, configuredPhone))),
    Promise.all(Array.from({ length: 8 }, (_, index) => player('during-bootstrap-' + index, undefined, invite.inviteCode))),
  ]);
  assert.ok(first.every(value => value?.userId === alice.id && value.active));
  assert.equal((await store.rows('SELECT invitee_id FROM game_referral WHERE inviter_id=? AND invitee_id IN (' + joined.map(() => '?').join(',') + ')', [alice.id, ...joined.map(value => value.id)])).length, joined.length);
  assert.equal((await login.bootstrap(appId, otherPhone))?.userId, alice.id);
  assert.equal((await login.bootstrap(appId))?.userId, alice.id);
  await login.assertAdmin(appId, alice.id);
  await assert.rejects(login.assertAdmin(appId, bob.id), errorCode('ADMIN_REQUIRED'));
  await assert.rejects(login.assertAdmin(wrongAppId, alice.id), errorCode('ADMIN_REQUIRED'));
  const foreignPlayer = await store.login(wrongAppId, 'admin-login-test-foreign-player');
  userIds.push(foreignPlayer.id);
  await store.updatePhone(foreignPlayer.id, otherPhone);
  const unverifiedPlayer = await player('leaderboard-phone-unverified');
  await pool.execute('UPDATE game_user SET phone=? WHERE id=?', [otherPhone, unverifiedPlayer.id]);
  assert.equal(await login.leaderboardPlayerPhone(appId, alice.id, bob.id), otherPhone);
  assert.equal(await login.leaderboardPlayerPhone(appId, bob.id, alice.id), null);
  assert.equal(await login.leaderboardPlayerPhone(appId, alice.id, alice.id), null);
  assert.equal(await login.leaderboardPlayerPhone(appId, alice.id, foreignPlayer.id), null);
  assert.equal(await login.leaderboardPlayerPhone(appId, alice.id, unverifiedPlayer.id), null);
  assert.deepEqual(
    await login.leaderboardPlayerPhones(appId, alice.id, [alice.id, bob.id, foreignPlayer.id, unverifiedPlayer.id]),
    new Map([[bob.id, otherPhone]]),
  );
  assert.deepEqual(await login.leaderboardPlayerPhones(appId, bob.id, [alice.id]), new Map());
  const audits = await store.rows('SELECT action FROM game_admin_authority_audit WHERE appid=?', [appId]);
  assert.deepEqual(audits.map(row => row.action), ['root-phone-bootstrap']);

  const value = await challenge();
  await assert.rejects(login.challenge(value.id, hash('wrong-browser'), appId, publicOrigin), errorCode('ADMIN_BROWSER_MISMATCH'));
  await assert.rejects(login.challenge(value.id, value.browserHash, appId, 'https://foreign.integration.test'), errorCode('ADMIN_BROWSER_MISMATCH'));
  await assert.rejects(login.challenge(value.id, value.browserHash, wrongAppId, publicOrigin), errorCode('ADMIN_CHALLENGE_NOT_FOUND'));
  assert.equal(await login.cacheQr(value.id, value.browserHash, appId, publicOrigin), null);
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.deepEqual(await login.cacheQr(value.id, value.browserHash, appId, publicOrigin, { bytes: png, contentType: 'image/png' }), { bytes: png, contentType: 'image/png' });
  assert.deepEqual(await login.cacheQr(value.id, value.browserHash, appId, publicOrigin), { bytes: png, contentType: 'image/png' });
  const scans = await Promise.allSettled([login.scan(value.id, alice.id, appId), login.scan(value.id, bob.id, appId)]);
  assert.equal(scans.filter(item => item.status === 'fulfilled').length, 1);
  const scanned = await login.challenge(value.id, value.browserHash, appId, publicOrigin);
  assert.equal(scanned.userId, alice.id);
  assert.equal(scanned.status, 'scanned');
  await assert.rejects(login.confirm(value.id, bob.id, appId, true), errorCode('ADMIN_REQUIRED'));
  await pool.execute('UPDATE game_admin_login_challenge SET user_id=? WHERE id=?', [bob.id, value.id]);
  await assert.rejects(login.confirm(value.id, alice.id, appId, true), errorCode('ADMIN_CHALLENGE_CONFLICT'));
  await pool.execute('UPDATE game_admin_login_challenge SET user_id=? WHERE id=?', [alice.id, value.id]);
  assert.equal((await login.confirm(value.id, alice.id, appId, true)).status, 'confirmed');
  await assert.rejects(login.consume({ ...claim(value), browserHash: hash('other-browser') }), errorCode('ADMIN_BROWSER_MISMATCH'));
  const legacySessionHash = hash(randomBytes(32).toString('hex'));
  sessionHashes.push(legacySessionHash);
  await store.createSession({ hash: legacySessionHash, kind: 'admin', userId: null, agentDeviceId: null, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  // A failure to create the replacement session rolls back both old-session
  // revocation and challenge consumption; the browser can safely try again.
  await assert.rejects(login.consume({ ...claim(value), sessionHash: legacySessionHash, previousSessionHash: legacySessionHash }),
    (error: any) => error?.code === 'ER_DUP_ENTRY');
  assert.equal((await store.rows('SELECT revoked_at FROM game_session WHERE token_hash=?', [legacySessionHash]))[0].revoked_at, null);
  assert.equal((await login.challenge(value.id, value.browserHash, appId, publicOrigin)).status, 'confirmed');
  const claims = Array.from({ length: 8 }, () => ({ ...claim(value), previousSessionHash: legacySessionHash }));
  const consumed = await Promise.allSettled(claims.map(input => login.consume(input)));
  assert.equal(consumed.filter(item => item.status === 'fulfilled').length, 1);
  assert.ok(consumed.filter(item => item.status === 'rejected').every(item => item.reason instanceof ApiError && item.reason.code === 'ADMIN_CHALLENGE_CONFLICT'));
  const createdSessions = await store.rows('SELECT token_hash,kind,user_id,expires_at FROM game_session WHERE user_id=?', [alice.id]);
  assert.equal(createdSessions.length, 1);
  assert.equal(createdSessions[0].kind, 'admin');
  assert.equal(String(createdSessions[0].user_id), alice.id);
  assert.ok(claims.some(input => input.sessionHash === createdSessions[0].token_hash));
  assert.ok((await store.rows('SELECT revoked_at FROM game_session WHERE token_hash=?', [legacySessionHash]))[0].revoked_at);
  assert.equal((await login.challenge(value.id, value.browserHash, appId, publicOrigin)).status, 'consumed');
  await assert.rejects(login.cacheQr(value.id, value.browserHash, appId, publicOrigin), errorCode('ADMIN_CHALLENGE_CONFLICT'));

  const refresh = await challenge();
  await login.scan(refresh.id, alice.id, appId);
  await login.confirm(refresh.id, alice.id, appId, true);
  const refreshed = await login.consume({ ...claim(refresh), previousSessionHash: createdSessions[0].token_hash });
  assert.equal(refreshed.userId, alice.id);
  assert.ok((await store.rows('SELECT revoked_at FROM game_session WHERE token_hash=?', [createdSessions[0].token_hash]))[0].revoked_at);

  // A cookie referring to another account's session must not revoke it while
  // establishing this administrator's browser session.
  const foreignSessionHash = hash(randomBytes(32).toString('hex'));
  sessionHashes.push(foreignSessionHash);
  await store.createSession({ hash: foreignSessionHash, kind: 'admin', userId: bob.id, agentDeviceId: null, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const foreignPrevious = await challenge();
  await login.scan(foreignPrevious.id, alice.id, appId);
  await login.confirm(foreignPrevious.id, alice.id, appId, true);
  await login.consume({ ...claim(foreignPrevious), previousSessionHash: foreignSessionHash });
  assert.equal((await store.rows('SELECT revoked_at FROM game_session WHERE token_hash=?', [foreignSessionHash]))[0].revoked_at, null);

  const cancelled = await challenge();
  await login.scan(cancelled.id, alice.id, appId);
  assert.equal((await login.confirm(cancelled.id, alice.id, appId, false)).status, 'cancelled');
  await assert.rejects(login.confirm(cancelled.id, alice.id, appId, true), errorCode('ADMIN_CHALLENGE_CONFLICT'));
  await assert.rejects(login.consume(claim(cancelled)), errorCode('ADMIN_CHALLENGE_CONFLICT'));
  await assert.rejects(login.cacheQr(cancelled.id, cancelled.browserHash, appId, publicOrigin), errorCode('ADMIN_CHALLENGE_CONFLICT'));
  const old = await challenge();
  await pool.execute('UPDATE game_admin_login_challenge SET expires_at=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=?', [old.id]);
  await assert.rejects(login.scan(old.id, alice.id, appId), errorCode('ADMIN_CHALLENGE_EXPIRED'));
  assert.equal((await login.challenge(old.id, old.browserHash, appId, publicOrigin)).status, 'expired');
  await assert.rejects(login.confirm(old.id, alice.id, appId, true), errorCode('ADMIN_CHALLENGE_EXPIRED'));
  await assert.rejects(login.cacheQr(old.id, old.browserHash, appId, publicOrigin), errorCode('ADMIN_CHALLENGE_EXPIRED'));
  await assert.rejects(login.consume(claim(old)), errorCode('ADMIN_CHALLENGE_EXPIRED'));

  const pendingRevocation = await challenge();
  await login.scan(pendingRevocation.id, alice.id, appId);
  await login.confirm(pendingRevocation.id, alice.id, appId, true);
  await login.revokeAdmin(appId, alice.id);
  assert.equal(await login.leaderboardPlayerPhone(appId, alice.id, bob.id), null);
  assert.deepEqual(await login.leaderboardPlayerPhones(appId, alice.id, [bob.id]), new Map());
  await assert.rejects(login.assertAdmin(appId, alice.id), errorCode('ADMIN_REQUIRED'));
  await assert.rejects(login.consume(claim(pendingRevocation)), errorCode('ADMIN_REQUIRED'));
  await assert.rejects(login.scan(pendingRevocation.id, alice.id, appId), errorCode('ADMIN_REQUIRED'));
  assert.equal((await login.authority(appId))?.active, false);
  const tombstone = await login.bootstrap(appId, otherPhone);
  assert.equal(tombstone?.userId, alice.id);
  assert.equal(tombstone?.active, false);

  const cleanupIndex = await store.rows("SHOW INDEX FROM game_admin_login_challenge WHERE Key_name='ix_admin_challenge_app_expiry'");
  assert.deepEqual(cleanupIndex.sort((a, b) => Number(a.Seq_in_index) - Number(b.Seq_in_index)).map(row => row.Column_name), ['appid', 'expires_at', 'id']);
  const oldIds = Array.from({ length: 101 }, () => randomBytes(16).toString('hex'));
  const otherAppOld = randomBytes(16).toString('hex'), recentExpired = randomBytes(16).toString('hex');
  challengeIds.push(...oldIds, otherAppOld, recentExpired);
  const sqlTime = (milliseconds: number) => new Date(milliseconds).toISOString().slice(0, 23).replace('T', ' ');
  const oldExpiry = sqlTime(Date.now() - 2 * 86_400_000), recentExpiry = sqlTime(Date.now() - 3_600_000);
  const fixtures = [
    ...oldIds.map(challengeId => [challengeId, appId, oldExpiry]),
    [otherAppOld, wrongAppId, oldExpiry],
    [recentExpired, appId, recentExpiry],
  ];
  await pool.query("INSERT INTO game_admin_login_challenge(id,browser_hash,appid,origin,confirmation_code,status,expires_at,qr_image,qr_content_type) VALUES ?",
    [fixtures.map(([challengeId, fixtureAppId, expiry]) => [challengeId, hash('synthetic-cleanup-browser'), fixtureAppId, publicOrigin, '000001', 'expired', expiry, png, 'image/png'])]);
  await challenge();
  assert.equal(Number((await store.rows('SELECT COUNT(*) AS count FROM game_admin_login_challenge WHERE id IN (' + oldIds.map(() => '?').join(',') + ')', oldIds))[0].count), 1);
  assert.equal((await store.rows('SELECT id FROM game_admin_login_challenge WHERE id IN (?,?)', [otherAppOld, recentExpired])).length, 2);
  assert.deepEqual((await store.rows('SELECT qr_image FROM game_admin_login_challenge WHERE id=?', [value.id]))[0].qr_image, png);
});
