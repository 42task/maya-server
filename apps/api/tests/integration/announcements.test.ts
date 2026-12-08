import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test, type TestContext } from 'node:test';
import mysql from 'mysql2/promise';
import { AdminLoginStore } from '../../src/admin-login-store.ts';
import { AnnouncementStore } from '../../src/announcement-store.ts';
import { createApp } from '../../src/app.ts';
import { GAME_ID, hash, secret, type WeChat } from '../../src/domain.ts';
import { migrate } from '../../src/migrate.ts';
import { MysqlStore } from '../../src/store.ts';
import { MemoryTickets, TestWeChat } from '../support/memory.ts';

const host = process.env.TEST_MYSQL_HOST || '127.0.0.1';
const database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
const port = Number(process.env.TEST_MYSQL_PORT || 13316);
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host));
assert.equal(database, 'leqi_test');
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const pool = mysql.createPool({ host, port, database, user: process.env.TEST_MYSQL_USER || 'leqi_test',
  password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password', charset: 'utf8mb4', timezone: 'Z', dateStrings: true,
  supportBigNumbers: true, bigNumberStrings: true, connectionLimit: 8, connectTimeout: 2000 });
const store = new MysqlStore(pool);
const admins = new AdminLoginStore(pool);
const cursorSecret = 'stable-local-announcement-cursor-key';
const announcements = new AnnouncementStore(store, admins, cursorSecret);
const apps = new Set<string>();
const users: string[] = [];
const ORIGIN = 'https://announcements.integration.test';
const PUBLIC = '/games/' + GAME_ID + '/announcements';
const ADMIN = '/admin/announcements';
const key = () => randomBytes(16).toString('hex');

before(async () => {
  assert.equal((await store.rows('SELECT DATABASE() AS db'))[0].db, 'leqi_test');
  await migrate(store);
});

after(async () => {
  try {
    for (const appId of apps) {
      for (const table of ['game_announcement', 'game_admin_login_challenge', 'game_admin_authority_audit', 'game_admin_authority', 'game_admin_guard']) {
        await pool.execute('DELETE FROM ' + table + ' WHERE appid=?', [appId]);
      }
    }
    if (users.length) {
      const placeholders = users.map(() => '?').join(',');
      for (const table of ['game_session', 'game_invite_code']) {
        await pool.execute('DELETE FROM ' + table + ' WHERE user_id IN (' + placeholders + ')', users);
      }
      await pool.execute('DELETE FROM game_user WHERE id IN (' + placeholders + ')', users);
    }
  } finally { await pool.end(); }
});

async function root() {
  const appId = 'wx' + randomBytes(8).toString('hex');
  apps.add(appId);
  const openid = 'fixture-root-' + appId;
  const user = await store.login(appId, openid);
  users.push(user.id);
  const phone = '+8613800138000';
  await store.updatePhone(user.id, phone);
  assert.equal((await admins.bootstrap(appId, phone))?.userId, user.id);
  return { appId, userId: user.id, openid, phone };
}

type Root = Awaited<ReturnType<typeof root>>;
async function publish(account: Root, title: string, content = '官方正文') {
  const started = await announcements.start(account.appId, account.userId, title, content, key());
  assert.ok(started.attempt);
  return announcements.finish(account.appId, account.userId, started.attempt, 'published');
}

