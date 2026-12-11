import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import mysql from 'mysql2/promise';
import { createApp } from '../../src/app.ts';
import { MysqlStore } from '../../src/store.ts';
import { migrate } from '../../src/migrate.ts';
import { ApiError, GAME_ID, hash, secret, type User } from '../../src/domain.ts';
import { MemoryTickets, TestWeChat } from '../support/memory.ts';

const host = process.env.TEST_MYSQL_HOST || '127.0.0.1', database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host)); assert.equal(database, 'leqi_test');
const port = Number(process.env.TEST_MYSQL_PORT || 13316); assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const pool = mysql.createPool({ host, port, database, user: process.env.TEST_MYSQL_USER || 'leqi_test',
  password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password', charset: 'utf8mb4', timezone: 'Z',
  dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, connectionLimit: 12, connectTimeout: 2000 });
const store = new MysqlStore(pool), namespace = 'campaign_record_' + randomBytes(8).toString('hex'), ids = new Set<string>();
const record = (maxCleared = 0) => ({ maxStageReached: maxCleared + 1, maxCleared });
const errorCode = (code: string) => (error: unknown) => error instanceof ApiError && error.code === code;
async function bind(user: User, label: string) {
  const token = secret(), expiresAt = new Date(Date.now() + 600_000).toISOString();
  await store.bindDevice(user.id, hash(namespace + ':' + label), { hash: hash(token), expiresAt });
  const actor = await store.session(hash(token)); assert.ok(actor); return { token, actor };
}
async function owner(name: string) {
  const user = await store.login(namespace, name); ids.add(user.id); await store.updatePhone(user.id, '+8613800138000');
  return { user, ...await bind(user, name) };
}
before(async () => {
  assert.equal((await store.rows('SELECT DATABASE() AS db'))[0].db, 'leqi_test');
  await Promise.all(Array.from({ length: 3 }, () => migrate(store)));
});
after(async () => {
  try {
    const users = [...ids];
    if (users.length) {
      const placeholders = users.map(() => '?').join(',');
      for (const table of ['game_campaign_record', 'game_minigame_record', 'game_campaign_progress', 'game_session', 'game_device_binding', 'game_rokid_binding', 'game_invite_code'])
        await pool.execute(`DELETE FROM ${table} WHERE user_id IN (${placeholders})`, users);
      await pool.execute(`DELETE FROM game_user WHERE id IN (${placeholders})`, users);
    }
  } finally { await pool.end(); }
});

test('campaign-record migration preserves existing aggregates and rejects impossible completed finales', async () => {
  const { user, actor } = await owner('migration');
  assert.equal(await store.campaignRecord(user.id), null);
  const initial = await store.saveCampaignRecord(user.id, actor, record());
  assert.deepEqual({ maxStageReached: initial.maxStageReached, maxCleared: initial.maxCleared }, record());
  await Promise.all(Array.from({ length: 3 }, () => migrate(store)));
  assert.deepEqual(await store.campaignRecord(user.id), initial);
  const index = await store.rows('SHOW INDEX FROM game_campaign_record WHERE Key_name=?', ['PRIMARY']);
  assert.deepEqual(index.map(row => row.Column_name), ['user_id', 'game_id']);
  assert.ok(index.every(row => Number(row.Non_unique) === 0));
  await assert.rejects(pool.execute('UPDATE game_campaign_record SET max_stage_reached=41,max_cleared=40 WHERE user_id=?', [user.id]));
  await assert.rejects(pool.execute('UPDATE game_campaign_record SET max_stage_reached=5,max_cleared=1 WHERE user_id=?', [user.id]));
  assert.deepEqual(await store.campaignRecord(user.id), initial);
});

test('concurrent maximum merges retain one record and only advancing progress changes its timestamp', async () => {
  const { user, actor } = await owner('concurrent');
  await store.saveCampaignRecord(user.id, actor, record());
  await pool.execute("UPDATE game_campaign_record SET updated_at='2000-01-01 00:00:00.000' WHERE user_id=?", [user.id]);
  const results = await Promise.all([0, 9, 2, 39, 8, 19, 1, 12].map(cleared => store.saveCampaignRecord(user.id, actor, record(cleared))));
  assert.ok(results.every(value => value.maxStageReached === value.maxCleared + 1));
  const best = await store.campaignRecord(user.id); assert.ok(best);
  assert.equal(best.maxStageReached, 40); assert.equal(best.maxCleared, 39); assert.notEqual(best.updatedAt, '2000-01-01T00:00:00.000Z');
  const repeats = await Promise.all([19, 0, 8, 39].map(cleared => store.saveCampaignRecord(user.id, actor, record(cleared))));
  assert.ok(repeats.every(value => JSON.stringify(value) === JSON.stringify(best)));
  assert.equal((await store.rows('SELECT 1 FROM game_campaign_record WHERE user_id=?', [user.id])).length, 1);
});

