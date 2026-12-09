import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';
import test from 'node:test';

// Small DOM double for deterministic request-race testing; no production API mocks.
class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.attributes = {}; this.dataset = {}; this.events = {}; this._text = ''; }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this._text = ''; this.children = children; }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(name, callback) { this.events[name] = callback; }
  all() { return [this, ...this.children.flatMap(child => child.all())]; }
}

async function fixture() {
  const body = new Element('body'), app = new Element('div'), notice = new Element('div'); app.id = 'app'; notice.id = 'notice'; body.append(app, notice);
  const document = {
    body,
    createElement: tag => new Element(tag),
    querySelector: selector => body.all().find(element => element.id === selector.slice(1)),
    querySelectorAll: selector => body.all().filter(element => selector === '[data-page]' ? element.dataset.page : element.tag === selector),
  };
  const requests = [];
  const fetch = (url, options) => new Promise(resolve => requests.push({ url, options,
    respond(data, status = 200) { resolve({ ok: status >= 200 && status < 300, status, json: async () => data }); },
  }));
  const context = vm.createContext({ document, Intl, Date, URL, location: { origin: 'https://g.4mr.cn' }, setTimeout, clearTimeout, fetch });
  vm.runInContext(await readFile(new URL('../public/admin.js', import.meta.url), 'utf8'), context);
  assert.equal(requests[0].url, '/api/v1/admin/session'); requests[0].respond({ ok: true }); await setImmediate();
  requests[1].respond({ users: 0, verifiedUsers: 0, boundDevices: 0, submittedRuns: 0 }); await setImmediate();
  return { body, app, requests, context, click(label) {
    const option = body.all().find(element => element.tag === 'button' && element.textContent === label);
    assert.ok(option, 'button exists: ' + label); option.events.click();
  } };
}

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

test('campaign uses its authenticated all-time board, renders checkpoints, and restores the previous period', async () => {
  const { body, app, requests, click } = await fixture();
  click('排行榜');
  requests[2].respond({ metric: 'score', period: 'all', items: [] }); await setImmediate();
  click('本周榜');
  const weekRequest = requests[3];
  click('战役榜');
  const campaignRequest = requests[4];
  assert.equal(campaignRequest.url, '/api/v1/admin/leaderboard?metric=campaign&period=all');
  assert.equal(campaignRequest.options.credentials, 'same-origin');
  assert.equal(campaignRequest.options.method, 'GET');
  assert.equal(body.all().some(element => element.className === 'period-tabs'), false);
  assert.equal(body.all().find(element => element.textContent === '战役榜' && element.tag === 'button').attributes['aria-pressed'], 'true');
  assert.equal(body.all().find(element => element.attributes['aria-busy'] === 'true').textContent, '正在加载…');
  const rows = [
    { rank: 1, userId: '2', nickname: '<战役玩家>', loop: 3, chapter: 8, offset: 24 },
    { rank: 2, userId: '3', nickname: '下一周目起点', loop: 2, chapter: 0, offset: 0 },
  ];
  campaignRequest.respond({ metric: 'campaign', period: 'all', items: rows }); await setImmediate();
  assert.deepEqual(body.all().filter(element => element.tag === 'th').map(element => element.textContent), ['名次', '玩家 ID', '昵称', '周目', '大关', '章内小关']);
  assert.deepEqual(body.all().find(element => element.tag === 'tbody').children.map(row => row.children.map(cell => cell.textContent)), [
    ['1', '2', '<战役玩家>', '3', '9', '24'], ['2', '3', '下一周目起点', '2', '1', '0'],
  ]);
  weekRequest.respond({ metric: 'score', period: 'week', items: [{ rank: 1, userId: '4', nickname: '旧周榜', score: 75 }] }); await setImmediate();
  assert.doesNotMatch(app.textContent, /旧周榜/);
  click('刷新');
  assert.equal(requests[5].url, campaignRequest.url);
  click('点赞榜');
  assert.match(requests[6].url, /metric=likes&period=week&limit=100$/);
  requests[6].respond({ metric: 'likes', period: 'week', items: [{ rank: 1, userId: '8', nickname: '本周获赞', count: 6 }] }); await setImmediate();
  requests[5].respond({ error: { message: '过期请求的服务错误' } }, 503); await setImmediate();
  assert.match(app.textContent, /本周获赞/);
  assert.doesNotMatch(app.textContent, /过期请求的服务错误/);
  assert.equal(body.all().find(element => element.textContent === '本周榜' && element.tag === 'button').attributes['aria-pressed'], 'true');
});

test('campaign shows request and protocol errors, then supports refresh and the empty state', async () => {
  const { body, app, requests, click } = await fixture();
  click('排行榜');
  requests[2].respond({ metric: 'score', period: 'all', items: [] }); await setImmediate();
  click('战役榜');
  requests[3].respond({ error: { message: '稍后查看战役排名' } }, 503); await setImmediate();
  assert.equal(body.all().find(element => element.attributes.role === 'alert').textContent, '稍后查看战役排名');
  assert.equal(body.all().find(element => element.textContent === '刷新' && element.tag === 'button').disabled, false);
  click('刷新');
  requests[4].respond({ metric: 'campaign', period: 'week', items: [] }); await setImmediate();
  assert.match(app.textContent, /排行榜类型或周期不匹配/);
  click('刷新');
  requests[5].respond({ metric: 'campaign', period: 'all', items: [{ rank: 1, userId: '2', nickname: '异常进度', loop: 1, chapter: 0 }] }); await setImmediate();
  assert.match(app.textContent, /战役进度格式异常/);
  assert.doesNotMatch(app.textContent, /异常进度/);
  click('刷新');
  requests[6].respond({ metric: 'campaign', period: 'all', items: [] }); await setImmediate();
  assert.match(app.textContent, /还没有玩家公开战役进度/);
  assert.equal(body.all().some(element => element.attributes.role === 'alert'), false);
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
  const row = body.all().find(element => element.tag === 'tbody').children[0]; assert.equal(row.children.length, 7);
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
