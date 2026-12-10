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
    glasses: { plays: 0, attempts: 0, daily: [], modes: [], stages: [], truncated: false },
    mini: { users: 0, events: 0, daily: [], byEvent: [], retention: [] },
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
  assert.match(app.textContent, /没有可用的眼镜记录/);
  assert.doesNotMatch(app.textContent, /过时的权限错误|登录已过期/);
  click('小程序与回玩');
  assert.match(app.textContent, /未收到小程序事件/);
  assert.match(app.textContent, /没有首次有效结算/);
  assert.equal(requests.length, 5);
});

test('glasses uses settled results for pass rate, keeps unknown outcomes and distinguishes expired days', async () => {
  const { requests, submit, app, elements } = await open();
  requests[2].respond(empty(requests[2]));
  submit('2026-11-30','2026-12-04');
  const data = empty(requests[3]);
  const stage = { build: '2.3', mode: 0, stage: 20, tier: 2, gameKey: 'jump', attempts: 8,
    passed: 3, failed: 1, timedOut: 1, abandoned: 2, unknown: 1, helped: 2, replayed: 1 };
  data.glasses = {
    plays: 10, attempts: 16, daily: [{ day: data.to, plays: 10, attempts: 16 }],
    modes: [{ build: '2.3', mode: 0, started: 10, firstAttempt: 9, firstResult: 8, naturalEnd: 5, quit: 2, unknown: 3 }],
    stages: [stage, { ...stage, gameKey: 'endless-descent' }], truncated: true,
  };
  requests[3].respond(data); await setImmediate();
  assert.match(app.textContent, /自然结束5主动退出2/);
  assert.match(app.textContent, /已过保存期/);
  assert.match(app.textContent, /最多 500 项/);
  const rows = elements('tbody').at(-1).children;
  assert.match(rows[0].textContent, /战役/);
  assert.equal(rows[0].children[6].textContent, '60.0%');
  assert.equal(rows[1].children[6].textContent, '—');
  assert.deepEqual(elements('progress').map(e => e.value), [10,16,0,0,0,0]);
});

test('mini uses interval unique users, weighted mature cohorts and distinguishes zero from immature', async () => {
  const { requests, click, app, elements } = await open();
  click('小程序与回玩');
  const data = empty(requests[2]);
  data.mini = {
    users: 6, events: 10, daily: [{ day: data.from, users: 5, events: 5 }, { day: data.to, users: 5, events: 5 }],
    byEvent: [{ event: 'home_view', users: 6, events: 10 }],
    retention: [{ day: data.from, players: 8, d1: 4, d7: 0 }, { day: '2026-12-29', players: 2, d1: 2, d7: null },
      { day: data.to, players: 20, d1: null, d7: null }],
  };
  requests[2].respond(data); await setImmediate();
  assert.match(app.textContent, /上报玩家6区间内去重/);
  assert.match(app.textContent, /打开首页/);
  assert.match(app.textContent, /眼镜次日回玩60.0%6 \/ 10 人/);
  assert.match(app.textContent, /眼镜第 7 日回玩0.0%0 \/ 8 人/);
  assert.match(elements('tbody').at(-1).children[0].textContent, /待观察待观察/);
  click('眼镜玩法'); click('小程序与回玩');
  assert.equal(requests.length, 3);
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
  assert.doesNotMatch(app.textContent, /没有可用的眼镜记录/);
});

test('NGINX serves the statistics script explicitly and the shell loads it before boot', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const config = await readFile(new URL('../nginx.conf', import.meta.url), 'utf8');
  assert.match(html, /<script src="\/statistics\.js" defer><\/script>\s*<script src="\/admin\.js" defer>/);
  assert.match(config, /location = \/statistics\.js \{ try_files \$uri =404; \}/);
  assert.match(config, /location \/ \{ return 404; \}/);
});

test('expired glasses history is unavailable rather than zero while settlement retention remains readable', async () => {
  const { requests, submit, click, app } = await open();
  requests[2].respond(empty(requests[2]));
  submit('2026-10-12', '2026-10-12');
  const data = empty(requests[3]);
  data.mini.retention.push({ day: data.from, players: 10, d1: 3, d7: 1 });
  requests[3].respond(data); await setImmediate();
  assert.match(app.textContent, /已过眼镜记录的 30 天保存期/);
  assert.doesNotMatch(app.textContent, /开局0/);
  click('小程序与回玩');
  assert.match(app.textContent, /眼镜第 7 日回玩10.0%/);
});