test('aggregate records neither import nor modify legacy saves, challenge scores or collection records', async () => {
  const { user, actor } = await owner('legacy');
  const state = { version: 1 as const, seed: 0, loop: 1, chapter: 1, offset: 19, lives: 1, score: 19,
    scoreRule: 'cleared-boss-v1' as const,
    scoring: { points: 19, combo: 19, maxCombo: 19, perfects: 0, cleared: 19, bossCleared: 0, attempted: 19 } };
  const legacy = await store.saveCampaign(user.id, actor, { revision: 0, mutationId: secret().slice(0, 32), state });
  assert.equal(await store.campaignRecord(user.id), null, 'old offset nineteen never becomes a new aggregate');
  const aggregate = await store.saveCampaignRecord(user.id, actor, record(5));
  assert.deepEqual(await store.campaign(user.id, actor), legacy);
  const profile = await store.personalStats(user.id);
  assert.deepEqual(profile.campaignRecord, aggregate);
  assert.deepEqual(profile.campaignProgress, { loop: 1, chapter: 1, offset: 19 });
  assert.equal((await store.minigames(user.id))[0].unlocked, false);
  assert.equal((await store.rows('SELECT 1 FROM game_run WHERE user_id=?', [user.id])).length, 0);
  assert.equal((await store.rows('SELECT 1 FROM game_best WHERE user_id=?', [user.id])).length, 0);
  assert.equal((await store.invites(user.id)).invitedCount, 0);
});

test('same-account rebind and replacement restore both independent histories, but stale or foreign actors cannot write', async () => {
  const alice = await owner('alice'), bob = await owner('bob');
  const history = await store.saveCampaignRecord(alice.user.id, alice.actor, record(7));
  const flight = await store.saveMinigameRecord(alice.user.id, alice.actor, 'endless-flight', 52);
  const game = await store.saveMinigameRecord(alice.user.id, alice.actor, 'endless-descent', 123);
  await assert.rejects(store.saveCampaignRecord(alice.user.id, bob.actor, record(19)), errorCode('LOGIN_REQUIRED'));
  const replacement = await bind(alice.user, 'other-device');
  await assert.rejects(store.saveCampaignRecord(alice.user.id, alice.actor, record(19)), errorCode('LOGIN_REQUIRED'));
  assert.deepEqual(await store.campaignRecord(alice.user.id), history); assert.deepEqual(await store.minigames(alice.user.id), [game, flight]);
  assert.equal(await store.campaignRecord(bob.user.id), null);
  await pool.execute('UPDATE game_user SET phone=NULL,phone_verified_at=NULL WHERE id=?', [alice.user.id]);
  await assert.rejects(store.saveCampaignRecord(alice.user.id, replacement.actor, record(19)), errorCode('PHONE_REQUIRED'));
  await store.updatePhone(alice.user.id, '+8613800138000');
  await store.unbindDevice(alice.user.id, replacement.actor);
  const rebound = await bind(alice.user, 'after-unlink');
  assert.deepEqual(await store.saveCampaignRecord(alice.user.id, rebound.actor, record()), history);
  assert.deepEqual(await store.minigames(alice.user.id), [game, flight]);
});

test('record writes recheck revocation and signature upgrades under their transaction lock', async () => {
  const { user, actor } = await owner('signature-race');
  await pool.execute('INSERT INTO game_device_signature(binding_id,request_id) VALUES (?,?)', [actor.deviceBindingId, secret().slice(0, 32)]);
  await assert.rejects(store.saveCampaignRecord(user.id, actor, record()), errorCode('DEVICE_SIGNATURE_REQUIRED'));
  assert.equal(await store.campaignRecord(user.id), null);
  await store.saveCampaignRecord(user.id, actor, record(3), true);
  const scores = [4, 7, 6, 12, 19];
  const requests = scores.map(cleared => store.saveCampaignRecord(user.id, actor, record(cleared), true));
  const results = await Promise.allSettled([...requests, store.unbindDevice(user.id, actor, true)]);
  assert.equal(results.at(-1)?.status, 'fulfilled');
  const accepted = scores.filter((_value, index) => results[index].status === 'fulfilled');
  for (const result of results.slice(0, -1)) if (result.status === 'rejected') assert.ok(errorCode('LOGIN_REQUIRED')(result.reason));
  assert.equal((await store.campaignRecord(user.id))?.maxCleared, Math.max(3, ...accepted));
  await assert.rejects(store.saveCampaignRecord(user.id, actor, record(19), true), errorCode('LOGIN_REQUIRED'));
});

test('private mini record and profile APIs keep user selection in the bearer, including after unbind', async t => {
  const alice = await owner('http-alice'), bob = await owner('http-bob');
  const saved = await store.saveCampaignRecord(alice.user.id, alice.actor, record(8));
  const mini = secret();
  await store.createSession({ hash: hash(mini), kind: 'mini', userId: alice.user.id, agentDeviceId: null, expiresAt: alice.actor.expiresAt });
  const app = createApp({ store, tickets: new MemoryTickets(), wechat: new TestWeChat(), appId: namespace,
    publicOrigin: 'https://leqi.test', adminPassword: 'test-password-at-least-16' });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const req = async (target: string, token: string) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1` + target, { headers: { Authorization: 'Bearer ' + token } });
    return { status: response.status, data: await response.json() };
  };
  const path = '/games/' + GAME_ID + '/campaign-record';
  assert.deepEqual((await req(path + '?userId=' + bob.user.id, mini)).data, { record: saved });
  assert.deepEqual((await req(path + '?userId=' + alice.user.id, bob.token)).data, { record: null });
  assert.deepEqual((await req('/me', mini)).data.campaignRecord, saved);
  assert.equal((await req('/me', mini)).data.campaignProgress, null);
  await store.unbindDevice(alice.user.id, alice.actor);
  assert.equal((await req(path, alice.token)).status, 401);
  assert.deepEqual((await req(path, mini)).data, { record: saved });
  assert.deepEqual((await req('/me', mini)).data.campaignRecord, saved);
});
