import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { before, after, test } from 'node:test';
import mysql from 'mysql2/promise';
import { createApp } from '../../src/app.ts';
import { GAME_ID, hash, secret, type Metrics, type User } from '../../src/domain.ts';
import { migrate } from '../../src/migrate.ts';
import { MysqlStore } from '../../src/store.ts';
import { MemoryTickets, TestWeChat } from '../support/memory.ts';

const host = process.env.TEST_MYSQL_HOST || '127.0.0.1';
const database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
const port = Number(process.env.TEST_MYSQL_PORT || 13316);
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host));
assert.equal(database, 'leqi_test');
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const pool = mysql.createPool({ host, port, database,
  user: process.env.TEST_MYSQL_USER || 'leqi_test', password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password',
  charset: 'utf8mb4', timezone: 'Z', dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, connectionLimit: 10, connectTimeout: 2000 });
const store = new MysqlStore(pool), appId = 'endless_' + randomBytes(8).toString('hex');
const ids: string[] = [];
const app = createApp({ store, tickets: new MemoryTickets(), wechat: new TestWeChat(), appId,
  publicOrigin: 'https://endless.test', adminPassword: 'endless-test-password-at-least-sixteen' });
let server: ReturnType<typeof app.listen> | undefined, base = '';

before(async () => {
  assert.equal((await store.rows('SELECT DATABASE() AS db'))[0].db, 'leqi_test');
  await migrate(store);
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  base = `http://127.0.0.1:${address.port}/api/v1`;
});
after(async () => {
  try {
    if (server) { const closed = once(server, 'close'); server.close(); server.closeAllConnections(); await closed; }
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      for (const table of ['game_best', 'game_run', 'game_session'])
        await pool.execute(`DELETE FROM ${table} WHERE user_id IN (${placeholders})`, ids);
      await pool.execute(`DELETE FROM game_user WHERE id IN (${placeholders})`, ids);
    }
  } finally { await pool.end(); }
});

async function req(path: string, token?: string, body?: unknown) {
  const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: {
    ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, data: await response.json() };
}
async function player(label: string) {
  const user: User = await store.login(appId, label); ids.push(user.id);
  async function credential(kind: 'mini' | 'device') {
    const token = secret();
    await store.createSession({ hash: hash(token), kind, userId: user.id, agentDeviceId: null,
      expiresAt: new Date(Date.now() + 60_000).toISOString() });
    return token;
  }
  return { user, mini: await credential('mini'), device: await credential('device') };
}
async function start(token: string) {
  const response = await req(`/games/${GAME_ID}/runs`, token, {}); assert.equal(response.status, 200);
  return response.data.runId as string;
}
function wholeRun(rounds: number): Metrics {
  return { score: rounds + 2 * (rounds / 12), attempted: rounds, cleared: rounds, bossCleared: rounds / 12, maxCombo: rounds, perfects: rounds / 12 * 11, durationMs: 1000 };
}

test('counter migration is additive and repeatable, and leaves historical twelve-round results intact', async () => {
  const owner = await player('legacy-owner'), result = wholeRun(12);
  const id = await start(owner.device);
  assert.equal((await req(`/runs/${id}/result`, owner.device, result)).status, 200);
  const before = await store.personalRuns(owner.user.id, 100, 'all');
  await Promise.all(Array.from({ length: 3 }, () => migrate(store)));
  assert.deepEqual(await store.personalRuns(owner.user.id, 100, 'all'), before);
  const columns = await store.rows(`SELECT column_name AS column_name,data_type AS data_type,column_type AS column_type,column_default AS column_default FROM information_schema.columns
    WHERE table_schema=DATABASE() AND table_name='game_run' AND column_name IN ('attempted','cleared','max_combo','perfects')`);
  assert.equal(columns.length, 4);
  for (const column of columns) {
    assert.equal(column.data_type, 'bigint'); assert.match(column.column_type, /unsigned/); assert.equal(String(column.column_default), '0');
  }
});

