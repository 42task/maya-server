import assert from 'node:assert/strict';
import { once } from 'node:events';
import { before, after, test } from 'node:test';
import mysql from 'mysql2/promise';
import { randomBytes } from 'node:crypto';
import { MysqlStore } from '../../src/store.ts';
import { migrate } from '../../src/migrate.ts';
import { ApiError, GAME_ID, hash, secret, type Session, type User } from '../../src/domain.ts';
import { emptyCampaign, type CampaignState, type CampaignUpdate } from '../../src/campaign.ts';
import { createApp } from '../../src/app.ts';
import { MemoryTickets, TestWeChat } from '../support/memory.ts';

const host = process.env.TEST_MYSQL_HOST || '127.0.0.1', database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host)); assert.equal(database, 'leqi_test');
const port = Number(process.env.TEST_MYSQL_PORT || 13316); assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const pool = mysql.createPool({ host, port, database, user: process.env.TEST_MYSQL_USER || 'leqi_test',
  password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password', charset: 'utf8mb4', timezone: 'Z',
  dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, connectionLimit: 12, connectTimeout: 2000 });
const store = new MysqlStore(pool), namespace = 'campaign_' + randomBytes(8).toString('hex'), users = new Set<string>();
const fresh = (): CampaignState => ({ version: 1, seed: 0, loop: 1, chapter: 0, offset: 0, lives: 4, score: 0,
  scoreRule: 'cleared-boss-v1', scoring: { points: 0, combo: 0, maxCombo: 0, perfects: 0, cleared: 0, bossCleared: 0, attempted: 0 } });
const update = (revision = 0, state = fresh()): CampaignUpdate => ({ revision, mutationId: secret().slice(0, 32), state });
const errorCode = (code: string) => (error: unknown) => error instanceof ApiError && error.code === code;
async function bind(user: User, label: string) {
  const token = { hash: hash(secret()), expiresAt: new Date(Date.now() + 600000).toISOString() };
  await store.bindDevice(user.id, hash(namespace + ':' + label), token);
  const actor = await store.session(token.hash); assert.ok(actor); return actor;
}
async function owner(name: string) {
  const user = await store.login(namespace, name); users.add(user.id); await store.updatePhone(user.id, '+8613800138000');
  return { user, actor: await bind(user, name) };
}

before(async () => {
  assert.equal((await store.rows('SELECT DATABASE() AS db'))[0].db, 'leqi_test');
  await Promise.all(Array.from({ length: 3 }, () => migrate(store)));
});
after(async () => {
  try {
    const ids = [...users];
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      await pool.execute(`DELETE FROM game_share_like WHERE owner_id IN (${placeholders}) OR liker_id IN (${placeholders})`, [...ids, ...ids]);
      for (const table of ['game_campaign_progress', 'game_invite_code', 'game_session', 'game_device_binding', 'game_rokid_binding']) {
        await pool.execute(`DELETE FROM ${table} WHERE user_id IN (${placeholders})`, ids);
      }
      await pool.execute(`DELETE FROM game_user WHERE id IN (${placeholders})`, ids);
    }
  } finally { await pool.end(); }
});

