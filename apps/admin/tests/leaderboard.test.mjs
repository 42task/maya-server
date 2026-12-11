import assert from 'node:assert/strict';
import { fixture } from './admin-fixture.mjs';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';
import test from 'node:test';

test('switching all/week keeps the latest period when responses resolve out of order', async () => {
  const { body, app, requests, context } = await fixture();
  vm.runInContext("loadPage('leaderboard')", context);
  const allRequest = requests[2]; assert.match(allRequest.url, /period=all&limit=100$/);
  const weeklyButton = body.all().find(element => element.tag === 'button' && element.textContent === '本周榜');
  weeklyButton.events.click();
  const weekRequest = requests[3]; assert.match(weekRequest.url, /period=week&limit=100$/);
  weekRequest.respond({ period: 'week', items: [{ rank: 1, userId: '2', nickname: '本周玩家', score: 200 }], me: null }); await setImmediate();
  assert.match(app.textContent, /本周玩家/); assert.match(app.textContent, /北京时间周一/);
  allRequest.respond({ period: 'all', items: [{ rank: 1, userId: '1', nickname: '旧总榜响应', score: 9999 }], me: null }); await setImmediate();
  assert.match(app.textContent, /本周玩家/); assert.doesNotMatch(app.textContent, /旧总榜响应/);
  assert.equal(body.all().find(element => element.tag === 'button' && element.textContent === '本周榜').attributes['aria-pressed'], 'true');
  body.all().find(element => element.tag === 'button' && element.textContent === '刷新').events.click();
  assert.match(requests[4].url, /period=week&limit=100$/);
  requests[4].respond({ items: [], me: null }); await setImmediate();
  body.all().find(element => element.tag === 'button' && element.textContent === '总榜').events.click();
  assert.match(requests[5].url, /period=all&limit=100$/);
  requests[5].respond({ items: [{ rank: 1, userId: '1', nickname: '总榜玩家', score: 9999 }], me: null }); await setImmediate();
  assert.match(app.textContent, /总榜玩家/); assert.doesNotMatch(app.textContent, /本周玩家/);
  body.all().find(element => element.tag === 'button' && element.textContent === '玩家').events.click();
  assert.equal(requests[6].url, '/api/v1/admin/users?limit=100');
  requests[6].respond({ items: [{ id: '1', nickname: '邀请者', phoneVerified: true, phoneMasked: '138****1234', invitedCount: 7, createdAt: '2026-12-08T03:00:00Z' }] }); await setImmediate();
  assert.match(app.textContent, /邀请人数/);
  const cells = body.all().find(element => element.tag === 'tbody').children[0].children;
  assert.equal(cells[4].textContent, '7'); assert.equal(cells[2].textContent, '138****1234');
});

