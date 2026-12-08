import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { createApp, proxyHops } from '../src/app.ts';
import { hash, secret } from '../src/domain.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';

const ORIGIN = 'https://leqi.test';
const PASSWORD = 'test-admin-password-at-least-16';
const RESULT = { score: 250, attempted: 2, cleared: 2, maxCombo: 2, perfects: 0, durationMs: 1000 };

async function fixture(t: TestContext, trustProxy: boolean | number = false) {
  const store = new MemoryStore(), tickets = new MemoryTickets(), wechat = new TestWeChat();
  const app = createApp({ store, tickets, wechat, appId: 'wx-test-app', publicOrigin: ORIGIN, adminPassword: PASSWORD, trustProxy, gitCommit: 'a'.repeat(40) });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  t.after(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  async function req(path: string, options: { method?: string; token?: string; cookie?: string; origin?: string; body?: unknown } = {}) {
    const response = await fetch(base + '/api/v1' + path, { method: options.method ?? 'GET', headers: {
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(options.token ? { Authorization: 'Bearer ' + options.token } : {}),
      ...(options.cookie ? { Cookie: options.cookie } : {}),
      ...(options.origin ? { Origin: options.origin } : {}),
    }, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
    const data = await response.json(); return { response, status: response.status, data };
  }
  async function login(name = 'alice', verified = false, inviteCode?: unknown) {
    const response = await req('/auth/wechat', { method: 'POST', body: { code: 'wx-' + name, inviteCode } }); assert.equal(response.status, 200);
    if (verified) assert.equal((await req('/auth/phone', { method: 'POST', token: response.data.accessToken, body: { code: 'wx-phone-authorized' } })).status, 200);
    return response.data;
  }
  async function binding(token: string) {
    const response = await req('/bindings', { method: 'POST', token, body: {} }); assert.equal(response.status, 200);
    return { ...response.data, ticket: new URL(response.data.qrText).searchParams.get('ticket')! };
  }
  async function device(token: string, id = 'cid_test_device') {
    const qr = await binding(token);
    const response = await req('/bindings/claim', { method: 'POST', body: { ticket: qr.ticket, agentDeviceId: id } }); assert.equal(response.status, 200);
    return response.data;
  }
  async function admin() {
    const response = await req('/admin/login', { method: 'POST', origin: ORIGIN, body: { password: PASSWORD } }); assert.equal(response.status, 200);
    const cookie = response.response.headers.get('set-cookie')!.split(';')[0]; return { ...response, cookie };
  }
  async function run(token: string, result = RESULT) {
    const start = await req('/games/leqi-manufacturing/runs', { method: 'POST', token, body: {} }); assert.equal(start.status, 200);
    const finish = await req(`/runs/${start.data.runId}/result`, { method: 'POST', token, body: result }); assert.equal(finish.status, 200);
    return { id: start.data.runId as string, data: finish.data };
  }
  return { req, login, binding, device, admin, run, store, tickets, wechat, base };
}

test('WeChat login uses server identity; phone authorization gates QR and never accepts a handwritten number', async t => {
  const f = await fixture(t);
  const bad = await f.req('/auth/wechat', { method: 'POST', body: { code: 'untrusted' } }); assert.equal(bad.status, 401);
  const alice = await f.login();
  assert.match(alice.accessToken, /^[a-f0-9]{64}$/); assert.equal(alice.user.phoneVerified, false); assert.equal(alice.user.phoneMasked, null);
  assert.deepEqual(Object.keys(alice.user).sort(), ['id', 'nickname', 'phoneMasked', 'phoneVerified']);
  assert.equal((await f.login()).user.id, alice.user.id);
  assert.equal((await f.req('/bindings', { method: 'POST', token: alice.accessToken, body: {} })).status, 403);
  assert.equal(f.tickets.bindings.size, 0);
  assert.equal((await f.req('/auth/phone', { method: 'POST', token: alice.accessToken, body: { phone: '13800138000' } })).status, 422);
  assert.equal(f.wechat.phoneCodes.length, 0);
  const phone = await f.req('/auth/phone', { method: 'POST', token: alice.accessToken, body: { code: 'wx-phone-authorized', phone: 'malicious' } });
  assert.equal(phone.status, 200); assert.equal(phone.data.user.phoneVerified, true); assert.equal(phone.data.user.phoneMasked, '+86****8000');
  assert.equal(JSON.stringify(phone.data).includes('13800138000'), false);
  const qr = await f.binding(alice.accessToken);
  const url = new URL(qr.qrText); assert.equal(url.origin, ORIGIN); assert.equal(url.pathname, '/bind'); assert.deepEqual([...url.searchParams.keys()], ['ticket']);
  assert.match(qr.ticket, /^[a-f0-9]{64}$/); assert.ok(Date.parse(qr.expiresAt) > Date.now());
  assert.equal(Buffer.from(qr.qrPngBase64, 'base64').subarray(1, 4).toString(), 'PNG');
  assert.equal(JSON.stringify(qr).includes('13800138000'), false); assert.equal(JSON.stringify(qr).includes(alice.accessToken), false);
});

test('pairing ticket is short-lived, single-use, atomic under concurrent claims and separate from device ID', async t => {
  const f = await fixture(t); const alice = await f.login('alice', true); const qr = await f.binding(alice.accessToken);
  assert.equal(f.tickets.bindings.has(hash(qr.ticket)), true); assert.equal(f.tickets.bindings.has(qr.ticket), false);
  const claims = await Promise.all(Array.from({ length: 5 }, () => f.req('/bindings/claim', { method: 'POST', body: { ticket: qr.ticket, agentDeviceId: 'cid_same' } })));
  assert.deepEqual(claims.map(r => r.status).sort(), [200, 410, 410, 410, 410]);
  const device = claims.find(r => r.status === 200)!.data;
  assert.notEqual(device.accessToken, qr.ticket); assert.notEqual(device.accessToken, alice.accessToken); assert.equal(device.user.id, alice.user.id);
  assert.equal((await f.req('/me', { token: device.accessToken })).status, 200);
  assert.equal((await f.req('/me', { token: 'cid_same' })).status, 401);
  const expired = secret(); await f.tickets.put(hash(expired), { userId: alice.user.id, expiresAt: new Date(Date.now() - 1000).toISOString() }, 120);
  assert.equal((await f.req('/bindings/claim', { method: 'POST', body: { ticket: expired, agentDeviceId: '' } })).status, 410);
  const fresh = await f.binding(alice.accessToken);
  assert.equal((await f.req('/bindings/claim', { method: 'POST', body: { ticket: fresh.ticket, agentDeviceId: { uuid: 'spoof' } } })).status, 422);
  assert.equal((await f.req('/bindings/claim', { method: 'POST', body: { ticket: fresh.ticket, agentDeviceId: '' } })).status, 200);
});

test('mini and device credentials have disjoint write permissions; logout revokes the exact bearer', async t => {
  const f = await fixture(t); const mini = await f.login('alice', true), device = await f.device(mini.accessToken);
  for (const token of [undefined, mini.accessToken]) assert.equal((await f.req('/games/leqi-manufacturing/runs', { method: 'POST', token, body: {} })).status, 401);
  assert.equal((await f.req('/auth/phone', { method: 'POST', token: device.accessToken, body: { code: 'wx-phone-authorized' } })).status, 401);
  assert.equal((await f.req('/me', { method: 'PATCH', token: device.accessToken, body: { nickname: '绕过' } })).status, 401);
  assert.equal((await f.req('/bindings', { method: 'POST', token: device.accessToken, body: {} })).status, 401);
  assert.equal((await f.req('/me', { method: 'PATCH', token: mini.accessToken, body: { nickname: '测试玩家' } })).status, 200);
  assert.equal((await f.req('/me', { token: device.accessToken })).data.user.nickname, '测试玩家');
  assert.equal((await f.req('/auth/logout', { method: 'POST', token: device.accessToken, body: {} })).status, 200);
  assert.equal((await f.req('/me', { token: device.accessToken })).status, 401);
  assert.equal((await f.req('/me', { token: mini.accessToken })).status, 200);
});

test('score submission binds to both account and device session; exact retry succeeds and conflicting retry fails', async t => {
  const f = await fixture(t); const alice = await f.login('alice', true), bob = await f.login('bob', true);
  const a = await f.device(alice.accessToken), a2 = await f.device(alice.accessToken), b = await f.device(bob.accessToken);
  const start = await f.req('/games/leqi-manufacturing/runs', { method: 'POST', token: a.accessToken, body: {} }); const id = start.data.runId;
  assert.match(id, /^[a-f0-9]{32}$/);
  assert.equal((await f.req(`/runs/${id}/result`, { method: 'POST', token: alice.accessToken, body: RESULT })).status, 401);
  for (const token of [a2.accessToken, b.accessToken]) assert.equal((await f.req(`/runs/${id}/result`, { method: 'POST', token, body: RESULT })).status, 404);
  const submitted = await f.req(`/runs/${id}/result`, { method: 'POST', token: a.accessToken, body: RESULT }); assert.equal(submitted.status, 200);
  const retried = await f.req(`/runs/${id}/result`, { method: 'POST', token: a.accessToken, body: RESULT }); assert.equal(retried.status, 200); assert.deepEqual(retried.data, submitted.data);
  const conflict = await f.req(`/runs/${id}/result`, { method: 'POST', token: a.accessToken, body: { ...RESULT, score: 300 } }); assert.equal(conflict.status, 409); assert.equal(conflict.data.error.code, 'RESULT_CONFLICT');
  const simultaneous = await Promise.all([f.req(`/runs/${id}/result`, { method: 'POST', token: a.accessToken, body: RESULT }), f.req(`/runs/${id}/result`, { method: 'POST', token: a.accessToken, body: { ...RESULT, score: 350 } })]);
  assert.deepEqual(simultaneous.map(r => r.status).sort(), [200, 409]);
  const board = await f.req('/leaderboard?gameId=leqi-manufacturing&limit=1', { token: a.accessToken });
  assert.deepEqual(board.data.items, [{ rank: 1, userId: alice.user.id, nickname: '', score: 250 }]); assert.deepEqual(board.data.me, board.data.items[0]);
  assert.equal((await f.req('/leaderboard')).data.me, null);
});

test('score validation and leaderboard protocol reject invalid values; ties use shared competition ranks', async t => {
  const f = await fixture(t); const alice = await f.login('alice', true), bob = await f.login('bob', true), carol = await f.login('carol', true);
  const a = await f.device(alice.accessToken), b = await f.device(bob.accessToken), c = await f.device(carol.accessToken);
  const start = await f.req('/games/leqi-manufacturing/runs', { method: 'POST', token: a.accessToken, body: {} });
  for (const invalid of [{ score: -1 }, { score: 1.5 }, { score: Number.MAX_SAFE_INTEGER + 1 }, { cleared: 3 }, { perfects: 3 }, { maxCombo: 3 }, { score: 1 }, { score: 100000 }, { durationMs: 8 * 86400000 }]) {
    assert.equal((await f.req(`/runs/${start.data.runId}/result`, { method: 'POST', token: a.accessToken, body: { ...RESULT, ...invalid } })).status, 422);
  }
  await f.run(a.accessToken); await f.run(b.accessToken); await f.run(c.accessToken, { ...RESULT, score: 200 });
  const board = await f.req('/leaderboard'); assert.deepEqual(board.data.items.map((row: any) => row.rank), [1, 1, 3]);
  assert.equal((await f.req('/leaderboard?limit=0')).status, 422); assert.equal((await f.req('/leaderboard?limit=101')).status, 422);
  assert.equal((await f.req('/leaderboard?gameId=other')).status, 404);
});

test('admin requires HttpOnly same-origin cookie; rejects bearer, absent Origin, foreign Origin and duplicate cookies', async t => {
  const f = await fixture(t); const alice = await f.login('alice', true);
  assert.equal((await f.req('/admin/session')).status, 401); assert.equal((await f.req('/admin/session', { token: alice.accessToken })).status, 401);
  for (const origin of [undefined, 'https://evil.test', ORIGIN + '.evil.test']) assert.equal((await f.req('/admin/login', { method: 'POST', origin, body: { password: PASSWORD } })).status, 403);
  const admin = await f.admin();
  const setCookie = admin.response.headers.get('set-cookie')!;
  assert.match(setCookie, /HttpOnly/i); assert.match(setCookie, /Secure/i); assert.match(setCookie, /SameSite=Strict/i); assert.match(setCookie, /Path=\/api\/v1\/admin/);
  assert.deepEqual(admin.data, { ok: true }); assert.equal(JSON.stringify(admin.data).includes('accessToken'), false);
  assert.equal((await f.req('/admin/session', { cookie: admin.cookie })).status, 200);
  assert.equal((await f.req('/admin/session', { cookie: admin.cookie + '; ' + admin.cookie })).status, 401);
  assert.equal((await f.req('/admin/sessions/revoke-user', { method: 'POST', cookie: admin.cookie, body: { userId: alice.user.id } })).status, 403);
  assert.equal((await f.req('/admin/sessions/revoke-user', { method: 'POST', cookie: admin.cookie, origin: 'https://evil.test', body: { userId: alice.user.id } })).status, 403);
  assert.equal((await f.req('/admin/logout', { method: 'POST', cookie: admin.cookie, origin: ORIGIN, body: {} })).status, 200);
  assert.equal((await f.req('/admin/session', { cookie: admin.cookie })).status, 401);
});

test('admin APIs expose masked public fields only; void preserves original score and audit, recomputes best, blocks replay', async t => {
  const f = await fixture(t); const alice = await f.login('alice', true), device = await f.device(alice.accessToken); const admin = await f.admin();
  await f.req('/me', { method: 'PATCH', token: alice.accessToken, body: { nickname: '<img src=x>' } });
  const low = await f.run(device.accessToken, { ...RESULT, score: 200 }), high = await f.run(device.accessToken, { ...RESULT, score: 300 });
  await f.req('/games/leqi-manufacturing/runs', { method: 'POST', token: device.accessToken, body: {} });
  const users = await f.req('/admin/users?limit=100', { cookie: admin.cookie }); assert.equal(users.status, 200);
  assert.deepEqual(Object.keys(users.data.items[0]).sort(), ['createdAt', 'id', 'invitedCount', 'nickname', 'phoneMasked', 'phoneVerified']);
  assert.equal(JSON.stringify(users.data).includes('13800138000'), false); assert.equal(users.data.items[0].phoneVerified, true);
  const runs = await f.req('/admin/runs?limit=100', { cookie: admin.cookie }); assert.equal(runs.data.items.length, 2);
  assert.deepEqual(Object.keys(runs.data.items[0]).sort(), ['createdAt', 'id', 'nickname', 'score', 'status', 'userId']);
  assert.equal(JSON.stringify(runs.data).includes(hash(device.accessToken)), false);
  assert.deepEqual((await f.req('/admin/overview', { cookie: admin.cookie })).data, { users: 1, verifiedUsers: 1, boundDevices: 1, submittedRuns: 2 });
  assert.equal((await f.req(`/admin/runs/${high.id}/void`, { method: 'POST', cookie: admin.cookie, origin: ORIGIN, body: { reason: '   ' } })).status, 422);
  assert.equal((await f.req(`/admin/runs/${high.id}/void`, { method: 'POST', cookie: admin.cookie, origin: ORIGIN, body: { reason: '异常成绩复核' } })).status, 200);
  assert.equal(f.store.attempts.get(high.id)!.score, 300); assert.equal(f.store.attempts.get(high.id)!.status, 'void');
  assert.equal(f.store.audit.length, 1); assert.equal(f.store.audit[0].reason, '异常成绩复核'); assert.equal(f.store.audit[0].actor, hash(admin.cookie.split('=')[1]));
  assert.equal((await f.req('/leaderboard')).data.items[0].score, 200);
  assert.equal((await f.req(`/runs/${high.id}/result`, { method: 'POST', token: device.accessToken, body: { ...RESULT, score: 300 } })).status, 409);
  await f.req(`/admin/runs/${low.id}/void`, { method: 'POST', cookie: admin.cookie, origin: ORIGIN, body: { reason: '二次复核' } });
  assert.deepEqual((await f.req('/leaderboard')).data.items, []);
});

test('admin revocation affects only target device sessions; mini and other players remain signed in', async t => {
  const f = await fixture(t); const alice = await f.login('alice', true), bob = await f.login('bob', true);
  const a = await f.device(alice.accessToken), a2 = await f.device(alice.accessToken), b = await f.device(bob.accessToken), admin = await f.admin();
  const pending = await f.req('/games/leqi-manufacturing/runs', { method: 'POST', token: a.accessToken, body: {} });
  assert.equal((await f.req('/admin/sessions/revoke-user', { method: 'POST', origin: ORIGIN, cookie: admin.cookie, body: { userId: alice.user.id } })).status, 200);
  for (const token of [a.accessToken, a2.accessToken]) assert.equal((await f.req('/me', { token })).status, 401);
  assert.equal((await f.req(`/runs/${pending.data.runId}/result`, { method: 'POST', token: a.accessToken, body: RESULT })).status, 401);
  assert.equal((await f.req('/me', { token: alice.accessToken })).status, 200); assert.equal((await f.req('/me', { token: b.accessToken })).status, 200);
  assert.equal((await f.req('/admin/session', { cookie: admin.cookie })).status, 200);
});

test('health checks both adapters; production routes never expose a mock login and errors hide internals', async t => {
  const f = await fixture(t);
  const healthy = await fetch(f.base + '/health'); assert.equal(healthy.status, 200); assert.deepEqual(await healthy.json(), { ok: true, gitCommit: 'a'.repeat(40) });
  f.tickets.failPing = true; const unavailable = await fetch(f.base + '/health'); assert.equal(unavailable.status, 503); assert.deepEqual(await unavailable.json(), { ok: false, gitCommit: 'a'.repeat(40) });
  f.tickets.failPing = false; f.store.failPing = true; assert.equal((await fetch(f.base + '/health')).status, 503);
  for (const path of ['/test/login', '/auth/test', '/auth/mock', '/mock/login']) assert.equal((await f.req(path, { method: 'POST', body: {} })).status, 404);
  const bindingPage = await fetch(f.base + '/bind?ticket=' + secret()); assert.equal(bindingPage.status, 200); assert.equal(bindingPage.headers.get('referrer-policy'), 'no-referrer');
  assert.equal((await bindingPage.text()).includes('ticket='), false);
  const oversized = await f.req('/auth/wechat', { method: 'POST', body: { code: 'x'.repeat(14000) } }); assert.equal(oversized.status, 413);
  assert.deepEqual(oversized.data, { error: { code: 'BODY_TOO_LARGE', message: '请求内容过大' } });
});

test('admin password attempts are limited, valid login rotates old cookie, and expired bearer cannot authorize', async t => {
  const f = await fixture(t);
  const first = await f.admin(), second = await f.req('/admin/login', { method: 'POST', cookie: first.cookie, origin: ORIGIN, body: { password: PASSWORD } });
  assert.equal(second.status, 200); assert.notEqual(second.response.headers.get('set-cookie')!.split(';')[0], first.cookie);
  assert.equal((await f.req('/admin/session', { cookie: first.cookie })).status, 401);
  const mini = await f.login(); f.store.sessions.get(hash(mini.accessToken))!.expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.equal((await f.req('/me', { token: mini.accessToken })).status, 401);
  for (let i = 0; i < 3; i++) assert.equal((await f.req('/admin/login', { method: 'POST', origin: ORIGIN, body: { password: 'wrong-password-1234' } })).status, 401);
  const limited = await f.req('/admin/login', { method: 'POST', origin: ORIGIN, body: { password: PASSWORD } });
  assert.equal(limited.status, 429); assert.equal(limited.data.error.code, 'TOO_MANY_REQUESTS');
});

test('input errors stay in the shared error envelope and server exceptions do not leak secrets', async t => {
  const f = await fixture(t);
  const malformed = await fetch(f.base + '/api/v1/auth/wechat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(malformed.status, 400); assert.equal((await malformed.json()).error.code, 'INVALID_JSON');
  const array = await f.req('/auth/wechat', { method: 'POST', body: [] }); assert.equal(array.status, 415);
  f.wechat.login = async () => { throw new Error('test-app-secret-full-phone-13800138000'); };
  const failed = await f.req('/auth/wechat', { method: 'POST', body: { code: 'wx-valid' } });
  assert.equal(failed.status, 500); assert.deepEqual(failed.data, { error: { code: 'INTERNAL_ERROR', message: '服务暂时不可用，请稍后重试' } });
});

test('all-time and Beijing weekly leaderboards use their own best score and weekly void recalculates', async t => {
  const f = await fixture(t); const alice = await f.login('alice', true), bob = await f.login('bob', true);
  const a = await f.device(alice.accessToken), b = await f.device(bob.accessToken), admin = await f.admin();
  const historic = await f.run(a.accessToken, { ...RESULT, score: 1000 });
  const beijing = new Date(Date.now() + 8 * 3_600_000);
  const monday = Date.UTC(beijing.getUTCFullYear(), beijing.getUTCMonth(), beijing.getUTCDate() - (beijing.getUTCDay() + 6) % 7) - 8 * 3_600_000;
  f.store.attempts.get(historic.id)!.finishedAt = new Date(monday - 1).toISOString();
  const current = await f.run(a.accessToken, { ...RESULT, score: 300 });
  await f.run(a.accessToken, { ...RESULT, score: 200 }); await f.run(b.accessToken, { ...RESULT, score: 300 });
  const all = await f.req('/leaderboard?period=all&limit=100', { token: a.accessToken }); assert.equal(all.status, 200); assert.equal(all.data.items[0].score, 1000); assert.equal(all.data.me.score, 1000);
  const weekly = await f.req('/leaderboard?period=week&limit=100', { token: a.accessToken }); assert.equal(weekly.status, 200);
  assert.deepEqual(weekly.data.items.map((row: any) => [row.score, row.rank]), [[300, 1], [300, 1]]); assert.equal(weekly.data.me.score, 300);
  assert.equal((await f.req('/leaderboard?period=month')).status, 422);
  await f.req(`/admin/runs/${current.id}/void`, { method: 'POST', cookie: admin.cookie, origin: ORIGIN, body: { reason: '本周成绩复核' } });
  const changed = await f.req('/leaderboard?period=week', { token: a.accessToken }); assert.equal(changed.data.me.score, 200); assert.equal(changed.data.me.rank, 2);
  assert.equal((await f.req('/leaderboard?period=all')).data.items[0].score, 1000);
});

test('public invite codes count only a new friend who verifies phone, binds glasses and completes first game', async t => {
  const f = await fixture(t); const alice = await f.login('alice', true), carol = await f.login('carol', true);
  assert.equal((await f.req('/invites')).status, 401);
  const own = await f.req('/invites', { token: alice.accessToken }), other = await f.req('/invites', { token: carol.accessToken });
  assert.equal(own.status, 200); assert.match(own.data.inviteCode, /^[a-f0-9]{32}$/); assert.equal(own.data.invitedCount, 0);
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.inviteCode, own.data.inviteCode);
  assert.notEqual(own.data.inviteCode, other.data.inviteCode); assert.notEqual(own.data.inviteCode, alice.accessToken);
  // Viewing a sharing page and fetching share metadata do not register a friend.
  await fetch(f.base + '/bind?inviteCode=' + own.data.inviteCode);
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 0);
  const bob = await f.login('bob', false, own.data.inviteCode);
  assert.equal(f.store.referrals.get(bob.user.id)?.inviterId, alice.user.id);
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 0);
  await f.req('/auth/phone', { method: 'POST', token: bob.accessToken, body: { code: 'wx-phone-authorized' } });
  const eye = await f.device(bob.accessToken);
  assert.equal((await f.req('/invites', { token: eye.accessToken })).status, 401);
  assert.equal((await f.req('/invites', { token: own.data.inviteCode })).status, 401);
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 0);
  const start = await f.req('/games/leqi-manufacturing/runs', { method: 'POST', token: eye.accessToken, body: {} });
  const finishes = await Promise.all(Array.from({ length: 4 }, () => f.req(`/runs/${start.data.runId}/result`, { method: 'POST', token: eye.accessToken, body: RESULT })));
  assert.ok(finishes.every(response => response.status === 200));
  const completed = f.store.referrals.get(bob.user.id)!.qualifiedAt; assert.ok(completed);
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 1);
  await f.run(eye.accessToken); await f.login('bob', false, other.data.inviteCode); await f.login('bob', false, own.data.inviteCode);
  assert.equal(f.store.referrals.get(bob.user.id)!.qualifiedAt, completed);
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 1);
  assert.equal((await f.req('/invites', { token: carol.accessToken })).data.invitedCount, 0);
  const admin = await f.admin();
  await f.req(`/admin/runs/${start.data.runId}/void`, { method: 'POST', cookie: admin.cookie, origin: ORIGIN, body: { reason: '成绩复核不撤销首次入场事件' } });
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 1);
  const users = await f.req('/admin/users', { cookie: admin.cookie }); assert.equal(users.data.items.find((user: any) => user.id === alice.user.id).invitedCount, 1);
  assert.equal(JSON.stringify(users.data).includes(own.data.inviteCode), false);
});