test('mini profile returns only its own MySQL campaign summary and cumulative likes', async t => {
  const alice = await owner('profile-alice'), bob = await owner('profile-bob');
  const app = createApp({ store, tickets: new MemoryTickets(), wechat: new TestWeChat(), appId: namespace,
    publicOrigin: 'https://leqi.test', adminPassword: 'fixture-password-at-least-16' });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  async function request(path: string, token?: string) {
    return fetch(`http://127.0.0.1:${address.port}/api/v1${path}`, {
      headers: token ? { Authorization: 'Bearer ' + token } : {},
    });
  }
  async function miniToken(userId: string) {
    const token = secret();
    await store.createSession({ hash: hash(token), kind: 'mini', userId, agentDeviceId: null, expiresAt: alice.actor.expiresAt });
    return token;
  }
  const aliceToken = await miniToken(alice.user.id), bobToken = await miniToken(bob.user.id);
  const initial = await request('/me', aliceToken); assert.equal(initial.status, 200);
  const before = await initial.json();
  assert.equal(before.likeCount, 0); assert.equal(before.campaignProgress, null);
  const { inviteCode } = await store.invites(alice.user.id);
  await store.likeShare(inviteCode, bob.user.id);
  await store.likeShare(inviteCode, bob.user.id);
  const initialSave = await store.saveCampaign(alice.user.id, alice.actor, update(0, { ...fresh(), seed: 112, loop: 3, offset: 7 }));
  await store.saveCampaign(alice.user.id, alice.actor, update(initialSave.revision, { ...fresh(), seed: 112, loop: 4 }));

  const profile = await request('/me', aliceToken);
  assert.equal(profile.status, 200); assert.equal(profile.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await profile.json(), { ...before, likeCount: 1, campaignProgress: { loop: 4, chapter: 0, offset: 0 } });
  const other = await request('/me?userId=' + alice.user.id, bobToken);
  assert.equal(other.status, 200);
  const otherProfile = await other.json();
  assert.equal(otherProfile.user.id, bob.user.id); assert.equal(otherProfile.likeCount, 0); assert.equal(otherProfile.campaignProgress, null);
  assert.equal((await request('/me')).status, 401);
  assert.equal((await request('/games/' + GAME_ID + '/campaign', aliceToken)).status, 401);
  const current = await store.campaign(alice.user.id, alice.actor);
  const fixedState = { ...fresh(), offset: 19, score: 19,
    scoring: { points: 19, combo: 19, maxCombo: 19, perfects: 0, cleared: 19, bossCleared: 0, attempted: 19 } };
  await store.saveCampaign(alice.user.id, alice.actor, { revision: current.revision,
    mutationId: 'ca19f17e31a9e0010000000000000001', state: fixedState });
  const fixedSummary = { loop: 1, chapter: 0, offset: 19, route: 'fixed-19-v1' };
  assert.deepEqual((await (await request('/me', aliceToken)).json()).campaignProgress, fixedSummary);
  await store.unbindDevice(alice.user.id, alice.actor);
  const unbound = await (await request('/me', aliceToken)).json();
  assert.equal(unbound.bound, false); assert.deepEqual(unbound.campaignProgress, fixedSummary);
});

test('campaign migration is additive, repeatable and unique per user/game', async () => {
  const { user, actor } = await owner('migration'), body = update();
  assert.deepEqual(await store.campaign(user.id, actor), emptyCampaign());
  const original = await store.saveCampaign(user.id, actor, body);
  await Promise.all(Array.from({ length: 3 }, () => migrate(store)));
  assert.deepEqual(await store.campaign(user.id, actor), original);
  const index = await store.rows('SHOW INDEX FROM game_campaign_progress WHERE Key_name=?', ['PRIMARY']);
  assert.deepEqual(index.map(row => row.Column_name), ['user_id', 'game_id']);
  assert.ok(index.every(row => Number(row.Non_unique) === 0));
  assert.equal((await store.rows('SELECT game_id FROM game_campaign_progress WHERE user_id=?', [user.id]))[0].game_id, GAME_ID);
});

test('concurrent first writers serialize without duplicate rows, deadlocks or lost updates', async () => {
  const { user, actor } = await owner('first-cas');
  const updates = Array.from({ length: 10 }, (_, offset) => update(0, { ...fresh(), offset }));
  const results = await Promise.allSettled(updates.map(value => store.saveCampaign(user.id, actor, value)));
  const winner = results.findIndex(result => result.status === 'fulfilled'); assert.notEqual(winner, -1);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  results.forEach((result, index) => { if (index !== winner) {
    assert.equal(result.status, 'rejected'); assert.ok(errorCode('CAMPAIGN_CONFLICT')((result as PromiseRejectedResult).reason));
  } });
  const current = await store.campaign(user.id, actor); assert.equal(current.revision, 1);
  assert.deepEqual(current.state, updates[winner].state);
  assert.equal((await store.rows('SELECT 1 FROM game_campaign_progress WHERE user_id=?', [user.id])).length, 1);
  const replays = await Promise.all(Array.from({ length: 10 }, () => store.saveCampaign(user.id, actor, updates[winner])));
  assert.ok(replays.every(value => JSON.stringify(value) === JSON.stringify(current)));
  await assert.rejects(store.saveCampaign(user.id, actor, { ...updates[winner], state: { ...updates[winner].state, lives: 3 } }), errorCode('CAMPAIGN_CONFLICT'));
  await assert.rejects(store.saveCampaign(user.id, actor, { ...updates[winner], revision: 1 }), errorCode('CAMPAIGN_CONFLICT'));
  assert.deepEqual(await store.campaign(user.id, actor), current);
});

