import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { ApiError, GAME_ID, hash, metrics, secret, type Metrics } from '../src/domain.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';

// Whole-run fixtures cover repeated eleven-microgame-plus-boss blocks. Every
// normal win adds one point; a boss adds three. Combo/perfect add no points.
const scoredRuns: Metrics[] = [
  { score: 14, attempted: 12, cleared: 12, bossCleared: 1, maxCombo: 12, perfects: 11, durationMs: 1000 },
  { score: 28, attempted: 24, cleared: 24, bossCleared: 2, maxCombo: 24, perfects: 22, durationMs: 1000 },
  { score: 140, attempted: 120, cleared: 120, bossCleared: 10, maxCombo: 120, perfects: 110, durationMs: 1000 },
  { score: 14000, attempted: 12000, cleared: 12000, bossCleared: 1000, maxCombo: 12000, perfects: 11000, durationMs: 1000 },
];

async function fixture(t: TestContext) {
  const store = new MemoryStore(), tickets = new MemoryTickets();
  const app = createApp({ store, tickets, wechat: new TestWeChat(), appId: 'wx-endless-test',
    publicOrigin: 'https://endless.test', adminPassword: 'endless-test-password-at-least-sixteen' });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  async function req(path: string, token?: string, body?: unknown) {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST', headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json() };
  }
  async function player(name: string) {
    const user = await store.login('wx-endless-test', name);
    async function credential(kind: 'mini' | 'device') {
      const token = secret();
      await store.createSession({ hash: hash(token), kind, userId: user.id, agentDeviceId: null,
        expiresAt: new Date(Date.now() + 60_000).toISOString() });
      return token;
    }
    const device = secret();
    await store.updatePhone(user.id, '+8613800138000');
    await store.bindDevice(user.id, hash(name), { hash: hash(device), expiresAt: new Date(Date.now() + 60_000).toISOString() });
    return { user, mini: await credential('mini'), device, secondDevice: await credential('device') };
  }
  async function start(token: string) {
    const response = await req(`/games/${GAME_ID}/runs`, token, {}); assert.equal(response.status, 200);
    return response.data.runId as string;
  }
  return { store, req, player, start };
}

test('24, 120 and long runs settle normal +1 and boss +3 totals, including twelve-round runs', async t => {
  const f = await fixture(t), owner = await f.player('owner'), outsider = await f.player('outsider');
  for (const result of scoredRuns) {
    assert.deepEqual(metrics(result), result);
    const id = await f.start(owner.device), path = `/runs/${id}/result`;
    assert.equal((await f.req(path, undefined, result)).status, 401);
    assert.equal((await f.req(path, owner.mini, result)).status, 401);
    assert.equal((await f.req(path, outsider.device, result)).status, 404);
    assert.equal((await f.req(path, owner.secondDevice, result)).status, 404);
    const finish = await f.req(path, owner.device, result); assert.equal(finish.status, 200);
    assert.equal(finish.data.score, result.score); assert.equal(finish.data.bestScore, result.score);
    assert.equal(finish.data.weekly.score, result.score); assert.equal(finish.data.weekly.improved, true);
    const replay = await Promise.all(Array.from({ length: 3 }, () => f.req(path, owner.device, result)));
    assert.ok(replay.every(value => value.status === 200 && value.data.score === result.score && !value.data.weekly.improved));
    assert.equal((await f.req(path, owner.device, { ...result, durationMs: result.durationMs + 1 })).status, 409);
  }
  for (const period of ['all', 'week']) {
    const board = await f.req('/leaderboard?period=' + period, owner.mini);
    assert.equal(board.data.me.score, scoredRuns.at(-1)!.score); assert.equal(board.data.me.rank, 1);
    const personal = await f.req(`/games/${GAME_ID}/runs?period=${period}`, owner.mini);
    assert.deepEqual(personal.data.items.map((row: any) => [row.score, row.attempted, row.perfects, row.bossCleared]),
      [...scoredRuns].reverse().map(row => [row.score, row.attempted, row.perfects, row.bossCleared]));
  }
  assert.equal(f.store.attempts.size, scoredRuns.length);
});

