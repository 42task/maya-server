import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createApp, type DesignFeedbackRepository } from '../src/app.ts';
import { feedbackBody, feedbackReaction } from '../src/design-feedback-store.ts';
import { ApiError, GAME_ID, hash, secret, type WeChat } from '../src/domain.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';

test('feedback validates Unicode length, normalizes newlines and rejects malformed submission keys', () => {
  const submissionId = 'feedback-test-key-1';
  assert.deepEqual(feedbackBody({ content: '  想加教程🦆\r\n谢谢！ ', submissionId }), { content: '想加教程🦆\n谢谢！', submissionId, parentId: null });
  assert.equal(feedbackBody({ content: '🦆'.repeat(500), submissionId }).content.length, 1000);
  for (const content of ['两个', '🦆'.repeat(501), '含\0控制符', '含\uD800孤立代理', ['不应接受数组']]) {
    assert.throws(() => feedbackBody({ content, submissionId }), { code: 'INVALID_DESIGN_FEEDBACK' });
  }
  assert.throws(() => feedbackBody({ content: '想加教程', submissionId: 'forged key !' }), { code: 'INVALID_SUBMISSION_ID' });
  assert.throws(() => feedbackBody({ content: '想加教程', submissionId, parentId: '' }), { code: 'INVALID_DESIGN_FEEDBACK_PARENT' });
  assert.equal(feedbackReaction({ reaction: null }), null);
  assert.throws(() => feedbackReaction({}), { code: 'INVALID_DESIGN_FEEDBACK_REACTION' });
  assert.throws(() => feedbackReaction({ reaction: 'up' }), { code: 'INVALID_DESIGN_FEEDBACK_REACTION' });
});

