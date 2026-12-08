import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { before, after, test } from 'node:test';
import mysql from 'mysql2/promise';
import { MysqlStore } from '../../src/store.ts';
import { migrate } from '../../src/migrate.ts';
import { hash, type User, type Session, type Metrics } from '../../src/domain.ts';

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
async function run(owner: User, eye: Session) { const id = await store.createRun(owner.id, eye.hash); runIds.push(id); return id; }
const metrics: Metrics = { score: 250, attempted: 2, cleared: 2, maxCombo: 2, perfects: 0, durationMs: 1000 };
before(async () => { assert.equal((await store.rows('SELECT DATABASE() AS db'))[0].db, 'leqi_test'); await migrate(store); });
after(async () => {
  try {
    if (runIds.length) await pool.execute('DELETE FROM game_admin_audit WHERE target_id IN (' + runIds.map(() => '?').join(',') + ')', runIds);
    const ids = [...userIds];
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      await pool.execute('DELETE FROM game_referral WHERE invitee_id IN (' + placeholders + ') OR inviter_id IN (' + placeholders + ')', [...ids, ...ids]);
      await pool.execute('DELETE FROM game_invite_code WHERE user_id IN (' + placeholders + ')', ids);
      for (const table of ['game_best', 'game_run', 'game_session']) await pool.execute('DELETE FROM ' + table + ' WHERE user_id IN (' + placeholders + ')', ids);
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

test('real MySQL first valid device completion qualifies once across concurrent games, retry and void', async () => {
  const inviter = await user('qualified-inviter'), code = (await store.invites(inviter.id)).inviteCode;
  const friend = await user('qualified-friend', code);
  assert.equal((await store.invites(inviter.id)).invitedCount, 0);
  // Even a direct invalid store caller cannot qualify an unverified phone.
  const unverifiedEye = await device(friend), unverifiedRun = await run(friend, unverifiedEye);
  await store.finishRun(unverifiedRun, friend.id, unverifiedEye.hash, metrics);
  assert.equal((await store.invites(inviter.id)).invitedCount, 0);
  await store.updatePhone(friend.id, '+8613800138000');
  const eye = await device(friend), first = await run(friend, eye), second = await run(friend, eye);
  assert.equal((await store.invites(inviter.id)).invitedCount, 0);
  await Promise.all([store.finishRun(first, friend.id, eye.hash, metrics), store.finishRun(first, friend.id, eye.hash, metrics), store.finishRun(second, friend.id, eye.hash, { ...metrics, score: 300 })]);
  assert.equal((await store.invites(inviter.id)).invitedCount, 1);
  const qualifiedAt = (await store.rows('SELECT qualified_at FROM game_referral WHERE invitee_id=?', [friend.id]))[0].qualified_at;
  await store.finishRun(first, friend.id, eye.hash, metrics);
  await store.voidRun(first, 'first-entry qualification is an event', hash('test-referral-admin'));
  await store.voidRun(second, 'all visible game scores voided', hash('test-referral-admin'));
  await store.voidRun(unverifiedRun, 'remove pre-authorization direct-store fixture', hash('test-referral-admin'));
  assert.equal((await store.invites(inviter.id)).invitedCount, 1);
  assert.equal((await store.rows('SELECT qualified_at FROM game_referral WHERE invitee_id=?', [friend.id]))[0].qualified_at, qualifiedAt);
  assert.equal((await store.users(100)).find(row => row.id === inviter.id)!.invitedCount, 1);
});