test('safe whole-run counters exceed 32 bits and duration is checked against the actual start, with no seven-day cap', async t => {
  const f = await fixture(t), owner = await f.player('large-counters');
  const count = 2 ** 32, durationMs = 8 * 86_400_000;
  const result = { score: count * 14, attempted: count * 12, cleared: count * 12, maxCombo: count * 12, perfects: count * 11, bossCleared: count, durationMs };
  assert.deepEqual(metrics(result), result);
  const id = await f.start(owner.device), path = `/runs/${id}/result`;
  const tooSoon = await f.req(path, owner.device, result);
  assert.equal(tooSoon.status, 422); assert.equal(tooSoon.data.error.code, 'INVALID_DURATION');
  f.store.attempts.get(id)!.createdAt = new Date(Date.now() - durationMs - 1000).toISOString();
  const accepted = await f.req(path, owner.device, result); assert.equal(accepted.status, 200);
  assert.equal(accepted.data.score, result.score);
  const personal = await f.req(`/games/${GAME_ID}/runs`, owner.mini);
  for (const [key, value] of Object.entries(result)) assert.equal(personal.data.items[0][key], value);
});

test('whole-run metric validation rejects weighted, impossible and unsafe totals', () => {
  const valid = scoredRuns[2];
  const bad: Record<string, unknown>[] = [
    { ...valid, attempted: 0 }, { ...valid, cleared: valid.attempted + 1 },
    { ...valid, perfects: valid.cleared + 1 }, { ...valid, maxCombo: valid.cleared + 1 }, { ...valid, maxCombo: 0 },
    { ...valid, score: 41675 },
    { ...valid, score: valid.cleared - 1 },
    { ...valid, score: valid.score + 1 }, { ...valid, bossCleared: valid.cleared + 1 },
    { ...valid, score: valid.cleared + 22, bossCleared: 11 },
    { score: Number.MAX_SAFE_INTEGER, attempted: Number.MAX_SAFE_INTEGER, cleared: Number.MAX_SAFE_INTEGER,
      maxCombo: 1, perfects: 0, bossCleared: 1, durationMs: 0 },
  ];
  for (const name of ['score', 'attempted', 'cleared', 'maxCombo', 'perfects', 'durationMs', 'bossCleared'])
    for (const invalid of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, '24', null, undefined]) bad.push({ ...valid, [name]: invalid });
  for (const result of bad) assert.throws(() => metrics(result), (error: unknown) => error instanceof ApiError && error.code === 'INVALID_SCORE');
  const nearSafeLimit = { score: Number.MAX_SAFE_INTEGER, attempted: Number.MAX_SAFE_INTEGER, cleared: Number.MAX_SAFE_INTEGER,
    maxCombo: Number.MAX_SAFE_INTEGER, perfects: Number.MAX_SAFE_INTEGER, bossCleared: 0, durationMs: Number.MAX_SAFE_INTEGER };
  assert.deepEqual(metrics(nearSafeLimit), nearSafeLimit);
  const zeroWins = { score: 0, attempted: Number.MAX_SAFE_INTEGER, cleared: 0, maxCombo: 0, perfects: 0, bossCleared: 0, durationMs: 0 };
  assert.deepEqual(metrics(zeroWins), zeroWins);
  const oldInput = { score: 2, attempted: 2, cleared: 2, maxCombo: 2, perfects: 0, durationMs: 0 };
  assert.deepEqual(metrics(oldInput), { ...oldInput, bossCleared: 0 });
});

test('growth is mini-only and reflects only the owner’s valid settlements without a leaderboard limit', async t => {
  const f = await fixture(t), owner = await f.player('growth'), other = await f.player('other');
  const path = `/games/${GAME_ID}/growth`;
  assert.equal((await f.req(path)).status, 401);
  assert.equal((await f.req(path, owner.device)).status, 401);
  assert.equal((await f.req('/games/unknown/growth', owner.mini)).status, 404);
  const empty = { runs: 0, activeDays: 0, cleared: 0, bossCleared: 0, perfects: 0, maxCombo: 0, bestScore: 0 };
  const initial = await f.req(path, owner.mini);
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data.week, empty);
  assert.deepEqual(initial.data.all, empty);
  await f.start(owner.device);
  const id = await f.start(owner.device), settle = `/runs/${id}/result`;
  for (let i = 0; i < 2; i++) assert.equal((await f.req(settle, owner.device, scoredRuns[0])).status, 200);
  const run = f.store.attempts.get(id)!;
  for (let i = 1; i <= 100; i++) f.store.attempts.set(String(i), { ...run, id: String(i) });
  f.store.attempts.set('foreign', { ...run, id: 'foreign', gameId: 'different' });
  run.status = 'void';
  const result = await f.req(path + '?limit=1', owner.mini);
  const expected = { runs: 100, activeDays: 1, cleared: 1200, bossCleared: 100, perfects: 1100, maxCombo: 12, bestScore: 14 };
  assert.deepEqual(result.data.week, expected);
  assert.deepEqual(result.data.all, expected);
  assert.deepEqual((await f.req(path + '?userId=' + owner.user.id, other.mini)).data.all, empty);
});

