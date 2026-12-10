import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, afterEach, before, test } from 'node:test';
import mysql from 'mysql2/promise';
import { adminStatistics, statisticsRange } from '../../src/admin-statistics.ts';
import { GAME_ID } from '../../src/domain.ts';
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
afterEach(async () => {
  await pool.execute('DELETE FROM game_admin_authority WHERE appid=?', [app]);
  // Remove replies before parents and both sides of cross-app likes before deleting users.
  for (const user of users) {
    await pool.execute('DELETE FROM game_design_feedback WHERE user_id=? AND parent_id IS NOT NULL', [user]);
    await pool.execute('DELETE FROM game_share_like WHERE liker_id=? OR owner_id=?', [user, user]);
  }
  for (const user of users) {
    for (const table of ['game_design_feedback', 'game_achievement', 'game_run', 'game_session'])
      await pool.execute('DELETE FROM ' + table + ' WHERE user_id=?', [user]);
    await pool.execute('DELETE FROM game_user WHERE id=?', [user]);
  }
  users.length = 0;
});
after(async () => { await pool.end(); });

async function player(appId = app) {
  const user = (await store.login(appId, id())).id;
  users.push(user);
  const token = id() + id();
  await pool.execute("INSERT INTO game_session(token_hash,kind,user_id,expires_at) VALUES (?,'device',?,?)",
    [token, user, midnight(1)]);
  return {
    user,
    run: (day: number, status = 'finished', game = GAME_ID, ms = 0) => pool.execute(
      'INSERT INTO game_run(id,user_id,session_hash,game_id,status,finished_at) VALUES (?,?,?,?,?,?)',
      [id(), user, token, game, status, status === 'started' ? null : midnight(day, ms)]),
    earn: (key: string, at: Date) => pool.execute(
      'INSERT INTO game_achievement(user_id,achievement_id,unlocked_at) VALUES (?,?,?)', [user, key, at]),
    like: (owner: string, at: Date) => pool.execute(
      'INSERT INTO game_share_like(owner_id,liker_id,created_at) VALUES (?,?,?)', [owner, user, at]),
    async post(at: Date, parent: string | null = null, status = 'approved') {
      const key = id();
      await pool.execute(`INSERT INTO game_design_feedback
        (id,user_id,submission_id,nickname,content,parent_id,status,created_at,published_at)
        VALUES (?,?,?,'test','test',?,?,?,?)`, [key, user, id(), parent, status, midnight(-80), at]);
      return key;
    },
  };
}

const noActivity = { achievements: 0, earners: 0, posts: 0, replies: 0, likes: 0 };

test('Beijing settlements count zero scores, distinct players and historical firsts across the report boundary', async () => {
  const a = await player(), b = await player(), middle = await player(), old = await player();
  const admin = await player(), foreign = await player(other);
  await pool.execute('INSERT INTO game_admin_authority(appid,user_id,active) VALUES (?,?,0)', [app, admin.user]);
  for (const excluded of [admin, foreign]) {
    await excluded.run(-9);
    await excluded.run(-8);
  }
  await old.run(-120); // A first settlement outside even the longest selectable history.
  await old.run(-10); await old.run(-9);
  await a.run(-12, 'void'); await a.run(-11, 'finished', 'other-game'); await a.run(-9, 'started');
  await a.run(-9); await a.run(-8, 'finished', GAME_ID, -1); // Still the same Beijing day.
  await a.run(-8); await a.run(-8); await a.run(-2); // Repeated D1 settlements count once.
  await b.run(-9); await b.run(-8, 'void'); await b.run(-2, 'finished', 'other-game');
  await b.run(-1); // D8 does not erase the seven inactive days.
  await middle.run(-9); await middle.run(-6); // D3 removes inactivity without a D1 or D7 hit.
  assert.deepEqual(await report(-10, -9), {
    from: date(-10), to: date(-9), players: 4, runs: 6,
    daily: [{ day: date(-10), players: 1, runs: 1 }, { day: date(-9), players: 4, runs: 5 }],
    retention: [{ day: date(-9), players: 3, d1: 1, d7: 1, inactive7: 1 }],
    activity: noActivity, activityDaily: [],
  });
});

test('a full empty follow-up window yields zero returns; today is incomplete even after a return', async () => {
  const mature = await player(), seventhToday = await player(), firstToday = await player();
  await mature.run(-8);
  await seventhToday.run(-7); await seventhToday.run(0);
  await firstToday.run(-1); await firstToday.run(0);
  assert.deepEqual((await report(-8, -1)).retention, [
    { day: date(-8), players: 1, d1: 0, d7: 0, inactive7: 1 },
    { day: date(-7), players: 1, d1: 0, d7: null, inactive7: null },
    { day: date(-1), players: 1, d1: null, d7: null, inactive7: null },
  ]);
});

test('achievement and community totals use actual business dates, scope both ends and reflect hidden threads', async () => {
  const a = await player(), b = await player(), admin = await player(), foreign = await player(other);
  await pool.execute('INSERT INTO game_admin_authority(appid,user_id,active) VALUES (?,?,1)', [app, admin.user]);
  const last = midnight(-5, -1), next = midnight(-5);
  await a.earn('debut', last); await a.earn('combo', last); await a.earn('boss', next); await b.earn('builder', next);
  await admin.earn('debut', last); await foreign.earn('debut', next);
  await b.earn('precise', midnight(-4)); // Outside the inclusive range.
  const thread = await a.post(last);
  await b.post(next, thread);
  const staffThread = await admin.post(midnight(-20));
  await a.post(next, staffThread); // Same-app public parent, regardless of its author.
  await admin.post(next, thread);
  const foreignThread = await foreign.post(last);
  await a.post(next, foreignThread);
  await foreign.post(next, thread);
  const rejected = await b.post(last, null, 'rejected');
  await a.post(next, rejected);
  await b.post(next, thread, 'review');
  await a.like(b.user, last); await b.like(admin.user, next); // An ordinary player may like an admin.
  await admin.like(a.user, last); await a.like(foreign.user, next); await foreign.like(b.user, next);
  const data = await report(-6, -5);
  assert.deepEqual(data.activity, { achievements: 4, earners: 2, posts: 1, replies: 2, likes: 2 });
  assert.deepEqual(data.activityDaily, [
    { day: date(-6), achievements: 2, earners: 1, posts: 1, replies: 0, likes: 1 },
    { day: date(-5), achievements: 2, earners: 2, posts: 0, replies: 2, likes: 1 },
  ]);
  assert.equal(data.players, 0);
  assert.deepEqual(data.daily, []);
  await pool.execute('UPDATE game_design_feedback SET deleted_at=? WHERE id=?', [midnight(-1), thread]);
  const hidden = await report(-6, -5);
  assert.deepEqual(hidden.activity, { ...data.activity, posts: 0, replies: 1 });
  assert.deepEqual(hidden.activityDaily, [
    { ...data.activityDaily[0], posts: 0 }, { ...data.activityDaily[1], replies: 1 },
  ]);
});

test('an empty application returns aggregate zeros with no synthetic cohort or activity rows', async () => {
  assert.deepEqual(await report(-2, 0), {
    from: date(-2), to: date(0), players: 0, runs: 0, daily: [], retention: [], activity: noActivity, activityDaily: [],
  });
});
