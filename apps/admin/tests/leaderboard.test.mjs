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
  const context = vm.createContext({ document, Intl, Date, URL, location: { origin: 'https://g.4mr.cn' }, setTimeout, clearTimeout, fetch: url => new Promise(resolve => requests.push({ url, respond(data) { resolve({ ok: true, status: 200, json: async () => data }); } })) });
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

test('only sprint and invitation boards are selectable and keep their period and fields during request races', async () => {
  const { body, app, requests, context, click } = await fixture();
  vm.runInContext("loadPage('leaderboard')", context);
  const options = body.all().find(element => element.className === 'metric-tabs').children;
  assert.deepEqual(options.map(option => option.textContent), ['冲分', '邀请']);
  assert.equal(options[0].attributes['aria-pressed'], 'true');
  const allScoreRequest = requests[2]; assert.match(allScoreRequest.url, /metric=score&period=all&limit=100$/);
  click('本周榜');
  const weekScoreRequest = requests[3]; assert.match(weekScoreRequest.url, /metric=score&period=week&limit=100$/);
  click('邀请');
  const invitesRequest = requests[4]; assert.match(invitesRequest.url, /metric=invites&period=week&limit=100$/);
  invitesRequest.respond({ metric: 'invites', period: 'week', items: [{ rank: 1, userId: '4', nickname: '邀请玩家', count: 7 }], me: null }); await setImmediate();
  assert.match(app.textContent, /邀请玩家/); assert.match(app.textContent, /有效邀请人数/); assert.match(app.textContent, /本周首次完成手机号验证和眼镜绑定/);
  assert.match(app.textContent, /管理员和 root 不参与排名/);
  const inviteCells = body.all().find(element => element.tag === 'tbody').children[0].children;
  assert.equal(inviteCells[3].textContent, '7');
  assert.equal(body.all().find(element => element.tag === 'button' && element.textContent === '邀请').attributes['aria-pressed'], 'true');
  assert.equal(body.all().find(element => element.tag === 'button' && element.textContent === '本周榜').attributes['aria-pressed'], 'true');
  for (const [request, period, nickname] of [[allScoreRequest, 'all', '旧总榜玩家'], [weekScoreRequest, 'week', '旧周榜玩家']]) {
    request.respond({ metric: 'score', period, items: [{ rank: 1, userId: '2', nickname, score: 2880 }], me: null }); await setImmediate();
    assert.match(app.textContent, /邀请玩家/); assert.doesNotMatch(app.textContent, /旧.*玩家/);
  }
  click('刷新'); assert.match(requests[5].url, /metric=invites&period=week&limit=100$/);
  requests[5].respond({ metric: 'invites', period: 'week', items: [], me: null }); await setImmediate();
  assert.match(app.textContent, /还没有有效邀请/);
  click('总榜'); assert.match(requests[6].url, /metric=invites&period=all&limit=100$/);
  requests[6].respond({ metric: 'invites', period: 'all', items: [{ rank: 1, userId: '3', nickname: '累计邀请玩家', count: 12 }], me: null }); await setImmediate();
  assert.match(app.textContent, /累计有效邀请人数/);
  assert.equal(body.all().find(element => element.tag === 'tbody').children[0].children[3].textContent, '12');
  click('冲分'); assert.match(requests[7].url, /metric=score&period=all&limit=100$/);
  requests[7].respond({ metric: 'score', period: 'all', items: [{ rank: 1, userId: '3', nickname: '冲分玩家', score: 271 }], me: null }); await setImmediate();
  assert.match(app.textContent, /冲分玩家/);
  assert.equal(body.all().find(element => element.tag === 'tbody').children[0].children[3].textContent, '271');
});

test('a mismatched leaderboard response cannot display counts under the wrong type or period', async () => {
  const { app, requests, context, click } = await fixture();
  vm.runInContext("loadPage('leaderboard')", context);
  requests[2].respond({ metric: 'score', period: 'all', items: [], me: null }); await setImmediate();
  click('邀请');
  requests[3].respond({ metric: 'score', period: 'all', items: [{ rank: 1, userId: '3', nickname: '错误数据', score: 12 }], me: null }); await setImmediate();
  assert.match(app.textContent, /排行榜类型或周期不匹配/); assert.doesNotMatch(app.textContent, /错误数据/);
  click('刷新');
  requests[4].respond({ metric: 'invites', period: 'week', items: [{ rank: 1, userId: '3', nickname: '错误周期', count: 12 }], me: null }); await setImmediate();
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
