import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { createApp, proxyHops } from '../src/app.ts';
import { hash, secret, weekWindow } from '../src/domain.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';
import { MemoryAdminLogin } from './support/admin-memory.ts';

const ORIGIN = 'https://leqi.test';
const PASSWORD = 'test-admin-password-at-least-16';
const makeResult = (cleared: number, bossCleared = 0) => ({ score: cleared + 2 * bossCleared, attempted: Math.max(1, cleared), cleared, bossCleared, maxCombo: cleared, perfects: 0, durationMs: 1000 });
const RESULT = makeResult(10);
const rokidCredential = (accountId: string) => ({ accountId, accountCode: 'verified-' + accountId });

async function fixture(t: TestContext, trustProxy: boolean | number = false, rokidEnabled = true) {
  const store = new MemoryStore(), tickets = new MemoryTickets(), wechat = new TestWeChat();
  const rokid = rokidEnabled ? { verify: async (accountId: string, accountCode: string) => accountCode === rokidCredential(accountId).accountCode } : undefined;
  const app = createApp({ store, tickets, wechat, rokid, appId: 'wx-test-app', publicOrigin: ORIGIN, adminPassword: PASSWORD, trustProxy, gitCommit: 'a'.repeat(40) });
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
  async function device(token: string, id = 'rokid-fixture-' + store.sessions.get(hash(token))?.userId) {
    const qr = await binding(token);
    const response = await req('/bindings/claim', { method: 'POST', body: { ticket: qr.ticket, ...rokidCredential(id) } }); assert.equal(response.status, 200);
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
  assert.deepEqual(Object.keys(alice.user).sort(), ['avatarUrl', 'id', 'nickname', 'phoneMasked', 'phoneVerified']);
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

test('Rokid verification precedes consumption of the short-lived, single-use pairing ticket', async t => {
  const f = await fixture(t); const alice = await f.login('alice', true); const qr = await f.binding(alice.accessToken);
  const credential = rokidCredential('rokid-fixture-atomic');
  const claim = (ticket: string, fields = credential) => f.req('/bindings/claim', { method: 'POST', body: { ticket, ...fields } });
  assert.equal(f.tickets.bindings.has(hash(qr.ticket)), true); assert.equal(f.tickets.bindings.has(qr.ticket), false);
  const malformed = await claim(qr.ticket, { ...credential, accountId: '  ' });
  assert.equal(malformed.status, 422);
  const rejected = await claim(qr.ticket, { ...credential, accountCode: 'invalid-code' });
  assert.equal(rejected.status, 401); assert.equal(rejected.data.error.code, 'ROKID_VERIFICATION_FAILED');
  assert.equal(f.tickets.bindings.has(hash(qr.ticket)), true);
  const claims = await Promise.all(Array.from({ length: 5 }, () => claim(qr.ticket)));
  assert.deepEqual(claims.map(r => r.status).sort(), [200, 410, 410, 410, 410]);
  const device = claims.find(r => r.status === 200)!.data;
  assert.notEqual(device.accessToken, qr.ticket); assert.notEqual(device.accessToken, alice.accessToken); assert.equal(device.user.id, alice.user.id);
  assert.equal(device.rokidBound, true);
  assert.equal((await f.req('/me', { token: device.accessToken })).data.rokidBound, true);
  assert.equal((await f.req('/me', { token: alice.accessToken })).data.rokidBound, true);
  assert.equal((await f.req('/me', { token: credential.accountId })).status, 401);
  assert.equal(JSON.stringify(device).includes(credential.accountId), false);
  assert.equal(JSON.stringify([...f.store.rokidBindings]).includes(credential.accountId), false);
  const expired = secret(); await f.tickets.put(hash(expired), { userId: alice.user.id, expiresAt: new Date(Date.now() - 1000).toISOString() }, 120);
  assert.equal((await claim(expired)).status, 410);
});

test('Rokid verification requires configuration and keeps existing sessions valid', async t => {
  const f = await fixture(t, false, false); const mini = await f.login('legacy-owner', true);
  const qr = await f.binding(mini.accessToken);
  const credential = rokidCredential('rokid-fixture-disabled');
  for (const [path, body] of [['/bindings/claim', { ticket: qr.ticket, ...credential }], ['/auth/rokid', credential]] as const) {
    const response = await f.req(path, { method: 'POST', body });
    assert.equal(response.status, 503); assert.equal(response.data.error.code, 'ROKID_NOT_CONFIGURED');
  }
  assert.equal(f.tickets.bindings.has(hash(qr.ticket)), true);
  assert.equal((await f.req('/me', { token: mini.accessToken })).data.rokidBound, false);
  assert.equal((await f.req('/leaderboard')).status, 200);
});

test('Rokid pairing is one to one, restores expired sessions and can be released only by its owner', async t => {
  const f = await fixture(t); const alice = await f.login('alice', true), bob = await f.login('bob', true);
  const credential = rokidCredential('rokid-fixture-persistent');
  const claim = async (token: string, fields = credential) => {
    const qr = await f.binding(token);
    return f.req('/bindings/claim', { method: 'POST', body: { ticket: qr.ticket, ...fields } });
  };
  const restore = () => f.req('/auth/rokid', { method: 'POST', body: credential });
  const unbind = (token: string) => f.req('/bindings/rokid', { method: 'DELETE', token });
  const missing = await restore(); assert.equal(missing.status, 404); assert.equal(missing.data.error.code, 'ROKID_NOT_BOUND');
  const results = await Promise.all([claim(alice.accessToken), claim(bob.accessToken)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const winnerIndex = results.findIndex(r => r.status === 200);
  const owner = [alice, bob][winnerIndex], other = [alice, bob][1 - winnerIndex];
  const initial = results[winnerIndex].data;
  assert.equal(results[1 - winnerIndex].data.error.code, 'ROKID_ALREADY_BOUND');
  const duplicate = await claim(owner.accessToken, rokidCredential('rokid-fixture-different'));
  assert.equal(duplicate.status, 409); assert.equal(duplicate.data.error.code, 'ROKID_ALREADY_BOUND');
  assert.equal((await unbind(other.accessToken)).status, 404);

  const legacyToken = secret();
  await f.store.createSession({ hash: hash(legacyToken), kind: 'device', userId: owner.user.id,
    agentDeviceId: 'legacy-cid-metadata', expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const legacyUnbind = await unbind(legacyToken);
  assert.equal(legacyUnbind.status, 404); assert.equal(legacyUnbind.data.error.code, 'ROKID_NOT_BOUND');
  assert.equal((await f.req('/me', { token: legacyToken })).data.rokidBound, false);

  f.store.sessions.get(hash(initial.accessToken))!.expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.equal((await f.req('/me', { token: initial.accessToken })).status, 401);
  const restored = await restore(); assert.equal(restored.status, 200); assert.equal(restored.data.rokidBound, true);
  assert.equal(restored.data.user.id, owner.user.id);
  const secondary = await claim(owner.accessToken); assert.equal(secondary.status, 200);
  assert.equal((await f.store.overview()).boundDevices, 1);
  assert.equal((await unbind(restored.data.accessToken)).status, 200);
  assert.equal((await f.req('/me', { token: secondary.data.accessToken })).status, 401);
  assert.equal((await f.req('/me', { token: owner.accessToken })).data.rokidBound, false);
  assert.equal((await f.req('/me', { token: legacyToken })).status, 200);
  assert.equal((await restore()).status, 404);

  const rebound = await claim(other.accessToken); assert.equal(rebound.status, 200);
  assert.equal((await unbind(restored.data.accessToken)).status, 401);
  assert.equal((await unbind(other.accessToken)).status, 200);
  assert.equal((await f.req('/me', { token: rebound.data.accessToken })).status, 401);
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
  assert.equal((await f.req('/me', { token: mini.accessToken })).data.rokidBound, true);
});

test('score submission binds to both account and device session; exact retry succeeds and conflicting retry fails', async t => {
  const f = await fixture(t); const alice = await f.login('alice', true), bob = await f.login('bob', true);
  const a = await f.device(alice.accessToken), a2 = await f.device(alice.accessToken), b = await f.device(bob.accessToken);
  const start = await f.req('/games/leqi-manufacturing/runs', { method: 'POST', token: a.accessToken, body: {} }); const id = start.data.runId;
  assert.match(id, /^[a-f0-9]{32}$/);
  assert.equal((await f.req(`/runs/${id}/result`, { method: 'POST', token: alice.accessToken, body: RESULT })).status, 401);
  for (const token of [a2.accessToken, b.accessToken]) assert.equal((await f.req(`/runs/${id}/result`, { method: 'POST', token, body: RESULT })).status, 404);
  const submitted = await f.req(`/runs/${id}/result`, { method: 'POST', token: a.accessToken, body: RESULT }); assert.equal(submitted.status, 200);
  const retried = await f.req(`/runs/${id}/result`, { method: 'POST', token: a.accessToken, body: RESULT }); assert.equal(retried.status, 200);
  const { weekly: submittedWeekly, ...submittedLegacy } = submitted.data;
  const { weekly: retriedWeekly, ...retriedLegacy } = retried.data;
  assert.deepEqual(retriedLegacy, submittedLegacy);
  assert.equal(submittedWeekly.improved, true); assert.equal(retriedWeekly.improved, false);
  const conflict = await f.req(`/runs/${id}/result`, { method: 'POST', token: a.accessToken, body: makeResult(12) }); assert.equal(conflict.status, 409); assert.equal(conflict.data.error.code, 'RESULT_CONFLICT');
  const simultaneous = await Promise.all([f.req(`/runs/${id}/result`, { method: 'POST', token: a.accessToken, body: RESULT }), f.req(`/runs/${id}/result`, { method: 'POST', token: a.accessToken, body: makeResult(14) })]);
  assert.deepEqual(simultaneous.map(r => r.status).sort(), [200, 409]);
  const board = await f.req('/leaderboard?gameId=leqi-manufacturing&limit=1', { token: a.accessToken });
  assert.deepEqual(board.data.items, [{ rank: 1, userId: alice.user.id, nickname: '', avatarUrl: null, score: 10 }]); assert.deepEqual(board.data.me, board.data.items[0]);
  assert.equal((await f.req('/leaderboard')).data.me, null);
});

test('public score and social rows and share cards mask phone nicknames while owners can edit the original', async t => {
  const f = await fixture(t), owner = await f.login('masked', true);
  const token = owner.accessToken, eye = await f.device(token);
  await f.run(eye.accessToken);
  const nickname = '玩家 ＋８６ １３８-００１３-８０００';
  const edited = await f.req('/me', { token, method: 'PATCH', body: { nickname } });
  assert.equal(edited.data.user.nickname, nickname);
  const card = (await f.req('/shares/me', { token })).data;
  const path = '/shares/' + card.shareCode;
  const friend = await f.login('friend', true, card.shareCode);
  await f.device(friend.accessToken);
  assert.equal(card.nickname, '玩家 ****8000');
  assert.equal((await f.req(path)).data.nickname, card.nickname);
  assert.equal((await f.req(path + '/likes', { token: friend.accessToken, method: 'POST', body: {} })).data.nickname, card.nickname);
  for (const metric of ['score', 'likes', 'invites']) {
    const board = '/leaderboard?metric=' + metric;
    assert.equal((await f.req(board)).data.items[0].nickname, card.nickname);
    assert.equal((await f.req(board + '&period=week', { token })).data.me.nickname, card.nickname);
  }
  for (const [raw, shown] of [['鸭13800138000号', '鸭****8000号'], ['duck +1 (202) 555-0123', 'duck ****0123'],
    ['鸭队 2026-12-11', '鸭队 2026-12-11'], ['编号 12345678901', '编号 12345678901']]) {
    await f.req('/me', { token, method: 'PATCH', body: { nickname: raw } });
    assert.equal((await f.req(path)).data.nickname, shown);
  }
});

test('weekly result progress counts strictly lower public users, excludes staff and ties, and survives a limited board', async t => {
  const f = await fixture(t);
  const staff = await f.login('weekly-staff', true), staffEye = await f.device(staff.accessToken);
  await f.run(staffEye.accessToken, makeResult(9));
  const roles = new MemoryAdminLogin(f.store);
  assert.equal((await roles.bootstrap('wx-test-app', '+8613800138000'))?.userId, staff.user.id);
  const low = await f.login('weekly-low', true), lowEye = await f.device(low.accessToken);
  await f.run(lowEye.accessToken, makeResult(8));
  await f.run(lowEye.accessToken, makeResult(9));
  const tie = await f.login('weekly-tie', true), tieEye = await f.device(tie.accessToken);
  await f.run(tieEye.accessToken, makeResult(10));
  const high = await f.login('weekly-high', true), highEye = await f.device(high.accessToken);
  await f.run(highEye.accessToken, makeResult(20));
  const owner = await f.login('weekly-owner', true), eye = await f.device(owner.accessToken);
  const first = await f.run(eye.accessToken);
  assert.deepEqual({ ...first.data.weekly, start: undefined, end: undefined }, {
    period: 'week', score: 10, rank: 2, previousBestScore: 0, improved: true, beatenUsers: 1,
    start: undefined, end: undefined,
  });
  const limited = await f.req('/leaderboard?period=week&limit=1', { token: eye.accessToken });
  assert.equal(limited.data.items.length, 1); assert.equal(limited.data.me.userId, owner.user.id);
  assert.equal(limited.data.me.rank, 2); assert.equal(limited.data.me.beatenUsers, 1);
  assert.deepEqual(limited.data.window, { start: first.data.weekly.start, end: first.data.weekly.end });
  assert.equal((await f.req('/leaderboard', { token: eye.accessToken })).data.me.beatenUsers, undefined);
  assert.equal((await f.run(eye.accessToken)).data.weekly.improved, false);
  assert.equal((await f.run(eye.accessToken, makeResult(9))).data.weekly.improved, false);
  const improved = await f.run(eye.accessToken, makeResult(12));
  assert.equal(improved.data.weekly.improved, true); assert.equal(improved.data.weekly.previousBestScore, 10);
  assert.equal(improved.data.weekly.beatenUsers, 2);
  const staffResult = await f.run(staffEye.accessToken, makeResult(40));
  assert.equal(staffResult.data.weekly.rank, null); assert.equal(staffResult.data.weekly.beatenUsers, 0);
  assert.equal(staffResult.data.weekly.improved, false);
});

test('zero-score first participation never produces an improvement congratulations', async t => {
  const f = await fixture(t); const owner = await f.login('weekly-zero', true), eye = await f.device(owner.accessToken);
  const submitted = await f.run(eye.accessToken, { score: 0, attempted: 1, cleared: 0, maxCombo: 0, perfects: 0, durationMs: 1000 });
  assert.equal(submitted.data.cartridgeSaved, true);
  assert.equal(submitted.data.weekly.rank, 1); assert.equal(submitted.data.weekly.score, 0);
  assert.equal(submitted.data.weekly.improved, false); assert.equal(submitted.data.weekly.beatenUsers, 0);
});

test('parallel exact submissions acknowledge a weekly improvement only once', async t => {
  const f = await fixture(t); const owner = await f.login('weekly-parallel', true), eye = await f.device(owner.accessToken);
  const start = await f.req('/games/leqi-manufacturing/runs', { method: 'POST', token: eye.accessToken, body: {} });
  const replies = await Promise.all(Array.from({ length: 5 }, () => f.req(`/runs/${start.data.runId}/result`, {
    method: 'POST', token: eye.accessToken, body: RESULT,
  })));
  assert.ok(replies.every(reply => reply.status === 200));
  assert.ok(replies.every(reply => reply.data.runId === start.data.runId && reply.data.cartridgeSaved === true));
  const archive = await f.req('/games/leqi-manufacturing/cartridges', { token: owner.accessToken });
  assert.equal(archive.data.items[0].runs, 1);
  assert.equal(replies.filter(reply => reply.data.weekly.improved).length, 1);
  assert.equal(f.store.attempts.size, 1);
});

test('new-week improvement compares this week only and replaying last week never inserts an old result', async t => {
  const store = new MemoryStore(); const owner = await store.login('weekly-clock', 'owner');
  let now = Date.parse('2026-12-06T15:59:59.000Z');
  t.mock.method(Date, 'now', () => now);
  const submit = async (score: number) => {
    const id = await store.createRun(owner.id, 'weekly-session');
    store.attempts.get(id)!.createdAt = new Date(now - 1000).toISOString();
    return { id, weekly: await store.finishRun(id, owner.id, 'weekly-session', makeResult(score)) };
  };
  const old = await submit(20); assert.equal(old.weekly.improved, true);
  now += 2000;
  assert.equal((await store.leaderboard(owner.id, 1, 'week')).me, null);
  const current = await submit(10);
  assert.equal(current.weekly.improved, true); assert.equal(current.weekly.previousBestScore, 0);
  assert.notEqual(current.weekly.start, old.weekly.start);
  const replay = await store.finishRun(old.id, owner.id, 'weekly-session', makeResult(20));
  assert.equal(replay.improved, false); assert.equal(replay.score, 10);
  assert.equal((await store.leaderboard(owner.id, 1, 'week')).me?.score, 10);
  assert.equal(await store.bestScore(owner.id), 20);
});

test('persistent administrators keep their results and personal best but never occupy public all-time or weekly ranks', async t => {
  const f = await fixture(t);
  const owner = await f.login('administrator', true), ownerDevice = await f.device(owner.accessToken);
  const old = await f.run(ownerDevice.accessToken, makeResult(20));
  assert.equal(old.data.rank, 1);
  const roles = new MemoryAdminLogin(f.store);
  assert.equal((await roles.bootstrap('wx-test-app', '+8613800138000'))?.userId, owner.user.id);
  for (const period of ['all', 'week']) {
    const empty = await f.req('/leaderboard?period=' + period, { token: owner.accessToken });
    assert.deepEqual(empty.data.items, []); assert.equal(empty.data.me, null);
  }
  const submitted = await f.run(ownerDevice.accessToken, makeResult(24));
  assert.equal(submitted.data.score, 24); assert.equal(submitted.data.bestScore, 24); assert.equal(submitted.data.rank, null);
  const lower = await f.run(ownerDevice.accessToken, makeResult(22));
  assert.equal(lower.data.bestScore, 24); assert.equal(lower.data.rank, null);
  const players = [];
  for (const [index, score] of [16, 16, 12].entries()) {
    const mini = await f.login('public-' + index, true), eye = await f.device(mini.accessToken);
    await f.run(eye.accessToken, makeResult(score)); players.push(mini);
  }
  const verify = async () => {
    for (const period of ['all', 'week']) {
      const board = await f.req('/leaderboard?period=' + period, { token: owner.accessToken });
      assert.equal(board.status, 200); assert.equal(board.data.me, null);
      assert.deepEqual(board.data.items.map((row: any) => row.userId), players.map(player => player.user.id));
      assert.deepEqual(board.data.items.map((row: any) => row.rank), [1, 1, 3]);
      const limited = await f.req('/leaderboard?period=' + period + '&limit=2', { token: players[2].accessToken });
      assert.deepEqual(limited.data.items.map((row: any) => row.rank), [1, 1]);
      assert.equal(limited.data.me.rank, 3);
      assert.equal((await f.req('/leaderboard?period=' + period + '&limit=1')).data.items[0].userId, players[0].user.id);
      const personal = await f.req('/games/leqi-manufacturing/runs?period=' + period, { token: owner.accessToken });
      assert.equal(personal.status, 200);
      assert.deepEqual(personal.data.items.map((row: any) => [row.rank, row.runId]), [[1, submitted.id], [2, lower.id], [3, old.id]]);
    }
  };
  await verify();
  roles.authorities.get('wx-test-app')!.active = false;
  await f.store.updatePhone(owner.user.id, '+8613900139000');
  await verify();
  assert.equal(await f.store.bestScore(owner.user.id), 24);
  const admin = await f.admin();
  const records = (await f.req('/admin/runs', { cookie: admin.cookie })).data.items.filter((row: any) => row.userId === owner.user.id);
  assert.equal(records.length, 3); assert.ok(records.some((row: any) => row.id === old.id && row.score === 20));
  assert.equal(f.store.attempts.get(old.id)?.status, 'finished');
});

test('personal ranked history is private, limits results and ranks every valid settled run', async t => {
  const f = await fixture(t);
  const owner = await f.login('history-owner', true), other = await f.login('history-other', true);
  const eye = await f.device(owner.accessToken), otherEye = await f.device(other.accessToken);
  const path = '/games/leqi-manufacturing/runs';
  const [outside, first, later, excluded] = await Promise.all([20, 16, 16, 40].map(score => f.run(eye.accessToken, makeResult(score))));
  const zero = await f.run(eye.accessToken, { score: 0, attempted: 1, cleared: 0, maxCombo: 0, perfects: 0, durationMs: 1000 });
  const foreign = await f.run(otherEye.accessToken, makeResult(48));
  await f.req(path, { method: 'POST', token: eye.accessToken, body: {} });
  await f.store.voidRun(excluded.id, 'history fixture', hash('test history reviewer'));
  const start = Date.parse(weekWindow().start);
  for (const [run, when] of [[outside, start - 1], [first, start], [later, start + 1], [zero, start + 2]] as const) {
    f.store.attempts.get(run.id)!.finishedAt = new Date(when).toISOString();
  }

  assert.equal((await f.req(path)).status, 401);
  assert.equal((await f.req(path, { cookie: (await f.admin()).cookie })).status, 401);
  const account = { token: owner.accessToken };
  assert.equal((await f.req('/games/other/runs', account)).data.error.code, 'GAME_NOT_FOUND');
  for (const invalid of ['0', '101', '1&limit=2']) assert.equal((await f.req(`${path}?limit=${invalid}`, account)).data.error.code, 'INVALID_LIMIT');
  assert.equal((await f.req(`${path}?period=other`, account)).data.error.code, 'INVALID_PERIOD');
  const history = await f.req(`${path}?userId=${other.user.id}`, account);
  assert.equal(history.status, 200);
  assert.equal(history.data.period, 'all');
  assert.equal(history.response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(history.data.items.map((row: any) => [row.rank, row.runId, row.score]), [[1, outside.id, 20], [2, later.id, 16], [2, first.id, 16], [4, zero.id, 0]]);
  assert.deepEqual(history.data.items[1], { ...makeResult(16), rank: 2, runId: later.id, finishedAt: new Date(start + 1).toISOString() });
  const week = await f.req(`${path}?period=week&limit=2`, { token: eye.accessToken });
  assert.equal(week.data.period, 'week');
  assert.deepEqual(week.data.items.map((row: any) => [row.rank, row.runId]), [[1, later.id], [1, first.id]]);
  const own = await f.req(path, { token: other.accessToken });
  assert.deepEqual(own.data.items.map((row: any) => row.runId), [foreign.id]);
  const newPlayer = await f.login('history-new');
  assert.deepEqual((await f.req(path, { token: newPlayer.accessToken })).data, { period: 'all', items: [] });
});

test('personal history rejects expired and revoked device sessions while valid sessions share the account history', async t => {
  const f = await fixture(t), owner = await f.login('history-session-owner', true);
  const expired = await f.device(owner.accessToken), revoked = await f.device(owner.accessToken), active = await f.device(owner.accessToken);
  const finished = await f.run(active.accessToken);
  const path = '/games/leqi-manufacturing/runs';
  f.store.sessions.get(hash(expired.accessToken))!.expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.equal((await f.req(path, { token: expired.accessToken })).status, 401);
  assert.equal((await f.req('/auth/logout', { method: 'POST', token: revoked.accessToken, body: {} })).status, 200);
  assert.equal((await f.req(path, { token: revoked.accessToken })).status, 401);
  assert.equal((await f.req(path, { token: secret() })).status, 401);
  for (const token of [owner.accessToken, active.accessToken]) {
    const response = await f.req(path, { token });
    assert.equal(response.status, 200);
    assert.deepEqual(response.data.items.map((row: any) => row.runId), [finished.id]);
  }
});

test('personal history has a shared per-user 60-per-minute limit across sessions and periods', async t => {
  const f = await fixture(t), owner = await f.login('history-rate-owner', true), other = await f.login('history-rate-other');
  const eye = await f.device(owner.accessToken);
  for (let index = 0; index < 60; index++) {
    const response = await f.req('/games/leqi-manufacturing/runs?period=' + (index % 2 ? 'all' : 'week'),
      { token: index % 2 ? owner.accessToken : eye.accessToken });
    assert.equal(response.status, 200);
  }
  const limited = await f.req('/games/leqi-manufacturing/runs', { token: owner.accessToken });
  assert.equal(limited.status, 429); assert.equal(limited.data.error.code, 'TOO_MANY_REQUESTS');
  assert.equal((await f.req('/games/leqi-manufacturing/runs', { token: eye.accessToken })).status, 429);
  assert.equal((await f.req('/games/leqi-manufacturing/runs', { token: other.accessToken })).status, 200);
});

test('personal history uses stable run ids for equal scores and times and excludes both outside-week boundaries', async t => {
  const f = await fixture(t), owner = await f.login('history-boundaries', true), eye = await f.device(owner.accessToken);
  const [first, second, before, last, after] = await Promise.all([16, 16, 40, 8, 48].map(score => f.run(eye.accessToken, makeResult(score))));
  const { start, end } = weekWindow();
  for (const [run, when] of [[first, Date.parse(start)], [second, Date.parse(start)], [before, Date.parse(start) - 1],
    [last, Date.parse(end) - 1], [after, Date.parse(end)]] as const) f.store.attempts.get(run.id)!.finishedAt = new Date(when).toISOString();
  const orderedTies = [first.id, second.id].sort();
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await f.req('/games/leqi-manufacturing/runs?period=week', { token: owner.accessToken });
    assert.deepEqual(response.data.items.map((row: any) => [row.rank, row.runId]), [[1, orderedTies[0]], [1, orderedTies[1]], [3, last.id]]);
  }
  const all = await f.req('/games/leqi-manufacturing/runs', { token: eye.accessToken });
  assert.deepEqual(all.data.items.map((row: any) => row.runId), [after.id, before.id, ...orderedTies, last.id]);
});

test('personal history defaults to Top20 and caps explicit results at Top100', async t => {
  const f = await fixture(t), owner = await f.login('history-top-limit');
  const finishedAt = new Date().toISOString();
  for (let index = 0; index < 101; index++) {
    const id = index.toString(16).padStart(32, '0');
    f.store.attempts.set(id, { id, userId: owner.user.id, sessionHash: 'history-fixture', gameId: 'leqi-manufacturing',
      status: 'finished', createdAt: finishedAt, finishedAt, ...RESULT });
  }
  const path = '/games/leqi-manufacturing/runs', options = { token: owner.accessToken };
  const defaults = await f.req(path, options), maximum = await f.req(path + '?limit=100', options);
  assert.equal(defaults.data.items.length, 20); assert.equal(maximum.data.items.length, 100);
  assert.equal(maximum.data.items[0].runId, '0'.repeat(32));
  assert.equal(maximum.data.items[99].runId, (99).toString(16).padStart(32, '0'));
  assert.ok(maximum.data.items.every((row: any) => row.rank === 1));
});

test('score validation and leaderboard protocol reject invalid values; ties use shared competition ranks', async t => {
  const f = await fixture(t); const alice = await f.login('alice', true), bob = await f.login('bob', true), carol = await f.login('carol', true);
  const a = await f.device(alice.accessToken), b = await f.device(bob.accessToken), c = await f.device(carol.accessToken);
  const start = await f.req('/games/leqi-manufacturing/runs', { method: 'POST', token: a.accessToken, body: {} });
  for (const invalid of [{ score: -1 }, { score: 1.5 }, { score: Number.MAX_SAFE_INTEGER + 1 }, { cleared: 11 }, { perfects: 11 }, { maxCombo: 11 }, { score: 1 }, { score: 100000 }, { durationMs: 8 * 86400000 }]) {
    assert.equal((await f.req(`/runs/${start.data.runId}/result`, { method: 'POST', token: a.accessToken, body: { ...RESULT, ...invalid } })).status, 422);
  }
  await f.run(a.accessToken); await f.run(b.accessToken); await f.run(c.accessToken, makeResult(8));
  const board = await f.req('/leaderboard'); assert.deepEqual(board.data.items.map((row: any) => row.rank), [1, 1, 3]);
  assert.equal((await f.req('/leaderboard?limit=0')).status, 422); assert.equal((await f.req('/leaderboard?limit=101')).status, 422);
  assert.equal((await f.req('/leaderboard?gameId=other')).status, 404);
});

test('ordinary wins score one and boss wins score three while combo and precision remain statistics', async t => {
  const f = await fixture(t), owner = await f.login('simple-score-mixed', true), eye = await f.device(owner.accessToken);
  const stage = { ...makeResult(12, 1), perfects: 11 };
  const twoStages = { ...makeResult(24, 2), perfects: 22 };
  const first = await f.run(eye.accessToken, stage), second = await f.run(eye.accessToken, twoStages);
  assert.equal(first.data.score, 14); assert.equal(second.data.score, 28); assert.equal(second.data.bestScore, 28);
  const personal = await f.req('/games/leqi-manufacturing/runs', { token: owner.accessToken });
  assert.deepEqual(personal.data.items.map((row: any) => [row.score, row.cleared, row.bossCleared, row.maxCombo, row.perfects]),
    [[28, 24, 2, 24, 22], [14, 12, 1, 12, 11]]);
  const sameWins = await f.run(eye.accessToken, { ...twoStages, attempted: 25, maxCombo: 12, perfects: 0 });
  assert.equal(sameWins.data.score, 28); assert.equal(sameWins.data.bestScore, 28);
  const legacy = await f.run(eye.accessToken, { score: 1, attempted: 1, cleared: 1, maxCombo: 1, perfects: 0, durationMs: 1000 });
  const after = await f.req('/games/leqi-manufacturing/runs', { token: eye.accessToken });
  assert.equal(after.data.items.find((row: any) => row.runId === legacy.id).bossCleared, 0);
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
  const low = await f.run(device.accessToken, makeResult(8)), high = await f.run(device.accessToken, makeResult(12));
  await f.req('/games/leqi-manufacturing/runs', { method: 'POST', token: device.accessToken, body: {} });
  const users = await f.req('/admin/users?limit=100', { cookie: admin.cookie }); assert.equal(users.status, 200);
  assert.deepEqual(Object.keys(users.data.items[0]).sort(), ['avatarUrl', 'createdAt', 'id', 'invitedCount', 'minigameRecords', 'nickname', 'phoneMasked', 'phoneVerified']);
  assert.equal(JSON.stringify(users.data).includes('13800138000'), false); assert.equal(users.data.items[0].phoneVerified, true);
  const runs = await f.req('/admin/runs?limit=100', { cookie: admin.cookie }); assert.equal(runs.data.items.length, 2);
  assert.deepEqual(Object.keys(runs.data.items[0]).sort(), ['avatarUrl', 'createdAt', 'id', 'nickname', 'score', 'status', 'userId']);
  assert.equal(JSON.stringify(runs.data).includes(hash(device.accessToken)), false);
  assert.deepEqual((await f.req('/admin/overview', { cookie: admin.cookie })).data, { users: 1, verifiedUsers: 1, boundDevices: 1, submittedRuns: 2 });
  assert.equal((await f.req(`/admin/runs/${high.id}/void`, { method: 'POST', cookie: admin.cookie, origin: ORIGIN, body: { reason: '   ' } })).status, 422);
  assert.equal((await f.req(`/admin/runs/${high.id}/void`, { method: 'POST', cookie: admin.cookie, origin: ORIGIN, body: { reason: '异常成绩复核' } })).status, 200);
  assert.equal(f.store.attempts.get(high.id)!.score, 12); assert.equal(f.store.attempts.get(high.id)!.status, 'void');
  assert.equal(f.store.audit.length, 1); assert.equal(f.store.audit[0].reason, '异常成绩复核'); assert.equal(f.store.audit[0].actor, hash(admin.cookie.split('=')[1]));
  assert.equal((await f.req('/leaderboard')).data.items[0].score, 8);
  assert.equal((await f.req(`/runs/${high.id}/result`, { method: 'POST', token: device.accessToken, body: makeResult(12) })).status, 409);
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
  const historic = await f.run(a.accessToken, makeResult(40));
  const beijing = new Date(Date.now() + 8 * 3_600_000);
  const monday = Date.UTC(beijing.getUTCFullYear(), beijing.getUTCMonth(), beijing.getUTCDate() - (beijing.getUTCDay() + 6) % 7) - 8 * 3_600_000;
  f.store.attempts.get(historic.id)!.finishedAt = new Date(monday - 1).toISOString();
  const current = await f.run(a.accessToken, makeResult(12));
  await f.run(a.accessToken, makeResult(8)); await f.run(b.accessToken, makeResult(12));
  const all = await f.req('/leaderboard?period=all&limit=100', { token: a.accessToken }); assert.equal(all.status, 200); assert.equal(all.data.items[0].score, 40); assert.equal(all.data.me.score, 40);
  const weekly = await f.req('/leaderboard?period=week&limit=100', { token: a.accessToken }); assert.equal(weekly.status, 200);
  assert.deepEqual(weekly.data.items.map((row: any) => [row.score, row.rank]), [[12, 1], [12, 1]]); assert.equal(weekly.data.me.score, 12);
  assert.equal((await f.req('/leaderboard?period=month')).status, 422);
  await f.req(`/admin/runs/${current.id}/void`, { method: 'POST', cookie: admin.cookie, origin: ORIGIN, body: { reason: '本周成绩复核' } });
  const changed = await f.req('/leaderboard?period=week', { token: a.accessToken }); assert.equal(changed.data.me.score, 8); assert.equal(changed.data.me.rank, 2);
  assert.equal((await f.req('/leaderboard?period=all')).data.items[0].score, 40);
});

test('public invites qualify immediately on successful verified eye binding and stay once through games and rebind', async t => {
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
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 0);
  const eye = await f.device(bob.accessToken);
  const qualifiedAt = f.store.referrals.get(bob.user.id)!.qualifiedAt; assert.ok(qualifiedAt);
  assert.equal(f.store.attempts.size, 0);
  assert.equal((await f.req('/invites', { token: eye.accessToken })).status, 401);
  assert.equal((await f.req('/invites', { token: own.data.inviteCode })).status, 401);
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 1);
  const start = await f.req('/games/leqi-manufacturing/runs', { method: 'POST', token: eye.accessToken, body: {} });
  const finishes = await Promise.all(Array.from({ length: 4 }, () => f.req(`/runs/${start.data.runId}/result`, { method: 'POST', token: eye.accessToken, body: RESULT })));
  assert.ok(finishes.every(response => response.status === 200));
  assert.equal(f.store.referrals.get(bob.user.id)!.qualifiedAt, qualifiedAt);
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 1);
  await f.run(eye.accessToken); await f.login('bob', false, other.data.inviteCode); await f.login('bob', false, own.data.inviteCode);
  assert.equal(f.store.referrals.get(bob.user.id)!.qualifiedAt, qualifiedAt);
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 1);
  assert.equal((await f.req('/invites', { token: carol.accessToken })).data.invitedCount, 0);
  const admin = await f.admin();
  await f.req(`/admin/runs/${start.data.runId}/void`, { method: 'POST', cookie: admin.cookie, origin: ORIGIN, body: { reason: '成绩复核不撤销首次绑定事件' } });
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 1);
  const users = await f.req('/admin/users', { cookie: admin.cookie }); assert.equal(users.data.items.find((user: any) => user.id === alice.user.id).invitedCount, 1);
  assert.equal(JSON.stringify(users.data).includes(own.data.inviteCode), false);
  assert.equal((await f.req('/bindings/rokid', { method: 'DELETE', token: bob.accessToken })).status, 200);
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 1);
  await f.device(bob.accessToken);
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 1);
  assert.equal(f.store.referrals.get(bob.user.id)!.qualifiedAt, qualifiedAt);
});

