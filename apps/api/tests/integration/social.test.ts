import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { before, after, test } from 'node:test';
import mysql from 'mysql2/promise';
import { MysqlStore } from '../../src/store.ts';
import { AdminLoginStore } from '../../src/admin-login-store.ts';
import { migrate } from '../../src/migrate.ts';
import { ApiError, hash, weekWindow, type User } from '../../src/domain.ts';

const host = process.env.TEST_MYSQL_HOST || '127.0.0.1', database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
const port = Number(process.env.TEST_MYSQL_PORT || 13316);
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host)); assert.equal(database, 'leqi_test');
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const pool = mysql.createPool({ host, port, database, user: process.env.TEST_MYSQL_USER || 'leqi_test',
  password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password', charset: 'utf8mb4', timezone: 'Z',
  dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, connectionLimit: 12, connectTimeout: 2000 });
const store = new MysqlStore(pool), admins = new AdminLoginStore(pool);
const appId = 'wx' + randomBytes(8).toString('hex'), ids = new Set<string>();
let initialized = false;
async function player(label: string, app = appId, inviteCode?: string) {
  const value = await store.login(app, label, inviteCode); ids.add(value.id); return value;
}
const code = async (owner: User) => (await store.invites(owner.id)).inviteCode;
const errorCode = (code: string) => (error: unknown) => error instanceof ApiError && error.code === code;
const timestamp = (at: number) => new Date(at).toISOString().slice(0, 23).replace('T', ' ');
async function bind(owner: User, label: string) {
  await store.updatePhone(owner.id, '+8613800138000');
  await store.bindRokid(owner.id, hash(appId + ':' + label), { hash: hash(randomBytes(32).toString('hex')), expiresAt: new Date(Date.now() + 60_000).toISOString() });
}

before(async () => { assert.equal((await store.rows('SELECT DATABASE() AS db'))[0].db, 'leqi_test'); await migrate(store); initialized = true; });
after(async () => {
  try {
    if (initialized) {
      await pool.execute('DELETE FROM game_admin_authority_audit WHERE appid=?', [appId]);
      await pool.execute('DELETE FROM game_admin_authority WHERE appid=?', [appId]);
      await pool.execute('DELETE FROM game_admin_guard WHERE appid=?', [appId]);
      const users = [...ids];
      if (users.length) {
        const placeholders = users.map(() => '?').join(',');
        await pool.execute('DELETE FROM game_share_like WHERE owner_id IN (' + placeholders + ') OR liker_id IN (' + placeholders + ')', [...users, ...users]);
        await pool.execute('DELETE FROM game_referral WHERE inviter_id IN (' + placeholders + ') OR invitee_id IN (' + placeholders + ')', [...users, ...users]);
        for (const table of ['game_invite_code', 'game_session', 'game_rokid_binding']) await pool.execute('DELETE FROM ' + table + ' WHERE user_id IN (' + placeholders + ')', users);
        await pool.execute('DELETE FROM game_user WHERE id IN (' + placeholders + ')', users);
      }
    }
  } finally { await pool.end(); }
});

test('real MySQL likes are immutable single friend events under concurrent retry and survive migrations', async () => {
  const owner = await player('like-owner'), friend = await player('like-friend'), outsider = await player('cross-app', appId + 'B');
  const shareCode = await code(owner);
  assert.equal((await store.shareCard(shareCode, null))?.likeCount, 0);
  assert.equal(await store.shareCard('f'.repeat(32), null), null);
  assert.equal(await store.shareCard(shareCode, outsider.id), null);
  await assert.rejects(store.likeShare(shareCode, owner.id), errorCode('SELF_LIKE'));
  await assert.rejects(store.likeShare(shareCode, outsider.id), errorCode('SHARE_NOT_FOUND'));
  await assert.rejects(store.likeShare('f'.repeat(32), friend.id), errorCode('SHARE_NOT_FOUND'));
  const responses = await Promise.all(Array.from({ length: 10 }, () => store.likeShare(shareCode, friend.id)));
  assert.ok(responses.every(card => card.likeCount === 1 && card.likedByMe));
  assert.equal((await store.shareCard(shareCode, null))?.likedByMe, false);
  const first = await store.rows('SELECT created_at FROM game_share_like WHERE owner_id=? AND liker_id=?', [owner.id, friend.id]);
  assert.equal(first.length, 1);
  await Promise.all(Array.from({ length: 3 }, () => migrate(store)));
  await store.likeShare(shareCode, friend.id);
  const preserved = await store.rows('SELECT created_at FROM game_share_like WHERE owner_id=? AND liker_id=?', [owner.id, friend.id]);
  assert.deepEqual(preserved, first);
  assert.equal((await store.invites(owner.id)).inviteCode, shareCode);
  assert.equal((await store.socialLeaderboard(owner.id, 100, 'likes')).me?.count, 1);
  assert.equal((await store.socialLeaderboard(owner.id, 100, 'invites')).me, null);
});