test('separate likes and invites boards keep their count fields and latest selection across request races', async () => {
  const { body, app, requests, context, click } = await fixture();
  vm.runInContext("loadPage('leaderboard')", context);
  const scoreRequest = requests[2]; assert.match(scoreRequest.url, /metric=score&period=all&limit=100$/);
  click('点赞榜');
  const likesAllRequest = requests[3]; assert.match(likesAllRequest.url, /metric=likes&period=all&limit=100$/);
  click('本周榜');
  const likesWeekRequest = requests[4]; assert.match(likesWeekRequest.url, /metric=likes&period=week&limit=100$/);
  click('邀请榜');
  const invitesRequest = requests[5]; assert.match(invitesRequest.url, /metric=invites&period=week&limit=100$/);
  invitesRequest.respond({ metric: 'invites', period: 'week', items: [{ rank: 1, userId: '4', nickname: '邀请玩家', count: 7 }], me: null }); await setImmediate();
  assert.match(app.textContent, /邀请玩家/); assert.match(app.textContent, /有效邀请人数/); assert.match(app.textContent, /本周首次完成手机号验证和眼镜绑定/);
  assert.match(app.textContent, /管理员和 root 不参与排名/);
  const inviteCells = body.all().find(element => element.tag === 'tbody').children[0].children;
  assert.equal(inviteCells[3].textContent, '7');
  assert.equal(body.all().find(element => element.tag === 'button' && element.textContent === '邀请榜').attributes['aria-pressed'], 'true');
  assert.equal(body.all().find(element => element.tag === 'button' && element.textContent === '本周榜').attributes['aria-pressed'], 'true');
  for (const [request, metric, period, nickname] of [[scoreRequest, 'score', 'all', '旧成绩玩家'], [likesAllRequest, 'likes', 'all', '旧累计点赞玩家'], [likesWeekRequest, 'likes', 'week', '旧本周点赞玩家']]) {
    request.respond({ metric, period, items: [{ rank: 1, userId: '2', nickname, count: 99, score: 2880 }], me: null }); await setImmediate();
    assert.match(app.textContent, /邀请玩家/); assert.doesNotMatch(app.textContent, /旧.*玩家/);
  }
  click('刷新'); assert.match(requests[6].url, /metric=invites&period=week&limit=100$/);
  requests[6].respond({ metric: 'invites', period: 'week', items: [], me: null }); await setImmediate();
  assert.match(app.textContent, /还没有有效邀请/);
  click('点赞榜'); assert.match(requests[7].url, /metric=likes&period=week&limit=100$/);
  requests[7].respond({ metric: 'likes', period: 'week', items: [{ rank: 1, userId: '3', nickname: '点赞玩家', count: 12 }], me: null }); await setImmediate();
  assert.match(app.textContent, /点赞人数/); assert.match(app.textContent, /同一好友对同一玩家只计一次，不能给自己点赞/);
  assert.equal(body.all().find(element => element.tag === 'tbody').children[0].children[3].textContent, '12');
  click('总榜'); assert.match(requests[8].url, /metric=likes&period=all&limit=100$/);
  requests[8].respond({ metric: 'likes', period: 'all', items: [], me: null }); await setImmediate();
  assert.match(app.textContent, /还没有好友点赞/); assert.match(app.textContent, /累计好友点赞人数/);
});

test('a mismatched leaderboard response cannot display counts under the wrong type or period', async () => {
  const { app, requests, context, click } = await fixture();
  vm.runInContext("loadPage('leaderboard')", context);
  requests[2].respond({ metric: 'score', period: 'all', items: [], me: null }); await setImmediate();
  click('点赞榜');
  requests[3].respond({ metric: 'invites', period: 'all', items: [{ rank: 1, userId: '3', nickname: '错误数据', count: 12 }], me: null }); await setImmediate();
  assert.match(app.textContent, /排行榜类型或周期不匹配/); assert.doesNotMatch(app.textContent, /错误数据/);
  click('刷新');
  requests[4].respond({ metric: 'likes', period: 'week', items: [{ rank: 1, userId: '3', nickname: '错误周期', count: 12 }], me: null }); await setImmediate();
  assert.match(app.textContent, /排行榜类型或周期不匹配/); assert.doesNotMatch(app.textContent, /错误周期/);
});

test('player avatars use only current same-origin image URLs and keep names visible on image failure', async () => {
  const { body, app, requests, context } = await fixture();
  vm.runInContext("loadPage('users')", context);
  const url = 'https://maya-avatars-1251022382.cos.ap-nanjing.myqcloud.com/avatars/1/' + 'a'.repeat(64) + '.webp';
  requests[2].respond({ items: [{ id: '1', nickname: '头像玩家', avatarUrl: url, invitedCount: 0 }] }); await setImmediate();
  const image = body.all().find(element => element.tag === 'img');
  assert.ok(image); assert.equal(image.src, url); assert.equal(image.alt, '');
  assert.equal(image.width, 32); assert.equal(image.referrerPolicy, 'no-referrer');
  image.events.error(); assert.equal(image.hidden, true); assert.match(app.textContent, /头像玩家/);
  const row = body.all().find(element => element.tag === 'tbody').children[0]; assert.equal(row.children.length, 8);
});

