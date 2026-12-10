import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createApp, type DesignFeedbackRepository } from '../src/app.ts';
import { feedbackBody, feedbackReaction } from '../src/design-feedback-store.ts';
import { ApiError, GAME_ID, hash, secret, type WeChat } from '../src/domain.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';

test('feedback validates Unicode length, normalizes newlines and rejects malformed submission keys', () => {
  const submissionId = 'feedback-test-key-1';
  const title = '练习模式';
  assert.deepEqual(feedbackBody({ title: '  练习模式 ', content: '  想加教程🦆\r\n谢谢！ ', submissionId }),
    { title, content: '想加教程🦆\n谢谢！', submissionId, parentId: null, category: 'discussion' });
  assert.equal(feedbackBody({ title: '🦆'.repeat(60), content: '🦆'.repeat(500), submissionId }).title?.length, 120);
  assert.equal(feedbackBody({ title, content: '🦆'.repeat(500), submissionId }).content.length, 1000);
  for (const value of [undefined, null, '', '   ', '🦆'.repeat(61), '两\0字', '孤立\uD800', ['不应接受数组']]) {
    assert.throws(() => feedbackBody({ title: value, content: '想加教程', submissionId }), { code: 'INVALID_DESIGN_FEEDBACK_TITLE' });
  }
  for (const content of ['两个', '🦆'.repeat(501), '含\0控制符', '含\uD800孤立代理', ['不应接受数组']]) {
    assert.throws(() => feedbackBody({ title, content, submissionId }), { code: 'INVALID_DESIGN_FEEDBACK' });
  }
  assert.throws(() => feedbackBody({ title, content: '想加教程', submissionId: 'forged key !' }), { code: 'INVALID_SUBMISSION_ID' });
  assert.throws(() => feedbackBody({ content: '想加教程', submissionId, parentId: '' }), { code: 'INVALID_DESIGN_FEEDBACK_PARENT' });
  const reply = { content: '想加教程', submissionId, parentId: 'a'.repeat(32) };
  assert.deepEqual(feedbackBody(reply), { ...reply, title: null, category: null });
  assert.throws(() => feedbackBody({ ...reply, title }), { code: 'INVALID_DESIGN_FEEDBACK_TITLE' });
  assert.equal(feedbackReaction({ reaction: null }), null);
  assert.throws(() => feedbackReaction({}), { code: 'INVALID_DESIGN_FEEDBACK_REACTION' });
  assert.throws(() => feedbackReaction({ reaction: 'up' }), { code: 'INVALID_DESIGN_FEEDBACK_REACTION' });
});

test('feedback accepts an optional category for top-level posts and only a null category for replies', () => {
  const post = { title: '练习模式', content: '想加教程', submissionId: 'feedback-category-1' };
  const categories = ['discussion', 'gameplay', 'idea', 'bug', 'improvement', 'playtest', 'help'];
  const invalid = { status: 422, code: 'INVALID_DESIGN_FEEDBACK_CATEGORY' };
  for (const category of categories) {
    assert.equal(feedbackBody({ ...post, category }).category, category);
  }
  for (const category of [null, '', 'bug ', 'BUG', '问题反馈', true, 1, {}, ['bug']]) {
    assert.throws(() => feedbackBody({ ...post, category }), invalid);
  }
  const reply = { ...post, title: null, parentId: 'a'.repeat(32) };
  assert.equal(feedbackBody({ ...reply, category: null }).category, null);
  for (const category of [...categories, '', false, ['bug']]) {
    assert.throws(() => feedbackBody({ ...reply, category }), invalid);
  }
});