test('MySQL announcement deduplicates concurrent submissions and checks the AppID and current Root in the transaction', async () => {
  const account = await root(), foreign = await root();
  const ordinary = await store.login(account.appId, 'verified-ordinary-user');
  users.push(ordinary.id);
  await store.updatePhone(ordinary.id, '+8613800138001');
  await assert.rejects(announcements.start(account.appId, ordinary.id, '普通用户', '正文', key()), { code: 'ADMIN_REQUIRED' });
  await assert.rejects(announcements.start(account.appId, foreign.userId, '其他应用', '正文', key()), { code: 'ADMIN_REQUIRED' });

  const submission = key();
  const submit = (title = '官方标题', content = '官方正文') => announcements.start(account.appId, account.userId, title, content, submission);
  const results = await Promise.all(Array.from({ length: 5 }, () => submit()));
  const started = results.find(result => result.attempt);
  assert.ok(started?.attempt);
  assert.equal(results.filter(result => result.attempt !== null).length, 1);
  assert.ok(results.every(result => result.item.id === started.item.id));
  assert.equal(started.attempt.openid, account.openid);
  await assert.rejects(submit('不同标题'), { code: 'ANNOUNCEMENT_SUBMISSION_CONFLICT' });
  await assert.rejects(submit('官方标题', '不同正文'), { code: 'ANNOUNCEMENT_SUBMISSION_CONFLICT' });
  assert.deepEqual(await announcements.list(account.appId), { items: [], nextCursor: null });

  const published = await announcements.finish(account.appId, account.userId, started.attempt, 'published');
  assert.equal(published.status, 'published');
  assert.ok(published.publishedAt);
  assert.deepEqual(await submit(), { item: published, attempt: null });
  const other = await announcements.start(foreign.appId, foreign.userId, '其他应用', '其他正文', submission);
  assert.ok(other.attempt);
  await announcements.finish(foreign.appId, foreign.userId, other.attempt, 'published');
  await migrate(store);

  assert.deepEqual((await announcements.list(account.appId)).items, [{
    id: published.id, title: published.title, content: published.content, publishedAt: published.publishedAt,
  }]);
  assert.deepEqual((await announcements.listAdmin(account.appId)).items, [published]);
  assert.deepEqual((await announcements.list(foreign.appId)).items.map(item => item.id), [other.item.id]);
});

test('MySQL announcement retries claim one lease, fence stale decisions and keep review and rejection private', async () => {
  const account = await root(), foreign = await root();
  const start = () => announcements.start(account.appId, account.userId, '等待审核', '测试正文', key());
  const { item, attempt } = await start();
  assert.ok(attempt);
  await assert.rejects(announcements.retry(account.appId, account.userId, item.id), { code: 'ANNOUNCEMENT_STATE_CONFLICT' });
  await assert.rejects(announcements.retry(foreign.appId, foreign.userId, item.id), { code: 'ANNOUNCEMENT_NOT_FOUND' });
  await pool.execute('UPDATE game_announcement SET lease_expires_at=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=?', [item.id]);

  const results = await Promise.allSettled(Array.from({ length: 4 }, () => announcements.retry(account.appId, account.userId, item.id)));
  const retry = results.find(result => result.status === 'fulfilled');
  assert.ok(retry);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.notEqual(retry.value.attemptId, attempt.attemptId);
  assert.equal((await announcements.finish(account.appId, account.userId, attempt, 'published')).status, 'pending');
  const failed = await announcements.finish(account.appId, account.userId, retry.value, 'error');
  assert.equal(failed.retryable, true);
  assert.equal(failed.publishedAt, null);
  const recovered = await announcements.retry(account.appId, account.userId, item.id);
  assert.equal((await announcements.finish(account.appId, account.userId, recovered, 'published')).status, 'published');

  for (const status of ['review', 'rejected'] as const) {
    const value = await start();
    assert.ok(value.attempt);
    const priv = await announcements.finish(account.appId, account.userId, value.attempt, status);
    assert.equal(priv.publishedAt, null);
    assert.equal(priv.retryable, false);
    await assert.rejects(announcements.retry(account.appId, account.userId, priv.id), { code: 'ANNOUNCEMENT_STATE_CONFLICT' });
  }
  assert.deepEqual((await announcements.list(account.appId)).items.map(entry => entry.id), [item.id]);
});

