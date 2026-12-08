import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import mysql from 'mysql2/promise';
import { DesignFeedbackStore } from '../../src/design-feedback-store.ts';
import { hash, type Session } from '../../src/domain.ts';
import { migrate } from '../../src/migrate.ts';
import { MysqlStore } from '../../src/store.ts';

const host = process.env.TEST_MYSQL_HOST || '127.0.0.1';
const database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
const port = Number(process.env.TEST_MYSQL_PORT || 13316);
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host)); assert.equal(database, 'leqi_test');
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const pool = mysql.createPool({ host, port, database, user: process.env.TEST_MYSQL_USER || 'leqi_test',
  password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password', charset: 'utf8mb4', timezone: 'Z', dateStrings: true,
  supportBigNumbers: true, bigNumberStrings: true, connectionLimit: 8, connectTimeout: 2000 });
const store = new MysqlStore(pool), feedback = new DesignFeedbackStore(store);
const appId = 'wx' + randomBytes(8).toString('hex'), otherApp = 'wx' + randomBytes(8).toString('hex');
const users: string[] = [];
const adminSession = hash(appId + 'admin');
const session = () => ({ hash: hash(randomBytes(32).toString('hex')), expiresAt: new Date(Date.now() + 60_000).toISOString() });
const feedbackId = () => randomBytes(16).toString('hex');

before(async () => {
  assert.equal((await store.rows('SELECT DATABASE() AS db'))[0].db, 'leqi_test');
  await migrate(store);
});
after(async () => {
  try {
    if (!users.length) return;
    const filter = ' WHERE user_id IN (' + users.map(() => '?').join(',') + ')';
    await pool.execute('DELETE FROM game_admin_audit WHERE actor_session=?', [adminSession]);
    await pool.execute('DELETE FROM game_design_feedback' + filter + ' AND parent_id IS NOT NULL', users);
    for (const table of ['game_design_feedback', 'game_session', 'game_device_binding', 'game_rokid_binding']) {
      await pool.execute('DELETE FROM ' + table + filter, users);
    }
    await pool.execute('DELETE FROM game_user WHERE id IN (' + users.map(() => '?').join(',') + ')', users);
  } finally { await pool.end(); }
});

async function player(label: string, app = appId, mode: 'none' | 'device' | 'rokid' = 'device') {
  const openid = hash(app + ':' + label).slice(0, 28);
  const owner = await store.login(app, openid);
  users.push(owner.id);
  await store.updateNickname(owner.id, label);
  await store.updatePhone(owner.id, '+8613800138000');
  if (mode === 'device') await store.bindDevice(owner.id, hash(app + ':' + label), session());
  if (mode === 'rokid') await store.bindRokid(owner.id, hash(app + ':' + label), session());
  const mini: Session = { ...session(), userId: owner.id, kind: 'mini', agentDeviceId: null };
  await store.createSession(mini);
  return { id: owner.id, openid, mini };
}

