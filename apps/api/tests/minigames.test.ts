import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { ApiError, GAME_ID, hash, secret, type Session } from '../src/domain.ts';
import { deviceBodyDigest, deviceKey, type DevicePairingRepository } from '../src/device-security.ts';
import { minigameCatalog, minigameRecord, minigameScore, registeredMinigame } from '../src/minigames.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';

const ORIGIN = 'https://leqi.test';
const PASSWORD = 'minigames-test-password-at-least-16';
const basePath = '/games/' + GAME_ID + '/minigames';
const recordPath = basePath + '/endless-descent/record';
const errorCode = (code: string) => (error: unknown) => error instanceof ApiError && error.code === code;

async function fixture(t: TestContext, requireSignatures = false) {
  const store = new MemoryStore(), tickets = new MemoryTickets(), masterKey = Buffer.alloc(32, 7), nonces = new Set<string>();
  const app = createApp({ store, tickets, wechat: new TestWeChat(), appId: 'wx-minigames-test',
    publicOrigin: ORIGIN, adminPassword: PASSWORD, deviceSecurity: {
      repository: {} as DevicePairingRepository, masterKey, requireSignatures,
      async reserveNonce(bindingId, nonce) { const key = bindingId + ':' + nonce; if (nonces.has(key)) return false; nonces.add(key); return true; },
    } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  async function req(path = basePath, { method = 'GET', token, body, raw, headers = {}, contentType = 'application/json' }:
    { method?: string; token?: string; body?: unknown; raw?: string; headers?: Record<string, string>; contentType?: string } = {}) {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1` + path, { method,
      headers: { ...headers, ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(body === undefined && raw === undefined ? {} : { 'Content-Type': contentType }) },
      ...(body === undefined && raw === undefined ? {} : { body: raw ?? JSON.stringify(body) }) });
    return { status: response.status, data: await response.json(), response };
  }
  async function owner(name: string) {
    const user = await store.login('wx-minigames-test', name); await store.updatePhone(user.id, '+8613800138000');
    const token = secret(), mini = secret(), expiresAt = new Date(Date.now() + 600_000).toISOString();
    await store.bindDevice(user.id, hash('agent-device:' + name), { hash: hash(token), expiresAt });
    await store.createSession({ hash: hash(mini), kind: 'mini', userId: user.id, agentDeviceId: null, expiresAt });
    const actor = (await store.session(hash(token)))!;
    const sign = (body: unknown, path = recordPath, nonce = randomBytes(16).toString('hex'), timestamp = String(Math.floor(Date.now() / 1000))) => {
      const raw = typeof body === 'string' ? body : JSON.stringify(body);
      const payload = JSON.stringify(['leqi-device-v1', ORIGIN, 'PUT', '/api/v1' + path,
        deviceBodyDigest(Buffer.from(raw)), actor.deviceBindingId, timestamp, nonce]);
      return { 'X-Device-Timestamp': timestamp, 'X-Device-Nonce': nonce,
        'X-Device-Signature': createHmac('sha256', deviceKey(masterKey, actor.deviceBindingId!)).update(payload).digest('hex') };
    };
    return { user, token, mini, actor, sign };
  }
  return { store, tickets, req, owner };
}

test('registered minigames accept only a strict bounded integer score', () => {
  assert.equal(registeredMinigame('endless-descent').scoreUnit, '层');
  assert.equal(minigameScore({ score: 0 }), 0); assert.equal(minigameScore({ score: 1_000_000 }), 1_000_000);
  assert.equal(minigameCatalog.length, 2);
  for (const value of [null, [], {}, { score: '2' }, { score: true }, { score: -1 }, { score: 0.1 },
    { score: NaN }, { score: Infinity }, { score: 1_000_001 }, { score: Number.MAX_SAFE_INTEGER },
    { score: 0, userId: '2' }, { score: 1, unlocked: true }]) {
    assert.throws(() => minigameScore(value), errorCode('INVALID_MINIGAME_SCORE'));
  }
  for (const id of ['unknown', '', '__proto__', ['endless-descent'], null])
    assert.throws(() => registeredMinigame(id), errorCode('MINIGAME_NOT_FOUND'));
});

test('zero unlocks the collection and only a higher record changes the personal best', async t => {
  const f = await fixture(t), alice = await f.owner('alice'), bob = await f.owner('bob');
  const locked = minigameRecord('endless-descent', null, null);
  const flight = minigameRecord('endless-flight', null, null);
  assert.deepEqual((await f.req(basePath, { token: alice.mini })).data, { items: [locked, flight] });
  const zero = await f.req(recordPath, { method: 'PUT', token: alice.token, body: { score: 0 } });
  assert.equal(zero.status, 200); assert.equal(zero.data.unlocked, true); assert.equal(zero.data.bestScore, 0);
  assert.equal(zero.data.scoreUnit, '层'); assert.ok(Number.isFinite(Date.parse(zero.data.unlockedAt)));
  const high = await f.req(recordPath, { method: 'PUT', token: alice.token, body: { score: 145 } });
  assert.equal(high.data.bestScore, 145); assert.equal(high.data.unlockedAt, zero.data.unlockedAt);
  for (const score of [0, 7, 145]) assert.deepEqual((await f.req(recordPath, { method: 'PUT', token: alice.token, body: { score } })).data, high.data);
  assert.deepEqual((await f.req(basePath, { token: alice.mini })).data.items, [high.data, flight]);
  assert.deepEqual((await f.req(basePath + '?userId=' + alice.user.id, { token: bob.token })).data.items, [locked, flight]);
  const other = await f.req(recordPath + '?userId=' + alice.user.id, { method: 'PUT', token: bob.token, body: { score: 2 } });
  assert.equal(other.data.bestScore, 2);
  const fly = (score: number) => f.req(basePath + '/endless-flight/record', {
    method: 'PUT', token: bob.token, body: { score },
  });
  const start = (await fly(0)).data;
  assert.equal(start.unlocked, true);
  assert.equal(start.scoreUnit, '秒');
  assert.equal(start.title, '码鸭穿星海');
  await fly(64);
  const best = (await fly(2)).data;
  assert.equal(best.bestScore, 64);
  assert.equal(best.unlockedAt, start.unlockedAt);
  assert.deepEqual((await f.req(basePath, { token: bob.mini })).data.items, [other.data, best]);
  assert.deepEqual((await f.req(basePath, { token: alice.token })).data.items, [high.data, flight]);
  assert.equal(f.store.attempts.size, 0); assert.equal(f.store.campaigns.size, 0);
  assert.equal(await f.store.bestScore(alice.user.id), 0);
  assert.deepEqual((await f.store.leaderboard(alice.user.id, 100)).items, []);
  assert.equal((await f.store.invites(alice.user.id)).invitedCount, 0);
  assert.equal((await f.req(basePath, { token: alice.mini })).response.headers.get('cache-control'), 'no-store');
});

test('concurrent first records and retries preserve one unlock timestamp and the greatest score', async t => {
  const f = await fixture(t), owner = await f.owner('concurrent');
  const results = await Promise.all([0, 15, 1, 1000, 89, 1000, 2, 75].map(score =>
    f.req(recordPath, { method: 'PUT', token: owner.token, body: { score } })));
  assert.ok(results.every(result => result.status === 200));
  assert.equal(new Set(results.map(result => result.data.unlockedAt)).size, 1);
  assert.equal((await f.req(basePath, { token: owner.mini })).data.items[0].bestScore, 1000);
  assert.equal(f.store.minigameRecords.size, 1);
});

test('reads need a bearer and writes need a live verified bound device', async t => {
  const f = await fixture(t), owner = await f.owner('access');
  assert.equal((await f.req()).status, 401);
  assert.equal((await f.req(recordPath, { method: 'PUT', token: owner.mini, body: { score: 0 } })).status, 401);
  const unbound = secret();
  await f.store.createSession({ ...owner.actor, hash: hash(unbound), deviceBindingId: undefined, rokidBindingId: undefined });
  assert.equal((await f.req(recordPath, { method: 'PUT', token: unbound, body: { score: 0 } })).data.error.code, 'DEVICE_REQUIRED');
  owner.user.phone = null;
  assert.equal((await f.req(recordPath, { method: 'PUT', token: owner.token, body: { score: 0 } })).data.error.code, 'PHONE_REQUIRED');
  assert.equal((await f.req(basePath, { token: owner.mini })).status, 200);
  owner.user.phone = '+8613800138000';
  const foreign = await f.owner('foreign');
  await assert.rejects(f.store.saveMinigameRecord(owner.user.id, foreign.actor, 'endless-descent', 1), errorCode('LOGIN_REQUIRED'));
  await f.store.unbindDevice(owner.user.id, owner.actor);
  assert.equal((await f.req(recordPath, { method: 'PUT', token: owner.token, body: { score: 0 } })).status, 401);
  await assert.rejects(f.store.saveMinigameRecord(owner.user.id, owner.actor, 'endless-descent', 1), errorCode('LOGIN_REQUIRED'));
  assert.equal((await f.req(basePath, { token: owner.mini })).data.items[0].unlocked, false);
});

test('registered IDs, strict JSON fields and per-account read/write limits are enforced', async t => {
  const f = await fixture(t), owner = await f.owner('limits');
  assert.equal((await f.req('/games/other/minigames', { token: owner.mini })).status, 404);
  assert.equal((await f.req(basePath + '/unknown/record', { method: 'PUT', token: owner.token, body: { score: 0 } })).data.error.code, 'MINIGAME_NOT_FOUND');
  for (const body of [{}, { score: -1 }, { score: 0.1 }, { score: '1' }, { score: 1_000_001 }, { score: 1, userId: owner.user.id }])
    assert.equal((await f.req(recordPath, { method: 'PUT', token: owner.token, body })).data.error.code, 'INVALID_MINIGAME_SCORE');
  assert.equal((await f.req(recordPath, { method: 'PUT', token: owner.token, body: [] })).status, 415);
  assert.equal((await f.req(recordPath, { method: 'PUT', token: owner.token, raw: '{' })).status, 400);
  const reads = await Promise.all(Array.from({ length: 61 }, (_, index) => f.req(basePath, { token: index % 2 ? owner.mini : owner.token })));
  assert.equal(reads.filter(result => result.status === 200).length, 60); assert.equal(reads.filter(result => result.status === 429).length, 1);
  const other = await f.owner('write-limits');
  const writes = await Promise.all(Array.from({ length: 121 }, () => f.req(recordPath, { method: 'PUT', token: other.token, body: { score: 0 } })));
  assert.equal(writes.filter(result => result.status === 200).length, 120); assert.equal(writes.filter(result => result.status === 429).length, 1);
});

test('signed record writes bind the exact path and body and reject nonce replay or expired proof', async t => {
  const f = await fixture(t), owner = await f.owner('signed'); owner.actor.deviceSigning = true;
  assert.equal((await f.req(recordPath, { method: 'PUT', token: owner.token, body: { score: 0 } })).data.error.code, 'DEVICE_SIGNATURE_REQUIRED');
  const body = { score: 0 }, headers = owner.sign(body);
  assert.equal((await f.req(recordPath, { method: 'PUT', token: owner.token, body, headers })).status, 200);
  assert.equal((await f.req(recordPath, { method: 'PUT', token: owner.token, body, headers })).data.error.code, 'DEVICE_SIGNATURE_REPLAY');
  assert.equal((await f.req(recordPath, { method: 'PUT', token: owner.token, body: { score: 9 }, headers: owner.sign(body) })).data.error.code, 'DEVICE_SIGNATURE_INVALID');
  assert.equal((await f.req(recordPath, { method: 'PUT', token: owner.token, body, headers: owner.sign(body, basePath) })).data.error.code, 'DEVICE_SIGNATURE_INVALID');
  assert.equal((await f.req(recordPath, { method: 'PUT', token: owner.token, body,
    headers: owner.sign(body, recordPath, secret().slice(0, 32), String(Math.floor(Date.now() / 1000) - 121)) })).data.error.code, 'DEVICE_SIGNATURE_EXPIRED');
  await assert.rejects(f.store.saveMinigameRecord(owner.user.id, owner.actor, 'endless-descent', 10, false), errorCode('DEVICE_SIGNATURE_REQUIRED'));
  assert.equal((await f.req(basePath, { token: owner.mini })).data.items[0].bestScore, 0);
});

test('requiring signature upgrades blocks legacy record writes while collection reads remain available', async t => {
  const f = await fixture(t, true), owner = await f.owner('upgrade');
  assert.equal((await f.req(recordPath, { method: 'PUT', token: owner.token, body: { score: 0 } })).data.error.code, 'DEVICE_SIGNATURE_REQUIRED');
  assert.equal((await f.req(basePath, { token: owner.mini })).status, 200);
});

test('Admin users receive only unlocked collection records, while normal profiles retain their shape', async t => {
  const f = await fixture(t), owner = await f.owner('admin-visible'), other = await f.owner('locked');
  const record = await f.store.saveMinigameRecord(owner.user.id, owner.actor, 'endless-descent', 0);
  const login = await f.req('/admin/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } });
  assert.equal(login.status, 200);
  const cookie = login.response.headers.get('set-cookie')!.split(';')[0];
  const users = await f.req('/admin/users', { headers: { Cookie: cookie } });
  assert.equal(users.status, 200);
  assert.deepEqual(users.data.items.find((user: any) => user.id === owner.user.id).minigameRecords, [record]);
  assert.deepEqual(users.data.items.find((user: any) => user.id === other.user.id).minigameRecords, []);
  assert.equal((await f.req(basePath, { headers: { Cookie: cookie } })).status, 401);
  const profile = await f.req('/me', { token: owner.mini });
  assert.equal(Object.hasOwn(profile.data.user, 'minigameRecords'), false);
  assert.equal(JSON.stringify(users.data).includes(owner.token), false);
});