test('QR generation, rejected Rokid proof and conflicting binding never qualify an invitation', async t => {
  const f = await fixture(t); const alice = await f.login('inviter', true);
  const own = (await f.req('/invites', { token: alice.accessToken })).data;
  const occupied = await f.login('occupied-owner', true); await f.device(occupied.accessToken, 'rokid-already-owned');
  const friend = await f.login('new-friend', true, own.inviteCode);
  const qr = await f.binding(friend.accessToken);
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 0);
  const invalid = await f.req('/bindings/claim', { method: 'POST', body: { ticket: qr.ticket, ...rokidCredential('rokid-already-owned'), accountCode: 'bad-proof' } });
  assert.equal(invalid.status, 401); assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 0);
  const conflict = await f.req('/bindings/claim', { method: 'POST', body: { ticket: qr.ticket, ...rokidCredential('rokid-already-owned') } });
  assert.equal(conflict.status, 409); assert.equal(f.store.rokidBindings.has(friend.user.id), false);
  assert.equal(f.store.referrals.get(friend.user.id)!.qualifiedAt, null);
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 0);
});

test('legacy device issuance qualifies once while login, mini sessions and phone authorization alone do not', async t => {
  const f = await fixture(t); const alice = await f.login('legacy-inviter');
  const own = (await f.req('/invites', { token: alice.accessToken })).data;
  const friend = await f.login('legacy-friend', false, own.inviteCode);
  await f.login('legacy-friend');
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 0);
  await f.req('/auth/phone', { method: 'POST', token: friend.accessToken, body: { code: 'wx-phone-authorized' } });
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 0);
  const makeLegacy = () => f.store.createSession({ hash: hash(secret()), kind: 'device', userId: friend.user.id, agentDeviceId: 'legacy-binding-proof', expiresAt: new Date(Date.now() + 60_000).toISOString() });
  await Promise.all([makeLegacy(), makeLegacy(), makeLegacy()]);
  assert.equal((await f.req('/invites', { token: alice.accessToken })).data.invitedCount, 1);
  assert.equal(f.store.attempts.size, 0);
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
