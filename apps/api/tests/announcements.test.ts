import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { createApp, type AnnouncementRepository } from '../src/app.ts';
import { GAME_ID, hash, secret, type WeChat } from '../src/domain.ts';
import { MemoryAdminLogin } from './support/admin-memory.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';

const APP_ID = 'wx2675a606d3bd242c';
const ORIGIN = 'https://announcements.test';
const LEGACY_PASSWORD = 'local-only-legacy-password';
const ID = 'a'.repeat(32);
const CREATED_AT = '2026-04-01T03:04:05.123Z';
const ADMIN_PATH = '/admin/announcements';
const PUBLIC_PATH = '/games/' + GAME_ID + '/announcements';
const emptyPage = { items: [], nextCursor: null };
const draft = { title: '官方标题', content: '官方正文', submissionId: 'announcement-draft-key-1' };

async function fixture(t: TestContext, qrMode = true) {
  const store = new MemoryStore();
  const tickets = new MemoryTickets();
  const wechat: WeChat = new TestWeChat();
  const admins = new MemoryAdminLogin(store);
  const rootOpenId = 'fixture-root-openid';
  const phone = '+8613800138000';
  const root = await store.login(APP_ID, rootOpenId);
  await store.updatePhone(root.id, phone);
  const player = await store.login(APP_ID, 'fixture-player-openid');
  await store.updatePhone(player.id, '+8613800138001');

  const playerToken = secret();
  const ordinaryAdminToken = secret();
  const legacyToken = secret();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  await store.createSession({ hash: hash(playerToken), userId: player.id, kind: 'mini', agentDeviceId: null, expiresAt });
  await store.createSession({ hash: hash(ordinaryAdminToken), userId: player.id, kind: 'admin', agentDeviceId: null, expiresAt });
  await store.createSession({ hash: hash(legacyToken), userId: null, kind: 'admin', agentDeviceId: null, expiresAt });

  const reads: { appId: string; cursor: string | null | undefined; admin: boolean }[] = [];
  const submissions: string[] = [];
  const moderation: { text: string; openid: string }[] = [];
  const retries: string[] = [];
  let decision: 'pass' | 'risky' | 'review' | 'error' | 'unrecognized' = 'pass';
  let current = {
    id: ID, title: draft.title, content: draft.content, createdAt: CREATED_AT,
    publishedAt: null, status: 'pending', retryable: false,
  } as Awaited<ReturnType<AnnouncementRepository['finish']>>;
  const announcements: AnnouncementRepository = {
    async list(appId, cursor) { reads.push({ appId, cursor, admin: false }); return emptyPage; },
    async listAdmin(appId, cursor) { reads.push({ appId, cursor, admin: true }); return { items: [current], nextCursor: null }; },
    async start(appId, userId, title, content, submissionId) {
      assert.equal(appId, APP_ID); assert.equal(userId, root.id);
      submissions.push(submissionId);
      current = { ...current, title, content, status: 'pending', publishedAt: null, retryable: false };
      return { item: current, attempt: { item: current, openid: rootOpenId, attemptId: 'b'.repeat(32) } };
    },
    async finish(appId, userId, attempt, status) {
      assert.equal(appId, APP_ID); assert.equal(userId, root.id); assert.equal(attempt.openid, rootOpenId);
      current = { ...attempt.item, status, publishedAt: status === 'published' ? CREATED_AT : null, retryable: status === 'error' };
      return current;
    },
    async retry(appId, userId, itemId) {
      assert.equal(appId, APP_ID); assert.equal(userId, root.id); assert.equal(itemId, ID);
      retries.push(itemId);
      return { item: current, openid: rootOpenId, attemptId: 'c'.repeat(32) };
    },
  };
  wechat.checkText = async (text, openid) => {
    moderation.push({ text, openid });
    if (decision === 'error') throw new Error('private provider payload or OpenID');
    return decision as 'pass' | 'risky' | 'review';
  };
  const adminLogin = qrMode ? { repository: admins, rootPhone: phone,
    codeProvider: { async adminLoginCode() { throw new Error('This test starts from the browser challenge ID'); } } } : undefined;
  const app = createApp({ store, tickets, wechat, appId: APP_ID, publicOrigin: ORIGIN,
    adminPassword: LEGACY_PASSWORD, adminLogin, announcements });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => { server.close(); server.closeAllConnections(); });

  const request = (path: string, options?: RequestInit) => fetch('http://127.0.0.1:' + address.port + '/api/v1' + path, options);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...headers }, body: JSON.stringify(body),
  });
  async function loginRoot() {
    const challenge = await post('/admin/auth/challenges', {});
    assert.equal(challenge.status, 200);
    const browserCookie = cookiePair(challenge, 'maya_admin_browser');
    const { id } = await challenge.json();
    const token = secret();
    await store.createSession({ hash: hash(token), userId: root.id, kind: 'mini', agentDeviceId: null, expiresAt });
    const miniHeaders = { Authorization: 'Bearer ' + token };
    assert.equal((await post('/admin/auth/challenges/' + id + '/scan', {}, miniHeaders)).status, 200);
    assert.equal((await post('/admin/auth/challenges/' + id + '/confirm', { approved: true }, miniHeaders)).status, 200);
    const consumed = await post('/admin/auth/challenges/' + id + '/consume', {}, { Cookie: browserCookie });
    assert.equal(consumed.status, 200);
    assert.deepEqual(await consumed.json(), { ok: true, canManageAnnouncements: true });
    return { Cookie: cookiePair(consumed, 'leqi_admin') };
  }
  return { request, post, loginRoot, rootOpenId, admins, reads, submissions, moderation, retries, tickets,
    setDecision(value: typeof decision) { decision = value; },
    ordinaryAdmin: { Cookie: 'leqi_admin=' + ordinaryAdminToken }, legacy: { Cookie: 'leqi_admin=' + legacyToken },
    bearer: { Authorization: 'Bearer ' + playerToken } };
}