test('MySQL announcement keysets order publication and creation independently and stay stable across tied pages', async () => {
  const account = await root(), foreign = await root();
  const sample = await Promise.all(Array.from({ length: 23 }, (_, i) => publish(account, '官方分页 ' + i)));
  const ids = sample.map(item => item.id);
  const holders = ids.map(() => '?').join(',');
  await pool.execute('UPDATE game_announcement SET published_at=?,created_at=? WHERE id IN (' + holders + ')',
    ['2025-01-02 03:04:05.123', '2025-01-02 03:04:00.123', ...ids]);
  const lower = [...ids].sort()[0];
  await pool.execute('UPDATE game_announcement SET created_at=? WHERE id=?', ['2025-01-02 03:04:01.456', lower]);
  const outside = await publish(foreign, '其他 AppID');
  const pending = await announcements.start(account.appId, account.userId, '仍私有', '等待审核', key());

  const first = await announcements.list(account.appId);
  const adminFirst = await announcements.listAdmin(account.appId);
  const stable = [...ids].sort().reverse();
  assert.deepEqual(first.items.map(item => item.id), stable.slice(0, 20));
  assert.equal(first.items.every(item => item.publishedAt === '2025-01-02T03:04:05.123Z'), true);
  assert.deepEqual(adminFirst.items.slice(0, 2).map(item => item.id), [pending.item.id, lower]);
  assert.ok(first.nextCursor);
  assert.ok(adminFirst.nextCursor);
  assert.notEqual(first.nextCursor, adminFirst.nextCursor);
  await assert.rejects(announcements.list(account.appId, adminFirst.nextCursor), { code: 'INVALID_ANNOUNCEMENT_CURSOR' });
  await assert.rejects(announcements.listAdmin(account.appId, first.nextCursor), { code: 'INVALID_ANNOUNCEMENT_CURSOR' });
  await assert.rejects(announcements.list(foreign.appId, first.nextCursor), { code: 'INVALID_ANNOUNCEMENT_CURSOR' });
  await assert.rejects(announcements.list(account.appId, first.nextCursor + 'a'), { code: 'INVALID_ANNOUNCEMENT_CURSOR' });

  const added = await publish(account, '第一页和下一页之间新增');
  const restarted = new AnnouncementStore(store, admins, cursorSecret);
  const second = await restarted.list(account.appId, first.nextCursor);
  assert.deepEqual(second.items.map(item => item.id), stable.slice(20));
  assert.equal(second.nextCursor, null);
  assert.equal((await restarted.list(account.appId)).items[0].id, added.id);
  const adminSecond = await restarted.listAdmin(account.appId, adminFirst.nextCursor);
  assert.equal(adminSecond.nextCursor, null);
  const seen = [...adminFirst.items, ...adminSecond.items].map(item => item.id);
  assert.equal(new Set(seen).size, 24);
  assert.equal(seen.length, 24);
  assert.equal(seen.includes(outside.id) || seen.includes(added.id), false);
});

function cookie(response: Response, name: string) {
  const value = response.headers.getSetCookie().find(header => header.startsWith(name + '='));
  assert.ok(value);
  return value.split(';', 1)[0];
}

