import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { before, after, test } from 'node:test';
import mysql from 'mysql2/promise';
import { createApp } from '../../src/app.ts';
import { GAME_ID, hash, secret, type Metrics, type User } from '../../src/domain.ts';
import { migrate } from '../../src/migrate.ts';
import { purgePlayEvents, recordPlayEvent } from '../../src/play-events.ts';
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
      for (const table of ['game_best', 'game_run', 'game_session', 'game_device_binding', 'game_rokid_binding'])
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
  const mini = secret(), device = secret(), expiresAt = new Date(Date.now() + 60_000).toISOString();
  await store.createSession({ hash: hash(mini), kind: 'mini', userId: user.id, agentDeviceId: null, expiresAt });
  await store.updatePhone(user.id, '+8613800138000');
  await store.bindDevice(user.id, hash(appId + label), { hash: hash(device), expiresAt });
  return { user, mini, device };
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
  const index = await store.rows("SHOW INDEX FROM game_run WHERE Key_name='ix_runs_growth'");
  assert.deepEqual(index.sort((a, b) => a.Seq_in_index - b.Seq_in_index).map(row => row.Column_name),
    ['user_id', 'game_id', 'status', 'finished_at', 'cleared', 'boss_cleared', 'perfects', 'max_combo', 'score']);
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

test('growth counts Beijing settlement dates and changes after invalidation', async () => {
  const owner = await player('growth-calendar');
  const path = `/games/${GAME_ID}/growth`;
  const initial = await req(path, owner.mini);
  assert.equal(initial.status, 200);
  const monday = Date.parse(initial.data.weekStartsAt);
  assert.equal(new Date(monday + 8 * 3600000).getUTCDay(), 1);
  assert.equal(new Date(monday).toISOString().slice(11), '16:00:00.000Z');
  assert.equal(initial.data.all.runs, 0);
  assert.deepEqual(initial.data.checkIn.days, Array(7).fill(false));
  assert.ok(Number.isInteger(initial.data.checkIn.today) && initial.data.checkIn.today >= 0 && initial.data.checkIn.today <= 6);
  const runIds: string[] = [];
  for (const [offset, rounds] of [[-1, 36], [0, 12], [8 * 3600000, 24], [86400000, 0], [7 * 86400000, 12]]) {
    const id = await start(owner.device);
    runIds.push(id);
    assert.equal((await req(`/runs/${id}/result`, owner.device, { ...wholeRun(rounds), attempted: rounds || 1 })).status, 200);
    const date = new Date(monday + offset).toISOString().slice(0, 23).replace('T', ' ');
    await pool.execute('UPDATE game_run SET finished_at=? WHERE id=?', [date, id]);
  }
  const { all, week, checkIn } = (await req(path, owner.mini)).data;
  const stamps = [true, true, false, false, false, false, false];
  assert.deepEqual(checkIn.days, stamps);
  // The day index uses the same clock as the week window even at midnight.
  for (let day = 0; day < 7; day++) {
    const snapshot = await store.growth(owner.user.id, pool, monday + day * 86400000);
    assert.deepEqual(snapshot.checkIn, { today: day, days: stamps });
  }
  assert.deepEqual(all, { runs: 5, activeDays: 4, cleared: 84, bossCleared: 7, perfects: 77, maxCombo: 36, bestScore: 42 });
  assert.deepEqual(week, { runs: 3, activeDays: 2, cleared: 36, bossCleared: 3, perfects: 33, maxCombo: 24, bestScore: 28 });
  await pool.execute("UPDATE game_run SET status='void' WHERE id=?", [runIds[2]]);
  const retained = (await req(path, owner.mini)).data;
  assert.deepEqual(retained.week,
    { runs: 2, activeDays: 2, cleared: 12, bossCleared: 1, perfects: 11, maxCombo: 12, bestScore: 14 });
  assert.deepEqual(retained.checkIn.days, stamps);
  await pool.execute("UPDATE game_run SET status='void' WHERE id=?", [runIds[3]]);
  const removed = (await req(path, owner.mini)).data;
  assert.deepEqual(removed.checkIn.days, [true, false, false, false, false, false, false]);
  assert.equal(removed.week.activeDays, 1);
  assert.equal(removed.workshop.points, retained.workshop.points - 5);
});