test('player minigame records preserve zero, missing scores, multiple collections and old-server compatibility', async () => {
  const { body, requests, context } = await fixture();
  vm.runInContext("loadPage('users')", context);
  const record = overrides => ({ id: 'endless-descent', title: '是码鸭就下100层', unlocked: true,
    bestScore: null, scoreUnit: '层', unlockedAt: '2026-12-10T03:00:00Z', ...overrides });
  requests[2].respond({ items: [
    { id: 'old', nickname: '旧响应' },
    { id: 'locked', nickname: '未收集', minigameRecords: [] },
    { id: 'zero', nickname: '零层有效', minigameRecords: [record({ bestScore: 0 })] },
    { id: 'fresh', nickname: '刚收集', minigameRecords: [record({})] },
    { id: 'many', nickname: '多游戏', minigameRecords: [record({ bestScore: 1234, scoreUnit: undefined }),
      record({ id: 'endless-flight', title: '码鸭穿星海', bestScore: 42, scoreUnit: '秒' })] },
    { id: 'future', nickname: '旧单位兼容', minigameRecords: [record({ id: 'future-game', bestScore: 7, scoreUnit: undefined })] },
    { id: 'hidden', nickname: '隐藏未解锁', minigameRecords: [record({ title: '不应显示的锁定项目', unlocked: false })] },
  ] });
  await setImmediate();
  const headings = body.all().find(element => element.tag === 'thead').children[0].children;
  assert.equal(headings[5].textContent, '小游戏纪录');
  const rows = body.all().find(element => element.tag === 'tbody').children;
  const cells = rows.map(row => row.children[5]);
  assert.equal(cells[0].textContent, '—');
  assert.equal(cells[1].textContent, '未解锁小游戏');
  assert.equal(cells[2].textContent, '是码鸭就下100层最高 0 层');
  assert.equal(cells[3].textContent, '是码鸭就下100层暂无纪录');
  assert.equal(cells[4].children[0].children.length, 2);
  assert.equal(cells[4].textContent, '是码鸭就下100层最高 1,234 层码鸭穿星海最高 42 秒');
  assert.match(cells[5].textContent, /最高 7 分$/);
  assert.equal(cells[6].textContent, '未解锁小游戏');
});

test('minigame titles and score units remain literal text instead of creating executable markup', async () => {
  const { body, app, requests, context } = await fixture();
  vm.runInContext("loadPage('users')", context);
  const title = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
  const scoreUnit = '<svg onload="alert(3)">';
  requests[2].respond({ items: [{ id: '1', nickname: '安全展示', minigameRecords: [
    { id: 'future-game', title, unlocked: true, bestScore: 0, scoreUnit, unlockedAt: null },
  ] }] });
  await setImmediate();
  const nodes = body.all();
  assert.equal(nodes.find(element => element.className === 'minigame-record-title').textContent, title);
  assert.equal(nodes.find(element => element.className === 'minigame-record-best').textContent, '最高 0 ' + scoreUnit);
  assert.equal(nodes.filter(element => ['img', 'script', 'svg'].includes(element.tag)).length, 0);
  assert.match(app.textContent, /安全展示/);
});

test('leaderboard avatars reject external, credentialed and query-bearing URLs without hiding player names', async () => {
  const { body, app, requests, context } = await fixture();
  vm.runInContext("loadPage('leaderboard')", context);
  const path = '/api/v1/avatars/' + 'b'.repeat(64) + '.webp';
  const invalid = [null, 'https://example.com' + path, 'https://g.4mr.cn.evil.test' + path,
    'https://token@g.4mr.cn' + path, 'https://g.4mr.cn' + path + '?token=secret',
    'data:image/svg+xml,<svg/>', 'javascript:alert(1)', 'https://g.4mr.cn/api/v1/avatars/not-a-hash.webp',
    'https://maya-avatars-1251022382.cos.ap-nanjing.myqcloud.com/avatar-uploads/1/' + 'a'.repeat(32),
    'https://maya-avatars-1251022382.cos.ap-nanjing.myqcloud.com/avatars/99/' + 'a'.repeat(64) + '.webp',
    'https://maya-avatars-1251022382.cos.ap-nanjing.myqcloud.com/avatars/1/' + 'a'.repeat(64) + '.webp?signature=secret'];
  requests[2].respond({ metric: 'score', period: 'all', items: invalid.map((avatarUrl, index) => ({ rank: index + 1, userId: String(index), nickname: '玩家' + index, avatarUrl, score: 100 })) }); await setImmediate();
  assert.equal(body.all().filter(element => element.tag === 'img').length, 0);
  for (let index = 0; index < invalid.length; index++) assert.match(app.textContent, new RegExp('玩家' + index));
});