test('unlinked mini owners can remove an outfit privately but cannot read or change progression', async t => {
  const f = await fixture(t), owner = await f.player('unlink');
  const base = '/games/' + GAME_ID, path = base + '/growth';
  const mini = (url: string, body?: unknown) => f.req(url, owner.mini, body);
  assert.equal('hasPublicOutfit' in (await mini('/me')).data, false);
  const run = await f.start(owner.device);
  await f.req('/runs/' + run + '/result', owner.device, scoredRuns[0]);
  const worn = await mini(path + '/title', { titleId: 'debut' });
  assert.equal(worn.data.titleId, 'debut');
  assert.equal((await mini('/me')).data.hasPublicOutfit, true);
  assert.equal('hasPublicOutfit' in (await f.req('/me', owner.device)).data, false);
  await f.store.unbindDevice(owner.user.id, (await f.store.session(hash(owner.mini)))!);
  f.store.forum.set(owner.user.id, { author: 1, neighbor: 0 });
  assert.equal((await mini('/me')).data.hasPublicOutfit, true);
  assert.equal((await mini(base + '/runs')).data.items.length, 1);
  assert.equal((await f.req('/leaderboard')).data.items[0].outfit, 'debut');
  for (const response of [
    await mini(path), await mini(base + '/cartridges'),
    await mini(path + '/challenge', { kind: null, weekStartsAt: worn.data.weekStartsAt }),
    await mini(path + '/room', { room: 'home' }),
    await mini(path + '/upgrade', { previous: '', part: 'L' }),
    await mini(path + '/title', { titleId: 'debut' }),
  ]) {
    assert.equal(response.status, 403);
    assert.equal(response.data.error.code, 'GLASSES_BINDING_REQUIRED');
  }
  for (let retry = 0; retry < 2; retry++)
    assert.deepEqual((await mini(path + '/title', { titleId: null })).data, { titleId: null });
  assert.equal('hasPublicOutfit' in (await mini('/me')).data, false);
  assert.equal('outfit' in (await f.req('/leaderboard')).data.items[0], false);
  assert.equal(f.store.achievements.get(owner.user.id)?.has('author'), false);
});

test('workshop progression, unlocks, title privacy, retries and void recovery', async t => {
  const f = await fixture(t), a = await f.player('artist'), b = await f.player('other');
  const path = '/games/' + GAME_ID + '/growth';
  const build = (previous: string, part: string) => f.req(path + '/upgrade', a.mini, { previous, part });
  const wear = (titleId: unknown, token = a.mini) => f.req(path + '/title', token, { titleId });
  assert.equal((await build('', 'S')).status, 409);
  assert.equal((await build('', 'X')).status, 422);
  assert.equal((await wear('fake')).status, 422);
  assert.equal((await wear('debut', a.device)).status, 401);
  const id = await f.start(a.device);
  await f.req('/runs/' + id + '/result', a.device, scoredRuns[0]);
  const first = (await f.req(path, a.mini)).data;
  assert.deepEqual(first.workshop, { builds: '', points: 19, earned: 2, nextAt: 45, level: 3, levelAt: 30 });
  assert.deepEqual(first.newlyUnlocked, ['debut', 'combo']);
  assert.equal(first.titleId, null);
  assert.equal((await wear('debut', b.mini)).status, 409);
  const publicRow = async () => (await f.req('/leaderboard?metric=score')).data.items[0];
  assert.equal('outfit' in await publicRow(), false);
  await wear('combo');
  assert.equal((await publicRow()).outfit, 'combo');
  assert.equal((await wear('debut')).data.titleId, 'debut');
  const equipped = await publicRow();
  assert.equal(equipped.outfit, 'debut');
  assert.equal(equipped.title, '开机新鸭');
  assert.equal(JSON.stringify(equipped).includes('combo'), false);
  await wear(null);
  assert.equal('outfit' in await publicRow(), false);
  await wear('debut');
  assert.equal((await build('', 'S')).data.titleId, 'debut');
  assert.equal((await build('S', 'P')).data.workshop.builds, 'SP');
  assert.equal((await build('', 'S')).data.workshop.builds, 'SP');
  assert.equal((await build('SP', 'L')).status, 409);
  f.store.attempts.get(id)!.status = 'void';
  const later = (await wear(null)).data;
  assert.equal(later.titleId, null);
  assert.deepEqual(later.newlyUnlocked, []);
  assert.equal(later.achievements[0].unlockedAt, first.achievements[0].unlockedAt);
  assert.equal(later.workshop.points, 0);
  assert.equal(later.workshop.nextAt, 45);
  assert.equal(later.workshop.builds, 'SP');
});

