import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';
import { MysqlStore } from '../../src/store.ts';
import { migrate } from '../../src/migrate.ts';
import { ApiError, GAME_ID, hash, weekWindow, type Metrics, type Session, type User } from '../../src/domain.ts';

// Only the explicitly named disposable database on this computer is allowed.
// Production MYSQL_* settings (including values loaded by dotenv) are ignored.
const host = process.env.TEST_MYSQL_HOST || '127.0.0.1';
const database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host), 'Integration tests require a localhost MySQL host');
assert.equal(database, 'leqi_test', 'Integration tests only use the disposable leqi_test database');
const port = Number(process.env.TEST_MYSQL_PORT || 13316);
assert.ok(Number.isInteger(port) && port > 0 && port < 65536, 'Invalid integration MySQL port');

const pool = mysql.createPool({
  host, port, database,
  user: process.env.TEST_MYSQL_USER || 'leqi_test',
  password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password',
  charset: 'utf8mb4', timezone: 'Z', dateStrings: true,
  supportBigNumbers: true, bigNumberStrings: true,
  connectionLimit: 10, connectTimeout: 2000,
});
const store = new MysqlStore(pool);
const namespace = 'integration_' + randomBytes(8).toString('hex');
const userIds: string[] = [];
const runIds: string[] = [];

async function user(label: string): Promise<User> {
  const result = await store.login(namespace, label + '_' + randomBytes(4).toString('hex'));
  userIds.push(result.id);
  return result;
}

