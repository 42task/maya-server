import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import mysql from 'mysql2/promise';
import { createApp } from '../../src/app.ts';
import { MysqlStore } from '../../src/store.ts';
import { migrate } from '../../src/migrate.ts';
import { ApiError, GAME_ID, hash, secret, type Session, type User } from '../../src/domain.ts';
import { minigameRecord } from '../../src/minigames.ts';
import { DevicePairingStore } from '../../src/device-pairing-store.ts';
import { deviceBodyDigest, deviceKey } from '../../src/device-security.ts';
import { RedisTickets } from '../../src/tickets.ts';
import { MemoryTickets, TestWeChat } from '../support/memory.ts';

// Never inherit production MYSQL_* settings: only this computer's disposable
// test database and test Redis are allowed, including when dotenv is imported.
const host = process.env.TEST_MYSQL_HOST || '127.0.0.1';
const database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host)); assert.equal(database, 'leqi_test');
const port = Number(process.env.TEST_MYSQL_PORT || 13316);
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const pool = mysql.createPool({ host, port, database, user: process.env.TEST_MYSQL_USER || 'leqi_test',
  password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password', charset: 'utf8mb4', timezone: 'Z',
  dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, connectionLimit: 12, connectTimeout: 2000 });
const store = new MysqlStore(pool), namespace = 'minigames_' + randomBytes(8).toString('hex'), userIds = new Set<string>();
const errorCode = (code: string) => (error: unknown) => error instanceof ApiError && error.code === code;

async function bind(user: User, label: string) {
  const token = secret(), expiresAt = new Date(Date.now() + 600_000).toISOString();
  await store.bindDevice(user.id, hash(namespace + ':' + label), { hash: hash(token), expiresAt });
  const actor = await store.session(hash(token)); assert.ok(actor);
  return { token, actor };
}
async function owner(name: string) {
  const user = await store.login(namespace, name); userIds.add(user.id);
  await store.updatePhone(user.id, '+8613800138000');
  return { user, ...await bind(user, name) };
}

before(async () => {
  assert.equal((await store.rows('SELECT DATABASE() AS db'))[0].db, 'leqi_test');
  await Promise.all(Array.from({ length: 3 }, () => migrate(store)));
});
after(async () => {
  try {
    const ids = [...userIds];
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      for (const table of ['game_minigame_record', 'game_session', 'game_device_binding', 'game_rokid_binding', 'game_invite_code'])
        await pool.execute(`DELETE FROM ${table} WHERE user_id IN (${placeholders})`, ids);
      await pool.execute(`DELETE FROM game_user WHERE id IN (${placeholders})`, ids);
    }
  } finally { await pool.end(); }
});

test('minigame migration is additive, repeatable and unique per user/game/minigame', async () => {
  const { user, actor } = await owner('migration');
  assert.deepEqual(await store.minigames(user.id), [minigameRecord('endless-descent', null, null), minigameRecord('endless-flight', null, null)]);
  const zero = await store.saveMinigameRecord(user.id, actor, 'endless-descent', 0);
  assert.equal(zero.unlocked, true); assert.equal(zero.bestScore, 0);
  const profile = await store.user(user.id);
  await Promise.all(Array.from({ length: 3 }, () => migrate(store)));
  assert.deepEqual(await store.minigames(user.id), [zero, minigameRecord('endless-flight', null, null)]); assert.deepEqual(await store.user(user.id), profile);
  const index = await store.rows('SHOW INDEX FROM game_minigame_record WHERE Key_name=?', ['PRIMARY']);
  assert.deepEqual(index.map(row => row.Column_name), ['user_id', 'game_id', 'minigame_id']);
  assert.ok(index.every(row => Number(row.Non_unique) === 0));
  await assert.rejects(pool.execute(`INSERT INTO game_minigame_record(user_id,game_id,minigame_id,best_score)
    VALUES (?,?,?,0)`, [user.id, GAME_ID, 'endless-descent']), (error: any) => error.code === 'ER_DUP_ENTRY');
  await assert.rejects(pool.execute('UPDATE game_minigame_record SET best_score=1000001 WHERE user_id=?', [user.id]));
  assert.deepEqual(await store.minigames(user.id), [zero, minigameRecord('endless-flight', null, null)]);
});

