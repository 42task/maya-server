import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { hash, secret } from '../src/domain.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';

const ORIGIN = 'https://leqi.test';
async function fixture(t: TestContext, rokidEnabled = false) {
  const store = new MemoryStore(), tickets = new MemoryTickets();
  const app = createApp({ store, tickets, wechat: new TestWeChat(), appId: 'wx-device-test', publicOrigin: ORIGIN,
    adminPassword: 'fixture-password-at-least-16',
    ...(rokidEnabled ? { rokid: { verify: async (_id: string, code: string) => code === 'fixture-proof' } } : {}) });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  async function req(path: string, { method = 'GET', token, body }: { method?: string; token?: string; body?: unknown } = {}) {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1` + path, { method,
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json() };
  }
  async function login(name: string, verified = true, inviteCode?: string) {
    const result = await req('/auth/wechat', { method: 'POST', body: { code: 'wx-' + name, inviteCode } });
    assert.equal(result.status, 200);
    if (verified) assert.equal((await req('/auth/phone', { method: 'POST', token: result.data.accessToken, body: { code: 'wx-phone-authorized' } })).status, 200);
    return result.data;
  }
  async function ticket(token: string) {
    const qr = await req('/bindings', { method: 'POST', token, body: {} }); assert.equal(qr.status, 200);
    return new URL(qr.data.qrText).searchParams.get('ticket')!;
  }
  async function claim(token: string, agentDeviceId: string) {
    return req('/bindings/device/claim', { method: 'POST', body: { ticket: await ticket(token), agentDeviceId } });
  }
  return { req, login, ticket, claim, store, tickets };
}

const flags = (data: any) => ({ rokidBound: data.rokidBound, deviceBound: data.deviceBound, bound: data.bound });
const deviceFlags = { rokidBound: false, deviceBound: true, bound: true };
const noFlags = { rokidBound: false, deviceBound: false, bound: false };

test('device QR pairing works without Rokid authorization, consumes the ticket once and stores only an ID digest', async t => {
  const f = await fixture(t), owner = await f.login('device-owner');
  const qr = await f.ticket(owner.accessToken), agentDeviceId = 'navigator-fixture-unique-id';
  for (const bad of ['', ' ', null, 'x'.repeat(256), ' id', 'id ', 'id part', 'id\n', 'id\u0000', 'id\u200b']) {
    const result = await f.req('/bindings/device/claim', { method: 'POST', body: { ticket: qr, agentDeviceId: bad } });
    assert.equal(result.status, 422);
    assert.equal(f.tickets.bindings.has(hash(qr)), true, 'bad input must not consume the QR');
  }
  const start = Date.now();
  const claims = await Promise.all(Array.from({ length: 5 }, () => f.req('/bindings/device/claim', {
    method: 'POST', body: { ticket: qr, agentDeviceId, userId: 'untrusted-owner' },
  })));
  assert.deepEqual(claims.map(result => result.status).sort(), [200, 410, 410, 410, 410]);
  const device = claims.find(result => result.status === 200)!.data;
  assert.equal(device.deviceBound, true); assert.equal(device.user.id, owner.user.id);
  assert.match(device.accessToken, /^[a-f0-9]{64}$/);
  assert.ok(Date.parse(device.expiresAt) >= start + 180 * 86400000);
  assert.ok(Date.parse(device.expiresAt) <= Date.now() + 180 * 86400000);
  const digest = hash('agent-device:' + agentDeviceId);
  assert.equal(f.store.deviceBindings.get(owner.user.id)!.deviceHash, digest);
  assert.equal(f.store.sessions.get(hash(device.accessToken))!.agentDeviceId, digest);
  for (const token of [owner.accessToken, device.accessToken]) {
    const me = await f.req('/me', { token }); assert.equal(me.status, 200);
    assert.deepEqual(flags(me.data), deviceFlags);
    assert.equal(JSON.stringify(me.data).includes(agentDeviceId), false);
    assert.equal(JSON.stringify(me.data).includes(digest), false);
  }
  assert.equal(JSON.stringify([...f.store.deviceBindings, ...f.store.sessions]).includes(agentDeviceId), false);
  assert.equal(JSON.stringify(device).includes(agentDeviceId), false);
});

test('device identifiers cannot replace a QR or bearer; phone authorization and QR expiration remain required', async t => {
  const f = await fixture(t), owner = await f.login('no-phone', false), id = 'public-device-label';
  assert.equal((await f.req('/bindings', { method: 'POST', token: owner.accessToken, body: {} })).status, 403);
  const forged = secret();
  await f.tickets.put(hash(forged), { userId: owner.user.id, expiresAt: new Date(Date.now() + 60000).toISOString() }, 60);
  const unverified = await f.req('/bindings/device/claim', { method: 'POST', body: { ticket: forged, agentDeviceId: id } });
  assert.equal(unverified.status, 403); assert.equal(unverified.data.error.code, 'PHONE_REQUIRED');
  assert.equal(f.store.deviceBindings.size, 0);
  const noTicket = await f.req('/bindings/device/claim', { method: 'POST', body: { agentDeviceId: id } });
  assert.equal(noTicket.status, 422);
  assert.equal((await f.req('/me', { token: id })).status, 401);
  for (const path of ['/auth/device', '/bindings/device/restore']) {
    assert.equal((await f.req(path, { method: 'POST', body: { agentDeviceId: id } })).status, 404);
  }
  const expired = secret();
  await f.tickets.put(hash(expired), { userId: owner.user.id, expiresAt: new Date(Date.now() - 1).toISOString() }, 60);
  assert.equal((await f.req('/bindings/device/claim', { method: 'POST', body: { ticket: expired, agentDeviceId: id } })).status, 410);
});

test('the owner can rebind the same or another device and remotely unbind, while other WeChat users cannot take its identifier', async t => {
  const f = await fixture(t), alice = await f.login('alice'), bob = await f.login('bob');
  const first = await f.claim(alice.accessToken, 'glasses-a'); assert.equal(first.status, 200);
  const occupied = await f.claim(bob.accessToken, 'glasses-a');
  assert.equal(occupied.status, 409); assert.equal(occupied.data.error.code, 'DEVICE_ALREADY_BOUND');
  assert.deepEqual(flags((await f.req('/me', { token: bob.accessToken })).data), noFlags);
  assert.equal((await f.req('/me', { token: first.data.accessToken })).status, 200);
  const refresh = await f.claim(alice.accessToken, 'glasses-a'); assert.equal(refresh.status, 200);
  assert.equal((await f.req('/me', { token: first.data.accessToken })).status, 401);
  const replacement = await f.claim(alice.accessToken, 'glasses-b'); assert.equal(replacement.status, 200);
  assert.equal((await f.req('/me', { token: refresh.data.accessToken })).status, 401);
  assert.equal((await f.store.overview()).boundDevices, 1);
  const bobBound = await f.claim(bob.accessToken, 'glasses-a'); assert.equal(bobBound.status, 200);
  assert.equal((await f.req('/bindings/device', { method: 'DELETE', token: alice.accessToken })).status, 200);
  assert.equal((await f.req('/me', { token: replacement.data.accessToken })).status, 401);
  assert.deepEqual(flags((await f.req('/me', { token: alice.accessToken })).data), noFlags);
  assert.equal((await f.store.overview()).boundDevices, 1);
  assert.equal((await f.req('/me', { token: bobBound.data.accessToken })).status, 200);
  assert.equal((await f.req('/bindings/device', { method: 'DELETE', token: alice.accessToken })).status, 404);
});

test('a linked device can release its own binding, while legacy or unrelated device sessions cannot unlink it', async t => {
  const f = await fixture(t), owner = await f.login('owner');
  const bound = await f.claim(owner.accessToken, 'self-unlink'); assert.equal(bound.status, 200);
  const legacyToken = secret();
  await f.store.createSession({ hash: hash(legacyToken), kind: 'device', userId: owner.user.id, agentDeviceId: 'legacy-id', expiresAt: new Date(Date.now() + 60000).toISOString() });
  assert.equal((await f.req('/bindings/device', { method: 'DELETE', token: legacyToken })).status, 404);
  assert.equal((await f.req('/bindings/rokid', { method: 'DELETE', token: bound.data.accessToken })).status, 404);
  assert.equal((await f.req('/bindings/device', { method: 'DELETE', token: bound.data.accessToken })).status, 200);
  assert.equal((await f.req('/me', { token: bound.data.accessToken })).status, 401);
  assert.equal((await f.req('/me', { token: owner.accessToken })).status, 200);
  assert.equal((await f.req('/bindings/device', { method: 'DELETE', token: bound.data.accessToken })).status, 401);
});

test('the owner QR migrates a Rokid binding and preserves one-time invitation qualification across all later rebindings', async t => {
  const f = await fixture(t, true), inviter = await f.login('inviter');
  const inviteCode = (await f.req('/invites', { token: inviter.accessToken })).data.inviteCode;
  const owner = await f.login('friend', true, inviteCode);
  const credential = { accountId: 'old-rokid-account', accountCode: 'fixture-proof' };
  const rokid = await f.req('/bindings/claim', { method: 'POST', body: { ticket: await f.ticket(owner.accessToken), ...credential } });
  assert.equal(rokid.status, 200);
  const qualifiedAt = f.store.referrals.get(owner.user.id)!.qualifiedAt; assert.ok(qualifiedAt);
  assert.deepEqual(flags((await f.req('/me', { token: owner.accessToken })).data), { rokidBound: true, deviceBound: false, bound: true });
  const next = await f.claim(owner.accessToken, 'migrated-device'); assert.equal(next.status, 200);
  assert.equal((await f.req('/me', { token: rokid.data.accessToken })).status, 401);
  assert.equal((await f.req('/auth/rokid', { method: 'POST', body: credential })).status, 404);
  assert.deepEqual(flags((await f.req('/me', { token: owner.accessToken })).data), deviceFlags);
  const backward = await f.req('/bindings/claim', { method: 'POST', body: { ticket: await f.ticket(owner.accessToken), ...credential } });
  assert.equal(backward.status, 409); assert.equal(backward.data.error.code, 'DEVICE_ALREADY_BOUND');
  const rebound = await f.claim(owner.accessToken, 'migrated-device-2'); assert.equal(rebound.status, 200);
  assert.equal((await f.req('/bindings/device', { method: 'DELETE', token: owner.accessToken })).status, 200);
  assert.equal((await f.claim(owner.accessToken, 'migrated-device-3')).status, 200);
  assert.equal(f.store.referrals.get(owner.user.id)!.qualifiedAt, qualifiedAt);
  assert.equal((await f.req('/invites', { token: inviter.accessToken })).data.invitedCount, 1);
});