test('concurrent workshop retries spend once and a conflicting stale choice is rejected', async () => {
  const owner = await player('growth-workshop');
  const id = await start(owner.device);
  assert.equal((await req(`/runs/${id}/result`, owner.device, wholeRun(12))).status, 200);
  const results = await Promise.all([store.progress(owner.user.id, { previous: '', part: 'L' }), store.progress(owner.user.id, { previous: '', part: 'L' })]);
  for (const result of results) assert.equal(result.workshop.builds, 'L');
  assert.equal(results.flatMap(r => r.newlyUnlocked).filter(id => id === 'debut').length, 1);
  const worn = await store.progress(owner.user.id, { titleId: 'debut' });
  assert.equal(worn.titleId, 'debut');
  assert.equal(worn.achievements[0].unlockedAt, results[0].achievements[0].unlockedAt);
  assert.equal((await store.progress(owner.user.id)).titleId, 'debut');
  await assert.rejects(store.progress(owner.user.id, { titleId: 'studio' }), { status: 409 });
  assert.equal((await store.progress(owner.user.id, { titleId: null })).titleId, null);
  await assert.rejects(store.progress(owner.user.id, { previous: '', part: 'P' }), { status: 409 });
  assert.equal((await req(`/games/${GAME_ID}/growth`, owner.mini)).data.workshop.builds, 'L');
});

test('unlink gates growth and cartridges while preserving privacy controls and progress after Rokid rebind', async () => {
  const owner = await player('private-workshop');
  const base = '/games/' + GAME_ID, path = base + '/growth';
  const mini = (url: string, body?: unknown) => req(url, owner.mini, body);
  const run = await start(owner.device);
  await req('/runs/' + run + '/result', owner.device, wholeRun(12));
  const built = await mini(path + '/upgrade', { previous: '', part: 'L' });
  assert.equal(built.data.workshop.builds, 'L');
  await mini(path + '/title', { titleId: 'debut' });
  const actor = (await store.session(hash(owner.mini)))!;
  await store.unbindDevice(owner.user.id, actor);
  assert.equal((await mini('/me')).data.hasPublicOutfit, true);
  for (const response of [await mini(path), await mini(base + '/cartridges'),
    await mini(path + '/upgrade', { previous: 'L', part: 'S' })]) {
    assert.equal(response.status, 403);
    assert.equal(response.data.error.code, 'GLASSES_BINDING_REQUIRED');
  }
  assert.deepEqual((await mini(path + '/title', { titleId: null })).data, { titleId: null });
  assert.equal('hasPublicOutfit' in (await mini('/me')).data, false);
  await store.bindRokid(owner.user.id, hash(appId + 'legacy'), {
    hash: hash(secret()), expiresAt: new Date(Date.now() + 60000).toISOString(),
  });
  const restored = (await mini(path)).data;
  assert.equal(restored.titleId, null);
  assert.equal(restored.workshop.builds, 'L');
  assert.equal((await mini(base + '/cartridges')).data.items[0].runs, 1);
  assert.equal((await mini(path + '/title', { titleId: 'debut' })).data.all.runs, 1);
  await store.unbindRokid(owner.user.id, actor);
  assert.equal((await mini(path)).status, 403);
});

test('growth edits and archive reads queued behind unlink check the committed binding', async () => {
  const owner = await player('unlink-race');
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    await db.execute('SELECT id FROM game_user WHERE id=? FOR UPDATE', [owner.user.id]);
    await db.execute('DELETE FROM game_device_binding WHERE user_id=?', [owner.user.id]);
    const denied = Promise.all([
      assert.rejects(store.progress(owner.user.id, { room: 'home' }), { code: 'GLASSES_BINDING_REQUIRED' }),
      assert.rejects(store.cartridges(owner.user.id, new Date().toISOString()), { code: 'GLASSES_BINDING_REQUIRED' }),
    ]);
    await db.commit();
    await denied;
  } finally {
    await db.rollback();
    db.release();
  }
});

