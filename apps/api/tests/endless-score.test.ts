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
    return { user, mini: await credential('mini'), device: await credential('device'), secondDevice: await credential('device') };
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