test('HTTP feedback uses verified author data and never treats an invalid or failed moderation response as approval', async t => {
  const store = new MemoryStore(), tickets = new MemoryTickets(), appId = 'wx-test-design-feedback';
  const owner = await store.login(appId, 'verified-openid'), origin = 'https://feedback.test';
  const token = secret();
  await store.createSession({ hash: hash(token), userId: owner.id, kind: 'mini', agentDeviceId: null, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const item = { id: 'a'.repeat(32), parentId: null, title: '练习模式', category: 'bug' as const, content: '眼镜上可以加练习模式', status: 'pending' as const, createdAt: new Date().toISOString() };
  const reply = { ...item, id: 'c'.repeat(32), parentId: item.id, title: null, category: null };
  const attempt = { item, nickname: '真玩家', openid: 'verified-openid', attemptId: 'b'.repeat(32) };
  const replyAttempt = { ...attempt, item: reply };
  const reviewItem = { ...reply, status: 'error' as const, nickname: attempt.nickname, retryable: true, parentContent: item.content, parentTitle: item.title };
  const categorizedItem = { ...item, status: 'approved' as const, nickname: attempt.nickname, retryable: false, parentContent: null, parentTitle: null };
  const queueCategories: unknown[] = [];
  const adminToken = secret(), adminHash = hash(adminToken);
  await store.createSession({ hash: adminHash, userId: null, kind: 'admin', agentDeviceId: null, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  let bound = false;
  const repository: DesignFeedbackRepository = {
    async start(actualApp, userId, content, submissionId, parentId, title, category) {
      const submitted = parentId === null ? attempt : replyAttempt;
      assert.equal(actualApp, appId); assert.equal(userId, owner.id); assert.equal(content, item.content);
      assert.equal(submissionId, 'feedback-test-key-2'); assert.equal(parentId, submitted.item.parentId);
      assert.equal(title, submitted.item.title);
      assert.equal(category, submitted.item.category);
      if (!bound) throw new ApiError(403, 'DESIGN_FEEDBACK_BINDING_REQUIRED', '请先绑定');
      return { item: submitted.item, attempt: submitted };
    },
    async finish(actualAttempt, status) {
      assert.ok(actualAttempt === attempt || actualAttempt === replyAttempt);
      return { ...actualAttempt.item, status };
    },
    async list(actualApp, userId) {
      assert.equal(actualApp, appId); assert.ok(userId === null || userId === owner.id);
      return { items: [], mine: [], canPost: userId !== null && bound, nextCursor: null };
    },
    async replies() { throw new Error('Moderation must not fetch replies'); },
    async remove() { throw new Error('Moderation must not remove posts'); },
    async react(actualApp, userId, id, reaction) {
      assert.equal(actualApp, appId); assert.equal(userId, owner.id); assert.equal(id, item.id); assert.equal(bound, false);
      return { id, likes: reaction === 'like' ? 1 : 0, dislikes: reaction === 'dislike' ? 1 : 0, myReaction: reaction };
    },
    async queue(actualApp, limit, category) {
      assert.equal(actualApp, appId); assert.equal(limit, 50);
      queueCategories.push(category ?? undefined);
      return category === 'bug' ? [categorizedItem] : [reviewItem];
    },
    async decide() { throw new Error('Unauthenticated admin request reached the store'); },
    async retry(actualApp, itemId, actor) {
      assert.equal(actualApp, appId); assert.equal(itemId, item.id); assert.equal(actor, adminHash);
      return attempt;
    },
  };
  type TestDecision = 'pass' | 'risky' | 'review' | 'failure' | 'unrecognized';
  let result: TestDecision, calls = 0, expectedModerationTitle: string | null = item.title;
  const wechat: WeChat = new TestWeChat();
  wechat.checkText = async (payload, openid) => {
    calls++;
    const titleLine = expectedModerationTitle === null ? '' : '[title]' + expectedModerationTitle + '\n';
    assert.equal(payload, '[nickname]真玩家\n' + titleLine + '[content]' + item.content);
    assert.equal(openid, 'verified-openid');
    if (result === 'failure') throw new Error('sensitive provider error');
    return result as 'pass' | 'risky' | 'review';
  };
  const app = createApp({ store, tickets, wechat, appId, publicOrigin: origin, adminPassword: 'design-feedback-test-password', designFeedback: repository });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${address.port}/api/v1`;
  const path = `/games/${GAME_ID}/design-feedback`;
  const submit = (bearer?: string, replying = false) => fetch(base + path, { method: 'POST', headers: {
    'Content-Type': 'application/json', ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
  }, body: JSON.stringify({ ...(replying ? { parentId: item.id } : { title: ' ' + item.title + ' ', category: item.category }),
    content: item.content, submissionId: 'feedback-test-key-2', openid: 'attacker', status: 'approved', userId: 'wrong' }) });
  assert.equal((await submit()).status, 401);
  assert.equal((await submit(token)).status, 403);
  assert.equal(calls, 0);
  const feed = (bearer?: string) => fetch(base + path, bearer ? { headers: { Authorization: 'Bearer ' + bearer } } : {});
  assert.deepEqual(await (await feed()).json(), { items: [], mine: [], canPost: false, nextCursor: null });
  assert.deepEqual(await (await feed(token)).json(), { items: [], mine: [], canPost: false, nextCursor: null });
  assert.equal((await feed('not-verified')).status, 401);
  const react = (reaction: unknown, bearer?: string) => fetch(base + path + '/' + item.id + '/reaction', { method: 'POST', headers: {
    'Content-Type': 'application/json', ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
  }, body: JSON.stringify({ reaction, userId: 'untrusted' }) });
  assert.equal((await react('like')).status, 401);
  assert.equal((await react('invalid', token)).status, 422);
  assert.deepEqual(await (await react('dislike', token)).json(), { id: item.id, likes: 0, dislikes: 1, myReaction: 'dislike' });
  assert.equal((await fetch(base + '/admin/design-feedback', { headers: { Authorization: 'Bearer ' + token } })).status, 401);
  bound = true;
  assert.deepEqual(await (await feed(token)).json(), { items: [], mine: [], canPost: true, nextCursor: null });
  tickets.counts.delete('design-feedback-write:' + owner.id);
  const outcomes = [['failure', 'error'], ['unrecognized', 'error'], ['pass', 'approved'], ['review', 'review'], ['risky', 'rejected']] as const;
  for (const [decision, status] of outcomes) {
    result = decision;
    const response = await submit(token);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { item: { ...item, status } });
  }
  assert.equal(calls, 5);
  const cookie = 'leqi_admin=' + adminToken;
  const queue = await fetch(base + '/admin/design-feedback', { headers: { Cookie: cookie } });
  assert.equal(queue.status, 200);
  assert.deepEqual(await queue.json(), { items: [reviewItem] });
  const categoryQueue = (query: string, authenticated = true) => fetch(base + '/admin/design-feedback?' + query,
    authenticated ? { headers: { Cookie: cookie } } : {});
  const filtered = await categoryQueue('category=bug');
  assert.equal(filtered.status, 200);
  assert.deepEqual(await filtered.json(), { items: [categorizedItem] });
  for (const query of ['category=invalid', 'category=bug&category=help']) {
    const invalid = await categoryQueue(query);
    assert.equal(invalid.status, 422);
    assert.equal((await invalid.json()).error.code, 'INVALID_DESIGN_FEEDBACK_CATEGORY');
  }
  assert.equal((await categoryQueue('category=bug', false)).status, 401);
  assert.deepEqual(queueCategories, [undefined, 'bug']);
  const retry = (requestOrigin: string) => fetch(base + '/admin/design-feedback/' + item.id + '/retry', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: requestOrigin }, body: '{}' });
  assert.equal((await retry('https://other.test')).status, 403);
  result = 'review';
  const retried = await retry(origin);
  assert.equal(retried.status, 200);
  assert.deepEqual(await retried.json(), { item: { ...item, status: 'review' } });
  assert.equal(calls, 6);
  const adminBoard = (adminCookie: string) => fetch(base + '/admin/design-feedback/board', { headers: { Cookie: adminCookie } });
  assert.deepEqual(await (await adminBoard(cookie)).json(), { items: [], mine: [], canPost: false, nextCursor: null });
  const adminSubmit = (adminCookie: string, requestOrigin = origin, replying = false) => fetch(base + '/admin/design-feedback', { method: 'POST', headers: {
    'Content-Type': 'application/json', Cookie: adminCookie, Origin: requestOrigin,
  }, body: JSON.stringify({ content: item.content, submissionId: 'feedback-test-key-2', ...(replying ? { parentId: item.id } : { title: item.title, category: item.category }) }) });
  assert.equal((await adminSubmit(cookie)).status, 403);
  const miniAdmin = secret();
  await store.createSession({ hash: hash(miniAdmin), userId: owner.id, kind: 'admin', agentDeviceId: null, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const miniAdminCookie = 'leqi_admin=' + miniAdmin;
  assert.deepEqual(await (await adminBoard(miniAdminCookie)).json(), { items: [], mine: [], canPost: true, nextCursor: null });
  assert.equal((await adminSubmit(miniAdminCookie, 'https://other.test')).status, 403);
  tickets.counts.delete('design-feedback-write:' + owner.id);
  result = 'pass';
  const adminPosted = await adminSubmit(miniAdminCookie);
  assert.equal(adminPosted.status, 200);
  assert.deepEqual(await adminPosted.json(), { item: { ...item, status: 'approved' } });
  expectedModerationTitle = null;
  const adminReplied = await adminSubmit(miniAdminCookie, origin, true);
  assert.equal(adminReplied.status, 200);
  assert.deepEqual(await adminReplied.json(), { item: { ...reply, status: 'approved' } });
  assert.equal(calls, 8);
  result = 'review';
  const miniReplied = await submit(token, true);
  assert.equal(miniReplied.status, 200);
  assert.deepEqual(await miniReplied.json(), { item: { ...reply, status: 'review', canDelete: true } });
});

test('HTTP feedback search requires mini login for complete phone numbers, keeps search bodies private and rate-limits', async t => {
  const store = new MemoryStore(), tickets = new MemoryTickets(), appId = 'wx-test-feedback-search';
  const origin = 'https://feedback.test';
  const owner = await store.login(appId, 'search-viewer'), admin = await store.login(appId, 'search-admin');
  const miniToken = secret(), adminToken = secret(), deviceToken = secret();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  await store.createSession({ hash: hash(miniToken), userId: owner.id, kind: 'mini', agentDeviceId: null, expiresAt });
  await store.createSession({ hash: hash(adminToken), userId: admin.id, kind: 'admin', agentDeviceId: null, expiresAt });
  await store.createSession({ hash: hash(deviceToken), userId: owner.id, kind: 'device', agentDeviceId: null, expiresAt });
  type ListArgs = Parameters<DesignFeedbackRepository['list']>;
  const calls: { app: string; userId: string | null; search: ListArgs[2]; cursor: ListArgs[3]; category?: ListArgs[4] }[] = [];
  const responseShape = { items: [], mine: [], canPost: false, nextCursor: null };
  const unexpected = async () => { throw new Error('Search must only call the read method'); };
  const repository: DesignFeedbackRepository = {
    start: unexpected, finish: unexpected, react: unexpected, queue: unexpected, decide: unexpected, retry: unexpected, remove: unexpected, replies: unexpected,
    async list(app, userId, search, cursor, category) {
      calls.push({ app, userId, search, cursor, ...(category === undefined ? {} : { category }) });
      return responseShape;
    },
  };
  const app = createApp({ store, tickets, wechat: new TestWeChat(), appId, publicOrigin: origin,
    adminPassword: 'design-feedback-test-password', designFeedback: repository });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${address.port}/api/v1`;
  const playerPath = `/games/${GAME_ID}/design-feedback/search`, adminPath = '/admin/design-feedback/search';
  const phone = '13800138023', normalized = '+86' + phone;
  const international = '+12025550123';
  const phoneQueries = [[phone, normalized], [normalized, normalized],
    [international, international], ['+1 (202) 555-0123', international],
    ['＋８６（１３８）００１３－８０２３', normalized], ['＋１（２０２）５５５－０１２３', international]];
  const bearer = { Authorization: 'Bearer ' + miniToken };
  const cookie = { Cookie: 'leqi_admin=' + adminToken };
  const search = (path: string, query: unknown, headers?: Record<string, string>, cursor?: unknown, category?: unknown) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ query, cursor, category }),
  });
  async function expectError(result: Response, status: number, code: string) {
    assert.equal(result.status, status);
    const body = await result.json();
    assert.equal(body.error.code, code);
    for (const [value] of phoneQueries) assert.equal(JSON.stringify(body).includes(value), false);
  }

  assert.deepEqual(await (await search(playerPath, ' 教程 ')).json(), responseShape);
  assert.deepEqual(calls.at(-1), { app: appId, userId: null, cursor: null, search: { kind: 'text', value: '教程' } });
  assert.deepEqual(await (await search(playerPath, ' Ｐａｇｅ教程 ')).json(), responseShape);
  assert.deepEqual(calls.at(-1), { app: appId, userId: null, cursor: null, search: { kind: 'text', value: 'Ｐａｇｅ教程' } });
  for (const query of ['', '  ', '🦆'.repeat(61), ['教程']]) {
    await expectError(await search(playerPath, query), 422, 'INVALID_DESIGN_FEEDBACK_SEARCH');
  }
  const beforeRejected = calls.length;
  for (const [query] of phoneQueries) {
    await expectError(await search(playerPath, query), 401, 'DESIGN_FEEDBACK_SEARCH_LOGIN_REQUIRED');
  }
  await expectError(await search(playerPath, normalized, { Authorization: 'Bearer ' + deviceToken }), 401, 'LOGIN_REQUIRED');
  assert.equal(calls.length, beforeRejected);
  for (const [query, value] of phoneQueries) {
    assert.deepEqual(await (await search(playerPath, query, bearer)).json(), responseShape);
    assert.deepEqual(calls.at(-1), { app: appId, userId: owner.id, cursor: null, search: { kind: 'phone', value } });
  }

  await expectError(await search(adminPath, normalized, { Origin: origin }), 401, 'ADMIN_LOGIN_REQUIRED');
  assert.equal((await search(adminPath, normalized, { ...cookie, Origin: 'https://other.test' })).status, 403);
  assert.deepEqual(await (await search(adminPath, international, { ...cookie, Origin: origin })).json(), responseShape);
  assert.deepEqual(calls.at(-1), { app: appId, userId: admin.id, cursor: null, search: { kind: 'phone', value: international } });

  assert.deepEqual(await (await search(playerPath, '教程', undefined, null)).json(), responseShape);
  assert.equal(calls.at(-1)?.cursor, null);
  assert.deepEqual(await (await search(playerPath, '教程', undefined, 'search-page-2')).json(), responseShape);
  assert.deepEqual(calls.at(-1), { app: appId, userId: null, cursor: 'search-page-2', search: { kind: 'text', value: '教程' } });
  for (const cursor of [[], {}, 1, '', 'x'.repeat(129)]) {
    await expectError(await search(playerPath, '教程', undefined, cursor), 422, 'INVALID_DESIGN_FEEDBACK_CURSOR');
  }
  assert.deepEqual(await (await search(adminPath, international, { ...cookie, Origin: origin }, 'admin-search-page-2')).json(), responseShape);
  assert.deepEqual(calls.at(-1), { app: appId, userId: admin.id, cursor: 'admin-search-page-2',
    search: { kind: 'phone', value: international } });

  assert.deepEqual(await (await search(playerPath, ' 教程 ', undefined, 'category-page-2', 'gameplay')).json(), responseShape);
  assert.deepEqual(calls.at(-1), { app: appId, userId: null, cursor: 'category-page-2',
    search: { kind: 'text', value: '教程' }, category: 'gameplay' });
  assert.deepEqual(await (await search(playerPath, normalized, bearer, null, 'help')).json(), responseShape);
  assert.deepEqual(calls.at(-1), { app: appId, userId: owner.id, cursor: null,
    search: { kind: 'phone', value: normalized }, category: 'help' });
  const categoryCallCount = calls.length;
  await expectError(await search(playerPath, normalized, undefined, null, 'help'), 401, 'DESIGN_FEEDBACK_SEARCH_LOGIN_REQUIRED');
  for (const category of ['all', '', ['idea'], null, 1]) {
    await expectError(await search(playerPath, '教程', undefined, null, category), 422, 'INVALID_DESIGN_FEEDBACK_CATEGORY');
  }
  assert.equal(calls.length, categoryCallCount);

  let limited = false;
  for (let i = 0; i < 120; i++) {
    const result = await search(playerPath, `1380013${String(i).padStart(4, '0')}`, bearer);
    if (result.status === 429) {
      limited = true;
      break;
    }
    assert.equal(result.status, 200);
    await result.body?.cancel();
  }
  assert.equal(limited, true);
  assert.ok([...tickets.counts.keys()].every(key => !key.includes('1380013')));
});