test('retention report counts people once per Beijing day and hides incomplete windows', async () => {
  const { readFile } = await import('node:fs/promises');
  const report = await readFile(new URL('../../../../scripts/workshop-retention.sql', import.meta.url), 'utf8');
  const owner = await player('returning');
  for (const stamp of ['2021-01-01 16:00:00', '2021-01-02 15:59:59', '2021-01-08 15:59:59']) {
    const id = await start(owner.device);
    await req('/runs/' + id + '/result', owner.device, wholeRun(12));
    await pool.execute('UPDATE game_run SET finished_at=? WHERE id=?', [stamp, id]);
  }
  await store.progress(owner.user.id, { titleId: 'debut' });
  const recent = (await store.rows(report)).find(row => row.appid === appId);
  assert.equal(recent?.d7_pct, null);
  await pool.execute("UPDATE game_achievement SET unlocked_at='2021-01-01 15:00:00' WHERE user_id=?", [owner.user.id]);
  const row = (await store.rows(report)).find(row => row.appid === appId && row.d0 === '2021-01-01');
  assert.equal(Number(row?.players), 1);
  assert.equal(Number(row?.wearing_now), 1);
  assert.equal(Number(row?.d1_pct), 100);
  assert.equal(Number(row?.d7_pct), 100);
});

test('cartridges group across New Year, skip empty weeks and paginate without overlap', async () => {
  const owner = await player('cartridges');
  const path = `/games/${GAME_ID}/cartridges`;
  async function add(stamp: string, rounds: number) {
    const id = await start(owner.device);
    const metrics = { ...wholeRun(rounds), attempted: rounds || 1 };
    assert.equal((await req(`/runs/${id}/result`, owner.device, metrics)).status, 200);
    await pool.execute('UPDATE game_run SET finished_at=? WHERE id=?', [stamp, id]);
    return id;
  }
  await start(owner.device);
  await add('2021-01-03 16:00:00.000', 0);
  await add('2021-01-03 15:59:59.999', 24);
  await add('2021-01-02 16:00:00.000', 12);
  await add('2020-12-27 16:00:00.000', 12);
  for (const day of ['14', '07']) await add('2020-12-' + day + ' 00:00:00', 12);
  for (const day of ['30', '23', '16', '09']) await add('2020-11-' + day + ' 00:00:00', 12);
  assert.equal((await req(path, owner.mini)).data.nextBefore, null);
  const oldest = await add('2020-10-26 00:00:00', 12);
  const first = (await req(path, owner.mini)).data;
  assert.equal(first.items.length, 8);
  assert.deepEqual(first.items[0], { monday: '2021-01-04', activeDays: 1, runs: 1, maxCombo: 0, bossCleared: 0, bestScore: 0 });
  assert.deepEqual(first.items[1], { monday: '2020-12-28', activeDays: 2, runs: 3, maxCombo: 24, bossCleared: 4, bestScore: 28 });
  assert.equal(first.nextBefore, '2020-11-09');
  const second = (await req(path + '?before=' + first.nextBefore, owner.mini)).data;
  assert.deepEqual(second, {
    items: [{ monday: '2020-10-26', activeDays: 1, runs: 1, maxCombo: 12, bossCleared: 1, bestScore: 14 }],
    nextBefore: null,
  });
  await pool.execute("UPDATE game_run SET status='void' WHERE id=?", [oldest]);
  assert.equal((await req(path, owner.mini)).data.nextBefore, null);
});

