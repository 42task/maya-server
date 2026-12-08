import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import type { AdminLoginEnv } from '../src/admin-auth.ts';
import { hash, secret } from '../src/domain.ts';
import { MemoryAdminLogin } from './support/admin-memory.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';

const ORIGIN = 'https://maya.test';
const APP_ID = 'wx2675a606d3bd242c';
const PASSWORD = 'legacy-password-at-least-sixteen';
const AUTH = '/admin/auth/challenges';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRq8AAAAASUVORK5CYII=', 'base64');

function setCookie(response: Response, name: string) {
  return response.headers.getSetCookie().find(value => value.startsWith(name + '=')) ?? '';
}
function cookiePair(response: Response, name: string) { return setCookie(response, name).split(';')[0]; }
function assertProtectedCookie(header: string, name: string, path: string) {
  assert.match(header, new RegExp('^' + name + '=[a-f0-9]{64};'));
  assert.match(header, /; HttpOnly(?:;|$)/); assert.match(header, /; Secure(?:;|$)/);
  assert.match(header, /; SameSite=Strict(?:;|$)/); assert.ok(header.includes('; Path=' + path + ';'));
}

async function fixture(t: TestContext, envVersion: AdminLoginEnv = 'release', rootConfigured = true) {
  const store = new MemoryStore(), tickets = new MemoryTickets(), wechat = new TestWeChat();
  const repository = new MemoryAdminLogin(store), qrCalls: { scene: string; env: AdminLoginEnv }[] = [];
  const codeProvider = { async adminLoginCode(scene: string, env: AdminLoginEnv) {
    qrCalls.push({ scene, env }); await new Promise(resolve => setTimeout(resolve, 5));
    return { bytes: PNG, contentType: 'image/png' as const };
  } };
  const app = createApp({ store, tickets, wechat, appId: APP_ID, publicOrigin: ORIGIN, adminPassword: PASSWORD,
    production: true, adminLogin: { repository, codeProvider, rootPhone: rootConfigured ? '+8613800138000' : undefined, envVersion } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/v1`;
  t.after(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  async function req(path: string, options: { method?: string; token?: string; cookie?: string; origin?: string; body?: unknown } = {}) {
    const response = await fetch(base + path, { method: options.method ?? 'GET', headers: {
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(options.token ? { Authorization: 'Bearer ' + options.token } : {}),
      ...(options.cookie ? { Cookie: options.cookie } : {}),
      ...(options.origin ? { Origin: options.origin } : {}),
    }, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
    const data: any = response.headers.get('content-type')?.includes('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer());
    return { response, status: response.status, data };
  }
  async function login(name = 'admin', verified = false) {
    const result = await req('/auth/wechat', { method: 'POST', body: { code: 'wx-' + name } }); assert.equal(result.status, 200);
    if (verified) await verify(result.data.accessToken);
    return result.data as { accessToken: string; user: { id: string } };
  }
  async function verify(token: string) {
    const result = await req('/auth/phone', { method: 'POST', token, body: { code: 'wx-phone-authorized' } }); assert.equal(result.status, 200);
  }
  async function create(cookie?: string) {
    const result = await req(AUTH, { method: 'POST', cookie, origin: ORIGIN, body: {} }); assert.equal(result.status, 200);
    return { ...result, id: result.data.id as string, cookie: cookiePair(result.response, 'maya_admin_browser') };
  }
  const mini = (id: string, action: 'scan' | 'confirm', token: string, body: unknown = {}) => req(`${AUTH}/${id}/${action}`, { method: 'POST', token, body });
  const consume = (id: string, cookie: string, origin: string | undefined = ORIGIN) => req(`${AUTH}/${id}/consume`, { method: 'POST', cookie, origin, body: {} });
  async function confirm(id: string, token: string) {
    assert.equal((await mini(id, 'scan', token)).status, 200);
    assert.equal((await mini(id, 'confirm', token, { approved: true })).status, 200);
  }
  return { req, login, verify, create, mini, consume, confirm, store, repository, tickets, qrCalls };
}

test('admin challenges require the configured Origin and stay bound to the creating browser cookie', async t => {
  const f = await fixture(t);
  for (const origin of [undefined, 'https://other.test']) {
    const result = await f.req(AUTH, { method: 'POST', origin, body: {} });
    assert.equal(result.status, 403); assert.equal(result.data.error.code, 'INVALID_ORIGIN');
    assert.equal(result.response.headers.get('set-cookie'), null);
  }
  const challenge = await f.create();
  assert.match(challenge.id, /^[a-f0-9]{32}$/); assert.match(challenge.data.confirmationCode, /^\d{6}$/);
  assert.deepEqual(Object.keys(challenge.data).sort(), ['confirmationCode', 'expiresAt', 'id', 'qrcodeUrl']);
  assert.equal(challenge.data.qrcodeUrl, `/api/v1${AUTH}/${challenge.id}/qrcode`);
  assertProtectedCookie(setCookie(challenge.response, 'maya_admin_browser'), 'maya_admin_browser', '/api/v1/admin/auth');
  assert.equal(setCookie(challenge.response, 'leqi_admin'), '');
  const rawBrowser = challenge.cookie.split('=')[1];
  assert.equal(f.repository.challenges.get(challenge.id)!.browserHash, hash(rawBrowser));
  assert.equal(JSON.stringify(challenge.data).includes(rawBrowser), false);
  for (const cookie of [undefined, 'maya_admin_browser=' + secret(), challenge.cookie + '; ' + challenge.cookie]) {
    const result = await f.req(`${AUTH}/${challenge.id}`, { cookie });
    assert.equal(result.status, 401); assert.equal(result.data.error.code, 'ADMIN_BROWSER_MISMATCH');
  }
  const status = await f.req(`${AUTH}/${challenge.id}`, { cookie: challenge.cookie });
  assert.deepEqual(status.data, { status: 'pending', expiresAt: challenge.data.expiresAt });
  assert.equal((await f.req(`${AUTH}/${challenge.id}/qrcode`)).status, 401);
  const wrongOrigin = f.repository.challenges.get(challenge.id)!; wrongOrigin.origin = 'https://other.test';
  assert.equal((await f.req(`${AUTH}/${challenge.id}`, { cookie: challenge.cookie })).status, 401);
});

test('QR image requests share the challenge scene and selected environment, then reuse the cached image', async t => {
  const f = await fixture(t, 'develop'), challenge = await f.create();
  const images = await Promise.all(Array.from({ length: 4 }, () => f.req(`${AUTH}/${challenge.id}/qrcode`, { cookie: challenge.cookie })));
  for (const result of images) {
    assert.equal(result.status, 200); assert.deepEqual(result.data, PNG);
    assert.equal(result.response.headers.get('content-type'), 'image/png');
    assert.equal(result.response.headers.get('cache-control'), 'no-store');
    assert.equal(result.response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(result.response.headers.get('set-cookie'), null);
  }
  assert.deepEqual(f.qrCalls, [{ scene: challenge.id, env: 'develop' }]);
  await f.req(`${AUTH}/${challenge.id}/qrcode`, { cookie: challenge.cookie }); assert.equal(f.qrCalls.length, 1);
  const next = await f.create(challenge.cookie);
  await f.req(`${AUTH}/${next.id}/qrcode`, { cookie: next.cookie });
  assert.deepEqual(f.qrCalls[1], { scene: next.id, env: 'develop' });
  assert.notEqual(next.id, challenge.id);
});

test('only an authenticated, phone-verified mini admin can scan, and scanning never creates an admin session', async t => {
  const f = await fixture(t), challenge = await f.create(), alice = await f.login();
  assert.equal((await f.req(`${AUTH}/${challenge.id}/scan`, { method: 'POST', body: {} })).status, 401);
  const deviceToken = secret();
  await f.store.createSession({ hash: hash(deviceToken), kind: 'device', userId: alice.user.id, agentDeviceId: null, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  assert.equal((await f.mini(challenge.id, 'scan', deviceToken)).status, 401);
  const noPhone = await f.mini(challenge.id, 'scan', alice.accessToken);
  assert.equal(noPhone.status, 403); assert.equal(noPhone.data.error.code, 'PHONE_REQUIRED');
  assert.equal(await f.repository.authority(APP_ID), null);
  await f.verify(alice.accessToken);
  const scan = await f.mini(challenge.id, 'scan', alice.accessToken);
  assert.equal(scan.status, 200);
  assert.deepEqual(scan.data, { status: 'scanned', expiresAt: challenge.data.expiresAt, origin: ORIGIN, confirmationCode: challenge.data.confirmationCode });
  assert.equal(scan.response.headers.get('set-cookie'), null);
  assert.equal([...f.store.sessions.values()].filter(session => session.kind === 'admin').length, 0);
  assert.equal((await f.repository.authority(APP_ID))!.userId, alice.user.id);
  assert.equal((await f.consume(challenge.id, challenge.cookie)).status, 409);
  const bob = await f.login('not-admin', true);
  const denied = await f.mini(challenge.id, 'scan', bob.accessToken);
  assert.equal(denied.status, 403); assert.equal(denied.data.error.code, 'ADMIN_REQUIRED');
  assert.equal((await f.mini(challenge.id, 'confirm', bob.accessToken, { approved: true })).status, 403);
  assert.equal(f.repository.challenges.get(challenge.id)!.status, 'scanned');
});

test('confirmation requires an explicit boolean and cancellation prevents later confirmation or consumption', async t => {
  const f = await fixture(t), alice = await f.login('admin', true), challenge = await f.create();
  assert.equal((await f.mini(challenge.id, 'confirm', alice.accessToken, { approved: true })).status, 409);
  assert.equal((await f.mini(challenge.id, 'scan', alice.accessToken)).status, 200);
  for (const approved of [undefined, null, 'true', 'false', 1, 0, {}, []]) {
    const result = await f.mini(challenge.id, 'confirm', alice.accessToken, { approved });
    assert.equal(result.status, 422); assert.equal(result.data.error.code, 'ADMIN_INVALID_INPUT');
  }
  assert.equal(f.repository.challenges.get(challenge.id)!.status, 'scanned');
  const canceled = await f.mini(challenge.id, 'confirm', alice.accessToken, { approved: false });
  assert.equal(canceled.status, 200); assert.equal(canceled.data.status, 'cancelled');
  assert.equal(canceled.response.headers.get('set-cookie'), null);
  assert.equal((await f.consume(challenge.id, challenge.cookie)).status, 409);
  assert.equal((await f.mini(challenge.id, 'confirm', alice.accessToken, { approved: true })).status, 409);
  assert.equal((await f.mini(challenge.id, 'scan', alice.accessToken)).status, 409);
  assert.equal([...f.store.sessions.values()].filter(session => session.kind === 'admin').length, 0);
});

test('confirmed login is consumed once by its browser and rotates the prior admin cookie into a secure user-bound session', async t => {
  const f = await fixture(t), alice = await f.login('admin', true), challenge = await f.create();
  await f.confirm(challenge.id, alice.accessToken);
  const confirmed = await f.req(`${AUTH}/${challenge.id}`, { cookie: challenge.cookie }); assert.equal(confirmed.data.status, 'confirmed');
  assert.equal((await f.req(`${AUTH}/${challenge.id}/consume`, { method: 'POST', cookie: challenge.cookie, body: {} })).status, 403);
  assert.equal((await f.consume(challenge.id, challenge.cookie, 'https://other.test')).status, 403);
  assert.equal((await f.consume(challenge.id, 'maya_admin_browser=' + secret())).status, 401);
  const old = secret();
  await f.store.createSession({ hash: hash(old), kind: 'admin', userId: null, agentDeviceId: null, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const before = Date.now(), cookies = challenge.cookie + '; leqi_admin=' + old;
  const results = await Promise.all(Array.from({ length: 5 }, () => f.consume(challenge.id, cookies)));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409, 409, 409, 409]);
  const result = results.find(item => item.status === 200)!;
  assert.deepEqual(result.data, { ok: true });
  assertProtectedCookie(setCookie(result.response, 'leqi_admin'), 'leqi_admin', '/api/v1/admin');
  assert.match(setCookie(result.response, 'leqi_admin'), /Max-Age=28800/);
  const cleared = setCookie(result.response, 'maya_admin_browser'); assert.match(cleared, /^maya_admin_browser=;/); assert.match(cleared, /Max-Age=0/);
  const cookie = cookiePair(result.response, 'leqi_admin'), raw = cookie.split('=')[1];
  const session = f.store.sessions.get(hash(raw))!;
  assert.equal(session.kind, 'admin'); assert.equal(session.userId, alice.user.id);
  assert.ok(Date.parse(session.expiresAt) >= before + 8 * 60 * 60_000);
  assert.equal(f.store.sessions.has(hash(old)), false); assert.equal(f.store.sessions.has(raw), false);
  assert.equal((await f.req('/admin/session', { cookie })).status, 200);
  assert.equal((await f.req('/admin/overview', { token: raw })).status, 401);
  assert.equal((await f.req('/admin/overview', { cookie: cookie + '; ' + cookie })).status, 401);
});

test('expired challenges expose expiry status and reject image, scan, confirmation and consumption without issuing a session', async t => {
  const f = await fixture(t), alice = await f.login('admin', true), challenge = await f.create();
  await f.confirm(challenge.id, alice.accessToken);
  f.repository.challenges.get(challenge.id)!.expiresAt = new Date(Date.now() - 1).toISOString();
  const result = await f.req(`${AUTH}/${challenge.id}`, { cookie: challenge.cookie }); assert.equal(result.data.status, 'expired');
  for (const action of [
    () => f.req(`${AUTH}/${challenge.id}/qrcode`, { cookie: challenge.cookie }),
    () => f.mini(challenge.id, 'scan', alice.accessToken),
    () => f.mini(challenge.id, 'confirm', alice.accessToken, { approved: true }),
    () => f.consume(challenge.id, challenge.cookie),
  ]) {
    const denied = await action(); assert.equal(denied.status, 410); assert.equal(denied.data.error.code, 'ADMIN_CHALLENGE_EXPIRED');
    assert.equal(setCookie(denied.response, 'leqi_admin'), '');
  }
  assert.equal([...f.store.sessions.values()].filter(session => session.kind === 'admin').length, 0);
});

test('every admin request checks current authority and revocation immediately blocks both reads and writes', async t => {
  const f = await fixture(t), alice = await f.login('admin', true), challenge = await f.create();
  await f.confirm(challenge.id, alice.accessToken);
  const issued = await f.consume(challenge.id, challenge.cookie), cookie = cookiePair(issued.response, 'leqi_admin'); assert.equal(issued.status, 200);
  const count = f.repository.asserted.length;
  for (const path of ['/admin/session', '/admin/overview', '/admin/users', '/admin/runs']) assert.equal((await f.req(path, { cookie })).status, 200);
  assert.equal(f.repository.asserted.length, count + 4);
  const next = await f.create();
  f.repository.authorities.get(APP_ID)!.active = false;
  for (const path of ['/admin/session', '/admin/overview', '/admin/users', '/admin/runs']) {
    const denied = await f.req(path, { cookie }); assert.equal(denied.status, 401); assert.equal(denied.data.error.code, 'ADMIN_LOGIN_REQUIRED');
  }
  for (const [path, body] of [
    ['/admin/runs/' + 'a'.repeat(32) + '/void', { reason: 'test' }],
    ['/admin/sessions/revoke-user', { userId: alice.user.id }],
    ['/admin/logout', {}],
  ] as const) assert.equal((await f.req(path, { method: 'POST', cookie, origin: ORIGIN, body })).status, 401);
  assert.equal(f.repository.asserted.length, count + 11);
  assert.equal((await f.mini(next.id, 'scan', alice.accessToken)).status, 403);
  assert.equal(f.repository.authorities.get(APP_ID)!.active, false);
  const newChallenge = await f.req(AUTH, { method: 'POST', origin: ORIGIN, body: {} });
  assert.equal(newChallenge.status, 503); assert.equal(newChallenge.data.error.code, 'ADMIN_CONFIGURATION');
});

test('QR login configuration disables the old password endpoint and rejects old anonymous admin sessions', async t => {
  const f = await fixture(t);
  const legacy = await f.req('/admin/login', { method: 'POST', origin: ORIGIN, body: { password: PASSWORD } });
  assert.equal(legacy.status, 404); assert.equal(legacy.response.headers.get('set-cookie'), null);
  const raw = secret();
  await f.store.createSession({ hash: hash(raw), kind: 'admin', userId: null, agentDeviceId: null, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const result = await f.req('/admin/session', { cookie: 'leqi_admin=' + raw });
  assert.equal(result.status, 401); assert.equal(result.data.error.code, 'ADMIN_LOGIN_REQUIRED');
  assert.equal(f.repository.asserted.length, 0);
});

test('challenge creation fails closed without either ROOT_PHONE or an active established authority', async t => {
  const f = await fixture(t, 'release', false);
  const unavailable = await f.req(AUTH, { method: 'POST', origin: ORIGIN, body: {} });
  assert.equal(unavailable.status, 503); assert.equal(unavailable.data.error.code, 'ADMIN_CONFIGURATION');
  assert.equal(unavailable.response.headers.get('set-cookie'), null); assert.equal(f.repository.challenges.size, 0);
  f.repository.authorities.set(APP_ID, { appId: APP_ID, userId: '1', active: true, createdAt: new Date().toISOString() });
  assert.equal((await f.create()).status, 200);
  f.repository.authorities.get(APP_ID)!.active = false;
  const revoked = await f.req(AUTH, { method: 'POST', origin: ORIGIN, body: {} });
  assert.equal(revoked.status, 503); assert.equal(revoked.data.error.code, 'ADMIN_CONFIGURATION');
  assert.equal(revoked.response.headers.get('set-cookie'), null); assert.equal(f.repository.challenges.size, 1);
});

test('failed admin authorization is rate limited by mini user for both scan and confirm', async t => {
  const f = await fixture(t), root = await f.login('admin', true), challenge = await f.create();
  assert.equal((await f.mini(challenge.id, 'scan', root.accessToken)).status, 200);
  const other = await f.login('not-admin', true);
  for (const action of ['scan', 'confirm'] as const) {
    for (let attempt = 0; attempt < 30; attempt++) {
      const denied = await f.mini(challenge.id, action, other.accessToken, { approved: true });
      assert.equal(denied.status, 403); assert.equal(denied.data.error.code, 'ADMIN_REQUIRED');
    }
    const limited = await f.mini(challenge.id, action, other.accessToken, { approved: true });
    assert.equal(limited.status, 429); assert.equal(limited.data.error.code, 'TOO_MANY_REQUESTS');
  }
  assert.equal((await f.mini(challenge.id, 'scan', root.accessToken)).status, 200);
  assert.equal((await f.mini(challenge.id, 'confirm', root.accessToken, { approved: true })).status, 200);
});
