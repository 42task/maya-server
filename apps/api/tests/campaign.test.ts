import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { ApiError, GAME_ID, hash, secret, type Session } from '../src/domain.ts';
import { campaignChapterGameCount, campaignState, campaignUpdate, emptyCampaign, type CampaignState } from '../src/campaign.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';

const path = '/games/' + GAME_ID + '/campaign';
const fresh = (): CampaignState => ({ version: 1, seed: 0, loop: 1, chapter: 0, offset: 0, lives: 4, score: 0,
  scoreRule: 'cleared-boss-v1', scoring: { points: 0, combo: 0, maxCombo: 0, perfects: 0, cleared: 0, bossCleared: 0, attempted: 0 } });
const update = (revision = 0, state = fresh()) => ({ revision, mutationId: secret().slice(0, 32), state });

async function fixture(t: TestContext) {
  const store = new MemoryStore(), tickets = new MemoryTickets();
  const app = createApp({ store, tickets, wechat: new TestWeChat(), appId: 'wx-campaign-test',
    publicOrigin: 'https://leqi.test', adminPassword: 'fixture-password-at-least-16' });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  async function req(route = path, { method = 'GET', token, body, raw, contentType = 'application/json' }:
    { method?: string; token?: string; body?: unknown; raw?: string; contentType?: string } = {}) {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1` + route, { method,
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body === undefined && raw === undefined ? {} : { 'Content-Type': contentType }) },
      ...(body === undefined && raw === undefined ? {} : { body: raw ?? JSON.stringify(body) }) });
    return { status: response.status, data: await response.json() };
  }
  async function owner(name: string) {
    const user = await store.login('wx-campaign-test', name); await store.updatePhone(user.id, '+8613800138000');
    const token = secret(); await store.bindDevice(user.id, hash('agent-device:' + name), { hash: hash(token), expiresAt: new Date(Date.now() + 600000).toISOString() });
    const actor = (await store.session(hash(token)))!;
    return { user, token, actor };
  }
  return { store, tickets, req, owner };
}

test('campaign saves belong only to the authenticated WeChat account and never enter ranking', async t => {
  const f = await fixture(t), alice = await f.owner('alice'), bob = await f.owner('bob');
  assert.deepEqual((await f.req(path, { token: alice.token })).data, emptyCampaign());
  const body = update(); body.state.offset = 7; body.state.score = 7;
  body.state.scoring = { points: 7, combo: 7, maxCombo: 7, perfects: 2, cleared: 7, bossCleared: 0, attempted: 7 };
  const saved = await f.req(path, { method: 'PUT', token: alice.token, body });
  assert.equal(saved.status, 200); assert.equal(saved.data.revision, 1);
  assert.deepEqual(saved.data.state, body.state); assert.equal(saved.data.mutationId, body.mutationId);
  assert.ok(Number.isFinite(Date.parse(saved.data.updatedAt)));
  assert.deepEqual((await f.req(path + '?userId=' + alice.user.id, { token: bob.token })).data, emptyCampaign());
  assert.deepEqual((await f.req(path, { token: alice.token })).data, saved.data);
  assert.equal(f.store.attempts.size, 0); assert.equal(await f.store.bestScore(alice.user.id), 0);
  assert.deepEqual((await f.store.leaderboard(alice.user.id, 100)).items, []);
  const replacement = secret();
  await f.store.bindDevice(alice.user.id, hash('replacement'), { hash: hash(replacement), expiresAt: new Date(Date.now() + 600000).toISOString() });
  assert.equal((await f.req(path, { token: alice.token })).status, 401);
  assert.deepEqual((await f.req(path, { token: replacement })).data, saved.data, 'rebind retains the account save');
});

test('campaign revision CAS serializes first writes and replays only the identical last mutation', async t => {
  const f = await fixture(t), owner = await f.owner('cas');
  const writes = Array.from({ length: 8 }, (_, index) => update(0, { ...fresh(), offset: index }));
  const results = await Promise.all(writes.map(body => f.req(path, { method: 'PUT', token: owner.token, body })));
  const winner = results.findIndex(result => result.status === 200); assert.notEqual(winner, -1);
  assert.equal(results.filter(result => result.status === 200).length, 1);
  results.forEach((result, index) => { if (index !== winner) assert.equal(result.data.error.code, 'CAMPAIGN_CONFLICT'); });
  const original = results[winner].data, body = writes[winner];
  const reordered = { state: { ...body.state, scoring: Object.fromEntries(Object.entries(body.state.scoring).reverse()) }, mutationId: body.mutationId, revision: body.revision };
  assert.deepEqual((await f.req(path, { method: 'PUT', token: owner.token, body: reordered })).data, original);
  for (const changed of [{ ...body, revision: 1 }, { ...body, state: { ...body.state, lives: 3 } }, { ...body, mutationId: secret().slice(0, 32) }]) {
    const result = await f.req(path, { method: 'PUT', token: owner.token, body: changed });
    assert.equal(result.status, 409); assert.equal(result.data.error.code, 'CAMPAIGN_CONFLICT');
  }
  const next = await f.req(path, { method: 'PUT', token: owner.token, body: update(1, { ...fresh(), loop: Number.MAX_SAFE_INTEGER }) });
  assert.equal(next.status, 200); assert.equal(next.data.revision, 2);
  assert.equal((await f.req(path, { method: 'PUT', token: owner.token, body })).status, 409, 'an older mutation cannot overwrite a later save');
});

test('mini campaign summary distinguishes historical fixed-route records from the same legacy offset', async t => {
  const f = await fixture(t), owner = await f.owner('fixed-summary');
  const mini = secret();
  await f.store.createSession({ hash: hash(mini), userId: owner.user.id, kind: 'mini', agentDeviceId: null, expiresAt: owner.actor.expiresAt });
  const state = { ...fresh(), offset: 19, score: 19,
    scoring: { points: 19, combo: 19, maxCombo: 19, perfects: 0, cleared: 19, bossCleared: 0, attempted: 19 } };
  const legacy = await f.req(path, { method: 'PUT', token: owner.token, body: update(0, state) });
  assert.equal(legacy.status, 200);
  assert.deepEqual((await f.req('/me', { token: mini })).data.campaignProgress, { loop: 1, chapter: 0, offset: 19 });
  const body = { revision: legacy.data.revision, state, mutationId: 'ca19f17e31a9e0010000000000000001' };
  const current = await f.req(path, { method: 'PUT', token: owner.token, body });
  assert.equal(current.status, 200);
  assert.deepEqual((await f.req('/me', { token: mini })).data.campaignProgress,
    { loop: 1, chapter: 0, offset: 19, route: 'fixed-19-v1' });
  assert.deepEqual(current.data.state, legacy.data.state, 'route metadata preserves the historical saved state');
  assert.deepEqual(await f.store.campaign(owner.user.id, owner.actor), current.data,
    'reading historical profile summaries neither resets nor advances the retained save');
  assert.equal(f.store.attempts.size, 0);
});

test('campaign requires a live bound device, phone authorization and the known game', async t => {
  const f = await fixture(t), owner = await f.owner('access');
  assert.equal((await f.req()).status, 401);
  const mini = secret(); await f.store.createSession({ hash: hash(mini), userId: owner.user.id, kind: 'mini', agentDeviceId: null, expiresAt: owner.actor.expiresAt });
  assert.equal((await f.req(path, { token: mini })).status, 401);
  assert.equal((await f.req('/games/other/campaign', { token: owner.token })).status, 404);
  const legacy = secret(); await f.store.createSession({ hash: hash(legacy), userId: owner.user.id, kind: 'device', agentDeviceId: 'public-id', expiresAt: owner.actor.expiresAt });
  assert.equal((await f.req(path, { token: legacy })).data.error.code, 'DEVICE_REQUIRED');
  owner.user.phone = null;
  assert.equal((await f.req(path, { token: owner.token })).data.error.code, 'PHONE_REQUIRED');
  owner.user.phone = '+8613800138000';
  await f.store.unbindDevice(owner.user.id, owner.actor);
  assert.equal((await f.req(path, { token: owner.token })).status, 401);
  await assert.rejects(f.store.saveCampaign(owner.user.id, owner.actor, update()), (error: unknown) => error instanceof ApiError && error.code === 'LOGIN_REQUIRED');
  const other = await f.owner('foreign');
  await assert.rejects(f.store.campaign(owner.user.id, other.actor), (error: unknown) => error instanceof ApiError && error.code === 'LOGIN_REQUIRED');
});

test('campaign JSON and per-account rate limits cover PUT as well as GET', async t => {
  const f = await fixture(t), owner = await f.owner('limits');
  for (const options of [{ body: [] }, { raw: 'text', contentType: 'text/plain' }]) {
    assert.equal((await f.req(path, { ...options, method: 'PUT', token: owner.token })).status, 415);
  }
  assert.equal((await f.req(path, { body: null, method: 'PUT', token: owner.token })).status, 400);
  assert.equal((await f.req(path, { raw: '{', method: 'PUT', token: owner.token })).status, 400);
  const reads = await Promise.all(Array.from({ length: 61 }, () => f.req(path, { token: owner.token })));
  assert.equal(reads.filter(result => result.status === 200).length, 60); assert.equal(reads.filter(result => result.status === 429).length, 1);
  const body = update();
  const writes = await Promise.all(Array.from({ length: 121 }, () => f.req(path, { method: 'PUT', token: owner.token, body })));
  assert.equal(writes.filter(result => result.status === 200).length, 120); assert.equal(writes.filter(result => result.status === 429).length, 1);
});

test('campaign validation accepts exact safe-integer scoring and rejects malformed or inconsistent snapshots', () => {
  assert.deepEqual(campaignState(fresh()), fresh());
  const maximum = fresh(); maximum.score = Number.MAX_SAFE_INTEGER;
  maximum.scoring = { points: maximum.score, combo: maximum.score, maxCombo: maximum.score, cleared: maximum.score, attempted: maximum.score, bossCleared: 0, perfects: 0 };
  assert.deepEqual(campaignState(maximum), maximum);
  const boss = fresh(); boss.score = 14; boss.scoring = { points: 14, combo: 12, maxCombo: 12, cleared: 12, attempted: 12, bossCleared: 1, perfects: 11 };
  assert.deepEqual(campaignState(boss), boss);
  const bad = [null, [], { ...fresh(), extra: true }, { ...fresh(), version: 2 }, { ...fresh(), scoreRule: 'old' },
    ...['seed', 'loop', 'chapter', 'offset', 'lives', 'score'].flatMap(key => [undefined, -1, 0.1, '1', Infinity, Number.MAX_SAFE_INTEGER + 1].map(value => ({ ...fresh(), [key]: value }))),
    { ...fresh(), seed: 0x100000000 }, { ...fresh(), loop: 0 }, { ...fresh(), chapter: 9 }, { ...fresh(), lives: 0 }, { ...fresh(), lives: 5 },
    { ...fresh(), score: 1 }, { ...fresh(), scoring: { ...fresh().scoring, extra: 0 } },
    ...['points', 'combo', 'maxCombo', 'perfects', 'cleared', 'bossCleared', 'attempted'].map(key => ({ ...fresh(), scoring: { ...fresh().scoring, [key]: -1 } })),
    { ...fresh(), scoring: { ...fresh().scoring, combo: 1 } }, { ...fresh(), scoring: { ...fresh().scoring, maxCombo: 1 } },
    { ...boss, scoring: { ...boss.scoring, bossCleared: 2 } }, { ...boss, scoring: { ...boss.scoring, perfects: 12 } },
    { ...boss, scoring: { ...boss.scoring, maxCombo: 0 } }, { ...boss, scoring: { ...boss.scoring, combo: 11 } }];
  for (const value of bad) assert.throws(() => campaignState(value), (error: unknown) => error instanceof ApiError && error.code === 'INVALID_CAMPAIGN');
  for (const value of [{ ...update(), extra: true }, { ...update(), revision: -1 }, { ...update(), mutationId: 'bad' }, { ...update(), state: null }]) assert.throws(() => campaignUpdate(value));
});

test('V1 chapter offset bounds match the glasses FNV/LCG order, including later loops', () => {
  // Golden intro positions generated from the glasses round-order.js.
  for (const [seed, positions] of [[0, [5, 8, 5, 3]], [1, [7, 2, 2, 8]], [20261208, [1, 5, 3, 3]], [0xffffffff, [7, 2, 5, 4]]] as const) {
    [1, 2, 3, Number.MAX_SAFE_INTEGER].forEach((loop, index) => {
      for (let chapter = 0; chapter < 9; chapter++) {
        const maximum = chapter === positions[index] ? 12 : 24;
        assert.equal(campaignChapterGameCount(seed, loop, chapter), maximum);
        assert.equal(campaignState({ ...fresh(), seed, loop, chapter, offset: maximum }).offset, maximum);
        assert.throws(() => campaignState({ ...fresh(), seed, loop, chapter, offset: maximum + 1 }));
      }
    });
  }
});