test('growth suggests only the last active completed Beijing week, after edits and voids', async () => {
  const owner = await player('returning-best'), other = await player('unrelated-best');
  const path = `/games/${GAME_ID}/growth`;
  const read = async () => (await req(path, owner.mini)).data;
  const { weekStartsAt } = await read();
  const pick = async (kind: 'score' | null) =>
    (await req(path + '/challenge', owner.mini, { weekStartsAt, kind, goal: 29 })).data;
  async function add(device: string, stamp: string, rounds: number) {
    const id = await start(device);
    const result = await req(`/runs/${id}/result`, device, { ...wholeRun(rounds), attempted: rounds || 1 });
    assert.equal(result.status, 200);
    assert.equal(Object.hasOwn(result.data, 'previousWeekBest'), false);
    await pool.execute('UPDATE game_run SET finished_at=? WHERE id=?', [stamp, id]);
    return id;
  }
  await add(owner.device, '2020-12-27 15:59:59.999', 36);
  await add(owner.device, '2020-12-27 16:00:00.000', 24);
  await add(other.device, '2022-01-01 00:00:00', 48);
  await add(other.device, '2020-12-29 00:00:00', 48);
  const foreign = await add(owner.device, '2022-01-01 00:00:00', 48);
  await pool.execute("UPDATE game_run SET game_id='another-game' WHERE id=?", [foreign]);
  assert.equal((await read()).previousWeekBest, null);
  await add(owner.device, '2021-01-03 15:59:59.999', 12);
  const best = { monday: '2020-12-28', bestScore: 28 };
  assert.deepEqual((await read()).previousWeekBest, best);
  assert.equal((await pick('score')).previousWeekBest, null);
  assert.equal((await read()).previousWeekBest, null);
  assert.deepEqual((await pick(null)).previousWeekBest, best);
  const zero = await add(owner.device, '2021-01-03 16:00:00.000', 0);
  const room = await req(path + '/room', owner.mini, { room: 'home' });
  assert.deepEqual(room.data.previousWeekBest, { monday: '2021-01-04', bestScore: 0 });
  await pool.execute("UPDATE game_run SET status='void' WHERE id=?", [zero]);
  assert.deepEqual((await read()).previousWeekBest, best);
  const current = await add(owner.device, weekStartsAt.slice(0, 23).replace('T', ' '), 0);
  assert.equal((await read()).previousWeekBest, null);
  await pool.execute("UPDATE game_run SET status='void' WHERE id=?", [current]);
  assert.deepEqual((await read()).previousWeekBest, best);
});

test('weekly challenges persist, aggregate only current valid runs, and expire without leaking onto old replays', async () => {
  const owner = await player('weekly-choice');
  const path = `/games/${GAME_ID}/growth`, pick = (body: unknown) => req(path + '/challenge', owner.mini, body);
  const { weekStartsAt } = (await req(path, owner.mini)).data;
  const boss = { weekStartsAt, kind: 'boss', goal: 3 };
  const results = await Promise.all([pick(boss), pick(boss)]);
  for (const response of results) assert.deepEqual(response.data.challenge, { ...boss, value: 0 });
  const one = await start(owner.device), two = await start(owner.device);
  const settle = (id: string, rounds: number) => req(`/runs/${id}/result`, owner.device, wholeRun(rounds));
  assert.deepEqual((await settle(one, 12)).data.challenge, { ...boss, value: 1 });
  assert.deepEqual((await settle(two, 24)).data.challenge, { ...boss, value: 3 });
  assert.deepEqual((await settle(two, 24)).data.challenge, { ...boss, value: 3 });
  assert.deepEqual((await pick(boss)).data.challenge, { ...boss, value: 3 });
  const combo = { weekStartsAt, kind: 'combo', goal: 25 };
  assert.deepEqual((await pick(combo)).data.challenge, { ...combo, value: 24 });
  assert.deepEqual((await settle(one, 12)).data.challenge, { ...combo, value: 24 });
  const score = { weekStartsAt, kind: 'score', goal: 29 };
  await pick(score);
  assert.deepEqual((await settle(two, 24)).data.challenge, { ...score, value: 28 });
  await pool.execute("UPDATE game_run SET status='void' WHERE id=?", [two]);
  assert.deepEqual((await req(path, owner.mini)).data.challenge, { ...score, value: 14 });
  const previous = new Date(Date.parse(weekStartsAt) - 7 * 86400000).toISOString();
  const stamp = previous.slice(0, 23).replace('T', ' ');
  await pool.execute('UPDATE game_run SET finished_at=? WHERE id=?', [stamp, one]);
  assert.equal((await settle(one, 12)).data.challenge, undefined);
  await pool.execute('UPDATE game_weekly_challenge SET week_start=? WHERE user_id=?', [stamp, owner.user.id]);
  assert.equal((await req(path, owner.mini)).data.challenge, null);
  assert.equal((await pick({ ...boss, weekStartsAt: previous })).status, 409);
  assert.deepEqual((await pick({ ...boss, previous: null })).data.challenge, { ...boss, value: 0 });
  assert.equal((await pick({ kind: null, weekStartsAt })).data.challenge, null);
  assert.equal((await req(path, owner.mini)).data.challenge, null);
});

