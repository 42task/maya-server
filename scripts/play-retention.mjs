import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const retentionFields = ['observed_from', 'until_exclusive', 'd0', 'cohort', 'metric', 'eligible_count', 'matched_count', 'pct'];
const likeFields = ['observed_from', 'until_exclusive', 'day_bj', 'new_likes', 'receivers', 'likers'];
const returnFields = ['observed_from', 'until_exclusive', 'monday', 'segment', 'eligible_count', 'matched_count', 'pct', 'small_sample'];
const dayMs = 86400000;

class InputError extends Error {}

function day(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString().slice(0, 10) !== value) throw new InputError('请使用有效日期 YYYY-MM-DD');
  return Date.parse(value);
}

export function report(db, from, until) {
  return snapshot(db, from, until, './play-retention.sql', retentionFields);
}

export function likesReport(db, from, until) {
  return snapshot(db, from, until, './daily-likes.sql', likeFields);
}

export function weeklyReturnReport(db, from, until) {
  return snapshot(db, from, until, './weekly-return.sql', returnFields);
}

async function snapshot(db, from, until, file, fields) {
  const sql = await readFile(new URL(file, import.meta.url), 'utf8');
  await db.query('START TRANSACTION READ ONLY, WITH CONSISTENT SNAPSHOT');
  try {
    const [[{ today }]] = await db.query("SELECT DATE_FORMAT(UTC_TIMESTAMP()+INTERVAL 8 HOUR,'%Y-%m-%d') AS today");
    const end = until ?? today;
    if (day(from) < day(today) - 89 * dayMs || day(from) >= day(end) || day(end) > day(today))
      throw new InputError('起始日须在最近 90 天内，早于截止日。截止日不得晚于北京时间今天。');
    await db.execute('SET @from_day=?, @until_day=?', [from, end]);
    const [rows] = await db.query(sql);
    return rows.map(row => Object.fromEntries(fields.map(field => [field, row[field]])));
  } finally { await db.rollback(); }
}

async function main() {
  const args = process.argv.slice(2);
  const mode = args[0]?.startsWith('--') ? args.shift() : '';
  const [run, fields] = mode === '--likes' ? [likesReport, likeFields]
    : mode === '--weekly-return' ? [weeklyReturnReport, returnFields] : [report, retentionFields];
  if (!['', '--likes', '--weekly-return'].includes(mode) || args.length < 1 || args.length > 2) throw new InputError('用法：node scripts/play-retention.mjs [--likes|--weekly-return] 起始日 [截止日，不含]');
  const mysql = createRequire(new URL('../apps/api/package.json', import.meta.url))('mysql2/promise');
  const db = await mysql.createConnection({
    host: '127.0.0.1', port: Number(process.env.REPORT_DB_PORT || 13316),
    database: process.env.REPORT_DB_NAME || 'leqi_test', user: process.env.REPORT_DB_USER || 'leqi_test',
    password: process.env.REPORT_DB_PASSWORD ?? 'disposable-test-password', dateStrings: true, timezone: 'Z',
    supportBigNumbers: true, bigNumberStrings: true, connectTimeout: 5000,
  });
  try {
    const rows = await run(db, ...args);
    console.log(fields.join('\t'));
    for (const row of rows) console.log(fields.map(field => row[field]).join('\t'));
  } finally { await db.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    // Do not print connection strings, database errors, SQL or credentials.
    console.error(error instanceof InputError ? error.message : '报告读取失败，请检查本地只读连接、表结构和权限。');
    process.exitCode = 1;
  });
}