test('HTTP feed and reply pages forward the cursor and preserve mini and admin authentication', async t => {
  const store = new MemoryStore(), tickets = new MemoryTickets(), appId = 'wx-test-feedback-pages';
  const origin = 'https://feedback.test';
  const owner = await store.login(appId, 'mini-pages'), admin = await store.login(appId, 'admin-pages');
  const miniToken = secret(), adminToken = secret(), deviceToken = secret();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  await store.createSession({ hash: hash(miniToken), userId: owner.id, kind: 'mini', agentDeviceId: null, expiresAt });
  await store.createSession({ hash: hash(adminToken), userId: admin.id, kind: 'admin', agentDeviceId: null, expiresAt });
  await store.createSession({ hash: hash(deviceToken), userId: owner.id, kind: 'device', agentDeviceId: null, expiresAt });
  const headId = 'a'.repeat(32), replyId = 'b'.repeat(32);
  const ownerChoice = { id: replyId, nickname: '回复者', avatarUrl: null, content: '一条回复', likes: 1, dislikes: 0,
    createdAt: '2026-01-01T04:00:00.123Z', myReaction: 'like' as const, canDelete: true };
  const feedCalls: unknown[][] = [], replyCalls: unknown[][] = [];
  const unexpected = async () => { throw new Error('Pagination must not change stored data'); };
  const repository: DesignFeedbackRepository = {
    start: unexpected, finish: unexpected, react: unexpected, queue: unexpected, decide: unexpected, retry: unexpected, remove: unexpected,
    async list(app, userId, search, cursor, category) {
      feedCalls.push([app, userId, search, cursor, category]);
      return { items: [], mine: [], canPost: false, nextCursor: 'opaque-board-token' };
    },
    async replies(...args) {
      replyCalls.push(args);
      const userId = args[1];
      const ownReply = userId === owner.id;
      return { items: [{ ...ownerChoice, myReaction: ownReply ? 'like' : null, canDelete: ownReply }], nextCursor: 'opaque-reply-token' };
    },
  };
  const app = createApp({ store, tickets, wechat: new TestWeChat(), appId, publicOrigin: origin,
    adminPassword: 'design-feedback-test-password', designFeedback: repository });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = 'http://127.0.0.1:' + address.port + '/api/v1';
  const miniPath = '/games/' + GAME_ID + '/design-feedback', adminPath = '/admin/design-feedback';
  const replyPath = '/' + headId + '/replies';
  const miniHeaders = { Authorization: 'Bearer ' + miniToken };
  const adminHeaders = { Cookie: 'leqi_admin=' + adminToken };
  const get = (path: string, headers?: Record<string, string>) => fetch(base + path, { headers });

  assert.deepEqual(await (await get(miniPath)).json(), { items: [], mine: [], canPost: false, nextCursor: 'opaque-board-token' });
  assert.equal((await get(miniPath + '?cursor=opaque-board-token', miniHeaders)).status, 200);
  assert.equal((await get(miniPath + '?cursor=opaque-category-token&category=bug', miniHeaders)).status, 200);
  assert.equal((await get(miniPath + '?category=discussion')).status, 200);
  assert.equal((await get(adminPath + '/board?cursor=opaque-board-token', adminHeaders)).status, 200);
  assert.deepEqual(feedCalls, [
    [appId, null, undefined, null, undefined], [appId, owner.id, undefined, 'opaque-board-token', undefined],
    [appId, owner.id, undefined, 'opaque-category-token', 'bug'], [appId, null, undefined, null, 'discussion'],
    [appId, admin.id, undefined, 'opaque-board-token', undefined],
  ]);
  for (const suffix of ['?cursor=', '?cursor=one&cursor=two']) {
    const invalid = await get(miniPath + suffix);
    assert.equal(invalid.status, 422);
    assert.equal((await invalid.json()).error.code, 'INVALID_DESIGN_FEEDBACK_CURSOR');
  }
  for (const suffix of ['?category=', '?category=all', '?category=bug&category=help']) {
    const invalid = await get(miniPath + suffix);
    assert.equal(invalid.status, 422);
    assert.equal((await invalid.json()).error.code, 'INVALID_DESIGN_FEEDBACK_CATEGORY');
  }
  assert.equal(feedCalls.length, 5);

  const anonymous = await get(miniPath + replyPath);
  assert.equal(anonymous.status, 200);
  assert.deepEqual(await anonymous.json(), { items: [{ ...ownerChoice, myReaction: null, canDelete: false }], nextCursor: 'opaque-reply-token' });
  const own = await get(miniPath + replyPath + '?cursor=opaque-reply-token', miniHeaders);
  assert.equal(own.status, 200);
  assert.deepEqual(await own.json(), { items: [ownerChoice], nextCursor: 'opaque-reply-token' });
  assert.equal((await get(miniPath + replyPath, { Authorization: 'Bearer ' + deviceToken })).status, 401);
  assert.equal((await get(adminPath + replyPath)).status, 401);
  assert.equal((await get(adminPath + replyPath + '?cursor=opaque-reply-token', adminHeaders)).status, 200);
  const invalidParent = await get(miniPath + '/bad-id/replies');
  assert.equal(invalidParent.status, 404);
  assert.equal((await invalidParent.json()).error.code, 'DESIGN_FEEDBACK_NOT_FOUND');
  assert.deepEqual(replyCalls, [
    [appId, null, headId, null], [appId, owner.id, headId, 'opaque-reply-token'],
    [appId, admin.id, headId, 'opaque-reply-token'],
  ]);
});

