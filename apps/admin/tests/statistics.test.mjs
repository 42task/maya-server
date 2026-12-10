import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import vm from 'node:vm';
import { fixture } from './admin-fixture.mjs';

function empty(request) {
  const { from, to } = Object.fromEntries(new URL(request.url, 'https://example.invalid').searchParams);
  return {
    from, to,
    players: 0, runs: 0, daily: [], retention: [],
    activity: { achievements: 0, earners: 0, posts: 0, replies: 0, likes: 0 }, activityDaily: [],
  };
}

async function open() {
  const h = await fixture();
  // Shanghai has already crossed midnight and entered a new year.
  vm.runInContext('Date.now = () => Date.parse("2026-12-31T16:01:00Z")', h.context);
  h.click('数据统计');
  const elements = tag => h.body.all().filter(e => e.tag === tag);
  const [start, end] = elements('input');
  return { ...h, elements, submit(from, to) {
    start.value = from; end.value = to;
    elements('form')[0].events.submit({ preventDefault() {} });
  } };
}

test('ordinary admin sees Beijing dates, inclusive ranges and only the newest response', async () => {
  const { requests, submit, click, app } = await open();
  assert.equal(requests[2].url, '/api/v1/admin/statistics?from=2026-12-19&to=2027-01-01');
  for (const pair of [['2026-12-01','2027-01-01'], ['2026-10-03','2026-10-04'], ['2027-01-01','2027-01-02'],
    ['2026-12-02','2026-12-01'], ['2026-11-31','2026-12-01'], ['', '2027-01-01']]) {
    submit(...pair);
    assert.equal(requests.length, 3);
    assert.match(app.textContent, /请选择最近 90 天/);
  }
  submit('2026-10-04','2026-11-03');
  assert.match(requests[3].url, /from=2026-10-04&to=2026-11-03$/);
  click('近 7 天');
  assert.match(requests[4].url, /from=2026-12-26&to=2027-01-01$/);
  requests[4].respond(empty(requests[4]));
  requests[3].respond({ error: { message: '过时的权限错误' } }, 401);
  requests[2].respond(empty(requests[2]));
  await setImmediate();
  assert.match(app.textContent, /2026-12-26 至 2027-01-01/);
  assert.match(app.textContent, /所选日期暂无有效结算/);
  assert.doesNotMatch(app.textContent, /过时的权限错误|登录已过期/);
  assert.equal(requests.length, 5);
});

test('daily activity fills missing dates, keeps distinct interval totals and works without any settled play', async () => {
  const { requests, submit, app, elements } = await open();
  requests[2].respond(empty(requests[2]));
  submit('2026-10-12', '2026-10-14');
  const data = empty(requests[3]);
  data.activity = { achievements: 8, earners: 3, posts: 1, replies: 4, likes: 6 };
  data.activityDaily = [data.from, data.to].map((day, i) => ({ day, achievements: 4, earners: 2, posts: i, replies: 2, likes: 3 }));
  requests[3].respond(data); await setImmediate();
  assert.match(app.textContent, /获成就人数3解锁成就数8公开主题1公开回复4新增好友赞6/);
  assert.match(app.textContent, /没有首次有效结算/);
  const rows = elements('tbody').at(-1).children;
  assert.equal(rows.length, 3);
  assert.equal(rows[1].textContent, '2026-10-1300000');
  assert.doesNotMatch(app.textContent, /过保存期|上报|自愿开启/);
});

test('settlements count active players once and weight completed return windows independently', async () => {
  const { requests, app, elements } = await open();
  const data = empty(requests[2]);
  data.players = 32; data.runs = 48;
  data.daily = [{ day: data.from, players: 10, runs: 13 }, { day: '2026-12-29', players: 6, runs: 8 },
    { day: data.to, players: 21, runs: 27 }];
  data.retention = [{ day: data.from, players: 8, d1: 4, d7: 0, inactive7: 3 },
    { day: '2026-12-29', players: 2, d1: 2, d7: null, inactive7: null },
    { day: data.to, players: 20, d1: null, d7: null, inactive7: null }];
  requests[2].respond(data); await setImmediate();
  assert.match(app.textContent, /活跃人数32有效局数48首局人数30/);
  assert.match(app.textContent, /次日回玩60.0%6 \/ 10 人/);
  assert.match(app.textContent, /第 7 日回玩0.0%0 \/ 8 人/);
  assert.match(app.textContent, /7 天未回玩37.5%3 \/ 8 人/);
  assert.match(elements('tbody')[1].children[0].textContent, /待观察待观察待观察/);
  assert.deepEqual(elements('progress').slice(0, 6).map(e => e.value), [21, 27, 20, 0, 0, 0]);
});

test('failed requests and mismatched ranges can retry, and leaving the page discards late results', async () => {
  const { requests, click, app } = await open();
  requests[2].respond({ error: { message: '统计暂不可用' } }, 503); await setImmediate();
  assert.match(app.textContent, /统计暂不可用/);
  click('重试');
  assert.equal(requests[3].url, requests[2].url);
  requests[3].respond({ ...empty(requests[3]), from: '2024-01-01' }); await setImmediate();
  assert.match(app.textContent, /统计数据格式异常/);
  click('重试'); click('玩家');
  requests[5].respond({ items: [] });
  requests[4].respond(empty(requests[4])); await setImmediate();
  assert.match(app.textContent, /还没有玩家/);
  assert.doesNotMatch(app.textContent, /所选日期暂无有效结算/);
});

test('NGINX serves the statistics script explicitly and the shell loads it before boot', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const config = await readFile(new URL('../nginx.conf', import.meta.url), 'utf8');
  assert.match(html, /<script src="\/statistics\.js" defer><\/script>\s*<script src="\/admin\.js" defer>/);
  assert.match(config, /location = \/statistics\.js \{ try_files \$uri =404; \}/);
  assert.match(config, /location \/ \{ return 404; \}/);
});

test('privacy explains backend aggregation and retirement of both former collection paths', async () => {
  const privacy = await readFile(new URL('../public/privacy.html', import.meta.url), 'utf8');
  assert.match(privacy, /运营统计与体验改进/);
  assert.match(privacy, /旧版客户端仍发送的此类数据会被丢弃/);
  assert.match(privacy, /30 天.*90 个自然日/);
  assert.doesNotMatch(privacy, /自愿参与玩法改进|玩法统计（自愿开启）/);
});