test('invalid codes never block login; old users, self-invites and other AppIDs cannot be attributed', async t => {
  const f = await fixture(t); const alice = await f.login('alice'); const own = (await f.req('/invites', { token: alice.accessToken })).data;
  for (const [index, inviteCode] of [null, 123, {}, 'invalid', 'f'.repeat(32)].entries()) {
    const user = await f.login('invalid-' + index, false, inviteCode); assert.equal(f.store.referrals.has(user.user.id), false);
  }
  await f.login('alice', false, own.inviteCode); assert.equal(f.store.referrals.has(alice.user.id), false);
  const old = await f.login('old-user'); await f.login('old-user', false, own.inviteCode); assert.equal(f.store.referrals.has(old.user.id), false);
  const crossed = await f.store.login('another-app', 'cross-app-friend', own.inviteCode); assert.equal(f.store.referrals.has(crossed.id), false);
  const results = await Promise.all(Array.from({ length: 8 }, () => f.login('new-concurrent', false, own.inviteCode)));
  assert.equal(new Set(results.map(user => user.user.id)).size, 1); assert.equal(f.store.referrals.get(results[0].user.id)?.inviterId, alice.user.id);
  assert.equal(f.store.referrals.size, 1); assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 0);
});

test('bounded proxy hops recover distinct client IP rate limits behind Traefik and NGINX', async t => {
  const f = await fixture(t, 2);
  for (const [client, prefix] of [['203.0.113.7', ''], ['203.0.113.8', '198.51.100.99, ']]) {
    const response = await fetch(f.base + '/api/v1/auth/wechat', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': prefix + client + ', 172.30.0.2' }, body: JSON.stringify({ code: 'wx-proxy-user' }) });
    assert.equal(response.status, 200);
    assert.equal(f.tickets.counts.get('login:' + hash(client))?.used, 1);
  }
  assert.equal(f.tickets.counts.has('login:' + hash('172.30.0.2')), false);
  assert.equal(f.tickets.counts.has('login:' + hash('198.51.100.99')), false);
});

test('proxy configuration only accepts the explicit 0/1/2 controlled-hop choices', () => {
  assert.equal(proxyHops(undefined), 0);
  for (const value of ['0', '1', '2']) assert.equal(proxyHops(value), Number(value));
  for (const value of ['', 'true', 'false', '3', '-1', '1.5', '01', ' 2', '2 ']) assert.throws(() => proxyHops(value), /TRUST_PROXY/);
});
