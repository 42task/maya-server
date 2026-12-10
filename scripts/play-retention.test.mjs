import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { report, likesReport, weeklyReturnReport } from './play-retention.mjs';

const mysql = createRequire(new URL('../apps/api/package.json', import.meta.url))('mysql2/promise');
const from = '2020-12-28';
const utc = (day, ms = 0) => new Date(Date.parse(from + 'T00:00:00+08:00') + day * 86400000 + ms)
  .toISOString().slice(0, 23).replace('T', ' ');
const date = day => new Date(Date.parse(from) + day * 86400000).toISOString().slice(0, 10);

async function fixture(t) {
  const connection = await mysql.createConnection({
    host: '127.0.0.1', port: Number(process.env.RETENTION_TEST_PORT || 13316), database: 'leqi_test', user: 'leqi_test',
    password: 'disposable-test-password', dateStrings: true, timezone: 'Z',
  });
  // MySQL cannot reopen a temporary table across repeated CTE references.
  // Rewrite all fixture and report table references to unique isolated names.
  const prefix = 'retention_' + randomBytes(6).toString('hex') + '_';
  const rename = sql => sql.replace(/\bgame_(user|admin_authority|run|share_like)\b/g, name => prefix + name);
  const db = {
    query: (sql, args) => connection.query(rename(sql), args),
    execute: (sql, args) => connection.execute(rename(sql), args),
    rollback: () => connection.rollback(),
  };
  t.after(async () => {
    const tables = ['user', 'admin_authority', 'run', 'share_like'].map(name => prefix + 'game_' + name);
    try { await connection.query('DROP TABLE IF EXISTS ' + tables.join(',')); }
    finally { await connection.end(); }
  });
  await db.query("SET time_zone='-05:00'");
  await db.query('SET timestamp=' + Date.parse(utc(15).replace(' ', 'T') + 'Z') / 1000);
  await db.query('CREATE TABLE game_user(id INT PRIMARY KEY, appid VARCHAR(32))');
  await db.query('CREATE TABLE game_admin_authority(user_id INT, appid VARCHAR(32), active BOOLEAN)');
  await db.query('CREATE TABLE game_run(user_id INT, game_id VARCHAR(64), status VARCHAR(16), finished_at DATETIME(3))');
  await db.query("INSERT INTO game_user VALUES (1,'a'),(2,'a'),(3,'a'),(4,'a'),(5,'a'),(6,'a'),(7,'a'),(8,'b'),(9,'a')");
  await db.query("INSERT INTO game_admin_authority VALUES (7,'a',1),(8,'b',0),(2,'other',1)");
  return db;
}

test('Beijing first settlements, exact return days, inactivity and complete observation windows', async t => {
  const db = await fixture(t);
  const play = (id, day, ms = 0, status = 'finished', game = 'leqi-manufacturing') =>
    db.execute('INSERT INTO game_run VALUES (?,?,?,?)', [id, game, status, utc(day, ms)]);
  for (const admin of [7, 8]) await play(admin, 0);
  await play(1, 0); await play(1, 1); await play(1, 7); await play(1, 7, 1000);
  await play(2, -120); await play(2, 0); await play(2, 14, 86399999);
  await play(3, 0, 1, 'void'); await play(3, 0, 2, 'started'); await play(3, 0, 3, 'finished', 'other');
  await play(4, 0); await play(4, 8);
  await play(5, 0); await play(5, 15); // Exact cutoff is excluded.
  await play(6, 0, 86399999); await play(6, 2);
  await play(9, 14); // No complete return window.
  const rows = await report(db, from);
  assert.deepEqual(rows, await report(db, from, date(15)));
  assert.ok(rows.every(row => row.until_exclusive === date(15) && row.observed_from === from));
  assert.deepEqual(Object.keys(rows[0]), ['observed_from','until_exclusive','d0','cohort','metric','eligible_count','matched_count','pct']);
  const get = (cohort, metric, day = 0, data = rows) =>
    data.find(row => row.d0 === date(day) && row.cohort === cohort && row.metric === metric);
  const check = (cohort, metric, denominator, hits) => {
    const row = get(cohort, metric);
    assert.ok(row, cohort + '/' + metric);
    assert.deepEqual([+row.eligible_count, +row.matched_count, +row.pct], [denominator, hits, Math.round(10000 * hits / denominator) / 100]);
  };
  check('first_run', 'play_d1', 4, 1);
  check('first_run', 'play_d7', 4, 1);
  check('first_run', 'play_d1_7', 4, 2);
  check('active_day', 'inactive_d1_7', 5, 3);
  check('inactive', 'play_d8_14', 3, 2);
  assert.equal(rows.some(row => row.d0 === date(14)), false);
  assert.equal(get('first_run', 'play_d1', 1), undefined);
  assert.deepEqual(new Set(rows.map(row => row.metric)),
    new Set(['play_d1', 'play_d7', 'play_d1_7', 'inactive_d1_7', 'play_d8_14']));
  for (const [days, cohort, metric] of [[1,'first_run','play_d1'],
    [7,'first_run','play_d7'], [14,'inactive','play_d8_14']]) {
    assert.equal(get(cohort, metric, 0, await report(db, from, date(days))), undefined);
    assert.ok(get(cohort, metric, 0, await report(db, from, date(days + 1))));
  }
  for (const [start, end] of [[date(15-90), undefined], [from, date(16)], [from, from], ['2021-02-29', undefined]])
    await assert.rejects(report(db, start, end), /日期|起始日/);
  await report(db, date(15-89));
});