test('only one competing weekly edit can replace the same choice under the account lock', async () => {
  const owner = await player('competing-choices');
  const path = `/games/${GAME_ID}/growth`, pick = (body: unknown) => req(path + '/challenge', owner.mini, body);
  const { weekStartsAt } = (await req(path, owner.mini)).data;
  const previous = { kind: 'combo', goal: 10 };
  await pick({ ...previous, weekStartsAt });
  const edits = [{ kind: 'score', goal: 15, weekStartsAt, previous }, { kind: null, weekStartsAt, previous }];
  const responses = await Promise.all(edits.map(pick));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const winner = responses.findIndex(r => r.status === 200);
  assert.equal(responses[1 - winner].data.error.code, 'CHALLENGE_CHANGED');
  const expected = winner === 0 ? { kind: 'score', goal: 15, weekStartsAt, value: 0 } : null;
  assert.deepEqual((await req(path, owner.mini)).data.challenge, expected);
  assert.deepEqual((await pick(edits[winner])).data.challenge, expected);
});

test('room selection persists across workshop changes, migrations and level drops', async () => {
  const owner = await player('room-preference'), other = await player('room-other');
  const path = `/games/${GAME_ID}/growth`;
  const id = await start(owner.device);
  assert.equal((await req(`/runs/${id}/result`, owner.device, wholeRun(1320))).status, 200);
  assert.equal((await req(path + '/room', owner.mini, { room: 'reef' })).data.room, 'reef');
  assert.equal((await req(path + '/upgrade', owner.mini, { previous: '', part: 'P' })).data.room, 'reef');
  await migrate(store);
  assert.equal((await req(path, owner.mini)).data.room, 'reef');
  assert.equal((await req(path, other.mini)).data.room, 'home');
  await pool.execute("UPDATE game_run SET status='void' WHERE id=?", [id]);
  assert.equal((await req(path + '/title', owner.mini, { titleId: 'debut' })).data.room, 'home');
  assert.equal((await req(path + '/room', owner.mini, { room: 'orbit' })).status, 409);
  const next = await start(owner.device);
  await req(`/runs/${next}/result`, owner.device, wholeRun(1320));
  assert.equal((await req(path, owner.mini)).data.room, 'reef');
});

test('weekly goal report includes nonplayers, counts owners once and reflects cancellation', async () => {
  const { readFile } = await import('node:fs/promises');
  const sql = await readFile(new URL('../../../../scripts/weekly-challenges.sql', import.meta.url), 'utf8');
  const a = await player('report-active'), b = await player('report-inactive');
  const { weekStartsAt } = await store.progress(a.user.id);
  const pick = (id: string, kind: 'boss' | null) => store.progress(id, {
    challenge: kind ? { kind, goal: 2, weekStartsAt } : { kind: null, weekStartsAt },
  });
  await pick(a.user.id, 'boss');
  await pick(b.user.id, 'boss');
  for (let n = 0; n < 2; n++) {
    const id = await start(a.device);
    assert.equal((await req('/runs/' + id + '/result', a.device, wholeRun(12))).status, 200);
  }
  const summary = async () => {
    const row = (await store.rows(sql)).find(r => r.appid === appId && r.kind === 'boss');
    return [row?.selected, row?.no_run_this_week, row?.reached_now, row?.reached_pct].map(Number);
  };
  assert.deepEqual(await summary(), [2, 1, 1, 50]);
  await pick(b.user.id, null);
  assert.deepEqual(await summary(), [1, 0, 1, 100]);
});

