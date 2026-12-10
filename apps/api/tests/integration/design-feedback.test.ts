import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import mysql from 'mysql2/promise';
import { createApp } from '../../src/app.ts';
import { DesignFeedbackStore, type FeedbackCategory } from '../../src/design-feedback-store.ts';
import { AVATAR_ORIGIN, GAME_ID, hash, secret, type Session, type WeChat } from '../../src/domain.ts';
import { migrate } from '../../src/migrate.ts';
import { MysqlStore } from '../../src/store.ts';
import { TimeIdCursor } from '../../src/time-id-cursor.ts';
import { MemoryTickets, TestWeChat } from '../support/memory.ts';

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
  assert.deepEqual(await feedback.list(appId, visitor.id), { items: [], mine: [], canPost: false, nextCursor: null });
  await assert.rejects(feedback.start(appId, visitor.id, '尚未绑定的留言', feedbackId()), { code: 'DESIGN_FEEDBACK_BINDING_REQUIRED' });
  await assert.rejects(feedback.list(appId, other.id), { code: 'LOGIN_REQUIRED' });

  const submissionId = feedbackId();
  const title = '练习模式';
  const submissions = await Promise.all(Array.from({ length: 4 }, () =>
    feedback.start(appId, alice.id, '希望增加练习模式', submissionId, null, title, 'idea')));
  assert.equal(new Set(submissions.map(result => result.item.id)).size, 1);
  const processing = submissions.flatMap(result => result.attempt ? [result.attempt] : []);
  assert.equal(processing.length, 1);
  const [attempt] = processing;
  assert.equal(attempt.openid, alice.openid); assert.equal(attempt.nickname, '像素鸭');
  assert.equal(attempt.item.title, title);
  assert.equal(attempt.item.category, 'idea');
  assert.deepEqual(await feedback.list(appId, alice.id), { items: [], mine: [attempt.item], canPost: true, nextCursor: null });
  assert.deepEqual(await feedback.list(appId, bob.id), { items: [], mine: [], canPost: true, nextCursor: null });
  const conflict = { status: 409, code: 'DESIGN_FEEDBACK_SUBMISSION_CONFLICT' };
  await assert.rejects(feedback.start(appId, alice.id, '同一个提交号改了文本', submissionId, null, title, 'idea'), conflict);
  await assert.rejects(feedback.start(appId, alice.id, attempt.item.content, submissionId, null, '另一条标题', 'idea'), conflict);
  await assert.rejects(feedback.start(appId, alice.id, attempt.item.content, submissionId, null, title, 'help'), conflict);

  const row = await feedback.finish(attempt, 'review');
  assert.equal(row.status, 'review');
  const queue = await feedback.queue(appId, 100);
  assert.deepEqual(queue.find(item => item.id === row.id), { ...row, nickname: '像素鸭', retryable: false, parentContent: null, parentTitle: null });
  await assert.rejects(feedback.decide(otherApp, row.id, 'approve', adminSession), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  await store.updateNickname(alice.id, '后来换了昵称');
  assert.equal((await feedback.decide(appId, row.id, 'approve', adminSession)).status, 'approved');
  const { items, mine } = await feedback.list(appId, bob.id);
  assert.deepEqual(mine, []);
  assert.deepEqual(items.find(item => item.id === row.id), { id: row.id, title, category: 'idea', content: row.content, createdAt: row.createdAt, nickname: '像素鸭', avatarUrl: null, likes: 0, dislikes: 0, myReaction: null, replyCount: 0, replies: [], nextReplyCursor: null });
  const search = await feedback.list(appId, null, { kind: 'text', value: title });
  assert.deepEqual(search.items.map(item => [item.id, item.category]), [[row.id, 'idea']]);
  assert.deepEqual(await feedback.list(otherApp, other.id), { items: [], mine: [], canPost: true, nextCursor: null });
  await store.unbindDevice(alice.id, alice.mini);
  await assert.rejects(feedback.start(appId, alice.id, '解绑后的留言', feedbackId()), { code: 'DESIGN_FEEDBACK_BINDING_REQUIRED' });
  assert.equal((await feedback.list(appId, alice.id)).canPost, false);
});