test('concurrent first writes and replays keep one unlock timestamp and monotonically raise the best', async () => {
  const { user, actor } = await owner('concurrent');
  const scores = [0, 200, 17, 999, 1, 99, 999, 10, 0, 88];
  const records = await Promise.all(scores.map(score => store.saveMinigameRecord(user.id, actor, 'endless-descent', score)));
  assert.equal(new Set(records.map(record => record.unlockedAt)).size, 1);
  const best = (await store.minigames(user.id))[0]; assert.equal(best.bestScore, 999);
  assert.equal((await store.rows('SELECT 1 FROM game_minigame_record WHERE user_id=?', [user.id])).length, 1);
  const repeats = await Promise.all(Array.from({ length: 10 }, () => store.saveMinigameRecord(user.id, actor, 'endless-descent', 2)));
  assert.ok(repeats.every(record => JSON.stringify(record) === JSON.stringify(best)));
  const maximum = await store.saveMinigameRecord(user.id, actor, 'endless-descent', 1_000_000);
  assert.equal(maximum.bestScore, 1_000_000); assert.equal(maximum.unlockedAt, best.unlockedAt);
});

test('records remain account-owned across replacement, revocation and unlink while rankings stay untouched', async () => {
  const alice = await owner('alice'), bob = await owner('bob');
  const saved = await store.saveMinigameRecord(alice.user.id, alice.actor, 'endless-descent', 120);
  assert.equal((await store.minigames(bob.user.id))[0].unlocked, false);
  await assert.rejects(store.saveMinigameRecord(alice.user.id, bob.actor, 'endless-descent', 999), errorCode('LOGIN_REQUIRED'));
  const replacement = await bind(alice.user, 'replacement');
  await assert.rejects(store.saveMinigameRecord(alice.user.id, alice.actor, 'endless-descent', 999), errorCode('LOGIN_REQUIRED'));
  assert.deepEqual(await store.minigames(alice.user.id), [saved, minigameRecord('endless-flight', null, null)]);
  await pool.execute('UPDATE game_user SET phone=NULL,phone_verified_at=NULL WHERE id=?', [alice.user.id]);
  await assert.rejects(store.saveMinigameRecord(alice.user.id, replacement.actor, 'endless-descent', 121), errorCode('PHONE_REQUIRED'));
  await store.updatePhone(alice.user.id, '+8613800138000');
  await store.unbindDevice(alice.user.id, replacement.actor);
  await assert.rejects(store.saveMinigameRecord(alice.user.id, replacement.actor, 'endless-descent', 999), errorCode('LOGIN_REQUIRED'));
  const rebound = await bind(alice.user, 'rebound');
  assert.deepEqual(await store.saveMinigameRecord(alice.user.id, rebound.actor, 'endless-descent', 0), saved);
  assert.equal((await store.rows('SELECT 1 FROM game_run WHERE user_id=?', [alice.user.id])).length, 0);
  assert.equal((await store.rows('SELECT 1 FROM game_best WHERE user_id=?', [alice.user.id])).length, 0);
  assert.equal((await store.rows('SELECT 1 FROM game_campaign_progress WHERE user_id=?', [alice.user.id])).length, 0);
  assert.equal((await store.invites(alice.user.id)).invitedCount, 0);
});

test('concurrent unlink and record writes serialize, and the revoked actor can never submit afterward', async () => {
  const { user, actor } = await owner('unlink-race');
  const scores = Array.from({ length: 12 }, (_, index) => index + 1);
  const writes = scores.map(score => store.saveMinigameRecord(user.id, actor, 'endless-descent', score));
  const outcomes = await Promise.allSettled([...writes, store.unbindDevice(user.id, actor)]);
  assert.equal(outcomes.at(-1)?.status, 'fulfilled');
  const accepted = scores.filter((_score, index) => outcomes[index].status === 'fulfilled');
  for (const result of outcomes.slice(0, -1)) if (result.status === 'rejected') assert.ok(errorCode('LOGIN_REQUIRED')(result.reason));
  const record = (await store.minigames(user.id))[0];
  assert.equal(record.bestScore, accepted.length ? Math.max(...accepted) : null);
  await assert.rejects(store.saveMinigameRecord(user.id, actor, 'endless-descent', 1000), errorCode('LOGIN_REQUIRED'));
  assert.deepEqual((await store.minigames(user.id))[0], record);
});

test('Admin user collections are loaded by one batch query rather than one query per user', async () => {
  const alice = await owner('admin-alice'), bob = await owner('admin-bob'), locked = await owner('admin-locked');
  const zero = await store.saveMinigameRecord(alice.user.id, alice.actor, 'endless-descent', 0);
  const high = await store.saveMinigameRecord(bob.user.id, bob.actor, 'endless-descent', 250);
  const queries: string[] = [], rows = store.rows.bind(store);
  store.rows = async (...args: Parameters<MysqlStore['rows']>) => { queries.push(args[0]); return rows(...args); };
  let list;
  try { list = await store.users(100); } finally { store.rows = rows; }
  assert.equal(queries.length, 2);
  assert.equal(queries.filter(query => query.includes('game_minigame_record')).length, 1);
  assert.deepEqual(list.find(user => user.id === alice.user.id)?.minigameRecords, [zero]);
  assert.deepEqual(list.find(user => user.id === bob.user.id)?.minigameRecords, [high]);
  assert.deepEqual(list.find(user => user.id === locked.user.id)?.minigameRecords, []);
});

