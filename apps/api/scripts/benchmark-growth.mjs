// Run with Node 24 against the migrated, disposable compose.test.yml MySQL.
// Scratch tables are necessary because MySQL cannot reopen a TEMPORARY table
// twice in the same query. Never touch game data or expose production options.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import mysql from 'mysql2/promise';
import { GAME_ID, weekWindow } from '../src/domain.ts';
import { MysqlStore } from '../src/store.ts';

const variant = process.argv[2] ?? 'cover';
assert.ok(['short', 'cover', 'unhinted'].includes(variant));
const db = await mysql.createConnection({
  host: '127.0.0.1', port: 13316, database: 'leqi_test', user: 'leqi_test',
  password: 'disposable-test-password', timezone: 'Z', dateStrings: true, bigNumberStrings: true, supportBigNumbers: true,
});
const prefix = 'bench_' + randomBytes(6).toString('hex') + '_';
const runs = prefix + 'game_run', choices = prefix + 'game_weekly_challenge';
const created = [];
const stats = values => {
  const sorted = [...values].sort((a, b) => a - b);
  return [0.5, 0.95].map(p => sorted[Math.ceil(p * sorted.length) - 1].toFixed(3)).join(' / ');
};
try {
  const [[server]] = await db.query('SELECT VERSION() AS version, @@version_compile_machine AS arch, UTC_TIMESTAMP(3) AS stamp');
  const window = weekWindow(Date.parse(server.stamp.replace(' ', 'T') + 'Z'));
  const start = window.start.slice(0, 23).replace('T', ' ');
  console.log({ node: process.version, ...server, variant, prefix });
  for (const source of ['game_run', 'game_weekly_challenge']) {
    await db.query(`CREATE TABLE ${prefix + source} LIKE ${source}`);
    created.push(prefix + source);
  }
  const [indexes] = await db.query(`SHOW INDEX FROM ${runs}`);
  if (indexes.some(row => row.Key_name === 'ix_runs_growth')) await db.query(`ALTER TABLE ${runs} DROP INDEX ix_runs_growth`);
  // Twelve established players and one new player. For established players
  // the latest 120 runs belong to this week, then twenty per prior day.
  await db.execute(`INSERT INTO ${runs}
      (id,user_id,session_hash,game_id,status,score,attempted,cleared,boss_cleared,max_combo,perfects,finished_at)
    WITH RECURSIVE digits(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM digits WHERE n<9),
      players(uid) AS (SELECT 1 UNION ALL SELECT uid+1 FROM players WHERE uid<13),
      seq(i) AS (SELECT a.n+10*b.n+100*c.n+1000*d.n FROM digits a,digits b,digits c,digits d)
    SELECT MD5(CONCAT(uid,':',i)),uid,REPEAT('0',64),?,'finished',14*(1+MOD(i,8)),12*(1+MOD(i,8)),
      12*(1+MOD(i,8)),1+MOD(i,8),12*(1+MOD(i,8)),MOD(i,12),
      DATE_ADD(?,INTERVAL IF(i<120,i*300,-(i-119)*4320) SECOND)
    FROM players CROSS JOIN seq WHERE uid<13 OR i<20`, [GAME_ID, start]);
  await db.execute(`INSERT INTO ${choices} (user_id,week_start,kind,goal) VALUES (1,?,'boss',999),(13,?,'boss',999)`, [start, start]);
  const indexBytes = async () => {
    await db.query(`ANALYZE TABLE ${runs},${choices}`);
    const [[size]] = await db.query('SELECT index_length AS bytes FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?', [runs]);
    return Number(size.bytes);
  };
  await db.query('SET SESSION information_schema_stats_expiry=0');
  const before = await indexBytes();
  const columns = 'user_id,game_id,status,finished_at' + (variant !== 'short' ? ',cleared,boss_cleared,perfects,max_combo,score' : '');
  await db.query(`ALTER TABLE ${runs} ADD INDEX ix_runs_growth (${columns}) INVISIBLE`);
  console.log('Index columns:', columns, 'secondary index bytes before / after:', before, await indexBytes());
  const store = new MysqlStore(db);
  let explain = false, mode = 0;
  store.rows = async (sql, args) => {
    // Prepare separate statements: invisible-index eligibility is captured at prepare time.
    if (!mode || variant !== 'cover') sql = sql.replace('/*+ INDEX(game_run ix_runs_growth) */ ', '');
    const query = `/* mode ${mode} */ ` + sql.replace(/\b(game_run|game_weekly_challenge)\b/g, prefix + '$1');
    if (explain) {
      const [[plan]] = await db.execute('EXPLAIN FORMAT=TREE ' + query, args);
      console.log(plan.EXPLAIN.split('\n').filter(line => /index|scan|no matching/i.test(line)).map(line => line.trim()).join('\n'));
    }
    return (await db.execute(query, args))[0];
  };
  const [[ids]] = await db.query("SELECT MD5('1:0') AS a,MD5('2:0') AS b,MD5('13:0') AS c");
  const cases = {
    growth: () => store.growth('1', db, Date.parse(window.start)),
    challenge: () => store.resultChallenge('1', ids.a, window),
    noChoice: () => store.resultChallenge('2', ids.b, window),
    newGrowth: () => store.growth('13', db, Date.parse(window.start)),
    newChallenge: () => store.resultChallenge('13', ids.c, window),
  };
  const selectIndex = enabled => {
    mode = Number(enabled);
    return db.query("SET SESSION optimizer_switch='use_invisible_indexes=" + (enabled ? 'on' : 'off') + "'");
  };
  for (const [name, read] of Object.entries(cases)) {
    console.log(name);
    explain = true;
    await selectIndex(false);
    const baseline = await read();
    await selectIndex(true);
    assert.deepEqual(await read(), baseline);
    explain = false;
    if (name === 'growth') { assert.equal(baseline.all.runs, 10000); assert.equal(baseline.week.runs, 120); }
    if (name === 'challenge') assert.equal(baseline.value, 540);
    if (name === 'noChoice') assert.equal(baseline, null);
    const samples = [[], []];
    for (let i = 0; i < 55; i++) {
      for (const enabled of [i % 2, 1 - i % 2]) {
        await selectIndex(enabled);
        const startTime = performance.now();
        const value = await read();
        const ms = performance.now() - startTime;
        assert.deepEqual(value, baseline);
        if (i >= 5) samples[enabled].push(ms);
      }
    }
    console.log(name, 'p50 / p95 ms', ...samples.map(stats));
  }
} finally {
  try {
    for (const table of created.reverse()) await db.query(`DROP TABLE ${table}`);
    console.log('Removed scratch tables', prefix);
  } finally { await db.end(); }
}