test('MySQL category filters include all statuses in newest order and keep legacy discussion posts', async () => {
  const categoryApp = 'wx' + feedbackId().slice(0, 16);
  const author = await player('分类发帖玩家', categoryApp), outsider = await player('其他小程序分类玩家', otherApp);
  const states = ['approved', 'review', 'rejected', 'error', 'pending'] as const;
  const bugIds: string[] = [];
  for (const [index, state] of states.entries()) {
    const post = await feedback.start(categoryApp, author.id, '关卡结束没有提交成绩', feedbackId(), null, '成绩异常', 'bug');
    assert.ok(post.attempt);
    assert.equal(post.item.category, 'bug');
    if (state !== 'pending') await feedback.finish(post.attempt, state);
    await pool.execute('UPDATE game_design_feedback SET created_at=? WHERE id=?',
      [`2025-05-04 09:00:0${index}.000`, post.item.id]);
    bugIds.push(post.item.id);
  }
  const separate = await feedback.start(categoryApp, author.id, '可以增加技能演示', feedbackId(), null, '练习玩法', 'gameplay');
  const removed = await feedback.start(categoryApp, author.id, '我已经找到问题原因', feedbackId(), null, '待删除问题帖', 'bug');
  await feedback.remove(categoryApp, author.id, removed.item.id);
  const crossApp = await feedback.start(otherApp, outsider.id, '其他小程序提交的问题', feedbackId(), null, '其他应用', 'bug');
  const reply = await feedback.start(categoryApp, author.id, '我的成绩也没有更新', feedbackId(), bugIds[0]);
  assert.equal(reply.item.category, null);

  const legacyId = feedbackId();
  await pool.execute(`INSERT INTO game_design_feedback (id,user_id,submission_id,nickname,title,content,category,status,published_at)
    VALUES (?,?,?,?,?,?,NULL,'approved',UTC_TIMESTAMP(3))`, [legacyId, author.id, feedbackId(), '分类发帖玩家', '旧留言', '归类为综合讨论']);
  const defaultKey = feedbackId();
  const discussion = await feedback.start(categoryApp, author.id, '普通留言不必指定分类', defaultKey, null, '默认分类');
  assert.equal(discussion.item.category, 'discussion');
  const replay = await feedback.start(categoryApp, author.id, discussion.item.content, defaultKey, null, '默认分类', 'discussion');
  assert.equal(replay.item.id, discussion.item.id);
  assert.equal(replay.attempt, null);

  const categories = await store.rows('SELECT category FROM game_design_feedback WHERE id=?', [bugIds[0]]);
  assert.deepEqual(categories.map(row => row.category), ['bug']);
  const bugs = await feedback.queue(categoryApp, 50, 'bug');
  assert.deepEqual(bugs.map(({ id, status, category }) => [id, status, category]),
    bugIds.map((id, index) => [id, states[index], 'bug']).reverse());
  assert.deepEqual((await feedback.queue(categoryApp, 2, 'bug')).map(row => row.id), bugIds.slice(-2).reverse());
  assert.deepEqual((await feedback.queue(otherApp, 50, 'bug')).map(row => row.id), [crossApp.item.id]);
  assert.deepEqual((await feedback.queue(categoryApp, 50, 'gameplay')).map(row => row.id), [separate.item.id]);
  const discussions = await feedback.queue(categoryApp, 50, 'discussion');
  assert.deepEqual(discussions.map(row => row.id).sort(), [legacyId, discussion.item.id].sort());
  assert.ok(discussions.every(row => row.category === 'discussion'));
  const moderation = await feedback.queue(categoryApp, 50);
  assert.equal(moderation.find(row => row.id === reply.item.id)?.category, null);
  assert.equal(moderation.some(row => row.id === bugIds[0]), false);
  const board = await feedback.list(categoryApp, author.id);
  assert.equal(board.items.find(item => item.id === legacyId)?.category, 'discussion');
  assert.equal(board.mine.find(item => item.id === reply.item.id)?.category, null);

  assert.ok(discussion.attempt);
  await feedback.finish(discussion.attempt, 'approved');
  const discussionFeed = await feedback.list(categoryApp, author.id, undefined, null, 'discussion');
  assert.deepEqual(discussionFeed.items.map(item => item.id).sort(), [legacyId, discussion.item.id].sort());
  const discussionSearch = await feedback.list(categoryApp, null, { kind: 'text', value: '分类发帖玩家' }, null, 'discussion');
  assert.deepEqual(discussionSearch.items.map(item => item.id).sort(), [legacyId, discussion.item.id].sort());
  assert.ok(discussionSearch.items.every(item => item.category === 'discussion'));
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
  const key = feedbackId(), head = await feedback.start(appId, author.id, '希望增加低音量设置', key, null, '音量设置');
  assert.ok(head.attempt);
  await assert.rejects(feedback.start(appId, responder.id, '回复未通过的主留言', feedbackId(), head.item.id), { code: 'DESIGN_FEEDBACK_PARENT_NOT_FOUND' });
  await feedback.finish(head.attempt, 'approved');
  await assert.rejects(feedback.start(otherApp, outsider.id, '回复其他应用留言', feedbackId(), head.item.id), { code: 'DESIGN_FEEDBACK_PARENT_NOT_FOUND' });
  const replyKey = feedbackId();
  const reply = await feedback.start(appId, responder.id, '也可以提供静音模式', replyKey, head.item.id);
  assert.ok(reply.attempt);
  assert.equal(reply.item.parentId, head.item.id);
  assert.equal(reply.item.title, null);
  assert.equal((await feedback.start(appId, responder.id, reply.item.content, replyKey, head.item.id)).attempt, null);
  await assert.rejects(feedback.start(appId, responder.id, reply.item.content, replyKey), { code: 'DESIGN_FEEDBACK_SUBMISSION_CONFLICT' });
  const publicThread = async () => (await feedback.list(appId, null)).items.find(item => item.id === head.item.id);
  assert.deepEqual((await publicThread())?.replies, []);
  assert.deepEqual((await feedback.list(appId, responder.id)).mine.find(item => item.id === reply.item.id), { ...reply.item, canDelete: true });
  const queueItem = (await feedback.queue(appId, 100)).find(item => item.id === reply.item.id);
  assert.equal(queueItem?.parentContent, head.item.content);
  assert.equal(queueItem?.parentTitle, head.item.title);
  await assert.rejects(feedback.react(appId, author.id, reply.item.id, 'like'), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  await feedback.finish(reply.attempt, 'approved');
  await assert.rejects(feedback.start(appId, author.id, '不接受二级回复', feedbackId(), reply.item.id), { code: 'DESIGN_FEEDBACK_PARENT_NOT_FOUND' });
  assert.deepEqual((await publicThread())?.replies, [{ id: reply.item.id, nickname: '回复玩家', avatarUrl: null, content: reply.item.content, createdAt: reply.item.createdAt, likes: 0, dislikes: 0, myReaction: null, canDelete: false }]);
  const anonymous = await feedback.list(appId, null);
  assert.equal(anonymous.items.some(item => item.id === reply.item.id), false);
  assert.deepEqual(anonymous.mine, []);
  assert.equal(anonymous.canPost, false);
  await migrate(store);
  assert.equal((await publicThread())?.replies[0]?.id, reply.item.id);
});

test('public thread and reply snapshots mask phone nicknames even after profile changes', async () => {
  const owner = await player('玩家13800138000');
  const head = await feedback.start(appId, owner.id, '试试小游戏', feedbackId());
  await feedback.finish(head.attempt!, 'approved');
  const reply = await feedback.start(appId, owner.id, '已体验', feedbackId(), head.item.id);
  await feedback.finish(reply.attempt!, 'approved');
  await store.updateNickname(owner.id, '新昵称');
  const thread = (await feedback.list(appId, null)).items.find(item => item.id === head.item.id)!;
  assert.equal(thread.nickname, '玩家****8000');
  assert.equal(thread.replies[0].nickname, '玩家****8000');
  assert.equal((await feedback.replies(appId, null, head.item.id)).items[0].nickname, '玩家****8000');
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

test('MySQL feed sorts by submission time with stable ties and preserves untitled legacy rows', async () => {
  const author = await player('发表时间玩家');
  const legacyId = feedbackId();
  const legacyTitleText = '旧帖看点词';
  const fullLegacyContent = '🦆'.repeat(55) + legacyTitleText + '第一行截断后内容\n第二行正文标记';
  await pool.execute(`INSERT INTO game_design_feedback (id,user_id,submission_id,nickname,content,status,created_at,published_at)
    VALUES (?,?,?,?,?,'approved','2025-05-04 09:00:00.000','2025-05-04 11:00:00.000')`,
  [legacyId, author.id, feedbackId(), '发表时间玩家', fullLegacyContent]);

  const older = await feedback.start(appId, author.id, '先发表但后审核', feedbackId(), null, '较早的标题');
  const newerA = await feedback.start(appId, author.id, '同一毫秒发表甲', feedbackId(), null, '同时发表甲');
  const newerB = await feedback.start(appId, author.id, '同一毫秒发表乙', feedbackId(), null, '同时发表乙');
  for (const post of [newerA, newerB, older]) {
    assert.ok(post.attempt);
    await feedback.finish(post.attempt, 'approved');
  }
  await pool.execute(`UPDATE game_design_feedback SET created_at='2025-05-04 10:00:00.000',
    published_at='2025-05-04 14:00:00.000' WHERE id=?`, [older.item.id]);
  await pool.execute(`UPDATE game_design_feedback SET created_at='2025-05-04 11:00:00.000',
    published_at='2025-05-04 12:00:00.000' WHERE id IN (?,?)`, [newerA.item.id, newerB.item.id]);

  const firstReply = await feedback.start(appId, author.id, '先发表后审核的回复', feedbackId(), older.item.id);
  const secondReply = await feedback.start(appId, author.id, '后发表先审核的回复', feedbackId(), older.item.id);
  for (const reply of [secondReply, firstReply]) {
    assert.ok(reply.attempt);
    await feedback.finish(reply.attempt, 'approved');
  }
  await pool.execute(`UPDATE game_design_feedback SET created_at='2025-05-04 14:00:00.000',
    published_at='2025-05-04 17:00:00.000' WHERE id=?`, [firstReply.item.id]);
  await pool.execute(`UPDATE game_design_feedback SET created_at='2025-05-04 15:00:00.000',
    published_at='2025-05-04 16:00:00.000' WHERE id=?`, [secondReply.item.id]);
  await migrate(store);

  const sameTimeIds = [newerA.item.id, newerB.item.id].sort().reverse();
  const allOwnHeads = new Set([legacyId, older.item.id, ...sameTimeIds]);
  const { items, mine } = await feedback.list(appId, author.id);
  assert.deepEqual(items.filter(item => allOwnHeads.has(item.id)).map(item => item.id), [...sameTimeIds, older.item.id, legacyId]);
  assert.deepEqual(items.find(item => item.id === older.item.id)?.replies.map(reply => reply.id), [secondReply.item.id, firstReply.item.id]);
  assert.equal(items.find(item => item.id === legacyId)?.title, null);
  assert.equal(items.find(item => item.id === legacyId)?.content, fullLegacyContent);
  assert.equal(mine.find(item => item.id === legacyId)?.title, null);
  assert.equal(mine.find(item => item.id === older.item.id)?.title, '较早的标题');
  const legacySearch = await feedback.list(appId, null, { kind: 'text', value: legacyTitleText });
  assert.deepEqual(legacySearch.items.map(item => [item.id, item.title]), [[legacyId, null]]);
  for (const value of ['第一行截断后内容', '第二行正文标记']) {
    assert.deepEqual((await feedback.list(appId, null, { kind: 'text', value })).items, []);
  }
});

test('MySQL search matches only approved heads by literal title, display nickname or verified AppID phone', async () => {
  const author = await player('搜索昵称玩家');
  const responder = await player('仅回复昵称');
  const unverified = await player('没有验证手机号');
  const outsider = await player('搜索昵称玩家', otherApp);
  const viewer = await player('未绑定搜索者', appId, 'none');
  const phone = '+8613800138023';
  await store.updatePhone(author.id, phone);
  await store.updatePhone(outsider.id, phone);
  await store.updatePhone(responder.id, phone);
  await pool.execute('UPDATE game_user SET phone=?,phone_verified_at=NULL WHERE id=?', [phone, unverified.id]);
  async function submit(ownerId: string, scope: string, title: string, content: string, status: 'approved' | 'review' = 'approved') {
    const { item, attempt } = await feedback.start(scope, ownerId, content, feedbackId(), null, title);
    assert.ok(attempt);
    await feedback.finish(attempt, status);
    return item.id;
  }
  const literalTitle = '镜头%_!调试';
  const target = await submit(author.id, appId, literalTitle, '希望能快速进入调试界面');
  const second = await submit(author.id, appId, '另一条标题', '希望支持自定义');
  const privateId = await submit(author.id, appId, literalTitle, '这条尚未通过人工复核', 'review');
  const unverifiedId = await submit(unverified.id, appId, '镜头普通调试', '正文独有关键字');
  const outsiderId = await submit(outsider.id, otherApp, literalTitle, '来自其他应用的留言');
  const reply = await feedback.start(appId, responder.id, '仅回复正文关键字', feedbackId(), unverifiedId);
  assert.ok(reply.attempt);
  await feedback.finish(reply.attempt, 'approved');
  await store.updateNickname(author.id, '改名但历史昵称仍可见');
  async function textMatches(value: string, scope = appId) {
    const { items } = await feedback.list(scope, null, { kind: 'text', value });
    return items.map(item => item.id).sort();
  }
  assert.deepEqual(await textMatches('%_!'), [target]);
  for (const value of ['%', '_', '!']) assert.deepEqual(await textMatches(value), [target]);
  assert.deepEqual(await textMatches('镜头'), [target, unverifiedId].sort());
  assert.deepEqual(await textMatches('搜索昵称'), [target, second].sort());
  assert.deepEqual(await textMatches('改名但历史'), []);
  assert.deepEqual(await textMatches('搜索昵称', otherApp), [outsiderId]);
  assert.deepEqual(await textMatches('正文独有关键字'), []);
  assert.deepEqual(await textMatches('仅回复昵称'), []);
  assert.deepEqual(await textMatches('仅回复正文关键字'), []);

  const phoneSearch = await feedback.list(appId, viewer.id, { kind: 'phone', value: phone });
  assert.deepEqual(phoneSearch.items.map(item => item.id).sort(), [target, second].sort());
  assert.deepEqual(phoneSearch.mine, []);
  assert.equal(phoneSearch.canPost, false);
  assert.doesNotMatch(JSON.stringify(phoneSearch), /phone|openid|userId|13800138023/i);
  const ownerSearch = await feedback.list(appId, author.id, { kind: 'phone', value: phone });
  assert.equal(ownerSearch.items.some(item => item.id === privateId), false);
  assert.equal(ownerSearch.mine.find(item => item.id === privateId)?.status, 'review');
  assert.deepEqual((await feedback.list(appId, viewer.id, { kind: 'phone', value: phone.slice(0, -1) })).items, []);
  const international = '+12025550123';
  await store.updatePhone(author.id, international);
  await store.updatePhone(outsider.id, international);
  const internationalSearch = await feedback.list(appId, viewer.id, { kind: 'phone', value: international });
  assert.deepEqual(internationalSearch.items.map(item => item.id).sort(), [target, second].sort());
  assert.doesNotMatch(JSON.stringify(internationalSearch), /12025550123|phone|openid|userId/i);
});

test('MySQL feedback keeps risky titles and reviewable bodies private after the combined WeChat check', async t => {
  const author = await player('审核命中测试玩家');
  const token = secret();
  await store.createSession({ ...session(), hash: hash(token), userId: author.id, kind: 'mini', agentDeviceId: null });
  const riskyTitle = '模拟标题风险命中';
  const reviewTitle = '普通标题匹配词';
  const reviewContent = '模拟正文人工复核';
  const calls: { payload: string; openid: string }[] = [];
  const wechat: WeChat = new TestWeChat();
  wechat.checkText = async (payload, openid) => {
    calls.push({ payload, openid });
    if (payload.includes('[title]' + riskyTitle)) return 'risky';
    if (payload.includes('[content]' + reviewContent)) return 'review';
    return 'pass';
  };
  const app = createApp({ store, tickets: new MemoryTickets(), wechat, appId, designFeedback: feedback,
    adminPassword: 'design-feedback-test-password', publicOrigin: 'https://feedback.test' });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${address.port}/api/v1/games/${GAME_ID}/design-feedback`;
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token };
  const submissions = [
    { title: riskyTitle, content: '普通正文不触发规则', status: 'rejected' },
    { title: reviewTitle, content: reviewContent, status: 'review' },
  ];
  const ids: string[] = [];
  for (const { title, content, status } of submissions) {
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ title, content, submissionId: feedbackId() }) });
    assert.equal(response.status, 200);
    const { item } = await response.json();
    assert.equal(item.status, status);
    ids.push(item.id);
  }
  assert.deepEqual(calls, submissions.map(({ title, content }) => ({
    payload: '[nickname]审核命中测试玩家\n[title]' + title + '\n[content]' + content, openid: author.openid,
  })));

  const feed = await fetch(url);
  assert.equal(feed.status, 200);
  const publicBoard = await feed.json();
  assert.deepEqual(publicBoard.items.filter((item: { id: string }) => ids.includes(item.id)), []);
  for (const { title } of submissions) {
    const search = await fetch(url + '/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: title }) });
    assert.equal(search.status, 200);
    assert.deepEqual(await search.json(), { items: [], mine: [], canPost: false, nextCursor: null });
  }
  const privateFeed = await fetch(url, { headers });
  assert.equal(privateFeed.status, 200);
  const ownStatuses = (await privateFeed.json()).mine.map((item: { title: string; status: string }) => [item.title, item.status]);
  assert.deepEqual(ownStatuses.sort(), submissions.map(({ title, status }) => [title, status]).sort());
});

interface PageFixture {
  id: string;
  userId: string;
  createdAt: string;
  title?: string;
  category?: FeedbackCategory;
  parentId?: string;
  status?: 'approved' | 'review' | 'rejected';
}

async function insertPageFixtures(fixtures: PageFixture[]) {
  await pool.query(`INSERT INTO game_design_feedback
    (id,user_id,submission_id,nickname,title,category,content,parent_id,status,created_at,published_at) VALUES ?`, [
    fixtures.map(({ id, userId, createdAt, title = null, category = null, parentId = null, status = 'approved' }) =>
      [id, userId, id, '分页测试作者', title, category, '分页测试正文', parentId, status, createdAt, status === 'approved' ? createdAt : null]),
  ]);
}

function pageFixtureIds(count: number) {
  const prefix = randomBytes(14).toString('hex');
  return Array.from({ length: count }, (_, index) => prefix + index.toString(16).padStart(4, '0')).reverse();
}

test('MySQL feed and filtered pages use a stable date and ID cursor and exclude hidden or foreign posts', async () => {
  const cursorSecret = randomBytes(32);
  const feedback = new DesignFeedbackStore(store, cursorSecret);
  const legacyCursor = new TimeIdCursor(cursorSecret, 'maya/design-feedback/cursor/v1', () => new Error('Incompatible legacy cursor scope'));
  const pagingApp = 'wx' + randomBytes(8).toString('hex');
  const author = await player('分页作者', pagingApp);
  const extraAuthor = await player('其他分页作者', pagingApp);
  const outsider = await player('分页外应用作者', otherApp);
  const tiedAt = '2025-07-01 10:00:00.123', beforeTie = '2025-07-01 10:00:00.122', afterTie = '2025-07-01 10:00:00.124';
  const expected = pageFixtureIds(45);
  const [unmatched, hidden, foreign, late, reply] = pageFixtureIds(5);
  const query = { kind: 'text', value: '分页%_关键' } as const;
  const phone = '+8613800138023';
  const phoneQuery = { kind: 'phone', value: phone } as const;
  const matchedTitle = query.value + '的标题';
  await store.updatePhone(author.id, phone);
  await store.updatePhone(outsider.id, phone);
  await insertPageFixtures([
    ...expected.map((id, index): PageFixture => ({ id, userId: author.id, createdAt: index < 43 ? tiedAt : beforeTie, title: matchedTitle, category: 'bug' })),
    { id: unmatched, userId: extraAuthor.id, createdAt: afterTie, title: '其他标题', category: 'bug' },
    { id: hidden, userId: author.id, createdAt: afterTie, title: matchedTitle, category: 'bug', status: 'review' },
    { id: foreign, userId: outsider.id, createdAt: afterTie, title: matchedTitle, category: 'bug' },
  ]);
  await insertPageFixtures([{ id: reply, userId: extraAuthor.id, createdAt: afterTie, parentId: expected[0] }]);

  const first = await feedback.list(pagingApp, author.id);
  const firstSearch = await feedback.list(pagingApp, null, query);
  const firstPhone = await feedback.list(pagingApp, author.id, phoneQuery);
  assert.deepEqual(first.items.map(item => item.id), [unmatched, ...expected.slice(0, 39)]);
  assert.deepEqual(firstSearch.items.map(item => item.id), expected.slice(0, 40));
  assert.deepEqual(firstPhone.items.map(item => item.id), expected.slice(0, 40));
  assert.ok(first.nextCursor && firstSearch.nextCursor && firstPhone.nextCursor);
  assert.equal(firstSearch.canPost, false);
  assert.deepEqual(firstSearch.mine, []);
  assert.equal(first.canPost, true);
  assert.equal(first.mine.length, 20);
  assert.ok(first.mine.some(item => item.id === hidden && item.status === 'review'));
  assert.equal(first.items[0].nextReplyCursor, null);
  const columns = { time: 'created_at', id: 'id' };
  assert.doesNotThrow(() => legacyCursor.condition(first.nextCursor, [pagingApp, 'board'], columns));
  assert.doesNotThrow(() => legacyCursor.condition(firstSearch.nextCursor, [pagingApp, 'search', query.kind, query.value], columns));

  // A newly approved post sorting above the anchor should not disturb later pages.
  await insertPageFixtures([{ id: late, userId: extraAuthor.id, createdAt: afterTie, title: matchedTitle, category: 'idea' }]);
  const second = await feedback.list(pagingApp, author.id, undefined, first.nextCursor);
  const secondSearch = await feedback.list(pagingApp, null, query, firstSearch.nextCursor);
  const secondPhone = await feedback.list(pagingApp, author.id, phoneQuery, firstPhone.nextCursor);
  assert.deepEqual(second.items.map(item => item.id), expected.slice(39));
  assert.deepEqual(secondSearch.items.map(item => item.id), expected.slice(40));
  assert.deepEqual(secondPhone.items.map(item => item.id), expected.slice(40));
  assert.equal(second.nextCursor, null);
  assert.equal(secondSearch.nextCursor, null);
  assert.equal(secondPhone.nextCursor, null);
  assert.deepEqual(second.mine, first.mine);
  assert.equal(second.canPost, true);
  assert.doesNotMatch(JSON.stringify(firstPhone), /13800138023|openid|userId/i);
  assert.doesNotMatch(JSON.stringify(secondPhone), /13800138023|openid|userId/i);
  assert.equal(new Set([...first.items, ...second.items].map(item => item.id)).size, expected.length + 1);

  const firstBug = await feedback.list(pagingApp, author.id, undefined, null, 'bug');
  const firstBugSearch = await feedback.list(pagingApp, author.id, query, null, 'bug');
  assert.deepEqual(firstBug.items.map(item => item.id), [unmatched, ...expected.slice(0, 39)]);
  assert.deepEqual(firstBugSearch.items.map(item => item.id), expected.slice(0, 40));
  assert.deepEqual(firstBugSearch.items[0].replies.map(item => item.id), [reply]);
  assert.deepEqual(firstBugSearch.mine, first.mine);
  assert.equal(firstBugSearch.canPost, first.canPost);
  assert.ok(firstBug.nextCursor && firstBugSearch.nextCursor);
  const nextBug = await feedback.list(pagingApp, author.id, undefined, firstBug.nextCursor, 'bug');
  const nextBugSearch = await feedback.list(pagingApp, author.id, query, firstBugSearch.nextCursor, 'bug');
  assert.deepEqual(nextBug.items.map(item => item.id), expected.slice(39));
  assert.deepEqual(nextBugSearch.items.map(item => item.id), expected.slice(40));
  assert.equal(nextBug.nextCursor, null);
  assert.equal(nextBugSearch.nextCursor, null);
  const ideaSearch = await feedback.list(pagingApp, null, query, null, 'idea');
  assert.deepEqual(ideaSearch.items.map(item => item.id), [late]);
  const bugPhoneSearch = await feedback.list(pagingApp, author.id, phoneQuery, null, 'bug');
  assert.deepEqual(bugPhoneSearch.items.map(item => item.id), expected.slice(0, 40));

  for (const action of [
    () => feedback.list(pagingApp, null, { ...query, value: '其他' }, firstSearch.nextCursor),
    () => feedback.list(pagingApp, null, undefined, firstSearch.nextCursor),
    () => feedback.list(otherApp, null, query, firstSearch.nextCursor),
    () => feedback.list(pagingApp, author.id, phoneQuery, firstSearch.nextCursor),
    () => feedback.list(pagingApp, null, query, 'broken-cursor'),
    () => feedback.list(pagingApp, null, undefined, first.nextCursor, 'bug'),
    () => feedback.list(pagingApp, null, undefined, firstBug.nextCursor),
    () => feedback.list(pagingApp, null, undefined, firstBug.nextCursor, 'idea'),
    () => feedback.list(pagingApp, null, query, firstSearch.nextCursor, 'bug'),
    () => feedback.list(pagingApp, null, query, firstBugSearch.nextCursor),
    () => feedback.list(pagingApp, null, query, firstBugSearch.nextCursor, 'idea'),
  ]) await assert.rejects(action, { code: 'INVALID_DESIGN_FEEDBACK_CURSOR' });
});

test('MySQL replies page through approved entries and protect thread and AppID visibility on every page', async () => {
  const pagingApp = 'wx' + randomBytes(8).toString('hex');
  const author = await player('回复分页作者', pagingApp);
  const viewer = await player('回复分页访客', pagingApp, 'none');
  const outsider = await player('外应用回复者', otherApp);
  const datedAt = '2025-07-02 10:00:00.793', newest = '2025-07-02 10:00:00.794';
  const [parentId, otherParentId, privateParentId] = pageFixtureIds(3);
  const [hidden, foreign, otherThread] = pageFixtureIds(3);
  const expected = pageFixtureIds(22);
  await insertPageFixtures([
    { id: parentId, userId: author.id, createdAt: datedAt, title: '回复分页主帖' },
    { id: otherParentId, userId: author.id, createdAt: datedAt, title: '另一个主帖' },
    { id: privateParentId, userId: author.id, createdAt: newest, title: '待审核主帖', status: 'review' },
  ]);
  await insertPageFixtures([
    ...expected.map(id => ({ id, userId: author.id, createdAt: datedAt, parentId })),
    { id: hidden, userId: author.id, createdAt: newest, parentId, status: 'review' },
    { id: foreign, userId: outsider.id, createdAt: newest, parentId },
    { id: otherThread, userId: author.id, createdAt: newest, parentId: otherParentId },
  ]);
  await feedback.react(pagingApp, viewer.id, expected[12], 'like');
  const avatarHash = hash(pagingApp + ' avatar');
  const avatarKey = 'avatars/' + author.id + '/' + avatarHash + '.webp';
  await store.saveAvatar(author.id, avatarHash, avatarKey);
  const avatarUrl = AVATAR_ORIGIN + '/' + avatarKey;

  const board = await feedback.list(pagingApp, viewer.id);
  const head = board.items.find(item => item.id === parentId);
  assert.ok(head?.nextReplyCursor);
  assert.equal(head.replyCount, 22);
  assert.equal(head.avatarUrl, avatarUrl);
  assert.ok(head.replies.every(reply => reply.avatarUrl === avatarUrl && reply.canDelete === false));
  const authorBoard = await feedback.list(pagingApp, author.id);
  assert.ok(authorBoard.items.find(item => item.id === parentId)?.replies.every(reply => reply.canDelete === true));
  assert.equal(authorBoard.mine.some(item => item.id === expected[21]), false);
  assert.deepEqual(head.replies.map(reply => reply.id), expected.slice(0, 10));
  assert.equal(board.items.find(item => item.id === otherParentId)?.nextReplyCursor, null);
  const initial = await feedback.replies(pagingApp, viewer.id, parentId);
  assert.deepEqual(initial.items, head.replies);
  assert.ok(initial.nextCursor);
  const second = await feedback.replies(pagingApp, viewer.id, parentId, head.nextReplyCursor);
  assert.ok(second.nextCursor);
  assert.ok(second.items.every(reply => reply.avatarUrl === avatarUrl));
  assert.deepEqual(second.items.map(reply => reply.id), expected.slice(10, 20));
  const reactedReply = second.items.find(reply => reply.id === expected[12]);
  assert.equal(reactedReply?.myReaction, 'like');
  assert.equal(reactedReply?.likes, 1);
  assert.ok(second.items.every(reply => !Object.hasOwn(reply, 'title') && !Object.hasOwn(reply, 'parentId')));
  const third = await feedback.replies(pagingApp, viewer.id, parentId, second.nextCursor);
  assert.deepEqual(third.items.map(reply => reply.id), expected.slice(20));
  assert.equal(third.nextCursor, null);
  assert.ok(third.items.every(reply => reply.canDelete === false));
  const authorThird = await feedback.replies(pagingApp, author.id, parentId, second.nextCursor);
  assert.deepEqual(authorThird.items.map(reply => [reply.id, reply.canDelete]), expected.slice(20).map(id => [id, true]));
  assert.equal(new Set([...head.replies, ...second.items, ...third.items].map(reply => reply.id)).size, expected.length);

  const anonymous = await feedback.replies(pagingApp, null, parentId);
  assert.ok(anonymous.nextCursor);
  const anonymousNext = await feedback.replies(pagingApp, null, parentId, anonymous.nextCursor);
  assert.deepEqual(anonymousNext.items, second.items.map(reply => ({ ...reply, myReaction: null })));
  await assert.rejects(feedback.replies(pagingApp, null, otherParentId, head.nextReplyCursor), { code: 'INVALID_DESIGN_FEEDBACK_CURSOR' });
  for (const id of [privateParentId, expected[0], feedbackId()]) {
    await assert.rejects(feedback.replies(pagingApp, null, id), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  }
  await assert.rejects(feedback.replies(otherApp, outsider.id, parentId), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  await assert.rejects(feedback.replies(pagingApp, outsider.id, parentId), { code: 'LOGIN_REQUIRED' });

  await pool.execute("UPDATE game_design_feedback SET status='rejected' WHERE id=?", [parentId]);
  await assert.rejects(feedback.replies(pagingApp, viewer.id, parentId, head.nextReplyCursor), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
});

test('MySQL feedback authors can remove their own thread after unbinding, and all its public and private views disappear', async () => {
  const author = await player('删除主帖作者');
  const responder = await player('删除主帖回复者');
  const outsider = await player('其他应用删除测试', otherApp);
  const title = '删除帖唯一搜索词';
  const head = await feedback.start(appId, author.id, '这条主帖稍后会删除', feedbackId(), null, title);
  assert.ok(head.attempt);
  await feedback.finish(head.attempt, 'approved');
  const replyKey = feedbackId();
  const reply = await feedback.start(appId, responder.id, '已经审核公开的回复', replyKey, head.item.id);
  const pending = await feedback.start(appId, responder.id, '正在等待审核的回复', feedbackId(), head.item.id);
  assert.ok(reply.attempt && pending.attempt);
  await feedback.finish(reply.attempt, 'approved');
  const separate = await feedback.start(appId, author.id, '要保留的其他主帖', feedbackId(), null, '保留主帖');
  assert.ok(separate.attempt);
  await feedback.finish(separate.attempt, 'approved');

  const postId = head.item.id, replyId = reply.item.id, pendingId = pending.item.id;
  assert.deepEqual((await feedback.replies(appId, null, postId)).items.map(item => item.id), [replyId]);
  assert.ok((await feedback.queue(appId, 100)).some(item => item.id === pendingId));
  for (const [app, user, id, code] of [
    [appId, responder.id, postId, 'DESIGN_FEEDBACK_NOT_FOUND'],
    [otherApp, outsider.id, postId, 'DESIGN_FEEDBACK_NOT_FOUND'],
    [appId, outsider.id, postId, 'LOGIN_REQUIRED'],
    [appId, author.id, replyId, 'DESIGN_FEEDBACK_NOT_FOUND'],
    [appId, author.id, feedbackId(), 'DESIGN_FEEDBACK_NOT_FOUND'],
  ]) {
    await assert.rejects(feedback.remove(app, user, id), { code });
  }
  assert.ok((await feedback.list(appId, null)).items.some(item => item.id === postId));

  await store.unbindDevice(author.id, author.mini);
  assert.equal((await feedback.list(appId, author.id)).canPost, false);
  assert.deepEqual(await Promise.all([feedback.remove(appId, author.id, postId), feedback.remove(appId, author.id, postId)]),
    [{ ok: true }, { ok: true }]);

  const ownerBoard = await feedback.list(appId, author.id);
  assert.equal(ownerBoard.items.some(item => item.id === postId), false);
  assert.deepEqual(ownerBoard.mine.map(item => item.id), [separate.item.id]);
  assert.deepEqual((await feedback.list(appId, responder.id)).mine, []);
  assert.deepEqual((await feedback.list(appId, null, { kind: 'text', value: title })).items, []);
  assert.equal((await feedback.queue(appId, 100)).some(item => item.id === pendingId), false);

  await assert.rejects(feedback.replies(appId, null, postId), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  for (const id of [postId, replyId]) {
    await assert.rejects(feedback.react(appId, responder.id, id, 'like'), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  }
  await assert.rejects(feedback.start(appId, responder.id, '不能在删除后回复', feedbackId(), postId),
    { code: 'DESIGN_FEEDBACK_PARENT_NOT_FOUND' });
  await assert.rejects(feedback.start(appId, responder.id, reply.item.content, replyKey, postId),
    { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  await assert.rejects(feedback.finish(pending.attempt, 'approved'), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  await assert.rejects(feedback.retry(appId, pendingId, adminSession), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  await assert.rejects(feedback.decide(appId, pendingId, 'approve', adminSession), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });

  const deletedRows = await store.rows(
    'SELECT deleted_at,attempt_id,lease_expires_at FROM game_design_feedback WHERE id IN (?,?,?)',
    [postId, replyId, pendingId],
  );
  assert.equal(deletedRows.length, 3);
  assert.ok(deletedRows.every(row => row.deleted_at && row.attempt_id === null && row.lease_expires_at === null));
});

test('MySQL feedback deletion prevents stale moderation and reuse of the original submission ID', async () => {
  const author = await player('删除待审核主帖作者');
  const key = feedbackId(), title = '删除待审核主帖', content = '这条主帖会在审核期间删除';
  const { item, attempt } = await feedback.start(appId, author.id, content, key, null, title);
  assert.ok(attempt);
  assert.ok((await feedback.queue(appId, 100)).some(row => row.id === item.id));
  assert.deepEqual(await feedback.remove(appId, author.id, item.id), { ok: true });

  await assert.rejects(feedback.finish(attempt, 'approved'), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  await assert.rejects(feedback.start(appId, author.id, content, key, null, title), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  assert.equal((await feedback.queue(appId, 100)).some(row => row.id === item.id), false);
  const { items, mine } = await feedback.list(appId, author.id);
  assert.equal(items.some(row => row.id === item.id), false);
  assert.deepEqual(mine, []);
});

test('HTTP reply deletion preserves the parent and siblings and hides the target in all MySQL views', async t => {
  const replyApp = 'wx' + randomBytes(8).toString('hex');
  const author = await player('保留主帖', replyApp);
  const responder = await player('删除回复', replyApp);
  const outsider = await player('其他应用回复删除', otherApp);
  const title = '回复删除搜索词';
  const head = await feedback.start(replyApp, author.id, '主帖保留且可搜索', feedbackId(), null, title);
  assert.ok(head.attempt);
  await feedback.finish(head.attempt, 'approved');
  const parentId = head.item.id;
  const own = await feedback.start(replyApp, responder.id, '已公开的目标回复', feedbackId(), parentId);
  const sibling = await feedback.start(replyApp, author.id, '应该保留的其他回复', feedbackId(), parentId);
  const pendingKey = feedbackId();
  const pending = await feedback.start(replyApp, responder.id, '正在审核的目标回复', pendingKey, parentId);
  const review = await feedback.start(replyApp, responder.id, '进入人工队列的回复', feedbackId(), parentId);
  assert.ok(own.attempt && sibling.attempt && pending.attempt && review.attempt);
  await feedback.finish(own.attempt, 'approved');
  await feedback.finish(sibling.attempt, 'approved');
  await feedback.finish(review.attempt, 'review');

  async function miniToken(userId: string) {
    const raw = secret();
    await store.createSession({ hash: hash(raw), userId, kind: 'mini', agentDeviceId: null, expiresAt: session().expiresAt });
    return raw;
  }

  const [ownerToken, parentToken, outsiderToken] = await Promise.all([
    miniToken(responder.id), miniToken(author.id), miniToken(outsider.id),
  ]);
  const app = createApp({ store, tickets: new MemoryTickets(), wechat: new TestWeChat(), appId: replyApp, designFeedback: feedback,
    adminPassword: 'design-feedback-test-password', publicOrigin: 'https://feedback.test' });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = 'http://127.0.0.1:' + address.port + '/api/v1/games/' + GAME_ID + '/design-feedback';
  const remove = async (id: string, token?: string) => {
    const response = await fetch(base + '/' + id, { method: 'DELETE', headers: token ? { Authorization: 'Bearer ' + token } : {} });
    return { status: response.status, body: await response.json() };
  };

  const blocked = [[undefined, 401, 'LOGIN_REQUIRED'], [parentToken, 404, 'DESIGN_FEEDBACK_NOT_FOUND'],
    [outsiderToken, 401, 'LOGIN_REQUIRED']] as const;
  for (const [token, status, code] of blocked) {
    const result = await remove(own.item.id, token);
    assert.equal(result.status, status);
    assert.equal(result.body.error.code, code);
  }

  const success = { status: 200, body: { ok: true } };
  assert.deepEqual(await remove(pending.item.id, ownerToken), success);
  assert.deepEqual(await remove(review.item.id, ownerToken), success);
  assert.ok((await feedback.queue(replyApp, 100)).every(item => item.id !== pending.item.id && item.id !== review.item.id));
  await assert.rejects(feedback.finish(pending.attempt, 'approved'), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  await assert.rejects(feedback.decide(replyApp, review.item.id, 'approve', adminSession), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  await assert.rejects(feedback.start(replyApp, responder.id, pending.item.content, pendingKey, parentId), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });

  await store.unbindDevice(responder.id, responder.mini);
  const ownerBoard = await feedback.list(replyApp, responder.id);
  assert.equal(ownerBoard.canPost, false);
  assert.equal(ownerBoard.items.find(item => item.id === parentId)?.replyCount, 2);
  assert.deepEqual(ownerBoard.mine.map(item => [item.id, 'canDelete' in item && item.canDelete]), [[own.item.id, true]]);
  const ownReplies = await fetch(base + '/' + parentId + '/replies', { headers: { Authorization: 'Bearer ' + ownerToken } });
  assert.equal(ownReplies.status, 200);
  const { items } = await ownReplies.json();
  assert.equal(items.find(item => item.id === own.item.id)?.canDelete, true);
  assert.equal(items.find(item => item.id === sibling.item.id)?.canDelete, false);
  assert.deepEqual(await Promise.all([remove(own.item.id, ownerToken), remove(own.item.id, ownerToken)]), [success, success]);

  const search = await feedback.list(replyApp, null, { kind: 'text', value: title });
  assert.deepEqual(search.items.map(item => [item.id, item.replyCount]), [[parentId, 1]]);
  assert.deepEqual(search.items[0].replies.map(item => item.id), [sibling.item.id]);
  assert.deepEqual((await feedback.replies(replyApp, null, parentId)).items.map(item => item.id), [sibling.item.id]);
  assert.deepEqual((await feedback.list(replyApp, responder.id)).mine, []);
  await assert.rejects(feedback.react(replyApp, author.id, own.item.id, 'like'), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
});

test('forum cosmetics unlock on the first qualifying sync, survive removal and never add growth or rank', async () => {
  const author = await player('开帖者'), neighbor = await player('邻居'), foreign = await player('跨应用', otherApp);
  const post = async (id: string, parentId: string | null = null, app = appId) => {
    const { attempt } = await feedback.start(app, id, '给码鸭的游戏建议', feedbackId(), parentId);
    assert.ok(attempt);
    return attempt;
  };
  const head = await post(author.id);
  await feedback.finish(head, 'review');
  assert.deepEqual((await store.progress(author.id)).newlyUnlocked, []);
  await feedback.decide(appId, head.item.id, 'approve', adminSession);
  const opens = await Promise.all([store.progress(author.id), store.progress(author.id)]);
  assert.deepEqual(opens.flatMap(result => result.newlyUnlocked), ['author']);
  assert.equal(opens[0].workshop.points, 0);
  assert.equal(opens[0].titleId, null);
  const selfReply = await post(author.id, head.item.id);
  await feedback.finish(selfReply, 'approved');
  await assert.rejects(store.progress(author.id, { titleId: 'neighbor' }), { code: 'TITLE_LOCKED' });

  for (const state of ['review', 'error', 'rejected'] as const)
    await feedback.finish(await post(neighbor.id, head.item.id), state);
  const reply = await post(neighbor.id, head.item.id);
  assert.deepEqual((await store.progress(neighbor.id)).newlyUnlocked, []);
  await feedback.finish(reply, 'approved');
  const foreignHead = await post(foreign.id, null, otherApp);
  await feedback.finish(foreignHead, 'approved');
  const noUnlock = async () => {
    const result = await store.progress(neighbor.id);
    assert.deepEqual(result.newlyUnlocked, []);
    assert.equal(result.achievements.find(a => a.id === 'neighbor')?.value, 0);
  };
  await pool.execute('UPDATE game_design_feedback SET parent_id=? WHERE id=?', [selfReply.item.id, reply.item.id]);
  await noUnlock();
  await pool.execute('UPDATE game_design_feedback SET parent_id=? WHERE id=?', [foreignHead.item.id, reply.item.id]);
  await noUnlock();
  await pool.execute('UPDATE game_design_feedback SET parent_id=?,deleted_at=UTC_TIMESTAMP(3) WHERE id=?', [head.item.id, reply.item.id]);
  await noUnlock();
  await pool.execute('UPDATE game_design_feedback SET deleted_at=NULL WHERE id=?', [reply.item.id]);
  await pool.execute('UPDATE game_design_feedback SET deleted_at=UTC_TIMESTAMP(3) WHERE id=?', [head.item.id]);
  await noUnlock();
  assert.ok(!(await feedback.list(appId, null)).items.some(item => item.id === head.item.id));
  await assert.rejects(feedback.react(appId, neighbor.id, reply.item.id, 'like'), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  await pool.execute("UPDATE game_design_feedback SET deleted_at=NULL,status='rejected' WHERE id=?", [head.item.id]);
  await noUnlock();
  await pool.execute("UPDATE game_design_feedback SET status='approved',published_at=NULL WHERE id=?", [head.item.id]);
  await noUnlock();
  assert.ok(!(await feedback.list(appId, null)).items.some(item => item.id === head.item.id));
  await assert.rejects(feedback.replies(appId, null, head.item.id), { code: 'DESIGN_FEEDBACK_NOT_FOUND' });
  await pool.execute('UPDATE game_design_feedback SET published_at=UTC_TIMESTAMP(3) WHERE id=?', [head.item.id]);
  const unlocked = await store.progress(neighbor.id);
  assert.deepEqual(unlocked.newlyUnlocked, ['neighbor']);
  const stamp = unlocked.achievements.find(a => a.id === 'neighbor')?.unlockedAt;
  assert.ok(stamp);
  assert.equal(unlocked.workshop.points, 0);
  assert.equal((await store.leaderboard(neighbor.id, 1)).me, null);
  await pool.execute('UPDATE game_design_feedback SET deleted_at=UTC_TIMESTAMP(3) WHERE id=?', [head.item.id]);
  const worn = await store.progress(neighbor.id, { titleId: 'neighbor' });
  assert.equal(worn.titleId, 'neighbor');
  assert.equal(worn.achievements.find(a => a.id === 'neighbor')?.value, 0);
  assert.equal(worn.achievements.find(a => a.id === 'neighbor')?.unlockedAt, stamp);
  assert.deepEqual(worn.newlyUnlocked, []);
  assert.equal((await store.progress(author.id, { titleId: 'author' })).titleId, 'author');
  await migrate(store);
});