async function session(owner: User, kind: Session['kind'] = 'device'): Promise<Session> {
  const result: Session = {
    hash: hash('integration-session-' + randomBytes(32).toString('hex')),
    kind, userId: owner.id,
    agentDeviceId: kind === 'device' ? 'cid_integration_' + randomBytes(8).toString('hex') : null,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  await store.createSession(result);
  return result;
}

function rokidToken() {
  return { hash: hash('rokid-test-' + randomBytes(32).toString('hex')), expiresAt: new Date(Date.now() + 60_000).toISOString() };
}

async function run(owner: User, credential: Session): Promise<string> {
  const id = await store.createRun(owner.id, credential.hash);
  runIds.push(id);
  return id;
}

function result(score: number): Metrics {
  return { score, attempted: score, cleared: score, bossCleared: 0, maxCombo: score, perfects: 0, durationMs: 1000 };
}

const errorCode = (code: string) => (error: unknown) => error instanceof ApiError && error.code === code;

before(async () => {
  // Verify the live connection as well as constructor inputs before any DDL/DML.
  const identity = await store.rows('SELECT DATABASE() AS db');
  assert.equal(identity[0].db, 'leqi_test');
  // CI starts with an empty disposable schema. Concurrent first startups must
  // serialize the index check and creation instead of racing ALTER TABLE.
  await Promise.all(Array.from({ length: 4 }, () => migrate(store)));
});

after(async () => {
  try {
    // Remove only rows created by this invocation; never TRUNCATE or disable FKs.
    if (runIds.length) {
      const placeholders = runIds.map(() => '?').join(',');
      await pool.execute(`DELETE FROM game_admin_audit WHERE target_id IN (${placeholders})`, runIds);
    }
    if (userIds.length) {
      const placeholders = userIds.map(() => '?').join(',');
      for (const table of ['game_best', 'game_run', 'game_session', 'game_rokid_binding'])
        await pool.execute(`DELETE FROM ${table} WHERE user_id IN (${placeholders})`, userIds);
      await pool.execute(`DELETE FROM game_user WHERE id IN (${placeholders})`, userIds);
    }
  } finally {
    await pool.end();
  }
});

test('migration can run concurrently and preserves existing users and schema constraints', async () => {
  const existing = await user('migration');
  await Promise.all(Array.from({ length: 4 }, () => migrate(store)));
  await migrate(store);
  assert.deepEqual(await store.user(existing.id), existing);
  const tables = await store.rows('SHOW TABLES');
  const names = tables.map(row => Object.values(row)[0]);
  for (const name of ['game_user', 'game_session', 'game_run', 'game_best', 'game_admin_audit', 'game_rokid_binding'])
    assert.ok(names.includes(name), `Missing migrated table ${name}`);
  const index = await store.rows("SHOW INDEX FROM game_user WHERE Key_name='uq_wechat_identity'");
  assert.deepEqual(index.map(row => row.Column_name), ['appid', 'openid']);
  assert.ok(index.every(row => Number(row.Non_unique) === 0));
  const weekIndex = await store.rows("SHOW INDEX FROM game_run WHERE Key_name='ix_runs_week'");
  assert.deepEqual(weekIndex.map(row => row.Column_name), ['game_id', 'status', 'finished_at', 'user_id', 'score']);
});

test('WeChat identity is unique under concurrent login and scoped by AppID', async () => {
  const openid = 'shared-openid-' + randomBytes(8).toString('hex');
  const identities = await Promise.all(Array.from({ length: 12 }, () => store.login(namespace, openid)));
  userIds.push(identities[0].id);
  assert.equal(new Set(identities.map(value => value.id)).size, 1);
  const otherApp = await store.login(namespace + 'B', openid);
  userIds.push(otherApp.id);
  assert.notEqual(otherApp.id, identities[0].id);
  await assert.rejects(pool.execute('INSERT INTO game_user(appid,openid) VALUES (?,?)', [namespace, openid]),
    (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY');
});

test('session lookup uses a digest, expiration and revocation; device revocation preserves mini sessions', async () => {
  const owner = await user('session');
  const otherOwner = await user('other-session');
  const rawToken = 'raw-integration-token-' + randomBytes(32).toString('hex');
  const credential: Session = {
    hash: hash(rawToken), kind: 'device', userId: owner.id,
    agentDeviceId: 'cid_scope_is_metadata', expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  await store.createSession(credential);
  assert.equal(await store.session(rawToken), null);
  assert.deepEqual(await store.session(credential.hash), credential);
  const stored = await store.rows('SELECT token_hash,agent_device_id FROM game_session WHERE token_hash=?', [credential.hash]);
  assert.equal(stored[0].token_hash, hash(rawToken));
  assert.notEqual(stored[0].token_hash, rawToken);

  const mini = await session(owner, 'mini');
  const secondDevice = await session(owner);
  const otherDevice = await session(otherOwner);
  await store.revoke(credential.hash);
  assert.equal(await store.session(credential.hash), null);
  await store.revokeDevices(owner.id);
  assert.equal(await store.session(secondDevice.hash), null);
  assert.ok(await store.session(mini.hash));
  assert.ok(await store.session(otherDevice.hash));

  const expired = { ...credential, hash: hash(rawToken + '-expired'), expiresAt: new Date(Date.now() - 60_000).toISOString() };
  await store.createSession(expired);
  assert.equal(await store.session(expired.hash), null);
});

test('Rokid uniqueness and durable session changes stay atomic across concurrent MySQL transactions', async () => {
  const owners = await Promise.all(Array.from({ length: 10 }, (_, index) => user('rokid-owner-' + index)));
  const digest = hash(namespace + '-shared-account');
  await assert.rejects(store.bindRokid(owners[0].id, digest, rokidToken()), errorCode('PHONE_REQUIRED'));
  await Promise.all(owners.map(owner => store.updatePhone(owner.id, '+8613800138000')));
  const claims = owners.map(owner => ({ owner, token: rokidToken() }));
  const claimResults = await Promise.allSettled(claims.map(({ owner, token }, index) =>
    store.bindRokid(owner.id, index < 5 ? digest : hash(namespace + '-distinct-' + index), token)));
  const sharedWinner = claimResults.slice(0, 5).findIndex(result => result.status === 'fulfilled');
  assert.notEqual(sharedWinner, -1);
  assert.equal(claimResults.filter(result => result.status === 'fulfilled').length, 6);
  assert.ok((await store.overview()).boundDevices >= 6);
  claimResults.slice(0, 5).forEach((result, index) => {
    if (index !== sharedWinner) {
      assert.equal(result.status, 'rejected');
      assert.ok(errorCode('ROKID_ALREADY_BOUND')(result.reason));
    }
  });

  const winner = claims[sharedWinner];
  const old = await store.session(winner.token.hash);
  assert.ok(old?.rokidBindingId);
  assert.equal(old.agentDeviceId, null);
  const legacy = await session(winner.owner);
  await assert.rejects(store.unbindRokid(winner.owner.id, legacy), errorCode('ROKID_NOT_BOUND'));
  await assert.rejects(store.bindRokid(winner.owner.id, hash(namespace + '-other-account'), rokidToken()), errorCode('ROKID_ALREADY_BOUND'));
  const renewed = rokidToken(), recovered = rokidToken();
  await store.bindRokid(winner.owner.id, digest, renewed);
  assert.equal((await store.recoverRokid(digest, recovered)).id, winner.owner.id);
  assert.equal((await store.session(renewed.hash))?.rokidBindingId, old.rokidBindingId);
  assert.equal((await store.session(recovered.hash))?.rokidBindingId, old.rokidBindingId);

  // Either recovery commits before removal and is revoked, or it sees no binding.
  const racingToken = rokidToken();
  const racing = await Promise.allSettled([store.recoverRokid(digest, racingToken), store.unbindRokid(winner.owner.id, old)]);
  assert.equal(racing[1].status, 'fulfilled');
  if (racing[0].status === 'rejected') assert.ok(errorCode('ROKID_NOT_BOUND')(racing[0].reason));
  for (const token of [winner.token, renewed, recovered, racingToken]) assert.equal(await store.session(token.hash), null);
  assert.ok(await store.session(legacy.hash));
  assert.equal(await store.hasRokidBinding(winner.owner.id), false);

  const next = claims[(sharedWinner + 1) % 5].owner;
  await assert.rejects(store.bindRokid(next.id, digest, { ...rokidToken(), hash: legacy.hash }),
    (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY');
  assert.equal(await store.hasRokidBinding(next.id), false);
  const rebound = rokidToken();
  await store.bindRokid(next.id, digest, rebound);
  await assert.rejects(store.unbindRokid(next.id, old), errorCode('ROKID_NOT_BOUND'));
  assert.ok(await store.session(rebound.hash));
  await store.unbindRokid(next.id, await session(next, 'mini'));
  assert.equal(await store.session(rebound.hash), null);
});

test('concurrent finishes preserve the highest score and rank ties share the same position', async () => {
  const owner = await user('concurrent');
  const credential = await session(owner);
  const scores = [1000, 2250, 1250, 2000, 1500, 2125, 2500, 1375, 1750, 1875];
  const runs = await Promise.all(scores.map(() => run(owner, credential)));
  await Promise.all(runs.map((id, index) => store.finishRun(id, owner.id, credential.hash, result(scores[index]))));
  assert.equal((await store.leaderboard(owner.id, 100)).me?.score, 2500);
  // A later lower score cannot replace the concurrent maximum either.
  const lower = await run(owner, credential);
  await store.finishRun(lower, owner.id, credential.hash, result(1000));
  assert.equal((await store.leaderboard(owner.id, 100)).me?.score, 2500);

  const tied = await user('tied');
  const tiedSession = await session(tied);
  const tiedRun = await run(tied, tiedSession);
  await store.finishRun(tiedRun, tied.id, tiedSession.hash, result(2500));
  const firstRank = (await store.leaderboard(owner.id, 100)).me;
  const tiedRank = (await store.leaderboard(tied.id, 100)).me;
  assert.equal(firstRank?.rank, tiedRank?.rank);
  const rows = await store.rows('SELECT COUNT(*) AS count FROM game_best WHERE game_id=? AND user_id=?', [GAME_ID, owner.id]);
  assert.equal(Number(rows[0].count), 1);
});

test('a run supports exact concurrent retries and rejects conflicting or foreign submissions', async () => {
  const owner = await user('retries');
  const other = await user('foreign');
  const credential = await session(owner);
  const otherSession = await session(other);
  const replacementSession = await session(owner);
  const id = await run(owner, credential);
  await assert.rejects(store.finishRun(id, other.id, otherSession.hash, result(1000)), errorCode('RUN_NOT_FOUND'));
  await assert.rejects(store.finishRun(id, owner.id, replacementSession.hash, result(1000)), errorCode('RUN_NOT_FOUND'));
  assert.equal((await store.rows('SELECT status FROM game_run WHERE id=?', [id]))[0].status, 'started');
  const replies = await Promise.all(Array.from({ length: 5 }, () => store.finishRun(id, owner.id, credential.hash, result(1500))));
  assert.equal(replies.filter(reply => reply.improved).length, 1);
  await assert.rejects(store.finishRun(id, owner.id, credential.hash, result(1750)), errorCode('RESULT_CONFLICT'));
  await assert.rejects(store.finishRun(id, owner.id, credential.hash, { ...result(1500), durationMs: 2000 }), errorCode('RESULT_CONFLICT'));
  const row = (await store.rows('SELECT score,status FROM game_run WHERE id=?', [id]))[0];
  assert.equal(Number(row.score), 1500);
  assert.equal(row.status, 'finished');
  assert.equal((await store.leaderboard(owner.id, 100)).me?.score, 1500);
  assert.equal((await store.leaderboard(other.id, 100)).me, null);
});

test('weekly congratulations use the locked weekly baseline and count players rather than runs or tie ranks', async () => {
  const owner = await user('weekly-announcement');
  const credential = await session(owner);
  const initial = await run(owner, credential);
  const first = await store.finishRun(initial, owner.id, credential.hash, result(2000));
  assert.equal(first.previousBestScore, 0); assert.equal(first.improved, true);
  const baseline = first.beatenUsers;
  const low = await user('weekly-announcement-low'), lowSession = await session(low);
  for (const score of [1250, 1500]) await store.finishRun(await run(low, lowSession), low.id, lowSession.hash, result(score));
  const tied = await user('weekly-announcement-tie'), tiedSession = await session(tied);
  await store.finishRun(await run(tied, tiedSession), tied.id, tiedSession.hash, result(2000));
  const board = await store.leaderboard(owner.id, 1, 'week');
  assert.equal(board.me?.beatenUsers, baseline + 1);
  assert.deepEqual(board.window, { start: first.start, end: first.end });
  const same = await store.finishRun(await run(owner, credential), owner.id, credential.hash, result(2000));
  assert.equal(same.improved, false); assert.equal(same.previousBestScore, 2000);
  const higherIds = await Promise.all([run(owner, credential), run(owner, credential)]);
  const replies = await Promise.all(higherIds.map((id, index) => store.finishRun(id, owner.id, credential.hash, result([2250, 2500][index]))));
  for (const [index, reply] of replies.entries()) {
    assert.equal(reply.improved, [2250, 2500][index] > reply.previousBestScore);
    assert.equal(reply.score, Math.max([2250, 2500][index], reply.previousBestScore));
  }
  assert.equal((await store.leaderboard(owner.id, 1, 'week')).me?.score, 2500);
  const replay = await store.finishRun(initial, owner.id, credential.hash, result(2000));
  assert.equal(replay.improved, false); assert.equal(replay.score, 2500);
});

test('a completed old-week run cannot be replayed into the current weekly progress', async () => {
  const owner = await user('weekly-announcement-history'), credential = await session(owner);
  const historical = await run(owner, credential);
  const old = await store.finishRun(historical, owner.id, credential.hash, result(2500));
  const before = new Date(Date.parse(old.start) - 1).toISOString().slice(0, 23).replace('T', ' ');
  await pool.execute('UPDATE game_run SET finished_at=? WHERE id=?', [before, historical]);
  const current = await store.finishRun(await run(owner, credential), owner.id, credential.hash, result(1500));
  assert.equal(current.improved, true); assert.equal(current.previousBestScore, 0); assert.equal(current.score, 1500);
  const replay = await store.finishRun(historical, owner.id, credential.hash, result(2500));
  assert.equal(replay.improved, false); assert.equal(replay.score, 1500);
  assert.equal((await store.leaderboard(owner.id, 1, 'week')).me?.score, 1500);
  assert.equal(await store.bestScore(owner.id), 2500);
});

test('void recalculates the best score, retains the original result, and records one audit', async () => {
  const owner = await user('void');
  const credential = await session(owner);
  const low = await run(owner, credential);
  const high = await run(owner, credential);
  const unfinished = await run(owner, credential);
  await store.finishRun(low, owner.id, credential.hash, result(2000));
  await store.finishRun(high, owner.id, credential.hash, result(2250));
  const actor = hash('integration-admin-' + randomBytes(32).toString('hex'));
  const reason = 'integration verified invalid result';
  await assert.rejects(store.voidRun(unfinished, reason, actor), errorCode('RUN_NOT_FINISHED'));
  await Promise.all([store.voidRun(high, reason, actor), store.voidRun(high, reason, actor)]);
  assert.equal((await store.leaderboard(owner.id, 100)).me?.score, 2000);
  const voided = (await store.rows('SELECT score,status FROM game_run WHERE id=?', [high]))[0];
  assert.equal(Number(voided.score), 2250);
  assert.equal(voided.status, 'void');
  const audits = await store.rows('SELECT actor_session,action,target_id,reason FROM game_admin_audit WHERE target_id=?', [high]);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actor_session, actor);
  assert.equal(audits[0].action, 'void-run');
  assert.equal(audits[0].target_id, high);
  assert.equal(audits[0].reason, reason);
  await assert.rejects(store.finishRun(high, owner.id, credential.hash, result(2250)), errorCode('RUN_VOID'));
  await store.voidRun(low, reason, actor);
  assert.equal((await store.leaderboard(owner.id, 100)).me, null);
});

test('finishing a run concurrently with void recalculation yields the remaining maximum', async () => {
  const owner = await user('void-concurrent');
  const credential = await session(owner);
  const baseline = await run(owner, credential);
  const revokedBest = await run(owner, credential);
  const incoming = await run(owner, credential);
  await store.finishRun(baseline, owner.id, credential.hash, result(1250));
  await store.finishRun(revokedBest, owner.id, credential.hash, result(2500));
  await Promise.all([
    store.voidRun(revokedBest, 'integration concurrent invalidation', hash('admin-' + randomBytes(16).toString('hex'))),
    store.finishRun(incoming, owner.id, credential.hash, result(2000)),
  ]);
  assert.equal((await store.leaderboard(owner.id, 100)).me?.score, 2000);
});

test('weekly ranking uses Beijing Monday completion boundaries and recalculates after void', async t => {
  const anchor = Date.parse('2026-12-09T04:00:00.000Z');
  const expectedWindow = {
    start: '2026-12-06T16:00:00.000Z',
    end: '2026-12-13T16:00:00.000Z',
  };
  assert.deepEqual(weekWindow(anchor), expectedWindow);
  const start = Date.parse(expectedWindow.start);
  const end = Date.parse(expectedWindow.end);
  const timestamp = (value: number) => new Date(value).toISOString().slice(0, 23).replace('T', ' ');

  async function completed(owner: User, credential: Session, score: number, finishedAt: number, createdAt = finishedAt - 1000) {
    const id = await run(owner, credential);
    // Let the real store transaction update game_best, then set deterministic
    // historical timestamps. These are isolated rows in the test database.
    await store.finishRun(id, owner.id, credential.hash, result(score));
    await pool.execute('UPDATE game_run SET created_at=?,finished_at=? WHERE id=?', [timestamp(createdAt), timestamp(finishedAt), id]);
    return id;
  }

  const owner = await user('weekly-history');
  const credential = await session(owner);
  const historical = await completed(owner, credential, 2500, start - 1);
  const weeklyLow = await completed(owner, credential, 1500, start + 3_600_000);
  const weeklyHigh = await completed(owner, credential, 1750, start + 7_200_000);
  const lastTie = await completed(owner, credential, 1750, start + 7_200_001);
  await run(owner, credential);

  const crossesWeek = await user('started-last-week');
  const crossingSession = await session(crossesWeek);
  await completed(crossesWeek, crossingSession, 2000, start + 1, start - 60_000);

  const startsExactly = await user('week-start-inclusive');
  await completed(startsExactly, await session(startsExactly), 2125, start);
  const endsExactly = await user('week-end-exclusive');
  await completed(endsExactly, await session(endsExactly), 2500, end);
  const beforeStart = await user('week-before-start');
  await completed(beforeStart, await session(beforeStart), 2250, start - 1);
  const beforeEnd = await user('week-before-end');
  await completed(beforeEnd, await session(beforeEnd), 2250, end - 1);
  const tied = await user('weekly-tie');
  await completed(tied, await session(tied), 1750, start + 5_000);

  // Freeze only query time after all real finishing transactions. This avoids
  // dependence on the host date while still exercising MySQL's actual CTE,
  // MAX(score), ranking, status filtering and timestamp comparisons.
  t.mock.method(Date, 'now', () => anchor);
  assert.equal((await store.leaderboard(owner.id, 100, 'all')).me?.score, 2500);
  const weekly = await store.leaderboard(owner.id, 100, 'week');
  assert.equal(weekly.me?.score, 1750);
  const history = await store.personalRuns(owner.id, 10, 'week');
  assert.deepEqual(history.map(entry => [entry.rank, entry.runId]), [[1, lastTie], [1, weeklyHigh], [3, weeklyLow]]);
  assert.deepEqual(history[0], { ...result(1750), rank: 1, runId: lastTie, finishedAt: new Date(start + 7_200_001).toISOString() });
  assert.deepEqual((await store.personalRuns(owner.id, 1, 'all')).map(entry => entry.runId), [historical]);
  assert.equal((await store.leaderboard(crossesWeek.id, 100, 'week')).me?.score, 2000);
  assert.equal((await store.leaderboard(startsExactly.id, 100, 'week')).me?.score, 2125);
  assert.equal((await store.leaderboard(endsExactly.id, 100, 'week')).me, null);
  assert.equal((await store.leaderboard(beforeStart.id, 100, 'week')).me, null);
  assert.equal((await store.leaderboard(beforeEnd.id, 100, 'week')).me?.score, 2250);
  assert.equal((await store.leaderboard(tied.id, 100, 'week')).me?.rank, weekly.me?.rank);
  assert.equal(weekly.items.filter(item => item.userId === owner.id).length, 1);
  assert.ok(!weekly.items.some(item => item.userId === endsExactly.id || item.userId === beforeStart.id));

  const actor = hash(namespace + '-weekly-admin');
  await store.voidRun(lastTie, 'integration latest tied score invalidated', actor);
  await store.voidRun(weeklyHigh, 'integration weekly high score invalidated', actor);
  assert.equal((await store.leaderboard(owner.id, 100, 'week')).me?.score, 1500);
  assert.deepEqual((await store.personalRuns(owner.id, 10, 'week')).map(entry => [entry.rank, entry.runId]), [[1, weeklyLow]]);
  assert.equal((await store.leaderboard(owner.id, 100, 'all')).me?.score, 2500);
  await store.voidRun(weeklyLow, 'integration remaining weekly score invalidated', actor);
  assert.equal((await store.leaderboard(owner.id, 100, 'week')).me, null);
  assert.equal((await store.leaderboard(owner.id, 100, 'all')).me?.score, 2500);
  const historyRow = (await store.rows('SELECT status,score FROM game_run WHERE id=?', [historical]))[0];
  assert.equal(historyRow.status, 'finished');
  assert.equal(Number(historyRow.score), 2500);
  const audits = await store.rows('SELECT target_id FROM game_admin_audit WHERE target_id IN (?,?)', [weeklyLow, weeklyHigh]);
  assert.equal(audits.length, 2);
});

test('personal TopN uses stable ids for identical score/time ties and enforces the same owners week boundaries', async t => {
  const anchor = Date.parse('2026-12-09T04:00:00.000Z');
  const { start, end } = weekWindow(anchor);
  const timestamp = (value: number) => new Date(value).toISOString().slice(0, 23).replace('T', ' ');
  const owner = await user('personal-stable-order'), credential = await session(owner);
  async function completed(score: number, when: number) {
    const id = await run(owner, credential);
    await store.finishRun(id, owner.id, credential.hash, result(score));
    await pool.execute('UPDATE game_run SET finished_at=? WHERE id=?', [timestamp(when), id]);
    return id;
  }
  const first = await completed(1750, Date.parse(start));
  const second = await completed(1750, Date.parse(start));
  const before = await completed(2500, Date.parse(start) - 1);
  const last = await completed(1500, Date.parse(end) - 1);
  const after = await completed(2750, Date.parse(end));
  await run(owner, credential);
  t.mock.method(Date, 'now', () => anchor);
  const tied = [first, second].sort();
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual((await store.personalRuns(owner.id, 100, 'week')).map(row => [row.rank, row.runId]),
      [[1, tied[0]], [1, tied[1]], [3, last]]);
  }
  assert.deepEqual((await store.personalRuns(owner.id, 100, 'all')).map(row => row.runId), [after, before, ...tied, last]);
  assert.deepEqual((await store.personalRuns(owner.id, 1, 'week')).map(row => [row.rank, row.runId]), [[1, tied[0]]]);
});
