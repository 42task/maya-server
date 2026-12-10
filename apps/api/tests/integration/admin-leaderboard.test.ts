import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { before, after, test } from 'node:test';
import mysql from 'mysql2/promise';
import { AdminLoginStore } from '../../src/admin-login-store.ts';
import { GAME_ID, hash, weekWindow, type Metrics, type Period, type Session, type User } from '../../src/domain.ts';
import { migrate } from '../../src/migrate.ts';
import { MysqlStore } from '../../src/store.ts';

const host = process.env.TEST_MYSQL_HOST || '127.0.0.1';
const database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
const port = Number(process.env.TEST_MYSQL_PORT || 13316);
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host));
assert.equal(database, 'leqi_test');
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const pool = mysql.createPool({ host, port, database,
  user: process.env.TEST_MYSQL_USER || 'leqi_test', password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password',
  charset: 'utf8mb4', timezone: 'Z', dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, connectionLimit: 10, connectTimeout: 2000,
});
const store = new MysqlStore(pool), admins = new AdminLoginStore(pool);
const appId = 'wx' + randomBytes(8).toString('hex');
const userIds: string[] = [], runIds: string[] = [];
let initialized = false;

before(async () => {
  assert.equal((await store.rows('SELECT DATABASE() AS db'))[0].db, 'leqi_test');
  await migrate(store);
  initialized = true;
});
after(async () => {
  try {
    if (initialized) {
      if (runIds.length) await pool.execute('DELETE FROM game_admin_audit WHERE target_id IN (' + runIds.map(() => '?').join(',') + ')', runIds);
      await pool.execute('DELETE FROM game_admin_authority_audit WHERE appid=?', [appId]);
      await pool.execute('DELETE FROM game_admin_authority WHERE appid=?', [appId]);
      await pool.execute('DELETE FROM game_admin_guard WHERE appid=?', [appId]);
      if (userIds.length) {
        const placeholders = userIds.map(() => '?').join(',');
        // All rows belong to this invocation's unique AppID; no shared fixture
        // or business record is truncated, disabled or rewritten for cleanup.
        for (const table of ['game_best', 'game_run', 'game_session'])
          await pool.execute('DELETE FROM ' + table + ' WHERE user_id IN (' + placeholders + ')', userIds);
        await pool.execute('DELETE FROM game_user WHERE id IN (' + placeholders + ')', userIds);
      }
    }
  } finally { await pool.end(); }
});

async function player(label: string, phone: string): Promise<User> {
  const value = await store.login(appId, 'admin-leaderboard-' + label);
  userIds.push(value.id);
  return store.updatePhone(value.id, phone);
}
async function device(owner: User): Promise<Session> {
  const value: Session = { hash: hash(randomBytes(32).toString('hex')), kind: 'device', userId: owner.id,
    agentDeviceId: 'cid_admin_leaderboard_test', expiresAt: new Date(Date.now() + 60_000).toISOString() };
  await store.createSession(value);
  return value;
}
const metrics = (score: number): Metrics => ({ score, attempted: score, cleared: score, bossCleared: 0, maxCombo: score, perfects: 0, durationMs: 1000 });
const timestamp = (milliseconds: number) => new Date(milliseconds).toISOString().slice(0, 23).replace('T', ' ');
async function finish(owner: User, credential: Session, score: number, finishedAt: number) {
  const runId = await store.createRun(owner.id, credential.hash);
  runIds.push(runId);
  await store.finishRun(runId, owner.id, credential.hash, metrics(score));
  await pool.execute('UPDATE game_run SET finished_at=? WHERE id=?', [timestamp(finishedAt), runId]);
  return runId;
}

