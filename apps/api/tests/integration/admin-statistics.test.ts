import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import mysql from 'mysql2/promise';
import { adminStatistics, statisticsRange } from '../../src/admin-statistics.ts';
import { GAME_ID } from '../../src/domain.ts';
import { GameplayTelemetryStore, telemetryBatch } from '../../src/gameplay-telemetry.ts';
import { migrate } from '../../src/migrate.ts';
import { MysqlStore } from '../../src/store.ts';

const host = process.env.TEST_MYSQL_HOST || '127.0.0.1';
const database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host));
assert.equal(database, 'leqi_test');
const pool = mysql.createPool({ host, database, port: Number(process.env.TEST_MYSQL_PORT || 13316),
  user: process.env.TEST_MYSQL_USER || 'leqi_test', password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password',
  timezone: 'Z', dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, connectTimeout: 2000 });
const store = new MysqlStore(pool);
const telemetry = new GameplayTelemetryStore(store);
const id = () => randomBytes(16).toString('hex');
const app = id(), other = id();
const users: string[] = [];
let today: number;
const date = (offset: number) => new Date(today + offset * 86400000).toISOString().slice(0, 10);
const midnight = (offset: number, ms = 0) => new Date(Date.parse(date(offset) + 'T00:00:00+08:00') + ms);
const report = (start: number, end: number) => adminStatistics(store, app,
  statisticsRange({ from: date(start), to: date(end) }, midnight(0).getTime()));

before(async () => {
  const [row] = await store.rows('SELECT DATABASE() db, DATE(UTC_TIMESTAMP() + INTERVAL 8 HOUR) today');
  assert.equal(row.db, 'leqi_test');
  today = Date.parse(row.today);
  await migrate(store);
});
after(async () => {
  try {
    await pool.execute('DELETE FROM game_telemetry_batch WHERE appid IN (?,?)', [app, other]);
    await pool.execute('DELETE FROM game_admin_authority WHERE appid=?', [app]);
    for (const user of users) {
      for (const table of ['game_play_event', 'game_run', 'game_session'])
        await pool.execute('DELETE FROM ' + table + ' WHERE user_id=?', [user]);
      await pool.execute('DELETE FROM game_user WHERE id=?', [user]);
    }
  } finally { await pool.end(); }
});

async function batch(play: string, received: Date, events: unknown[], appId = app, mode = 1) {
  const value = telemetryBatch({ v: 1, id: id(), play, build: 'statistics-test', mode, events });
  await telemetry.save(appId, value);
  await pool.execute('UPDATE game_telemetry_batch SET received_at=? WHERE appid=? AND batch_id=?', [received, appId, value.id]);
}

test('glasses joins late and reordered batches before filtering each Beijing start day, without mixing apps or modes', async () => {
  const play = id();
  const start = [1, 1, 'tiles', 3, 2, 1, 11], result = [2, 1, 2, 10, 4, 1, 3];
  await batch(play, midnight(-4, -1), [[0], result]);
  await batch(play, midnight(-4), [start, [3, 1]]);
  await batch(play, midnight(-3), [[0], start, result, [3, 1], [4, 1], [5, 0]]);
  await batch(play, midnight(-4), [[0], start, [5, 1]], other);
  await batch(play, midnight(-3), [[0], start], app, 2);
  await batch(id(), midnight(-4), [result, [5, 1]]); // Orphan receipts have no attributable start.
  await batch(id(), midnight(-32), [[0], start]); // Expired even if the prune job has not run.

  const first = (await report(-5, -5)).glasses;
  assert.deepEqual(first.daily, [{ day: date(-5), plays: 1, attempts: 0 }]);
  assert.deepEqual(first.modes, [{ build: 'statistics-test', mode: 1, started: 1, firstAttempt: 1, firstResult: 1,
    naturalEnd: 1, quit: 0, unknown: 0 }]);
  assert.deepEqual(first.stages, []);
  const next = (await report(-4, -4)).glasses;
  assert.deepEqual(next, { plays: 0, attempts: 1, daily: [{ day: date(-4), plays: 0, attempts: 1 }], modes: [],
    stages: [{ build: 'statistics-test', mode: 1, stage: 3, gameKey: 'tiles', tier: 2, attempts: 1,
      passed: 1, failed: 0, timedOut: 0, abandoned: 0, unknown: 0, helped: 1, replayed: 1 }], truncated: false });
  const later = (await report(-3, -3)).glasses;
  assert.equal(later.plays, 1);
  assert.equal(later.attempts, 1);
  assert.equal(later.modes[0].unknown, 1);
  assert.equal(later.stages[0].unknown, 1);
  assert.equal((await report(-32, -32)).glasses.plays, 0);
});

