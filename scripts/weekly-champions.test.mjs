import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';

const mysql = createRequire(new URL('../apps/api/package.json', import.meta.url))('mysql2/promise');
const sql = await readFile(new URL('./weekly-champions.sql', import.meta.url), 'utf8');

test('weekly champion review uses closed Beijing weeks and all public ties without contact data', async t => {
  const db = await mysql.createConnection({
    host: '127.0.0.1', port: 13316, database: 'leqi_test', user: 'leqi_test',
    password: 'disposable-test-password', supportBigNumbers: true, dateStrings: true,
  });
  t.after(() => db.end());
  // Shadow all data for this connection only. A disconnect removes every fixture.
  await db.query('CREATE TEMPORARY TABLE game_user(id BIGINT UNSIGNED PRIMARY KEY, appid VARCHAR(32))');
  await db.query('CREATE TEMPORARY TABLE game_admin_authority(user_id BIGINT UNSIGNED, appid VARCHAR(32), active BOOLEAN)');
  await db.query('CREATE TEMPORARY TABLE game_run(user_id BIGINT UNSIGNED, game_id VARCHAR(64), status VARCHAR(16), score BIGINT UNSIGNED, finished_at DATETIME(3))');
  const large = '9007199254740993';
  await db.query("INSERT INTO game_user VALUES (1,'a'),(2,'a'),(3,'a'),(4,'b'),(5,'c'),(?,'a')", [large]);
  await db.query("INSERT INTO game_admin_authority VALUES (3,'a',1),(4,'b',0),(1,'other',1)");
  const start = '2020-12-27 16:00:00.000', end = '2021-01-03 16:00:00.000';
  const add = (id, score, when = start, status = 'finished', game = 'leqi-manufacturing') =>
    db.execute('INSERT INTO game_run VALUES (?,?,?,?,?)', [id, game, status, score, when]);
  await add(1, 42);
  await add(1, 42);
  await add(large, 42, '2021-01-03 15:59:59.999');
  await add(2, 40);
  await add(2, 41);
  await add(2, 99, '2020-12-27 15:59:59.999');
  await add(2, 100, end);
  await add(3, 101);
  await add(4, 102);
  await add(5, 103, start, 'void');
  await add(5, 104, start, 'started');
  await add(5, 105, start, 'finished', 'other');
  await add(5, 0, '2020-12-14 00:00:00.000');
  await db.query("SET time_zone='-05:00'");
  // Exactly Beijing Monday 00:00. The completed week spans two calendar years.
  await db.query('SET timestamp=1609689600');
  const review = async monday => {
    if (monday !== undefined) await db.execute('SET @week_monday=?', [monday]);
    return (await db.query(sql))[0];
  };
  const tied = ['1', large].map(user_id => ({
    status: 'champion', week_monday: '2020-12-28', user_id, score: 42, champion_count: 2,
  }));
  assert.deepEqual(await review(), tied);
  assert.deepEqual(await review('2020-12-28'), tied);
  assert.deepEqual(await review('2020-12-14'), [
    { status: 'champion', week_monday: '2020-12-14', user_id: '5', score: 0, champion_count: 1 },
  ]);
  const none = (status, week_monday) => [{ status, week_monday, user_id: null, score: null, champion_count: 0 }];
  assert.deepEqual(await review('2020-12-07'), none('no_scores', '2020-12-07'));
  for (const day of ['2021-01-04', '2021-01-11']) assert.deepEqual(await review(day), none('unfinished_week', day));
  for (const day of ['', '2020-12-29', '2020-2-03', '2021-02-29', '2020-00-01', "x' OR 1=1", '2020-12-28 '])
    assert.deepEqual(await review(day), none('invalid_week', null));
  await db.query("UPDATE game_run SET status='void' WHERE user_id=1");
  assert.deepEqual(await review(null), [{ ...tied[1], champion_count: 1 }]);
  await db.query('SET timestamp=1609689599');
  assert.deepEqual(await review('2020-12-28'), none('unfinished_week', '2020-12-28'));
  assert.equal((await review(null))[0].week_monday, '2020-12-21');
});