test('MySQL feedback gates bound players, deduplicates contact with moderation, and publishes approved snapshots only', async () => {
  const alice = await player('像素鸭'), bob = await player('玩家乙', appId, 'rokid'), other = await player('别的小程序', otherApp);
  const visitor = await player('尚未绑定', appId, 'none');
  assert.deepEqual(await feedback.list(appId, visitor.id), { items: [], mine: [], canPost: false });
  await assert.rejects(feedback.start(appId, visitor.id, '尚未绑定的留言', feedbackId()), { code: 'DESIGN_FEEDBACK_BINDING_REQUIRED' });
  await assert.rejects(feedback.list(appId, other.id), { code: 'LOGIN_REQUIRED' });

  const submissionId = feedbackId();
  const submissions = await Promise.all(Array.from({ length: 4 }, () => feedback.start(appId, alice.id, '希望增加练习模式', submissionId)));
  assert.equal(new Set(submissions.map(result => result.item.id)).size, 1);
  const processing = submissions.flatMap(result => result.attempt ? [result.attempt] : []);
  assert.equal(processing.length, 1);
  const [attempt] = processing;
  assert.equal(attempt.openid, alice.openid); assert.equal(attempt.nickname, '像素鸭');
  assert.deepEqual(await feedback.list(appId, alice.id), { items: [], mine: [attempt.item], canPost: true });
  assert.deepEqual(await feedback.list(appId, bob.id), { items: [], mine: [], canPost: true });
  await assert.rejects(feedback.start(appId, alice.id, '同一个提交号改了文本', submissionId), { code: 'DESIGN_FEEDBACK_SUBMISSION_CONFLICT' });

  const row = await feedback.finish(attempt, 'review');
  assert.equal(row.status, 'review');
  const queue = await feedback.queue(appId, 100);
  assert.deepEqual(queue.find(item => item.id === row.id), { ...row, nickname: '像素鸭', retryable: false, parentContent: null });
  await assert.rejects(feedback.decide(otherApp, row.id, 'approve', adminSession), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  await store.updateNickname(alice.id, '后来换了昵称');
  assert.equal((await feedback.decide(appId, row.id, 'approve', adminSession)).status, 'approved');
  const { items, mine } = await feedback.list(appId, bob.id);
  assert.deepEqual(mine, []);
  assert.deepEqual(items.find(item => item.id === row.id), { id: row.id, content: row.content, createdAt: row.createdAt, nickname: '像素鸭', likes: 0, dislikes: 0, myReaction: null, replies: [] });
  assert.deepEqual(await feedback.list(otherApp, other.id), { items: [], mine: [], canPost: true });
  await store.unbindDevice(alice.id, alice.mini);
  await assert.rejects(feedback.start(appId, alice.id, '解绑后的留言', feedbackId()), { code: 'DESIGN_FEEDBACK_BINDING_REQUIRED' });
  assert.equal((await feedback.list(appId, alice.id)).canPost, false);
});

test('MySQL feedback retries reclaim stale pending atomically, fence late provider responses and audit admin actions', async () => {
  const author = await player('重试玩家');
  const processing = await feedback.start(appId, author.id, '从教程返回主界面', feedbackId());
  assert.ok(processing.attempt);
  await pool.execute('UPDATE game_design_feedback SET created_at=UTC_TIMESTAMP(3)-INTERVAL 2 SECOND WHERE id=?', [processing.item.id]);
  const { item, attempt } = await feedback.start(appId, author.id, '操作说明可以更清楚', feedbackId());
  assert.ok(attempt);
  await assert.rejects(feedback.retry(appId, item.id, adminSession), { code: 'DESIGN_FEEDBACK_STATE_CONFLICT' });
  assert.equal((await feedback.queue(appId, 100)).find(row => row.id === item.id)?.retryable, false);
  await pool.execute(`UPDATE game_design_feedback SET lease_expires_at=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND,
    created_at=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=?`, [item.id]);
  const [first] = await feedback.queue(appId, 1);
  assert.equal(first.id, item.id);
  assert.equal(first.retryable, true);
  const retries = await Promise.allSettled([feedback.retry(appId, item.id, adminSession), feedback.retry(appId, item.id, adminSession)]);
  const claimed = retries.filter(result => result.status === 'fulfilled');
  assert.equal(claimed.length, 1);
  assert.equal((await feedback.finish(attempt, 'approved')).status, 'pending');
  assert.equal((await feedback.finish(claimed[0].value, 'error')).status, 'error');
  const manual = await feedback.start(appId, author.id, '需要更详细的过关提示', feedbackId());
  assert.ok(manual.attempt);
  await feedback.finish(manual.attempt, 'review');
  assert.deepEqual((await feedback.queue(appId, 2)).map(row => row.id), [manual.item.id, item.id]);
  await feedback.decide(appId, manual.item.id, 'reject', adminSession);
  await feedback.finish(processing.attempt, 'rejected');
  await assert.rejects(feedback.decide(appId, item.id, 'approve', adminSession), { code: 'DESIGN_FEEDBACK_STATE_CONFLICT' });
  assert.equal((await feedback.list(appId, author.id)).items.some(row => row.id === item.id), false);
  const resubmitted = await feedback.retry(appId, item.id, adminSession);
  assert.equal((await feedback.finish(resubmitted, 'review')).status, 'review');
  assert.equal((await feedback.decide(appId, item.id, 'reject', adminSession)).status, 'rejected');
  assert.equal((await feedback.list(appId, author.id)).items.some(row => row.id === item.id), false);
  const audit = await store.rows('SELECT action FROM game_admin_audit WHERE target_id=? AND actor_session=? ORDER BY id', [item.id, adminSession]);
  assert.deepEqual(audit.map(row => row.action), ['design_feedback_retry', 'design_feedback_retry', 'design_feedback_reject']);
});

test('MySQL replies are one-level, AppID-scoped and invisible until moderation approves them', async () => {
  const author = await player('主留言玩家'), responder = await player('回复玩家'), outsider = await player('其他应用玩家', otherApp);
  const key = feedbackId(), head = await feedback.start(appId, author.id, '希望增加低音量设置', key);
  assert.ok(head.attempt);
  await assert.rejects(feedback.start(appId, responder.id, '回复未通过的主留言', feedbackId(), head.item.id), { code: 'DESIGN_FEEDBACK_PARENT_NOT_FOUND' });
  await feedback.finish(head.attempt, 'approved');
  await assert.rejects(feedback.start(otherApp, outsider.id, '回复其他应用留言', feedbackId(), head.item.id), { code: 'DESIGN_FEEDBACK_PARENT_NOT_FOUND' });
  const replyKey = feedbackId();
  const reply = await feedback.start(appId, responder.id, '也可以提供静音模式', replyKey, head.item.id);
  assert.ok(reply.attempt);
  assert.equal(reply.item.parentId, head.item.id);
  assert.equal((await feedback.start(appId, responder.id, reply.item.content, replyKey, head.item.id)).attempt, null);
  await assert.rejects(feedback.start(appId, responder.id, reply.item.content, replyKey), { code: 'DESIGN_FEEDBACK_SUBMISSION_CONFLICT' });
  const publicThread = async () => (await feedback.list(appId, null)).items.find(item => item.id === head.item.id);
  assert.deepEqual((await publicThread())?.replies, []);
  assert.deepEqual((await feedback.list(appId, responder.id)).mine.find(item => item.id === reply.item.id), reply.item);
  const queueItem = (await feedback.queue(appId, 100)).find(item => item.id === reply.item.id);
  assert.equal(queueItem?.parentContent, head.item.content);
  await assert.rejects(feedback.react(appId, author.id, reply.item.id, 'like'), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  await feedback.finish(reply.attempt, 'approved');
  await assert.rejects(feedback.start(appId, author.id, '不接受二级回复', feedbackId(), reply.item.id), { code: 'DESIGN_FEEDBACK_PARENT_NOT_FOUND' });
  assert.deepEqual((await publicThread())?.replies, [{ id: reply.item.id, nickname: '回复玩家', content: reply.item.content, createdAt: reply.item.createdAt, likes: 0, dislikes: 0, myReaction: null }]);
  const anonymous = await feedback.list(appId, null);
  assert.equal(anonymous.items.some(item => item.id === reply.item.id), false);
  assert.deepEqual(anonymous.mine, []);
  assert.equal(anonymous.canPost, false);
  await migrate(store);
  assert.equal((await publicThread())?.replies[0]?.id, reply.item.id);
});

test('MySQL reactions work for unbound users, switch or cancel without duplicate votes and isolate AppIDs', async () => {
  const author = await player('投票帖作者'), outsider = await player('外部投票人', otherApp, 'none');
  const visitors = await Promise.all(Array.from({ length: 4 }, (_, i) => player('未绑定投票人' + i, appId, 'none')));
  const target = await feedback.start(appId, author.id, '希望更新不同难度', feedbackId());
  assert.ok(target.attempt);
  const id = target.item.id;
  await feedback.finish(target.attempt, 'approved');
  await assert.rejects(feedback.react(otherApp, outsider.id, id, 'like'), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  await assert.rejects(feedback.react(appId, outsider.id, id, 'like'), { code: 'LOGIN_REQUIRED' });
  const votes = await Promise.all(visitors.map(visitor => feedback.react(appId, visitor.id, id, 'like')));
  assert.deepEqual(votes.map(vote => vote.likes).sort((a, b) => a - b), [1, 2, 3, 4]);
  const [visitor] = visitors;
  assert.deepEqual(await feedback.react(appId, visitor.id, id, 'like'), { id, likes: 4, dislikes: 0, myReaction: 'like' });
  assert.deepEqual(await feedback.react(appId, visitor.id, id, 'dislike'), { id, likes: 3, dislikes: 1, myReaction: 'dislike' });
  const feed = await feedback.list(appId, visitor.id);
  assert.equal(feed.canPost, false);
  assert.equal(feed.items.find(item => item.id === id)?.myReaction, 'dislike');
  assert.equal((await feedback.list(appId, null)).items.find(item => item.id === id)?.myReaction, null);
  for (let i = 0; i < 2; i++) assert.deepEqual(await feedback.react(appId, visitor.id, id, null), { id, likes: 3, dislikes: 0, myReaction: null });

  const reply = await feedback.start(appId, author.id, '还可以保留经典难度', feedbackId(), id);
  assert.ok(reply.attempt);
  await feedback.finish(reply.attempt, 'approved');
  assert.deepEqual(await feedback.react(appId, visitor.id, reply.item.id, 'dislike'), { id: reply.item.id, likes: 0, dislikes: 1, myReaction: 'dislike' });
  const thread = (await feedback.list(appId, visitor.id)).items.find(item => item.id === id);
  assert.equal(thread?.dislikes, 0);
  assert.equal(thread?.replies[0]?.myReaction, 'dislike');
});