async function player(appId = app) {
  const user = (await store.login(appId, id())).id;
  users.push(user);
  const token = id() + id();
  await pool.execute("INSERT INTO game_session(token_hash,kind,user_id,expires_at) VALUES (?,'device',?,?)",
    [token, user, midnight(1)]);
  return {
    user,
    visit: (day: number, event = 'home_view') => pool.execute(
      'INSERT INTO game_play_event(user_id,event_day,event,first_at) VALUES (?,?,?,?)', [user, date(day), event, midnight(day)]),
    run: (day: number, status = 'finished', game = GAME_ID, ms = 0) => pool.execute(
      'INSERT INTO game_run(id,user_id,session_hash,game_id,status,finished_at) VALUES (?,?,?,?,?,?)',
      [id(), user, token, game, status, midnight(day, ms)])
  };
}

test('mini counts distinct visitors, excludes other apps and permanent admins, and follows valid cohorts beyond the report', async () => {
  const a = await player(), b = await player(), old = await player(), admin = await player(), foreign = await player(other);
  await pool.execute('INSERT INTO game_admin_authority(appid,user_id,active) VALUES (?,?,0)', [app, admin.user]);
  for (const excluded of [admin, foreign]) {
    await excluded.visit(-9, 'album_open');
    await excluded.run(-9);
    await excluded.run(-8);
  }
  await a.visit(-10); await a.visit(-9); await a.visit(-9, 'board_view'); await a.visit(-8);
  await b.visit(-9);
  await old.run(-11); await old.run(-9);
  await a.run(-12, 'void'); await a.run(-11, 'finished', 'other-game');
  await a.run(-9); await a.run(-8, 'finished', GAME_ID, -1); // Still the first day in Beijing.
  await a.run(-8); await a.run(-8); await a.run(-2); // Repeated returns count once.
  await b.run(-9); await b.run(-8, 'void'); await b.run(-2, 'finished', 'other-game');
  const mini = (await report(-10, -9)).mini;
  assert.equal(mini.users, 2);
  assert.equal(mini.events, 4);
  assert.deepEqual(mini.daily, [{ day: date(-10), users: 1, events: 1 }, { day: date(-9), users: 2, events: 3 }]);
  assert.deepEqual(mini.byEvent.sort((a,b) => a.event.localeCompare(b.event)), [
    { event: 'board_view', users: 1, events: 1 }, { event: 'home_view', users: 2, events: 3 }
  ]);
  assert.deepEqual(mini.retention, [{ day: date(-9), players: 2, d1: 1, d7: 1 }]);
});

test('zero-score first settlements qualify; completed empty returns are zero, today and future windows stay null', async () => {
  const mature = await player(), seventhToday = await player(), firstToday = await player();
  await mature.run(-8);
  await seventhToday.run(-7); await seventhToday.run(0);
  await firstToday.run(-1); await firstToday.run(0);
  assert.deepEqual((await report(-8, -1)).mini.retention, [
    { day: date(-8), players: 1, d1: 0, d7: 0 },
    { day: date(-7), players: 1, d1: 0, d7: null },
    { day: date(-1), players: 1, d1: null, d7: null }
  ]);
});

test('all result codes, missing outcomes and quit remain distinct; limiting stage details preserves complete totals', async () => {
  const play = id();
  const events: number[][] = [[0], [3, 0]];
  const attempts: (number | string)[][] = [];
  for (let n = 1; n <= 6; n++) {
    attempts.push([1, n, 'tiles', 1, 0, n, 1]);
    if (n <= 5) attempts.push([2, n, n - 1, 10, 4, 1, 0]);
  }
  // 501 distinct stages fit in 13 ordinary bounded batches.
  for (let stage = 2; stage <= 501; stage++)
    attempts.push([1, stage + 5, 'tiles', stage, 0, 1, 1]);
  const receipts = [...events, ...attempts, [5, 1]];
  for (let i = 0; i < receipts.length; i += 40)
    await batch(play, midnight(-14), receipts.slice(i, i + 40));
  const { glasses } = await report(-14, -14);
  assert.equal(glasses.truncated, true);
  assert.equal(glasses.stages.length, 500);
  assert.equal(glasses.attempts, 506);
  assert.deepEqual(glasses.daily, [{ day: date(-14), plays: 1, attempts: 506 }]);
  assert.deepEqual(glasses.modes, [{ build: 'statistics-test', mode: 1, started: 1, firstAttempt: 1, firstResult: 1,
    naturalEnd: 0, quit: 1, unknown: 0 }]);
  assert.deepEqual(glasses.stages.find(row => row.stage === 1), {
    build: 'statistics-test', mode: 1, stage: 1, gameKey: 'tiles', tier: 0, attempts: 6,
    passed: 2, failed: 1, timedOut: 1, abandoned: 1, unknown: 1, helped: 0, replayed: 0
  });
});