test('one-time scoring conversion audits weighted history and rebuilds only this game without changing later runs on retry', async () => {
  // Connection-local temporary tables shadow only the migrated data tables.
  // This exercises the real migrator without deleting a global marker or
  // changing another test's historical fixtures in the disposable database.
  const db = await pool.getConnection();
  let failRebuild = true;
  const isolated = new MysqlStore({ getConnection: async () => new Proxy(db, { get(target, key) {
    if (key === 'release') return () => {};
    if (key === 'query') return async (...args: unknown[]) => {
      if (failRebuild && String(args[0]).startsWith('INSERT INTO game_best')) throw new Error('injected rebuild interruption');
      return Reflect.apply(target.query, target, args);
    };
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  } }) } as typeof pool);
  const oldFinished = 'a'.repeat(32), oldVoid = 'b'.repeat(32), oldStarted = 'c'.repeat(32), foreign = 'd'.repeat(32), current = 'e'.repeat(32);
  const finishedAt = '2026-12-01 01:02:03.456';
  try {
    for (const table of ['game_run', 'game_best', 'game_schema_migration']) {
      await db.query(`CREATE TEMPORARY TABLE endless_shadow_${table} LIKE ${table}`);
      await db.query(`ALTER TABLE endless_shadow_${table} RENAME TO ${table}`);
    }
    for (const [id, game, status, score, cleared, version] of [
      [oldFinished, GAME_ID, 'finished', 2880, 12, 1], [oldVoid, GAME_ID, 'void', 41675, 120, 1],
      [oldStarted, GAME_ID, 'started', 0, 0, 1], [foreign, 'unrelated-game', 'finished', 999, 7, 1],
      [current, GAME_ID, 'finished', 24, 24, 2],
    ]) await db.execute(`INSERT INTO game_run(id,user_id,session_hash,game_id,status,score,attempted,cleared,max_combo,perfects,finished_at,scoring_version)
      VALUES (?,1,?,?,?, ?,?,?,?,0,?,?)`, [id, 'f'.repeat(64), game, status, score, cleared, cleared, cleared, status === 'started' ? null : finishedAt, version]);
    await db.execute('INSERT INTO game_best(game_id,user_id,score) VALUES (?,1,2880),(?,1,999)', [GAME_ID, 'unrelated-game']);
    await assert.rejects(migrate(isolated), /injected rebuild interruption/);
    const rolledBack = (await isolated.rows('SELECT score,legacy_score,scoring_version FROM game_run WHERE id=?', [oldFinished], db))[0];
    assert.equal(Number(rolledBack.score), 2880); assert.equal(rolledBack.legacy_score, null); assert.equal(Number(rolledBack.scoring_version), 1);
    assert.equal(Number((await isolated.rows('SELECT COUNT(*) AS count FROM game_schema_migration', [], db))[0].count), 0);
    failRebuild = false;
    await migrate(isolated);
    const rows = await isolated.rows('SELECT * FROM game_run ORDER BY id', [], db);
    const first = rows.find(row => row.id === oldFinished)!; assert.equal(Number(first.score), 12); assert.equal(Number(first.legacy_score), 2880);
    const voided = rows.find(row => row.id === oldVoid)!; assert.equal(Number(voided.score), 120); assert.equal(Number(voided.legacy_score), 41675); assert.equal(voided.status, 'void');
    for (const row of rows.filter(row => row.id !== oldStarted)) assert.equal(row.finished_at, finishedAt);
    const started = rows.find(row => row.id === oldStarted)!; assert.equal(Number(started.score), 0); assert.equal(started.legacy_score, null); assert.equal(started.finished_at, null);
    const untouched = rows.find(row => row.id === foreign)!; assert.equal(Number(untouched.score), 999); assert.equal(untouched.legacy_score, null); assert.equal(Number(untouched.scoring_version), 1);
    const canonical = rows.find(row => row.id === current)!; assert.equal(Number(canonical.score), 24); assert.equal(canonical.legacy_score, null);
    const best = await isolated.rows('SELECT * FROM game_best ORDER BY game_id', [], db);
    assert.equal(Number(best.find(row => row.game_id === GAME_ID)!.score), 24);
    assert.equal(Number(best.find(row => row.game_id === 'unrelated-game')!.score), 999);
    assert.equal(Number((await isolated.rows("SELECT COUNT(*) AS count FROM game_schema_migration WHERE name='009-simple-scoring'", [], db))[0].count), 1);
    await migrate(isolated);
    assert.deepEqual(await isolated.rows('SELECT * FROM game_run ORDER BY id', [], db), rows);
    assert.deepEqual(await isolated.rows('SELECT * FROM game_best ORDER BY game_id', [], db), best);
  } finally {
    await db.query('DROP TEMPORARY TABLE IF EXISTS game_run,game_best,game_schema_migration');
    db.release();
  }
});