function cookiePair(response: Response, name: string) {
  const header = response.headers.getSetCookie().find(value => value.startsWith(name + '='));
  assert.ok(header);
  return header.split(';', 1)[0];
}

async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  const value = await response.json();
  assert.equal(value.error.code, code);
  assert.doesNotMatch(JSON.stringify(value), /private provider payload|fixture-root-openid/);
}

test('announcement routes require a current QR Root for management and accept anonymous game reads', async t => {
  const f = await fixture(t);
  assert.deepEqual(await (await f.request(PUBLIC_PATH)).json(), emptyPage);
  assert.deepEqual(await (await f.request(PUBLIC_PATH + '?cursor=opaque-page')).json(), emptyPage);
  assert.deepEqual(f.reads, [{ appId: APP_ID, cursor: null, admin: false }, { appId: APP_ID, cursor: 'opaque-page', admin: false }]);
  await expectError(await f.request('/games/another-game/announcements'), 404, 'GAME_NOT_FOUND');
  await expectError(await f.request(PUBLIC_PATH + '?cursor=one&cursor=two'), 422, 'INVALID_ANNOUNCEMENT_CURSOR');

  const cookie = await f.loginRoot();
  assert.deepEqual(await (await f.request('/admin/session', { headers: cookie })).json(), { ok: true, canManageAnnouncements: true });
  assert.equal((await f.request(ADMIN_PATH + '?cursor=root-page', { headers: cookie })).status, 200);
  assert.deepEqual(f.reads.at(-1), { appId: APP_ID, cursor: 'root-page', admin: true });
  await expectError(await f.post(ADMIN_PATH, draft, { ...cookie, Origin: 'https://foreign.test' }), 403, 'INVALID_ORIGIN');
  for (const headers of [{}, f.bearer, f.ordinaryAdmin, f.legacy]) {
    await expectError(await f.post(ADMIN_PATH, draft, headers), 401, 'ADMIN_LOGIN_REQUIRED');
    await expectError(await f.post(ADMIN_PATH + '/' + ID + '/retry', {}, headers), 401, 'ADMIN_LOGIN_REQUIRED');
  }
  const authority = f.admins.authorities.get(APP_ID);
  assert.ok(authority);
  authority.active = false;
  await expectError(await f.request(ADMIN_PATH, { headers: cookie }), 401, 'ADMIN_LOGIN_REQUIRED');
  await expectError(await f.post(ADMIN_PATH, draft, cookie), 401, 'ADMIN_LOGIN_REQUIRED');
  assert.deepEqual(f.submissions, []);
  assert.deepEqual(f.retries, []);
  assert.deepEqual(f.moderation, []);
});