test('MySQL rechecks a signed binding after the caller has already loaded an unsigned actor', async () => {
  const { user, actor } = await owner('signature-upgrade-race');
  await pool.execute('INSERT INTO game_device_signature(binding_id,request_id) VALUES (?,?)', [actor.deviceBindingId, secret().slice(0, 32)]);
  await assert.rejects(store.saveMinigameRecord(user.id, actor, 'endless-descent', 1), errorCode('DEVICE_SIGNATURE_REQUIRED'));
  assert.equal((await store.minigames(user.id))[0].unlocked, false);
  assert.equal((await store.saveMinigameRecord(user.id, actor, 'endless-descent', 0, true)).bestScore, 0);
});

test('real MySQL collection HTTP uses signed writes and Redis replay protection, with private mini reads', async t => {
  const ownerValue = await owner('http'), foreign = await owner('http-other');
  const redisUrl = new URL(process.env.TEST_REDIS_URL || 'redis://127.0.0.1:16386');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(redisUrl.hostname));
  const redis = new RedisTickets(redisUrl.href); await redis.connect();
  t.after(() => redis.client.close());
  const masterKey = randomBytes(32), publicOrigin = 'https://leqi.test';
  await pool.execute('INSERT INTO game_device_signature(binding_id,request_id) VALUES (?,?)', [ownerValue.actor.deviceBindingId, secret().slice(0, 32)]);
  const mini = secret();
  await store.createSession({ hash: hash(mini), kind: 'mini', userId: ownerValue.user.id, agentDeviceId: null, expiresAt: ownerValue.actor.expiresAt });
  const app = createApp({ store, tickets: new MemoryTickets(), wechat: new TestWeChat(), appId: namespace,
    publicOrigin, adminPassword: 'integration-password-at-least-16', deviceSecurity: {
      repository: new DevicePairingStore(store), masterKey, requireSignatures: true,
      reserveNonce: redis.reserveDeviceNonce.bind(redis),
    } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const basePath = '/games/' + GAME_ID + '/minigames', path = basePath + '/endless-descent/record';
  const sign = (raw: string, target = path) => {
    const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString('hex');
    const proof = createHmac('sha256', deviceKey(masterKey, ownerValue.actor.deviceBindingId!)).update(JSON.stringify([
      'leqi-device-v1', publicOrigin, 'PUT', '/api/v1' + target, deviceBodyDigest(Buffer.from(raw)),
      ownerValue.actor.deviceBindingId, timestamp, nonce,
    ])).digest('hex');
    return { 'X-Device-Timestamp': timestamp, 'X-Device-Nonce': nonce, 'X-Device-Signature': proof };
  };
  const req = async (target: string, token: string, body?: string, proof: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1` + target, {
      method: body === undefined ? 'GET' : 'PUT', headers: { Authorization: 'Bearer ' + token, ...proof,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body,
    });
    return { status: response.status, data: await response.json() };
  };
  const raw = JSON.stringify({ score: 0 }), proof = sign(raw);
  assert.equal((await req(path, ownerValue.token, raw)).data.error.code, 'DEVICE_SIGNATURE_REQUIRED');
  assert.equal((await req(path, mini, raw, proof)).status, 401);
  const zero = await req(path, ownerValue.token, raw, proof); assert.equal(zero.status, 200); assert.equal(zero.data.bestScore, 0);
  assert.equal((await req(path, ownerValue.token, raw, proof)).data.error.code, 'DEVICE_SIGNATURE_REPLAY');
  assert.equal((await req(path, ownerValue.token, JSON.stringify({ score: 999 }), sign(raw))).data.error.code, 'DEVICE_SIGNATURE_INVALID');
  const high = JSON.stringify({ score: 205 });
  const saved = await req(path, ownerValue.token, high, sign(high)); assert.equal(saved.data.bestScore, 205);
  assert.equal(saved.data.unlockedAt, zero.data.unlockedAt);
  assert.deepEqual((await req(basePath + '?userId=' + foreign.user.id, mini)).data.items, [saved.data, minigameRecord('endless-flight', null, null)]);
  assert.equal((await req(basePath + '?userId=' + ownerValue.user.id, foreign.token)).data.items[0].unlocked, false);
  await store.revoke(ownerValue.actor.hash);
  assert.equal((await req(path, ownerValue.token, high, sign(high))).status, 401);
  assert.deepEqual((await req(basePath, mini)).data.items, [saved.data, minigameRecord('endless-flight', null, null)]);
});