test('real MySQL persists normal +1 and boss +3 totals, large safe counters and the same values through public and personal boards', async () => {
  const owner = await player('whole-run-owner'), outsider = await player('outsider');
  const results = [wholeRun(24), wholeRun(120), wholeRun(12000)];
  const count = 2 ** 32, durationMs = 8 * 86_400_000;
  const large = { score: count * 14, attempted: count * 12, cleared: count * 12, maxCombo: count * 12, perfects: count * 11, bossCleared: count, durationMs };
  results.push(large);
  for (const result of results) {
    const id = await start(owner.device), path = `/runs/${id}/result`;
    if (result === large) {
      const tooSoon = await req(path, owner.device, result);
      assert.equal(tooSoon.status, 422); assert.equal(tooSoon.data.error.code, 'INVALID_DURATION');
      await pool.execute('UPDATE game_run SET created_at=? WHERE id=?',
        [new Date(Date.now() - durationMs - 1000).toISOString().slice(0, 23).replace('T', ' '), id]);
    }
    assert.equal((await req(path, owner.mini, result)).status, 401);
    assert.equal((await req(path, outsider.device, result)).status, 404);
    const finishes = await Promise.all(Array.from({ length: 3 }, () => req(path, owner.device, result)));
    assert.ok(finishes.every(response => response.status === 200 && response.data.score === result.score && response.data.bestScore === result.score));
    assert.equal(finishes.filter(response => response.data.weekly.improved).length, 1);
    assert.equal((await req(path, owner.device, { ...result, durationMs: result.durationMs + 1 })).status, 409);
    const row = (await store.rows('SELECT * FROM game_run WHERE id=?', [id]))[0];
    for (const [field, column] of Object.entries({ score: 'score', attempted: 'attempted', cleared: 'cleared', maxCombo: 'max_combo', perfects: 'perfects', bossCleared: 'boss_cleared', durationMs: 'duration_ms' }))
      assert.equal(Number(row[column]), result[field as keyof Metrics]);
  }
  for (const period of ['all', 'week']) {
    const board = await req('/leaderboard?period=' + period, owner.mini);
    assert.equal(board.status, 200); assert.equal(board.data.me.score, large.score);
    const personal = await req(`/games/${GAME_ID}/runs?period=${period}`, owner.mini);
    assert.equal(personal.status, 200); assert.equal(personal.data.items.length, results.length);
    for (let i = 0; i < results.length; i++)
      for (const [field, value] of Object.entries(results.at(-1 - i)!)) assert.equal(personal.data.items[i][field], value);
  }
  const invalidId = await start(owner.device);
  for (const invalid of [{ ...large, score: Number.MAX_SAFE_INTEGER + 1, durationMs: 0 },
    { ...large, score: large.score + 1, durationMs: 0 }, { ...large, cleared: large.attempted + 1, durationMs: 0 }]) {
    const response = await req(`/runs/${invalidId}/result`, owner.device, invalid);
    assert.equal(response.status, 422); assert.equal(response.data.error.code, 'INVALID_SCORE');
  }
  assert.equal((await store.rows('SELECT status FROM game_run WHERE id=?', [invalidId]))[0].status, 'started');
});