test('HTTP feedback uses verified author data and never treats an invalid or failed moderation response as approval', async t => {
  const store = new MemoryStore(), tickets = new MemoryTickets(), appId = 'wx-test-design-feedback';
  const owner = await store.login(appId, 'verified-openid'), origin = 'https://feedback.test';
  const token = secret();
  await store.createSession({ hash: hash(token), userId: owner.id, kind: 'mini', agentDeviceId: null, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const item = { id: 'a'.repeat(32), parentId: 'c'.repeat(32), content: '眼镜上可以加练习模式', status: 'pending' as const, createdAt: new Date().toISOString() };
  const attempt = { item, nickname: '真玩家', openid: 'verified-openid', attemptId: 'b'.repeat(32) };
  const adminToken = secret(), adminHash = hash(adminToken);
  await store.createSession({ hash: adminHash, userId: null, kind: 'admin', agentDeviceId: null, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  let bound = false;
  const repository: DesignFeedbackRepository = {
    async start(actualApp, userId, content, submissionId, parentId) {
      assert.equal(actualApp, appId); assert.equal(userId, owner.id); assert.equal(content, item.content);
      assert.equal(submissionId, 'feedback-test-key-2'); assert.equal(parentId, item.parentId);
      if (!bound) throw new ApiError(403, 'DESIGN_FEEDBACK_BINDING_REQUIRED', '请先绑定');
      return { item, attempt };
    },
    async finish(actualAttempt, status) { assert.equal(actualAttempt, attempt); return { ...item, status }; },
    async list(actualApp, userId) {
      assert.equal(actualApp, appId); assert.ok(userId === null || userId === owner.id);
      return { items: [], mine: [], canPost: userId !== null && bound };
    },
    async react(actualApp, userId, id, reaction) {
      assert.equal(actualApp, appId); assert.equal(userId, owner.id); assert.equal(id, item.parentId); assert.equal(bound, false);
      return { id, likes: reaction === 'like' ? 1 : 0, dislikes: reaction === 'dislike' ? 1 : 0, myReaction: reaction };
    },
    async queue(actualApp, limit) {
      assert.equal(actualApp, appId); assert.equal(limit, 50);
      return [{ ...item, status: 'error', nickname: attempt.nickname, retryable: true, parentContent: '练习模式建议' }];
    },
    async decide() { throw new Error('Unauthenticated admin request reached the store'); },
    async retry(actualApp, itemId, actor) {
      assert.equal(actualApp, appId); assert.equal(itemId, item.id); assert.equal(actor, adminHash);
      return attempt;
    },
  };
  type TestDecision = 'pass' | 'risky' | 'review' | 'failure' | 'unrecognized';
  let result: TestDecision, calls = 0;
  const wechat: WeChat = new TestWeChat();
  wechat.checkText = async (payload, openid) => {
    calls++;
    assert.equal(payload, '[nickname]真玩家\n[content]' + item.content);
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
  const submit = (bearer?: string) => fetch(base + path, { method: 'POST', headers: {
    'Content-Type': 'application/json', ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
  }, body: JSON.stringify({ content: item.content, parentId: item.parentId, submissionId: 'feedback-test-key-2', openid: 'attacker', status: 'approved', userId: 'wrong' }) });
  assert.equal((await submit()).status, 401);
  assert.equal((await submit(token)).status, 403);
  assert.equal(calls, 0);
  const feed = (bearer?: string) => fetch(base + path, bearer ? { headers: { Authorization: 'Bearer ' + bearer } } : {});
  assert.deepEqual(await (await feed()).json(), { items: [], mine: [], canPost: false });
  assert.deepEqual(await (await feed(token)).json(), { items: [], mine: [], canPost: false });
  assert.equal((await feed('not-verified')).status, 401);
  const react = (reaction: unknown, bearer?: string) => fetch(base + path + '/' + item.parentId + '/reaction', { method: 'POST', headers: {
    'Content-Type': 'application/json', ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
  }, body: JSON.stringify({ reaction, userId: 'untrusted' }) });
  assert.equal((await react('like')).status, 401);
  assert.equal((await react('invalid', token)).status, 422);
  assert.deepEqual(await (await react('dislike', token)).json(), { id: item.parentId, likes: 0, dislikes: 1, myReaction: 'dislike' });
  assert.equal((await fetch(base + '/admin/design-feedback', { headers: { Authorization: 'Bearer ' + token } })).status, 401);
  bound = true;
  assert.deepEqual(await (await feed(token)).json(), { items: [], mine: [], canPost: true });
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
  assert.deepEqual(await queue.json(), { items: [{ ...item, status: 'error', nickname: attempt.nickname, retryable: true, parentContent: '练习模式建议' }] });
  const retry = (requestOrigin: string) => fetch(base + '/admin/design-feedback/' + item.id + '/retry', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: requestOrigin }, body: '{}' });
  assert.equal((await retry('https://other.test')).status, 403);
  result = 'review';
  const retried = await retry(origin);
  assert.equal(retried.status, 200);
  assert.deepEqual(await retried.json(), { item: { ...item, status: 'review' } });
  assert.equal(calls, 6);
  const adminBoard = (adminCookie: string) => fetch(base + '/admin/design-feedback/board', { headers: { Cookie: adminCookie } });
  assert.deepEqual(await (await adminBoard(cookie)).json(), { items: [], mine: [], canPost: false });
  const adminSubmit = (adminCookie: string, requestOrigin = origin) => fetch(base + '/admin/design-feedback', { method: 'POST', headers: {
    'Content-Type': 'application/json', Cookie: adminCookie, Origin: requestOrigin,
  }, body: JSON.stringify({ content: item.content, parentId: item.parentId, submissionId: 'feedback-test-key-2' }) });
  assert.equal((await adminSubmit(cookie)).status, 403);
  const miniAdmin = secret();
  await store.createSession({ hash: hash(miniAdmin), userId: owner.id, kind: 'admin', agentDeviceId: null, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const miniAdminCookie = 'leqi_admin=' + miniAdmin;
  assert.deepEqual(await (await adminBoard(miniAdminCookie)).json(), { items: [], mine: [], canPost: true });
  assert.equal((await adminSubmit(miniAdminCookie, 'https://other.test')).status, 403);
  tickets.counts.delete('design-feedback-write:' + owner.id);
  result = 'pass';
  const adminPosted = await adminSubmit(miniAdminCookie);
  assert.equal(adminPosted.status, 200);
  assert.deepEqual(await adminPosted.json(), { item: { ...item, status: 'approved' } });
  assert.equal(calls, 7);
});
