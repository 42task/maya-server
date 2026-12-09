import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import mysql from 'mysql2/promise';
import { randomBytes } from 'node:crypto';
import { MysqlStore } from '../../src/store.ts';
import { migrate } from '../../src/migrate.ts';
import { ApiError, GAME_ID, hash, secret, type Session, type User } from '../../src/domain.ts';
import { emptyCampaign, type CampaignState, type CampaignUpdate } from '../../src/campaign.ts';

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
async function owner(name: string, appId = namespace) {
  const user = await store.login(appId, name); users.add(user.id); await store.updatePhone(user.id, '+8613800138000');
  return { user, actor: await bind(user, name) };
}
async function mini(user: User): Promise<Session> {
  const session: Session = { hash: hash(secret()), userId: user.id, kind: 'mini', agentDeviceId: null, expiresAt: new Date(Date.now() + 600000).toISOString() };
  await store.createSession(session);
  return session;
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
      for (const table of ['game_campaign_leaderboard_participation', 'game_campaign_progress', 'game_admin_authority', 'game_session', 'game_device_binding', 'game_rokid_binding']) {
        await pool.execute(`DELETE FROM ${table} WHERE user_id IN (${placeholders})`, ids);
      }
      await pool.execute(`DELETE FROM game_user WHERE id IN (${placeholders})`, ids);
    }
  } finally { await pool.end(); }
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

test('MySQL campaign ranking honors opt-in, exact position ties, permanent staff exclusion and AppID privacy', async () => {
  const higher = await owner('board-higher'), tied = await owner('board-tied'), lower = await owner('board-lower');
  const chapter = await owner('board-chapter'), offset = await owner('board-offset');
  const hidden = await owner('board-private'), staff = await owner('board-staff'), outside = await owner('board-foreign', namespace + '_x');
  const waiting = await owner('board-waiting');
  const set = async (value: Awaited<ReturnType<typeof owner>>, joined = true, appId = namespace) =>
    store.setCampaignLeaderboardParticipation(appId, value.user.id, await mini(value.user), joined);
  const save = async (value: Awaited<ReturnType<typeof owner>>, loop: number, chapter: number, offset: number) =>
    store.saveCampaign(value.user.id, value.actor, update(0, { ...fresh(), loop, chapter, offset }));
  await save(higher, 11, 0, 1);
  await save(tied, 11, 0, 1);
  await save(lower, 10, 8, 8);
  await save(chapter, 10, 7, 9);
  const offsetSave = await save(offset, 10, 7, 7);
  await save(hidden, 15, 8, 9);
  await save(outside, 20, 8, 8);
  await save(staff, 22, 0, 0);
  assert.deepEqual(await store.campaignLeaderboard(namespace, null, 50), { items: [], me: null, participating: false });

  const tiedMini = await mini(tied.user);
  assert.ok((await Promise.all(Array.from({ length: 5 }, () =>
    store.setCampaignLeaderboardParticipation(namespace, tied.user.id, tiedMini, true)))).every(result => result.joined));
  await Promise.all([higher, lower, chapter, offset, staff, waiting].map(value => set(value)));
  await set(outside, true, namespace + '_x');
  await pool.execute('INSERT INTO game_admin_authority(appid,user_id,active) VALUES (?,?,0)', [namespace, staff.user.id]);
  await assert.rejects(set(staff), errorCode('CAMPAIGN_LEADERBOARD_STAFF'));
  await assert.rejects(set(outside), errorCode('LOGIN_REQUIRED'));
  await assert.rejects(store.campaignLeaderboard(namespace, outside.user.id, 50), errorCode('LOGIN_REQUIRED'));

  const board = await store.campaignLeaderboard(namespace, offset.user.id, 4);
  assert.deepEqual(board.items.map(row => [row.userId, row.rank]), [[higher.user.id, 1], [tied.user.id, 1], [lower.user.id, 3], [chapter.user.id, 4]]);
  assert.deepEqual(board.me, { rank: 5, userId: offset.user.id, nickname: offset.user.nickname, avatarUrl: null, loop: 10, chapter: 7, offset: 7 });
  assert.equal(board.participating, true);
  const pending = await store.campaignLeaderboard(namespace, waiting.user.id, 1);
  assert.equal(pending.participating, true); assert.equal(pending.me, null);
  assert.equal((await store.campaignLeaderboard(namespace, staff.user.id, 1)).me, null);
  assert.equal((await store.campaignLeaderboard(namespace + '_x', null, 50)).items[0].userId, outside.user.id);
  await assert.rejects(store.setCampaignLeaderboardParticipation(namespace, offset.user.id, offset.actor, true), errorCode('LOGIN_REQUIRED'));
  await pool.execute('UPDATE game_user SET phone=NULL,phone_verified_at=NULL WHERE id=?', [offset.user.id]);
  assert.deepEqual(await set(offset, false), { joined: false });
  assert.deepEqual(await set(staff, false), { joined: false });
  assert.equal((await store.campaignLeaderboard(namespace, offset.user.id, 50)).participating, false);
  await store.updatePhone(offset.user.id, '+8613800138000');
  await migrate(store);
  assert.deepEqual(await store.campaign(offset.user.id, offset.actor), offsetSave);
  assert.deepEqual((await store.campaignLeaderboard(namespace, null, 50)).items.map(row => row.userId),
    [higher.user.id, tied.user.id, lower.user.id, chapter.user.id]);
});