test('cartridges require a mini session and a strict exclusive Beijing Monday cursor', async t => {
  const f = await fixture(t), owner = await f.player('collector'), other = await f.player('other');
  const path = `/games/${GAME_ID}/cartridges`;
  assert.equal((await f.req(path)).status, 401);
  assert.equal((await f.req(path, owner.device)).status, 401);
  assert.equal((await f.req('/games/unknown/cartridges', owner.mini)).status, 404);
  for (const cursor of ['', '2024-02-30', '2021-02-29', '2024-01-02', '2024-1-1', '2024-01-01T00:00Z', '2024-01-01&before=2024-01-01']) {
    const response = await f.req(path + '?before=' + cursor, owner.mini);
    assert.equal(response.status, 422);
    assert.equal(response.data.error.code, 'INVALID_BEFORE');
  }
  const id = await f.start(owner.device);
  await f.req(`/runs/${id}/result`, owner.device, scoredRuns[0]);
  assert.equal((await f.req(path, owner.mini)).data.items.length, 1);
  assert.deepEqual((await f.req(path + '?userId=' + owner.user.id, other.mini)).data, { items: [], nextBefore: null });
  const run = f.store.attempts.get(id)!;
  run.finishedAt = '2023-12-31T16:00:00.000Z';
  f.store.attempts.set('foreign', { ...run, id: 'foreign', gameId: 'another' });
  assert.deepEqual((await f.req(path, owner.mini)).data, {
    items: [{ monday: '2024-01-01', runs: 1, activeDays: 1, maxCombo: 12, bossCleared: 1, bestScore: 14 }],
    nextBefore: null,
  });
  assert.deepEqual((await f.req(path + '?before=2024-01-01', owner.mini)).data, { items: [], nextBefore: null });
});

test('private weekly choices validate the week and goal, survive completion, and support cancellation', async t => {
  const f = await fixture(t), a = await f.player('challenge'), b = await f.player('other');
  const path = `/games/${GAME_ID}/growth`, pick = (body: unknown, token = a.mini) => f.req(path + '/challenge', token, body);
  const initial = (await f.req(path, a.mini)).data;
  const { weekStartsAt } = initial;
  assert.equal(initial.challenge, null);
  const choice = { kind: 'score', goal: 14, weekStartsAt };
  assert.equal((await pick(choice, a.device)).status, 401);
  for (const body of [{}, { ...choice, kind: 'unknown' }, { ...choice, weekStartsAt: 'yesterday' },
    ...[0, 1.5, '2', null, 100000].map(goal => ({ ...choice, goal }))]) {
    const response = await pick(body);
    assert.equal(response.status, 422);
    assert.equal(response.data.error.code, 'INVALID_CHALLENGE');
  }
  assert.equal((await pick({ ...choice, goal: 99999 })).status, 200);
  assert.deepEqual((await pick(choice)).data.challenge, { ...choice, value: 0 });
  assert.equal((await f.req(path, b.mini)).data.challenge, null);
  const id = await f.start(a.device), settle = `/runs/${id}/result`;
  const reached = { ...choice, value: 14 };
  assert.deepEqual((await f.req(settle, a.device, scoredRuns[0])).data.challenge, reached);
  assert.deepEqual((await pick(choice)).data.challenge, reached);
  assert.deepEqual((await f.req(path + '/title', a.mini, { titleId: 'debut' })).data.challenge, reached);
  assert.deepEqual((await f.req(path + '/upgrade', a.mini, { previous: '', part: 'L' })).data.challenge, reached);
  assert.deepEqual((await f.req(path + '/room', a.mini, { room: 'home' })).data.challenge, reached);
  for (const [kind, goal] of [['score', 13], ['combo', 12], ['boss', 1]]) {
    const response = await pick({ weekStartsAt, kind, goal });
    assert.equal(response.status, 409);
    assert.equal(response.data.error.code, 'CHALLENGE_GOAL_REACHED');
  }
  const stale = new Date(Date.parse(weekStartsAt) - 7 * 86400000).toISOString();
  for (const body of [{ ...choice, weekStartsAt: stale }, { kind: null, weekStartsAt: stale }]) {
    const response = await pick(body);
    assert.equal(response.status, 409);
    assert.equal(response.data.error.code, 'CHALLENGE_WEEK_CHANGED');
  }
  assert.deepEqual((await f.req(path, a.mini)).data.challenge, reached);
  for (let i = 0; i < 2; i++) assert.equal((await pick({ weekStartsAt, kind: null })).data.challenge, null);
  assert.equal((await f.req(settle, a.device, scoredRuns[0])).data.challenge, undefined);
});