test('concurrent identical first saves and existing-row CAS preserve exactly one revision', async () => {
  const { user, actor } = await owner('idempotent'), first = update();
  const initial = await Promise.all(Array.from({ length: 10 }, () => store.saveCampaign(user.id, actor, first)));
  assert.ok(initial.every(value => value.revision === 1 && value.updatedAt === initial[0].updatedAt));
  const writes = Array.from({ length: 10 }, (_, index) => update(1, { ...fresh(), seed: index + 10, loop: Number.MAX_SAFE_INTEGER }));
  const results = await Promise.allSettled(writes.map(value => store.saveCampaign(user.id, actor, value)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  for (const result of results) if (result.status === 'rejected') assert.ok(errorCode('CAMPAIGN_CONFLICT')(result.reason));
  const current = await store.campaign(user.id, actor); assert.equal(current.revision, 2);
  await assert.rejects(store.saveCampaign(user.id, actor, first), errorCode('CAMPAIGN_CONFLICT'));
  const row = (await store.rows('SELECT * FROM game_campaign_progress WHERE user_id=?', [user.id]))[0];
  assert.match(row.last_mutation_hash, /^[a-f0-9]{64}$/); assert.equal(Number(row.revision), 2);
  assert.deepEqual(await store.campaign(user.id, actor), current);
});

test('account ownership and binding changes govern access while the saved state survives rebind', async () => {
  const alice = await owner('alice'), bob = await owner('bob');
  const saved = await store.saveCampaign(alice.user.id, alice.actor, update());
  assert.deepEqual(await store.campaign(bob.user.id, bob.actor), emptyCampaign());
  await assert.rejects(store.campaign(alice.user.id, bob.actor), errorCode('LOGIN_REQUIRED'));
  const replacement = await bind(alice.user, 'replacement');
  await assert.rejects(store.saveCampaign(alice.user.id, alice.actor, update(1)), errorCode('LOGIN_REQUIRED'));
  assert.deepEqual(await store.campaign(alice.user.id, replacement), saved);
  await pool.execute('UPDATE game_user SET phone=NULL,phone_verified_at=NULL WHERE id=?', [alice.user.id]);
  await assert.rejects(store.campaign(alice.user.id, replacement), errorCode('PHONE_REQUIRED'));
  await store.updatePhone(alice.user.id, '+8613800138000');
  await store.unbindDevice(alice.user.id, replacement);
  await assert.rejects(store.campaign(alice.user.id, replacement), errorCode('LOGIN_REQUIRED'));
  assert.deepEqual(await store.campaign(alice.user.id, await bind(alice.user, 'after-unlink')), saved);
  assert.equal((await store.rows('SELECT 1 FROM game_run WHERE user_id=?', [alice.user.id])).length, 0);
  assert.equal(await store.bestScore(alice.user.id), 0);
});

test('valid legacy Rokid-bound devices can resume, but public device labels and mini sessions cannot', async () => {
  const user = await store.login(namespace, 'rokid'); users.add(user.id); await store.updatePhone(user.id, '+8613800138000');
  const token = { hash: hash(secret()), expiresAt: new Date(Date.now() + 600000).toISOString() };
  await store.bindRokid(user.id, hash(namespace + ':rokid'), token);
  const actor = (await store.session(token.hash))!;
  assert.equal((await store.saveCampaign(user.id, actor, update())).revision, 1);
  for (const kind of ['device', 'mini'] as const) {
    const unbound: Session = { hash: hash(secret()), userId: user.id, kind, agentDeviceId: 'public-device-label', expiresAt: token.expiresAt };
    await store.createSession(unbound);
    await assert.rejects(store.campaign(user.id, unbound), errorCode(kind === 'device' ? 'DEVICE_REQUIRED' : 'LOGIN_REQUIRED'));
  }
});