test('minimal event writes are idempotent across concurrent mini calls and account deletion cascades', async () => {
  const owner = await player('play-events'), path = `/games/${GAME_ID}/play-events`;
  await store.unbindDevice(owner.user.id, (await store.session(hash(owner.mini)))!);
  const responses = await Promise.all(Array.from({ length: 8 }, () => req(path, owner.mini, { event: 'board_more' })));
  for (const response of responses) assert.deepEqual(response, { status: 200, data: { ok: true } });
  const events = () => store.rows('SELECT * FROM game_play_event WHERE user_id=?', [owner.user.id]);
  const rows = await events();
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['event', 'event_day', 'first_at', 'user_id']);
  assert.equal(rows[0].event, 'board_more');
  await pool.execute('DELETE FROM game_session WHERE user_id=?', [owner.user.id]);
  await pool.execute('DELETE FROM game_user WHERE id=?', [owner.user.id]);
  assert.deepEqual(await events(), []);
});

test('event day rolls at Beijing midnight, retains earliest UTC time and purges only dates older than 90 days', async () => {
  // Shadow the real table on one dedicated connection. Cleanup must never
  // affect unrelated records or leave the artificial clock in the pool.
  const db = await pool.getConnection();
  try {
    await db.query(`CREATE TEMPORARY TABLE game_play_event (
      user_id bigint unsigned, event_day date, event varchar(16), first_at datetime(3),
      PRIMARY KEY (event_day,event,user_id))`);
    await db.query("SET time_zone='-05:00'");
    const setClock = (utc: string) => db.query('SET timestamp=?', [Date.parse(utc) / 1000]);
    await setClock('2026-12-31T15:59:59.999Z');
    await recordPlayEvent(db, '1', 'home_view');
    await setClock('2026-12-31T16:00:01.000Z');
    await recordPlayEvent(db, '1', 'home_view');
    await setClock('2026-12-31T16:00:00.000Z');
    await recordPlayEvent(db, '1', 'home_view');
    await setClock('2026-12-31T16:00:02.000Z');
    await recordPlayEvent(db, '1', 'home_view');
    const days = () => store.rows(`SELECT event_day,LEFT(DATE_FORMAT(first_at,'%Y-%m-%d %H:%i:%s.%f'),23) AS first_at
      FROM game_play_event ORDER BY event_day`, [], db);
    assert.deepEqual(await days(), [
      { event_day: '2026-12-31', first_at: '2026-12-31 15:59:59.999' },
      { event_day: '2027-01-01', first_at: '2026-12-31 16:00:00.000' },
    ]);
    await db.query(`INSERT INTO game_play_event (user_id,event_day,event,first_at)
      WITH RECURSIVE ids(n) AS (SELECT 2 UNION ALL SELECT n+1 FROM ids WHERE n<1001)
      SELECT n,'2026-12-31','home_view','2026-12-31 00:00:00' FROM ids`);
    await setClock('2027-03-30T15:59:59.999Z');
    assert.equal(await purgePlayEvents(db), 0);
    await setClock('2027-03-30T16:00:00.000Z');
    assert.equal(await purgePlayEvents(db), 1001);
    assert.deepEqual(await days(), [{ event_day: '2027-01-01', first_at: '2026-12-31 16:00:00.000' }]);
    assert.equal(await purgePlayEvents(db), 0);
  } finally { db.destroy(); }
});
