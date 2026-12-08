import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { before, after, test } from 'node:test';
import mysql from 'mysql2/promise';
import { MysqlStore } from '../../src/store.ts';
import { migrate } from '../../src/migrate.ts';
import { ApiError, hash, type User, type Session, type SessionToken, type Metrics } from '../../src/domain.ts';

const host = process.env.TEST_MYSQL_HOST || '127.0.0.1';
const database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host)); assert.equal(database, 'leqi_test');
const port = Number(process.env.TEST_MYSQL_PORT || 13316); assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const pool = mysql.createPool({ host, port, database, user: process.env.TEST_MYSQL_USER || 'leqi_test', password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password', charset: 'utf8mb4', timezone: 'Z', dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, connectionLimit: 12, connectTimeout: 2000 });
const store = new MysqlStore(pool), appId = 'ref_' + randomBytes(8).toString('hex');
const userIds = new Set<string>(), runIds: string[] = [];
async function user(name: string, inviteCode?: string, app = appId) { const result = await store.login(app, name, inviteCode); userIds.add(result.id); return result; }
async function device(owner: User): Promise<Session> {
  const value: Session = { hash: hash(randomBytes(32).toString('hex')), kind: 'device', userId: owner.id, agentDeviceId: 'cid_referral_test', expiresAt: new Date(Date.now() + 60_000).toISOString() };
  await store.createSession(value); return value;
}
function rokidToken(): SessionToken { return { hash: hash(randomBytes(32).toString('hex')), expiresAt: new Date(Date.now() + 60_000).toISOString() }; }
async function qualification(inviteeId: string): Promise<string | null> {
  return (await store.rows('SELECT qualified_at FROM game_referral WHERE invitee_id=?', [inviteeId]))[0].qualified_at;
}
async function rawHistoricalSession(owner: User, kind: Session['kind'], revoked = false): Promise<void> {
  // Bypass createSession to represent an old deployment that had not counted
  // binding events. No production credential or data is used by this fixture.
  await pool.execute(`INSERT INTO game_session(token_hash,kind,user_id,expires_at,revoked_at)
    VALUES (?,?,?,DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 1 DAY),${revoked ? 'UTC_TIMESTAMP(3)' : 'NULL'})`,
    [hash(randomBytes(32).toString('hex')), kind, owner.id]);
}
const errorCode = (code: string) => (error: unknown) => error instanceof ApiError && error.code === code;
async function run(owner: User, eye: Session) { const id = await store.createRun(owner.id, eye.hash); runIds.push(id); return id; }
const metrics: Metrics = { score: 2, attempted: 2, cleared: 2, maxCombo: 2, perfects: 0, durationMs: 1000 };
before(async () => { assert.equal((await store.rows('SELECT DATABASE() AS db'))[0].db, 'leqi_test'); await migrate(store); });
after(async () => {
  try {
    if (runIds.length) await pool.execute('DELETE FROM game_admin_audit WHERE target_id IN (' + runIds.map(() => '?').join(',') + ')', runIds);
    const ids = [...userIds];
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      await pool.execute('DELETE FROM game_referral WHERE invitee_id IN (' + placeholders + ') OR inviter_id IN (' + placeholders + ')', [...ids, ...ids]);
      await pool.execute('DELETE FROM game_invite_code WHERE user_id IN (' + placeholders + ')', ids);
      for (const table of ['game_best', 'game_run', 'game_session', 'game_rokid_binding']) await pool.execute('DELETE FROM ' + table + ' WHERE user_id IN (' + placeholders + ')', ids);
      await pool.execute('DELETE FROM game_user WHERE id IN (' + placeholders + ')', ids);
    }
  } finally { await pool.end(); }
});

test('real MySQL referral attribution is immutable, only on fresh identity, AppID-scoped and concurrency-safe', async () => {
  const alice = await user('inviter-alice'), carol = await user('inviter-carol');
  const own = await store.invites(alice.id), other = await store.invites(carol.id);
  assert.match(own.inviteCode, /^[a-f0-9]{32}$/); assert.notEqual(own.inviteCode, other.inviteCode);
  const codes = await Promise.all(Array.from({ length: 10 }, () => store.invites(alice.id))); assert.equal(new Set(codes.map(row => row.inviteCode)).size, 1);
  assert.equal(own.invitedCount, 0);
  const attempts = await Promise.all(Array.from({ length: 12 }, (_, i) => user('concurrent-new', i % 2 ? own.inviteCode : other.inviteCode)));
  assert.equal(new Set(attempts.map(row => row.id)).size, 1);
  const friend = attempts[0]; const attribution = await store.rows('SELECT * FROM game_referral WHERE invitee_id=?', [friend.id]);
  assert.equal(attribution.length, 1); const inviter = String(attribution[0].inviter_id); assert.ok([alice.id, carol.id].includes(inviter)); assert.equal(attribution[0].qualified_at, null);
  await user('concurrent-new', own.inviteCode); await user('concurrent-new', other.inviteCode);
  assert.equal(String((await store.rows('SELECT inviter_id FROM game_referral WHERE invitee_id=?', [friend.id]))[0].inviter_id), inviter);
  const old = await user('existing'); await user('existing', own.inviteCode); assert.equal((await store.rows('SELECT 1 FROM game_referral WHERE invitee_id=?', [old.id])).length, 0);
  await user('inviter-alice', own.inviteCode); assert.equal((await store.rows('SELECT 1 FROM game_referral WHERE invitee_id=?', [alice.id])).length, 0);
  const invalid = await user('invalid-code', 'f'.repeat(32)); assert.equal((await store.rows('SELECT 1 FROM game_referral WHERE invitee_id=?', [invalid.id])).length, 0);
  const otherApp = await user('cross-app', own.inviteCode, appId + 'B'); assert.equal((await store.rows('SELECT 1 FROM game_referral WHERE invitee_id=?', [otherApp.id])).length, 0);
  assert.equal((await store.invites(alice.id)).invitedCount + (await store.invites(carol.id)).invitedCount, 0);
  await migrate(store); assert.equal((await store.invites(alice.id)).inviteCode, own.inviteCode);
});

test('real MySQL legacy device binding qualifies immediately and game completion cannot create the event', async () => {
  const inviter = await user('qualified-inviter'), code = (await store.invites(inviter.id)).inviteCode;
  const friend = await user('qualified-friend', code);
  assert.equal((await store.invites(inviter.id)).invitedCount, 0);
  // A device session without verified phone is insufficient. Neither later
  // phone authorization nor a game result may count as a fresh binding event.
  const unverifiedEye = await device(friend), unverifiedRun = await run(friend, unverifiedEye);
  assert.equal((await store.invites(inviter.id)).invitedCount, 0);
  await store.updatePhone(friend.id, '+8613800138000');
  assert.equal((await store.invites(inviter.id)).invitedCount, 0);
  await store.finishRun(unverifiedRun, friend.id, unverifiedEye.hash, metrics);
  assert.equal((await store.invites(inviter.id)).invitedCount, 0);
  const eyes = await Promise.all(Array.from({ length: 6 }, () => device(friend)));
  assert.equal((await store.invites(inviter.id)).invitedCount, 1);
  const qualifiedAt = await qualification(friend.id); assert.ok(qualifiedAt);
  const eye = eyes[0], first = await run(friend, eye), second = await run(friend, eye);
  await Promise.all([store.finishRun(first, friend.id, eye.hash, metrics), store.finishRun(first, friend.id, eye.hash, metrics), store.finishRun(second, friend.id, eye.hash, { ...metrics, score: 3, attempted: 3, cleared: 3, maxCombo: 3 })]);
  assert.equal((await store.invites(inviter.id)).invitedCount, 1);
  await store.finishRun(first, friend.id, eye.hash, metrics);
  await store.voidRun(first, 'first-binding qualification is an event', hash('test-referral-admin'));
  await store.voidRun(second, 'all visible game scores voided', hash('test-referral-admin'));
  await store.voidRun(unverifiedRun, 'remove pre-authorization direct-store fixture', hash('test-referral-admin'));
  assert.equal((await store.invites(inviter.id)).invitedCount, 1);
  assert.equal(await qualification(friend.id), qualifiedAt);
  assert.equal((await store.users(100)).find(row => row.id === inviter.id)!.invitedCount, 1);
});

test('real MySQL Rokid qualification commits only for successful bindings and stays once under conflict, retry and rebind', async () => {
  const inviter = await user('rokid-inviter'), code = (await store.invites(inviter.id)).inviteCode;
  const friends = await Promise.all(Array.from({ length: 4 }, (_, index) => user('rokid-friend-' + index, code)));
  const sharedAccount = hash(appId + '-shared-rokid');
  await assert.rejects(store.bindRokid(friends[0].id, sharedAccount, rokidToken()), errorCode('PHONE_REQUIRED'));
  assert.equal(await qualification(friends[0].id), null);
  await Promise.all(friends.map(friend => store.updatePhone(friend.id, '+8613800138000')));
  assert.equal((await store.invites(inviter.id)).invitedCount, 0);
  const initialTokens = friends.map(() => rokidToken());
  const attempts = await Promise.allSettled(friends.map((friend, index) => store.bindRokid(friend.id, sharedAccount, initialTokens[index])));
  const winnerIndex = attempts.findIndex(result => result.status === 'fulfilled'); assert.notEqual(winnerIndex, -1);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal((await store.invites(inviter.id)).invitedCount, 1);
  const winner = friends[winnerIndex], winnerToken = initialTokens[winnerIndex];
  for (const [index, result] of attempts.entries()) {
    if (index === winnerIndex) continue;
    assert.equal(result.status, 'rejected');
    if (result.status === 'rejected') assert.ok(errorCode('ROKID_ALREADY_BOUND')(result.reason));
    assert.equal(await qualification(friends[index].id), null);
    assert.equal(await store.hasRokidBinding(friends[index].id), false);
    assert.equal(await store.session(initialTokens[index].hash), null);
  }
  const qualifiedAt = await qualification(winner.id); assert.ok(qualifiedAt);
  await Promise.all(Array.from({ length: 6 }, () => store.bindRokid(winner.id, sharedAccount, rokidToken())));
  assert.equal((await store.invites(inviter.id)).invitedCount, 1); assert.equal(await qualification(winner.id), qualifiedAt);

  // A session insert failure occurs after binding INSERT. Both the binding and
  // referral event must roll back, rather than counting a failed pairing.
  const other = friends[(winnerIndex + 1) % friends.length];
  await assert.rejects(store.bindRokid(other.id, hash(appId + '-rollback-rokid'), { ...rokidToken(), hash: winnerToken.hash }),
    (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY');
  assert.equal(await store.hasRokidBinding(other.id), false); assert.equal(await qualification(other.id), null);
  assert.equal((await store.invites(inviter.id)).invitedCount, 1);
  const otherToken = rokidToken(); await store.bindRokid(other.id, hash(appId + '-other-rokid'), otherToken);
  assert.equal((await store.invites(inviter.id)).invitedCount, 2);

  const actor = await store.session(winnerToken.hash); assert.ok(actor);
  await store.unbindRokid(winner.id, actor);
  assert.equal((await store.invites(inviter.id)).invitedCount, 2); assert.equal(await qualification(winner.id), qualifiedAt);
  const reboundToken = rokidToken(); await store.bindRokid(winner.id, hash(appId + '-rebound-rokid'), reboundToken);
  assert.equal((await store.invites(inviter.id)).invitedCount, 2); assert.equal(await qualification(winner.id), qualifiedAt);
  const rebound = await store.session(reboundToken.hash); assert.ok(rebound);
  const id = await run(winner, rebound); await store.finishRun(id, winner.id, rebound.hash, metrics);
  await store.voidRun(id, 'void is unrelated to invitation binding event', hash('test-referral-admin'));
  assert.equal((await store.invites(inviter.id)).invitedCount, 2); assert.equal(await qualification(winner.id), qualifiedAt);
});

test('real MySQL binding backfill is idempotent and requires verified phone plus durable binding evidence', async () => {
  const inviter = await user('backfill-inviter'), code = (await store.invites(inviter.id)).inviteCode;
  const create = (name: string) => user('backfill-' + name, code);
  const [rokid, legacy, existing, phoneOnly, miniOnly, adminOnly, notVerified, noPhone, loginOnly] =
    await Promise.all(['rokid', 'legacy', 'existing', 'phone-only', 'mini-only', 'admin-only', 'not-verified', 'no-phone', 'login-only'].map(create));
  await Promise.all([rokid, legacy, existing, phoneOnly, miniOnly, adminOnly].map(friend => store.updatePhone(friend.id, '+8613800138000')));
  await pool.execute('UPDATE game_user SET phone=?,phone_verified_at=NULL WHERE id=?', ['+8613800138000', notVerified.id]);
  await pool.execute('INSERT INTO game_rokid_binding(id,account_hash,user_id) VALUES (?,?,?)', [randomBytes(16).toString('hex'), hash(appId + '-historical-rokid'), rokid.id]);
  await pool.execute('INSERT INTO game_rokid_binding(id,account_hash,user_id) VALUES (?,?,?)', [randomBytes(16).toString('hex'), hash(appId + '-unverified-rokid'), noPhone.id]);
  await rawHistoricalSession(legacy, 'device', true);
  await rawHistoricalSession(existing, 'device', true);
  await rawHistoricalSession(miniOnly, 'mini');
  await rawHistoricalSession(adminOnly, 'admin');
  await rawHistoricalSession(notVerified, 'device', true);
  await rawHistoricalSession(noPhone, 'device', true);
  const preservedTimestamp = '2026-01-02 03:04:05';
  await pool.execute('UPDATE game_referral SET qualified_at=? WHERE invitee_id=?', [preservedTimestamp, existing.id]);
  assert.equal((await store.invites(inviter.id)).invitedCount, 1);
  await migrate(store);
  assert.equal((await store.invites(inviter.id)).invitedCount, 3);
  const rokidTime = await qualification(rokid.id), legacyTime = await qualification(legacy.id);
  assert.ok(rokidTime); assert.ok(legacyTime); assert.equal(await qualification(existing.id), preservedTimestamp);
  for (const friend of [phoneOnly, miniOnly, adminOnly, notVerified, noPhone, loginOnly]) assert.equal(await qualification(friend.id), null);
  await migrate(store);
  assert.equal((await store.invites(inviter.id)).invitedCount, 3);
  assert.equal(await qualification(rokid.id), rokidTime); assert.equal(await qualification(legacy.id), legacyTime);
  assert.equal(await qualification(existing.id), preservedTimestamp);
  for (const friend of [phoneOnly, miniOnly, adminOnly, notVerified, noPhone, loginOnly]) assert.equal(await qualification(friend.id), null);
});