test('HTTP feedback deletion only forwards a mini account and a valid post or reply ID', async t => {
  const store = new MemoryStore(), tickets = new MemoryTickets(), appId = 'wx-test-feedback-delete';
  const owner = await store.login(appId, 'delete-owner');
  const miniToken = secret(), deviceToken = secret();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  await store.createSession({ hash: hash(miniToken), userId: owner.id, kind: 'mini', agentDeviceId: null, expiresAt });
  await store.createSession({ hash: hash(deviceToken), userId: owner.id, kind: 'device', agentDeviceId: null, expiresAt });
  const unexpected = async () => { throw new Error('Deletion must only call remove'); };
  const calls: unknown[][] = [];
  const repository: DesignFeedbackRepository = {
    start: unexpected, finish: unexpected, list: unexpected, replies: unexpected, react: unexpected,
    queue: unexpected, decide: unexpected, retry: unexpected,
    async remove(...args) {
      calls.push(args);
      return { ok: true };
    },
  };
  const app = createApp({ store, tickets, wechat: new TestWeChat(), appId, designFeedback: repository,
    adminPassword: 'design-feedback-test-password', publicOrigin: 'https://feedback.test' });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(() => { server.close(); server.closeAllConnections(); });

  const id = 'a'.repeat(32), replyId = 'b'.repeat(32);
  const base = 'http://127.0.0.1:' + address.port + '/api/v1/games';
  const remove = (target: string, token?: string, gameId = GAME_ID) => fetch(
    base + '/' + gameId + '/design-feedback/' + target,
    { method: 'DELETE', headers: token ? { Authorization: 'Bearer ' + token } : {} },
  );
  for (const [response, status, code] of [
    [await remove(id), 401, 'LOGIN_REQUIRED'],
    [await remove(id, deviceToken), 401, 'LOGIN_REQUIRED'],
    [await remove('invalid', miniToken), 404, 'DESIGN_FEEDBACK_NOT_FOUND'],
    [await remove(id, miniToken, 'wrong-game'), 404, 'GAME_NOT_FOUND'],
  ] as const) {
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, code);
  }
  assert.deepEqual(calls, []);
  for (const targetId of [id, replyId, replyId]) {
    const response = await remove(targetId, miniToken);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  }
  assert.deepEqual(calls, [[appId, owner.id, id], [appId, owner.id, replyId], [appId, owner.id, replyId]]);
});