test('real MySQL social periods use Beijing start-inclusive end-exclusive event timestamps', async t => {
  const owner = await player('boundary-owner'), shareCode = await code(owner);
  const anchor = Date.parse('2026-12-09T04:00:00Z'), window = weekWindow(anchor);
  const start = Date.parse(window.start), end = Date.parse(window.end);
  const times = [start - 1, start, end - 1, end];
  const friends: User[] = [];
  for (const [index, at] of times.entries()) {
    const friend = await player('boundary-friend-' + index, appId, shareCode); friends.push(friend);
    await store.likeShare(shareCode, friend.id);
    await bind(friend, 'boundary-rokid-' + index);
    await pool.execute('UPDATE game_share_like SET created_at=? WHERE owner_id=? AND liker_id=?', [timestamp(at), owner.id, friend.id]);
    await pool.execute('UPDATE game_referral SET qualified_at=? WHERE invitee_id=?', [timestamp(at), friend.id]);
  }
  t.mock.method(Date, 'now', () => anchor);
  for (const metric of ['likes', 'invites'] as const) {
    assert.equal((await store.socialLeaderboard(owner.id, 100, metric, 'all')).me?.count, 4);
    assert.equal((await store.socialLeaderboard(owner.id, 100, metric, 'week')).me?.count, 2);
  }
  await store.likeShare(shareCode, friends[0].id);
  assert.equal((await store.socialLeaderboard(owner.id, 100, 'likes', 'week')).me?.count, 2);
  assert.equal((await store.shareCard(shareCode, friends[0].id))?.likeCount, 4);
});

test('real MySQL social ranking excludes permanent admin identities before ranks and limits, including after revocation', async t => {
  const anchor = Date.now(); t.mock.method(Date, 'now', () => anchor);
  const administrator = await player('social-root'), first = await player('social-first'), tied = await player('social-tie'), lower = await player('social-lower');
  const owners = [administrator, first, tied, lower];
  for (const [index, owner] of owners.entries()) {
    const shareCode = await code(owner);
    for (let j = 0; j < [8, 7, 7, 6][index]; j++) {
      const friend = await player('rank-friend-' + index + '-' + j, appId, shareCode);
      await store.likeShare(shareCode, friend.id);
      await bind(friend, 'rank-rokid-' + index + '-' + j);
    }
  }
  const rootPhone = '+8613900139000'; await store.updatePhone(administrator.id, rootPhone);
  assert.equal((await admins.bootstrap(appId, rootPhone))?.userId, administrator.id);
  const expected = [[first.id, 1, 7], [tied.id, 1, 7], [lower.id, 3, 6]];
  async function check() {
    for (const metric of ['likes', 'invites'] as const) for (const period of ['all', 'week'] as const) {
      const full = await store.socialLeaderboard(administrator.id, 3, metric, period);
      assert.deepEqual(full.items.map(row => [row.userId, row.rank, row.count]), expected); assert.equal(full.me, null);
      const limited = await store.socialLeaderboard(lower.id, 1, metric, period);
      assert.deepEqual(limited.items.map(row => [row.userId, row.rank, row.count]), expected.slice(0, 1));
      assert.equal(limited.me?.rank, 3); assert.equal(limited.me?.count, 6);
    }
  }
  await check();
  for (const metric of ['likes', 'invites'] as const) for (const period of ['all', 'week'] as const) {
    const board = await store.socialLeaderboard(administrator.id, 3, metric, period, appId);
    assert.equal(board.privateView, true);
    assert.deepEqual(board.items.map(row => [row.userId, row.rank, row.count]), [[administrator.id, 1, 8], [first.id, 2, 7], [tied.id, 2, 7]]);
    assert.equal(board.me?.userId, administrator.id);
  }
  await admins.revokeAdmin(appId, administrator.id); await store.updatePhone(administrator.id, '+8613500135000');
  await check();
  assert.deepEqual(await store.socialLeaderboard(administrator.id, 3, 'likes', 'all', appId),
    await store.socialLeaderboard(administrator.id, 3, 'likes', 'all'));
  assert.equal((await store.shareCard(await code(administrator), null))?.likeCount, 8);
  assert.equal((await store.invites(administrator.id)).invitedCount, 8);
});