test('legacy password sessions do not receive announcement privileges', async t => {
  const f = await fixture(t, false);
  const login = await f.post('/admin/login', { password: LEGACY_PASSWORD });
  assert.equal(login.status, 200);
  const cookie = { Cookie: cookiePair(login, 'leqi_admin') };
  assert.deepEqual(await (await f.request('/admin/session', { headers: cookie })).json(), { ok: true });
  await expectError(await f.request(ADMIN_PATH, { headers: cookie }), 403, 'ANNOUNCEMENT_ROOT_REQUIRED');
  await expectError(await f.post(ADMIN_PATH, draft, cookie), 403, 'ANNOUNCEMENT_ROOT_REQUIRED');
  await expectError(await f.post(ADMIN_PATH + '/' + ID + '/retry', {}, cookie), 403, 'ANNOUNCEMENT_ROOT_REQUIRED');
  assert.deepEqual(f.submissions, []);
});

test('announcement intake validates Unicode and calls moderation with both text fields and the verified Root OpenID', async t => {
  const f = await fixture(t);
  const cookie = await f.loginRoot();
  for (const [field, value, code] of [
    ['title', '🦆'.repeat(61), 'INVALID_ANNOUNCEMENT_TITLE'],
    ['title', '标题\n第二行', 'INVALID_ANNOUNCEMENT_TITLE'],
    ['title', '  ', 'INVALID_ANNOUNCEMENT_TITLE'],
    ['content', '🦆'.repeat(501), 'INVALID_ANNOUNCEMENT_CONTENT'],
    ['content', '含\0控制字符', 'INVALID_ANNOUNCEMENT_CONTENT'],
    ['content', '  ', 'INVALID_ANNOUNCEMENT_CONTENT'],
    ['submissionId', 'bad key', 'INVALID_SUBMISSION_ID'],
  ]) {
    f.tickets.counts.clear();
    await expectError(await f.post(ADMIN_PATH, { ...draft, [field]: value }, cookie), 422, code);
  }
  assert.deepEqual(f.submissions, []);
  assert.deepEqual(f.moderation, []);

  const title = '🦆'.repeat(60);
  const content = '首行\n次行';
  f.tickets.counts.clear();
  for (const [decision, status] of [
    ['pass', 'published'], ['review', 'review'], ['risky', 'rejected'], ['error', 'error'], ['unrecognized', 'error'],
  ] as const) {
    f.setDecision(decision);
    const response = await f.post(ADMIN_PATH, {
      title: ' ' + title + ' ', content: ' 首行\r\n次行 ', submissionId: 'announcement-' + decision + '-key',
      openid: 'untrusted-client-openid', status: 'published', appId: 'untrusted-client-app',
    }, cookie);
    assert.equal(response.status, 200);
    const { item } = await response.json();
    assert.equal(item.title, title);
    assert.equal(item.content, content);
    assert.equal(item.status, status);
    assert.equal(item.retryable, status === 'error');
    assert.equal(item.publishedAt, status === 'published' ? CREATED_AT : null);
    assert.doesNotMatch(JSON.stringify(item), /openid|private provider payload|untrusted-client/i);
  }
  assert.deepEqual(f.moderation, Array.from({ length: 5 }, () => ({ text: '[title]' + title + '\n[content]' + content, openid: f.rootOpenId })));
  f.setDecision('pass');
  f.tickets.counts.clear();
  const retried = await f.post(ADMIN_PATH + '/' + ID + '/retry', {}, cookie);
  assert.equal(retried.status, 200);
  assert.equal((await retried.json()).item.status, 'published');
  assert.deepEqual(f.retries, [ID]);
  assert.deepEqual(f.moderation.at(-1), { text: '[title]' + title + '\n[content]' + content, openid: f.rootOpenId });
});