async function httpFixture(t: TestContext, account: Root, wechat: WeChat) {
  const tickets = new MemoryTickets();
  const app = createApp({ store, tickets, wechat, publicOrigin: ORIGIN, appId: account.appId, announcements,
    adminLogin: { repository: admins, rootPhone: account.phone,
      codeProvider: { async adminLoginCode() { throw new Error('This test starts from the browser challenge ID'); } } } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const request = (path: string, options?: RequestInit) => fetch('http://127.0.0.1:' + address.port + '/api/v1' + path, options);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...headers }, body: JSON.stringify(body),
  });
  const opened = await post('/admin/auth/challenges', {});
  assert.equal(opened.status, 200);
  const browser = { Cookie: cookie(opened, 'maya_admin_browser') };
  const { id } = await opened.json();
  const mini = secret();
  await store.createSession({ hash: hash(mini), userId: account.userId, kind: 'mini', agentDeviceId: null,
    expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const token = { Authorization: 'Bearer ' + mini };
  assert.equal((await post('/admin/auth/challenges/' + id + '/scan', {}, token)).status, 200);
  assert.equal((await post('/admin/auth/challenges/' + id + '/confirm', { approved: true }, token)).status, 200);
  const consumption = await post('/admin/auth/challenges/' + id + '/consume', {}, browser);
  assert.equal(consumption.status, 200);
  const auth = { Cookie: cookie(consumption, 'leqi_admin') };
  return { request, auth, tickets, submit(title: string, content: string, submissionId = key()) {
    return post(ADMIN, { title, content, submissionId }, auth);
  }, retry(itemId: string) { return post(ADMIN + '/' + itemId + '/retry', {}, auth); } };
}

test('HTTP announcements publish only on combined WeChat pass and a revoked Root cannot finish an in-flight publication', async t => {
  const account = await root();
  const wechat: WeChat = new TestWeChat();
  const seen: { text: string; openid: string }[] = [];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let providerAvailable = false;
  wechat.checkText = async (text, openid) => {
    seen.push({ text, openid });
    if (text.includes('[title]模拟拒绝标题')) return 'risky';
    if (text.includes('[content]模拟复核正文')) return 'review';
    if (text.includes('[content]模拟上游故障') && !providerAvailable) throw new Error('mock private provider detail');
    if (text.includes('[title]模拟撤销中的 Root')) {
      entered.resolve();
      await release.promise;
    }
    return 'pass';
  };
  const f = await httpFixture(t, account, wechat);

  const fixtures = [
    { title: '正常官方标题', content: '正常官方正文', status: 'published', submissionId: key() },
    { title: '模拟拒绝标题', content: '正文未触发拒绝', status: 'rejected', submissionId: key() },
    { title: '没有触发检查的标题', content: '模拟复核正文', status: 'review', submissionId: key() },
    { title: '可重试的标题', content: '模拟上游故障', status: 'error', submissionId: key() },
  ];
  const result = new Map<string, string>();
  for (const { title, content, status, submissionId } of fixtures) {
    const response = await f.submit(title, content, submissionId);
    assert.equal(response.status, 200);
    const { item } = await response.json();
    assert.equal(item.status, status);
    assert.equal(item.retryable, status === 'error');
    assert.equal(item.publishedAt === null, status !== 'published');
    assert.doesNotMatch(JSON.stringify(item), /mock private provider detail|openid/i);
    result.set(status, item.id);
  }
  assert.deepEqual(seen, fixtures.map(({ title, content }) => ({ text: '[title]' + title + '\n[content]' + content, openid: account.openid })));
  const repeated = fixtures[0];
  assert.equal((await f.submit(' ' + repeated.title + ' ', ' ' + repeated.content + ' ', repeated.submissionId)).status, 200);
  assert.equal(seen.length, fixtures.length);
  const publishedIds = async () => (await (await f.request(PUBLIC)).json()).items.map((item: { id: string }) => item.id).sort();
  assert.deepEqual(await publishedIds(), [result.get('published')]);
  const privateListing = await f.request(ADMIN, { headers: f.auth });
  assert.equal(privateListing.status, 200);
  const { items } = await privateListing.json();
  assert.deepEqual(new Set(items.map((item: { status: string }) => item.status)), new Set(fixtures.map(item => item.status)));

  providerAvailable = true;
  f.tickets.counts.clear();
  const retry = await f.retry(result.get('error')!);
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).item.status, 'published');
  assert.equal(seen.length, fixtures.length + 1);
  const alreadyPublished = [result.get('published'), result.get('error')].sort();
  assert.deepEqual(await publishedIds(), alreadyPublished);

  const inFlight = f.submit('模拟撤销中的 Root', '即使上游通过也保持私有');
  try {
    await Promise.race([entered.promise, inFlight.then(response => assert.fail('Moderation finished early with HTTP ' + response.status))]);
    await admins.revokeAdmin(account.appId, account.userId);
  } finally { release.resolve(); }
  const revoked = await inFlight;
  assert.equal(revoked.status, 401);
  assert.equal((await revoked.json()).error.code, 'ADMIN_LOGIN_REQUIRED');
  assert.deepEqual(await publishedIds(), alreadyPublished);
  assert.equal((await f.request(ADMIN, { headers: f.auth })).status, 401);
  await assert.rejects(announcements.start(account.appId, account.userId, '已撤销', '保持私有', key()), { code: 'ADMIN_REQUIRED' });
});
