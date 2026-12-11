import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { ApiError, GAME_ID, hash, secret } from '../src/domain.ts';
import { campaignRecordUpdate } from '../src/campaign-record.ts';
import { deviceBodyDigest, deviceKey, type DevicePairingRepository } from '../src/device-security.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';

const ORIGIN = 'https://leqi.test', path = '/games/' + GAME_ID + '/campaign-record';
const record = (maxCleared = 0) => ({ maxStageReached: maxCleared + 1, maxCleared });
const errorCode = (code: string) => (error: unknown) => error instanceof ApiError && error.code === code;
async function fixture(t: TestContext, requireSignatures = false) {
  const store = new MemoryStore(), tickets = new MemoryTickets(), nonces = new Set<string>(), masterKey = Buffer.alloc(32, 9);
  const app = createApp({ store, tickets, wechat: new TestWeChat(), appId: 'wx-campaign-record-test', publicOrigin: ORIGIN,
    adminPassword: 'fixture-password-at-least-16', deviceSecurity: { repository: {} as DevicePairingRepository,
      masterKey, requireSignatures, async reserveNonce(id, nonce) {
        const key = id + ':' + nonce; if (nonces.has(key)) return false; nonces.add(key); return true;
      } } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  async function req(target = path, { method = 'GET', token, body, raw, headers = {} }:
    { method?: string; token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1` + target, { method,
      headers: { ...headers, ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(body === undefined && raw === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined && raw === undefined ? {} : { body: raw ?? JSON.stringify(body) }) });
    return { status: response.status, data: await response.json(), response };
  }
  async function owner(name: string) {
    const user = await store.login('wx-campaign-record-test', name); await store.updatePhone(user.id, '+8613800138000');
    const token = secret(), mini = secret(), expiresAt = new Date(Date.now() + 600_000).toISOString();
    await store.bindDevice(user.id, hash('agent-device:' + name), { hash: hash(token), expiresAt });
    await store.createSession({ hash: hash(mini), kind: 'mini', userId: user.id, agentDeviceId: null, expiresAt });
    const actor = (await store.session(hash(token)))!;
    const sign = (body: unknown, target = path) => {
      const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString('hex');
      const payload = JSON.stringify(['leqi-device-v1', ORIGIN, 'PUT', '/api/v1' + target,
        deviceBodyDigest(Buffer.from(JSON.stringify(body))), actor.deviceBindingId, timestamp, nonce]);
      return { 'X-Device-Timestamp': timestamp, 'X-Device-Nonce': nonce,
        'X-Device-Signature': createHmac('sha256', deviceKey(masterKey, actor.deviceBindingId!)).update(payload).digest('hex') };
    };
    return { user, token, mini, actor, sign };
  }
  return { store, req, owner };
}

test('campaign historical records accept only the cleared plus next-stage pair', () => {
  for (let maxCleared = 0; maxCleared <= 39; maxCleared++) assert.deepEqual(campaignRecordUpdate(record(maxCleared)), record(maxCleared));
  for (const value of [record(40), null, [], {}, { maxStageReached: 1 }, { ...record(), extra: true }, { ...record(), score: 0 },
    { ...record(), lives: 4 }, { ...record(), seed: 3 }, { ...record(), attempts: 1 },
    ...[-1, 0, 21, 1.1, '1', Infinity, Number.MAX_SAFE_INTEGER].map(maxStageReached => ({ ...record(), maxStageReached })),
    ...[-1, 20, 0.1, '0', null].map(maxCleared => ({ ...record(), maxCleared })),
    { maxStageReached: 19, maxCleared: 19 }, { maxStageReached: 3, maxCleared: 1 }]) {
    assert.throws(() => campaignRecordUpdate(value), errorCode('INVALID_CAMPAIGN_RECORD'));
  }
});

test('first play records one/zero, maxima never drop, and the mini profile exposes independent history', async t => {
  const f = await fixture(t), owner = await f.owner('history');
  assert.deepEqual((await f.req(path, { token: owner.mini })).data, { record: null });
  assert.equal((await f.req('/me', { token: owner.mini })).data.campaignRecord, null);
  const first = await f.req(path, { method: 'PUT', token: owner.token, body: record() });
  assert.equal(first.status, 200); assert.deepEqual(campaignRecordUpdate({ ...record() }), record());
  assert.equal(first.data.maxStageReached, 1); assert.equal(first.data.maxCleared, 0);
  assert.ok(Number.isFinite(Date.parse(first.data.updatedAt)));
  f.store.campaignRecords.get(owner.user.id)!.updatedAt = '2000-01-01T00:00:00.000Z';
  const high = await f.req(path, { method: 'PUT', token: owner.token, body: record(39) });
  assert.notEqual(high.data.updatedAt, '2000-01-01T00:00:00.000Z');
  for (const maxCleared of [0, 5, 19, 20, 39]) assert.deepEqual((await f.req(path, { method: 'PUT', token: owner.token, body: record(maxCleared) })).data, high.data);
  assert.deepEqual((await f.req(path, { token: owner.mini })).data, { record: high.data });
  const profile = (await f.req('/me', { token: owner.mini })).data;
  assert.deepEqual(profile.campaignRecord, high.data); assert.equal(profile.campaignProgress, null);
  assert.equal(Object.hasOwn((await f.req('/me', { token: owner.token })).data, 'campaignRecord'), false);
  assert.equal(f.store.campaigns.size, 0); assert.equal(f.store.attempts.size, 0);
  assert.equal(await f.store.bestScore(owner.user.id), 0);
  assert.deepEqual((await f.store.leaderboard(owner.user.id, 100)).items, []);
  assert.equal((await f.req(path, { token: owner.mini })).response.headers.get('cache-control'), 'no-store');
});

test('concurrent uploads merge maxima without requiring an attempt id or mutating old campaign saves', async t => {
  const f = await fixture(t), owner = await f.owner('concurrent');
  const results = await Promise.all([0, 8, 3, 19, 1, 12, 19].map(maxCleared => f.req(path, { method: 'PUT', token: owner.token, body: record(maxCleared) })));
  assert.ok(results.every(value => value.status === 200));
  assert.equal((await f.req(path, { token: owner.mini })).data.record.maxCleared, 19);
  assert.equal(f.store.campaignRecords.size, 1); assert.equal(f.store.campaigns.size, 0);
});

test('record ownership survives same-account device replacement and unlink but never crosses accounts', async t => {
  const f = await fixture(t), alice = await f.owner('alice'), bob = await f.owner('bob');
  const saved = (await f.req(path, { method: 'PUT', token: alice.token, body: record(7) })).data;
  assert.deepEqual((await f.req(path + '?userId=' + alice.user.id, { token: bob.mini })).data, { record: null });
  await assert.rejects(f.store.saveCampaignRecord(alice.user.id, bob.actor, record(19)), errorCode('LOGIN_REQUIRED'));
  const replacement = secret(); await f.store.bindDevice(alice.user.id, hash('record-replacement'), { hash: hash(replacement), expiresAt: alice.actor.expiresAt });
  assert.equal((await f.req(path, { method: 'PUT', token: alice.token, body: record(19) })).status, 401);
  assert.deepEqual((await f.req(path, { token: replacement })).data, { record: saved });
  const actor = (await f.store.session(hash(replacement)))!;
  await f.store.unbindDevice(alice.user.id, actor);
  assert.deepEqual((await f.req('/me', { token: alice.mini })).data.campaignRecord, saved);
  assert.equal((await f.req(path, { method: 'PUT', token: replacement, body: record(19) })).status, 401);
});

test('reads allow the current mini/device while writes enforce verified active binding and strict input', async t => {
  const f = await fixture(t), owner = await f.owner('access');
  assert.equal((await f.req()).status, 401);
  assert.equal((await f.req(path, { method: 'PUT', token: owner.mini, body: record() })).status, 401);
  const unbound = secret(); await f.store.createSession({ ...owner.actor, hash: hash(unbound), deviceBindingId: undefined });
  assert.equal((await f.req(path, { method: 'PUT', token: unbound, body: record() })).data.error.code, 'DEVICE_REQUIRED');
  owner.user.phone = null;
  assert.equal((await f.req(path, { token: owner.mini })).status, 200);
  assert.equal((await f.req(path, { method: 'PUT', token: owner.token, body: record() })).data.error.code, 'PHONE_REQUIRED');
  owner.user.phone = '+8613800138000';
  for (const body of [{ ...record(), score: 0 }, { maxStageReached: 20, maxCleared: 20 }, { maxStageReached: 1, maxCleared: 1 }])
    assert.equal((await f.req(path, { method: 'PUT', token: owner.token, body })).data.error.code, 'INVALID_CAMPAIGN_RECORD');
  assert.equal((await f.req(path, { method: 'PUT', token: owner.token, body: [] })).status, 415);
  assert.equal((await f.req(path, { method: 'PUT', token: owner.token, raw: '{' })).status, 400);
  assert.equal((await f.req('/games/other/campaign-record', { token: owner.mini })).status, 404);
});

test('record HMAC protects the exact path/body and nonce, with the existing legacy upgrade policy', async t => {
  const f = await fixture(t), owner = await f.owner('signed'); owner.actor.deviceSigning = true;
  const body = record(5), headers = owner.sign(body);
  assert.equal((await f.req(path, { method: 'PUT', token: owner.token, body })).data.error.code, 'DEVICE_SIGNATURE_REQUIRED');
  assert.equal((await f.req(path, { method: 'PUT', token: owner.token, body, headers })).status, 200);
  assert.equal((await f.req(path, { method: 'PUT', token: owner.token, body, headers })).data.error.code, 'DEVICE_SIGNATURE_REPLAY');
  assert.equal((await f.req(path, { method: 'PUT', token: owner.token, body: record(19), headers: owner.sign(body) })).data.error.code, 'DEVICE_SIGNATURE_INVALID');
  assert.equal((await f.req(path, { method: 'PUT', token: owner.token, body, headers: owner.sign(body, '/games/' + GAME_ID + '/campaign') })).data.error.code, 'DEVICE_SIGNATURE_INVALID');
  const strict = await fixture(t, true), legacy = await strict.owner('legacy');
  assert.equal((await strict.req(path, { method: 'PUT', token: legacy.token, body: record() })).data.error.code, 'DEVICE_SIGNATURE_REQUIRED');
  assert.equal((await strict.req(path, { token: legacy.mini })).status, 200);
});

test('campaign aggregate read and write limits are per user across sessions', async t => {
  const f = await fixture(t), owner = await f.owner('limits');
  const reads = await Promise.all(Array.from({ length: 61 }, (_, index) => f.req(path, { token: index % 2 ? owner.mini : owner.token })));
  assert.equal(reads.filter(value => value.status === 200).length, 60); assert.equal(reads.filter(value => value.status === 429).length, 1);
  const writes = await Promise.all(Array.from({ length: 121 }, () => f.req(path, { method: 'PUT', token: owner.token, body: record() })));
  assert.equal(writes.filter(value => value.status === 200).length, 120); assert.equal(writes.filter(value => value.status === 429).length, 1);
});