test('daily likes use the first timestamp, include quiet days and exclude admins on either side', async t => {
  const db = await fixture(t);
  await db.query('CREATE TABLE game_share_like(owner_id INT, liker_id INT, created_at DATETIME(3), PRIMARY KEY(owner_id,liker_id))');
  await db.query("INSERT INTO game_user VALUES (10,'b')");
  const like = (owner, liker, day, ms) => db.execute(
    'INSERT INTO game_share_like VALUES (?,?,?) ON DUPLICATE KEY UPDATE owner_id=owner_id',
    [owner, liker, utc(day, ms)]);
  await like(1, 2, 0);
  await like(1, 2, 1); // No new like on a later day.
  await like(1, 3, 0, 86399999);
  await like(4, 3, 0);
  await like(4, 2, 2);
  await like(1, 5, 0, -1);
  await like(1, 6, 3);
  await like(7, 1, 1);
  await like(10, 8, 1);
  await like(1, 10, 1);
  await like(1, 1, 1);
  const rows = await likesReport(db, from, date(3));
  assert.deepEqual(rows, [[3,2,2], [0,0,0], [1,1,1]].map(([new_likes, receivers, likers], day) => ({
    observed_from: from, until_exclusive: date(3), day_bj: date(day), new_likes, receivers, likers,
  })));
  assert.equal((await likesReport(db, from)).at(-1).day_bj, date(14));
  await assert.rejects(likesReport(db, from, date(16)), /截止日/);
});

test('complete Beijing weeks include silent players, prior history and first-time players only from the next week', async t => {
  const db = await fixture(t);
  const play = (id, day, ms = 0, status = 'finished', game = 'leqi-manufacturing') =>
    db.execute('INSERT INTO game_run VALUES (?,?,?,?)', [id, game, status, utc(day, ms)]);
  await play(1,-130); await play(1,0,-1); await play(1,6,86399999); await play(1,7);
  await play(2,-130); await play(2,7); await play(2,8);
  await play(3,0); // New this week, then silent.
  await play(4,-1); await play(4,0,0,'void'); await play(4,7,0,'finished','other');
  await play(5,-1,0,'started');
  await play(7,-1); await play(8,-1);
  const rows = await weeklyReturnReport(db,from);
  assert.deepEqual(rows.map(r => [r.monday,r.segment,+r.eligible_count,+r.matched_count,+r.pct,+r.small_sample]), [
    [date(0),'consecutive',2,1,50,1], [date(0),'gap',1,0,0,1],
    [date(7),'consecutive',2,1,50,1], [date(7),'gap',2,1,50,1],
  ]);
  assert.ok(rows.every(r => r.observed_from === from && r.until_exclusive === date(15)));
  assert.deepEqual(Object.keys(rows[0]), ['observed_from','until_exclusive','monday','segment','eligible_count','matched_count','pct','small_sample']);
  assert.deepEqual(await weeklyReturnReport(db,date(1),date(13)),[]);
  const second = await weeklyReturnReport(db,date(1),date(14));
  assert.deepEqual(second.map(({segment,eligible_count,matched_count}) => [segment,+eligible_count,+matched_count]),
    [['consecutive',2,1],['gap',2,1]]);
  assert.equal((await weeklyReturnReport(db,from,date(7))).length,2);
  for (let id = 10; id < 18; id++) {
    await db.execute("INSERT INTO game_user VALUES (?,'a')",[id]);
    await play(id,-1);
  }
  const [ten] = await weeklyReturnReport(db,from,date(7));
  assert.deepEqual([+ten.eligible_count,+ten.matched_count,+ten.pct,+ten.small_sample],[10,1,10,0]);
});