test('real MySQL excludes permanent admin identities before public ranking and limit while preserving all scores', async t => {
  // Freeze only application query time at this test's start, so a Beijing week
  // boundary cannot move between the fixture inserts and the two board checks.
  const anchor = Date.now();
  t.mock.method(Date, 'now', () => anchor);
  const window = weekWindow(anchor), weekStart = Date.parse(window.start);
  const inThisWeek = Math.min(anchor, weekStart + 3_600_000);
  const rootPhone = '+8613800138000';
  const administrator = await player('future-admin', rootPhone);
  const tiedFirst = await player('tied-first', '+8613900139000');
  const tiedSecond = await player('tied-second', '+8613700137000');
  const lower = await player('lower', '+8613600136000');
  const adminDevice = await device(administrator);
  const firstDevice = await device(tiedFirst), secondDevice = await device(tiedSecond), lowerDevice = await device(lower);

  // These high scores are ordinary historical results before administrator
  // bootstrap; the older record leads all-time and the newer one leads weekly.
  await finish(administrator, adminDevice, 2875, weekStart - 1);
  await finish(administrator, adminDevice, 2800, inThisWeek);
  await finish(tiedFirst, firstDevice, 2500, inThisWeek);
  await finish(tiedSecond, secondDevice, 2500, inThisWeek);
  await finish(lower, lowerDevice, 2000, inThisWeek);
  await pool.execute('INSERT INTO game_workshop (user_id,builds,title_id) VALUES (?,?,?),(?,?,?)',
    [lower.id, '', 'debut', tiedSecond.id, '', 'unknown_title']);
  for (const period of ['all', 'week'] as const) {
    const beforeGrant = await store.leaderboard(administrator.id, 4, period);
    assert.equal(beforeGrant.items[0].userId, administrator.id);
    assert.equal(beforeGrant.me?.rank, 1);
    assert.deepEqual(beforeGrant.items.map(row => row.rank), [1, 2, 2, 4]);
    // Limit hides both the viewer and their closest higher score.
    assert.equal((await store.leaderboard(lower.id, 1, period, appId)).nextHigherScore, 2500);
    assert.equal((await store.leaderboard(tiedSecond.id, 1, period, appId)).nextHigherScore,
      period === 'week' ? 2800 : 2875);
  }

  const authority = await admins.bootstrap(appId, rootPhone);
  assert.equal(authority?.userId, administrator.id);
  assert.equal(authority?.active, true);
  // Only the persisted identity matters: the ordinary player can have the
  // configured phone, and the bound administrator can change verified phone.
  await store.updatePhone(tiedFirst.id, rootPhone);
  await store.updatePhone(administrator.id, '+8613500135000');

  const expected = [
    { userId: tiedFirst.id, score: 2500, rank: 1 },
    { userId: tiedSecond.id, score: 2500, rank: 1 },
    { userId: lower.id, score: 2000, rank: 3 },
  ];
  async function publicBoard(period: Period) {
    for (const limit of [1, 2, 3]) {
      const board = await store.leaderboard(administrator.id, limit, period);
      assert.equal(board.me, null);
      assert.deepEqual(board.items.map(({ userId, score, rank }) => ({ userId, score, rank })), expected.slice(0, limit));
    }
    const visible = await store.leaderboard(null, 100, period);
    assert.ok(!visible.items.some(row => row.userId === administrator.id));
    assert.equal(visible.items.find(row => row.userId === lower.id)?.title, '开机新鸭');
    assert.equal(visible.items.find(row => row.userId === lower.id)?.outfit, 'debut');
    assert.ok(visible.items.filter(row => row.userId !== lower.id).every(row => !('title' in row) && !('outfit' in row)));
    const own = (await store.leaderboard(lower.id, 1, period, appId)).me;
    assert.equal(own?.title, '开机新鸭');
    assert.equal(own?.outfit, 'debut');
    assert.equal((await store.leaderboard(tiedFirst.id, 1, period)).me?.rank, 1);
    assert.equal((await store.leaderboard(lower.id, 1, period)).me?.rank, 3);
    assert.equal((await store.leaderboard(tiedSecond.id, 1, period, appId)).nextHigherScore, undefined);
    assert.equal((await store.leaderboard(lower.id, 1, period, appId)).nextHigherScore, 2500);
  }
  await publicBoard('all');
  await publicBoard('week');
  for (const period of ['all', 'week'] as const) {
    const privateBoard = await store.leaderboard(administrator.id, 4, period, appId);
    assert.equal(privateBoard.privateView, true);
    assert.deepEqual(privateBoard.items.map(row => [row.userId, row.rank]), [[administrator.id, 1],
      [tiedFirst.id, 2], [tiedSecond.id, 2], [lower.id, 4]]);
    assert.equal(privateBoard.me?.score, period === 'week' ? 2800 : 2875);
    assert.equal(privateBoard.me?.beatenUsers, period === 'week' ? 3 : undefined);
    const otherApp = await store.leaderboard(administrator.id, 1, period, appId + 'other');
    assert.equal(otherApp.privateView, undefined);
    assert.equal(otherApp.me, null);
  }
  assert.equal(await store.bestScore(administrator.id), 2875);

  // A result submitted after becoming admin is still accepted and raises their
  // personal best, even though neither public candidate set may include it.
  const newestAdminRun = await finish(administrator, adminDevice, 2880, inThisWeek);
  assert.equal(await store.bestScore(administrator.id), 2880);
  await publicBoard('all');
  await publicBoard('week');
  const privateAll = await store.personalRuns(administrator.id, 10, 'all');
  assert.deepEqual(privateAll.map(row => [row.rank, row.score]), [[1, 2880], [2, 2875], [3, 2800]]);
  assert.deepEqual((await store.personalRuns(administrator.id, 2, 'week')).map(row => [row.rank, row.score]), [[1, 2880], [2, 2800]]);
  const records = (await store.runs(100)).filter(row => row.userId === administrator.id);
  assert.equal(records.length, 3);
  assert.ok(records.some(row => row.id === newestAdminRun && row.score === 2880 && row.status === 'finished'));
  const best = await store.rows('SELECT score FROM game_best WHERE game_id=? AND user_id=?', [GAME_ID, administrator.id]);
  assert.equal(best.length, 1);
  assert.equal(Number(best[0].score), 2880);
  const stored = await store.rows('SELECT status,score FROM game_run WHERE user_id=? ORDER BY score', [administrator.id]);
  assert.deepEqual(stored.map(row => ({ status: row.status, score: Number(row.score) })), [
    { status: 'finished', score: 2800 }, { status: 'finished', score: 2875 }, { status: 'finished', score: 2880 },
  ]);

  await admins.revokeAdmin(appId, administrator.id);
  assert.equal((await admins.authority(appId))?.active, false);
  await publicBoard('all');
  await publicBoard('week');
  assert.deepEqual(await store.leaderboard(administrator.id, 100, 'all', appId), await store.leaderboard(administrator.id, 100, 'all'));
  assert.equal(await store.bestScore(administrator.id), 2880);
  assert.deepEqual(await store.personalRuns(administrator.id, 10, 'all'), privateAll);
  assert.equal((await store.runs(100)).filter(row => row.userId === administrator.id).length, 3);
  assert.equal((await store.rows('SELECT id FROM game_run WHERE id IN (' + runIds.map(() => '?').join(',') + ')', runIds)).length, runIds.length);

  await store.voidRun(newestAdminRun, 'integration administrator result review', hash(randomBytes(32).toString('hex')));
  assert.equal(await store.bestScore(administrator.id), 2875);
  assert.equal(Number((await store.rows('SELECT score FROM game_best WHERE game_id=? AND user_id=?', [GAME_ID, administrator.id]))[0].score), 2875);
  const reviewed = (await store.runs(100)).filter(row => row.userId === administrator.id);
  assert.equal(reviewed.length, 3);
  assert.ok(reviewed.some(row => row.id === newestAdminRun && row.status === 'void' && row.score === 2880));
  await publicBoard('all');
  await publicBoard('week');
});