test('optional previous guards replacement and cancellation, allowing retries without leaking the precondition', async t => {
  const f = await fixture(t), owner = await f.player('guarded');
  const path = `/games/${GAME_ID}/growth`, pick = (body: unknown) => f.req(path + '/challenge', owner.mini, body);
  const { weekStartsAt } = (await f.req(path, owner.mini)).data;
  const old = { kind: 'combo', goal: 20 }, score = { kind: 'score', goal: 14 };
  const write = { ...score, weekStartsAt, previous: old };
  for (const previous of [false, 'none', [], {}, { kind: null }, { ...old, kind: 'other' },
    { ...old, goal: '20' }, { ...old, goal: 0 }, { ...old, goal: 100000 }, { ...old, value: 0 }]) {
    const response = await pick({ ...write, previous });
    assert.equal(response.status, 422);
    assert.equal(response.data.error.code, 'INVALID_CHALLENGE');
  }
  const changed = async (body: unknown) => {
    const response = await pick(body);
    assert.equal(response.status, 409);
    assert.equal(response.data.error.code, 'CHALLENGE_CHANGED');
  };
  await changed(write);
  assert.equal((await pick({ ...old, weekStartsAt, previous: null })).status, 200);
  await changed({ ...write, previous: null });
  await changed({ ...write, previous: { ...old, goal: 21 } });
  await changed({ ...write, previous: { ...old, kind: 'boss' } });
  assert.deepEqual((await pick(write)).data.challenge, { ...score, weekStartsAt, value: 0 });
  const reached = { ...score, weekStartsAt, value: 14 };
  const id = await f.start(owner.device);
  assert.deepEqual((await f.req(`/runs/${id}/result`, owner.device, scoredRuns[0])).data.challenge, reached);
  assert.deepEqual((await pick(write)).data.challenge, reached);
  const stale = new Date(Date.parse(weekStartsAt) - 7 * 86400000).toISOString();
  assert.equal((await pick({ ...write, weekStartsAt: stale })).data.error.code, 'CHALLENGE_WEEK_CHANGED');
  await changed({ kind: null, weekStartsAt, previous: old });
  assert.deepEqual((await f.req(path, owner.mini)).data.challenge, reached);
  for (let i = 0; i < 2; i++)
    assert.equal((await pick({ kind: null, weekStartsAt, previous: score })).data.challenge, null);
});

test('optional challenge read failures and timeouts cannot fail a settled run', async t => {
  const f = await fixture(t), a = await f.player('optional');
  const id = await f.start(a.device), path = `/runs/${id}/result`;
  for (const fail of [async () => { throw new Error('unavailable'); }, () => new Promise<null>(() => {})]) {
    f.store.resultChallenge = fail;
    const result = await f.req(path, a.device, scoredRuns[0]);
    assert.equal(result.status, 200);
    assert.equal(result.data.cartridgeSaved, true);
    assert.equal(result.data.challenge, undefined);
  }
});

test('room choices use server levels, reject devices and preserve the preferred room after a temporary drop', async t => {
  const f = await fixture(t), a = await f.player('decorator');
  const path = `/games/${GAME_ID}/growth`, choose = (room: string, token = a.mini) => f.req(path + '/room', token, { room });
  const initial = (await f.req(path, a.mini)).data;
  assert.equal(initial.room, 'home');
  assert.deepEqual(initial.rooms, [{ id: 'home', level: 1 }, { id: 'orbit', level: 18 }, { id: 'reef', level: 25 }]);
  assert.equal((await choose('home', a.device)).status, 401);
  assert.equal((await choose('moon')).data.error.code, 'INVALID_ROOM');
  const id = await f.start(a.device);
  await f.req(`/runs/${id}/result`, a.device, scoredRuns[0]);
  const run = f.store.attempts.get(id)!;
  for (const [points, room] of [[765, 'orbit'], [1500, 'reef']] as const) {
    Object.assign(run, { bossCleared: 0, cleared: points - 6 });
    assert.equal((await choose(room)).data.error.code, 'ROOM_LOCKED');
    run.cleared++;
    assert.equal((await choose(room)).data.room, room);
  }
  run.status = 'void';
  assert.equal((await f.req(path, a.mini)).data.room, 'home');
  run.status = 'finished';
  assert.equal((await f.req(path, a.mini)).data.room, 'reef');
  await choose('home');
  assert.equal((await f.req(path, a.mini)).data.room, 'home');
});

test('all growth responses share automatic Beijing stamps and grant the existing daily five points only once', async t => {
  const sunday = Date.parse('2027-01-03T15:59:59.999Z');
  t.mock.timers.enable({ apis: ['Date'], now: sunday });
  const f = await fixture(t), owner = await f.player('daily'), other = await f.player('private');
  const path = '/games/' + GAME_ID + '/growth';
  const zero = { score: 0, attempted: 1, cleared: 0, bossCleared: 0, maxCombo: 0, perfects: 0, durationMs: 0 };
  const settle = async () => {
    const id = await f.start(owner.device);
    assert.equal((await f.req('/runs/' + id + '/result', owner.device, zero)).status, 200);
    return id;
  };
  const blank = Array(7).fill(false);
  const stamped = { today: 6, days: [false, false, false, false, false, false, true] };
  await settle();
  await settle();
  assert.deepEqual((await f.req(path, other.mini)).data.checkIn, { today: 6, days: blank });
  for (const [suffix, body] of [
    ['', undefined], ['/upgrade', { previous: '', part: 'S' }], ['/title', { titleId: null }],
    ['/room', { room: 'home' }], ['/challenge', { kind: 'score', goal: 1, weekStartsAt: '2026-12-27T16:00:00.000Z' }],
  ] as const) {
    const response = await f.req(path + suffix, owner.mini, body);
    assert.equal(response.status, 200);
    assert.deepEqual(response.data.checkIn, stamped);
    assert.equal(response.data.week.activeDays, 1);
    assert.equal(response.data.workshop.points, 5);
  }
  t.mock.timers.tick(1);
  const monday = (await f.req(path, owner.mini)).data;
  assert.deepEqual(monday.checkIn, { today: 0, days: blank });
  assert.equal(monday.week.activeDays, 0);
  assert.equal(monday.workshop.points, 5);
  await settle();
  const fresh = (await f.req(path, owner.mini)).data;
  assert.deepEqual(fresh.checkIn, { today: 0, days: [true, ...blank.slice(1)] });
  assert.equal(fresh.workshop.points, 10);
});

test('forum titles use the existing unlock and explicit equip paths without adding points or public forum data', async t => {
  const f = await fixture(t), owner = await f.player('forum-player');
  const path = `/games/${GAME_ID}/growth`;
  const wear = (titleId: string | null) => f.req(path + '/title', owner.mini, { titleId });
  for (const id of ['author', 'neighbor']) assert.equal((await wear(id)).status, 409);
  const runId = await f.start(owner.device);
  await f.req('/runs/' + runId + '/result', owner.device, scoredRuns[0]);
  const initial = (await f.req(path, owner.mini)).data;
  f.store.forum.set(owner.user.id, { author: 1, neighbor: 1 });
  const unlocked = (await f.req(path, owner.mini)).data;
  assert.deepEqual(unlocked.newlyUnlocked, ['author', 'neighbor']);
  assert.equal(unlocked.titleId, null);
  assert.deepEqual(unlocked.workshop, initial.workshop);
  assert.deepEqual(unlocked.week, initial.week);
  f.store.forum.delete(owner.user.id);
  for (const [id, title] of [['author', '开帖先锋'], ['neighbor', '热心邻鸭']]) {
    const worn = await wear(id);
    assert.equal(worn.status, 200);
    assert.equal(worn.data.titleId, id);
    assert.deepEqual(worn.data.newlyUnlocked, []);
    for (const period of ['week', 'all']) {
      const { data } = await f.req('/leaderboard?period=' + period);
      assert.deepEqual(data.items[0], { rank: 1, userId: owner.user.id, nickname: '', avatarUrl: null,
        score: scoredRuns[0].score, title, outfit: id });
    }
  }
  await wear(null);
  assert.equal('outfit' in (await f.req('/leaderboard')).data.items[0], false);
});
