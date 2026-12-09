import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { before, after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import mysql from 'mysql2/promise';
import { ApiError, GAME_ID, avatarPath, hash } from '../../src/domain.ts';
import { MysqlStore } from '../../src/store.ts';
import { migrate } from '../../src/migrate.ts';

const host = process.env.TEST_MYSQL_HOST || '127.0.0.1';
const database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
const port = Number(process.env.TEST_MYSQL_PORT || 13316);
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host)); assert.equal(database, 'leqi_test');
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const pool = mysql.createPool({ host, port, database, user: process.env.TEST_MYSQL_USER || 'leqi_test',
  password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password', charset: 'utf8mb4', timezone: 'Z',
  dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, connectionLimit: 8, connectTimeout: 2000 });
const store = new MysqlStore(pool), appId = 'wx' + randomBytes(8).toString('hex'), users: string[] = [];
const key = (userId: string, digest: string) => 'avatars/' + userId + '/' + digest + '.webp';
let initialized = false;
before(async () => {
  assert.equal((await store.rows('SELECT DATABASE() AS db'))[0].db, 'leqi_test');
  await migrate(store); initialized = true;
});
after(async () => {
  try {
    if (initialized && users.length) {
      const placeholders = users.map(() => '?').join(',');
      await pool.execute('DELETE FROM game_share_like WHERE owner_id IN (' + placeholders + ') OR liker_id IN (' + placeholders + ')', [...users, ...users]);
      await pool.execute('DELETE FROM game_referral WHERE inviter_id IN (' + placeholders + ') OR invitee_id IN (' + placeholders + ')', [...users, ...users]);
      await pool.execute('DELETE FROM game_invite_code WHERE user_id IN (' + placeholders + ')', users);
      await pool.execute('DELETE FROM game_best WHERE user_id IN (' + placeholders + ')', users);
      await pool.execute('DELETE FROM game_user WHERE id IN (' + placeholders + ')', users);
    }
  } finally { await pool.end(); }
});
async function player(label: string) {
  const user = await store.login(appId, label + randomBytes(8).toString('hex')); users.push(user.id); return user;
}

test('real MySQL avatar migration is idempotent and preserves metadata, nickname and existing users', async () => {
  const user = await player('avatar-migration'), digest = hash('migration-avatar');
  assert.equal(user.avatarUrl, null);
  const first = await store.saveAvatar(user.id, digest, key(user.id, digest), '头像玩家');
  assert.equal(first.previousObjectKey, null); assert.equal(first.user.avatarUrl, avatarPath(digest, user.id));
  await Promise.all(Array.from({ length: 3 }, () => migrate(store)));
  assert.deepEqual(await store.user(user.id), first.user);
  assert.deepEqual(await store.avatar(digest), { objectKey: key(user.id, digest) });
  const columns = await store.rows("SELECT column_name,data_type FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='game_user' AND column_name IN ('avatar_hash','avatar_object_key')");
  assert.equal(columns.length, 2); assert.ok(columns.every(row => ['char', 'varchar'].includes(row.DATA_TYPE || row.data_type)));
  assert.equal((await store.rows("SHOW INDEX FROM game_user WHERE Key_name='ix_user_avatar_hash'"))[0].Column_name, 'avatar_hash');
});

test('real MySQL stores only the current canonical COS key and atomically replaces optional nickname', async () => {
  const user = await player('avatar-current'), first = hash('first-' + user.id), second = hash('second-' + user.id);
  await store.saveAvatar(user.id, first, key(user.id, first), '保留昵称');
  const replacement = await store.saveAvatar(user.id, second, key(user.id, second));
  assert.equal(replacement.previousObjectKey, key(user.id, first)); assert.equal(replacement.user.nickname, '保留昵称');
  assert.equal(await store.avatar(first), null); assert.deepEqual(await store.avatar(second), { objectKey: key(user.id, second) });
  assert.equal(await store.avatarObjectInUse(key(user.id, first)), false); assert.equal(await store.avatarObjectInUse(key(user.id, second)), true);
  assert.equal(await store.avatar('invalid'), null); assert.equal(await store.avatarObjectInUse('https://other.invalid/private'), false);
  await assert.rejects(store.saveAvatar(user.id, first, 'unrelated/private.webp'), error => error instanceof ApiError && error.code === 'INVALID_AVATAR');
  await assert.rejects(store.saveAvatar(user.id, first, key(user.id, first), 'x'.repeat(500)), (error: any) => error?.code === 'ER_DATA_TOO_LONG');
  assert.deepEqual(await store.user(user.id), replacement.user);
  assert.deepEqual(await store.avatar(second), { objectKey: key(user.id, second) });
  assert.equal(await store.avatar(first), null);
});

test('real MySQL parallel avatar metadata writes remain a single consistent user row and preserve private fields', async () => {
  const user = await player('avatar-concurrent');
  const digests = Array.from({ length: 4 }, (_, index) => hash(user.id + ':avatar-' + index));
  const results = await Promise.all(digests.map((digest, index) => store.saveAvatar(user.id, digest, key(user.id, digest), '昵称' + index)));
  assert.equal(results.length, 4);
  const row = (await store.rows('SELECT avatar_hash,avatar_object_key,nickname FROM game_user WHERE id=?', [user.id]))[0];
  assert.ok(digests.includes(row.avatar_hash)); assert.equal(row.avatar_object_key, key(user.id, row.avatar_hash));
  const current = await store.user(user.id);
  assert.equal(current?.avatarUrl, avatarPath(row.avatar_hash, user.id));
  assert.equal('avatar_hash' in current!, false); assert.equal('avatar_object_key' in current!, false);
  for (const digest of digests) assert.equal((await store.avatar(digest))?.objectKey ?? null, digest === row.avatar_hash ? row.avatar_object_key : null);
});

test('real MySQL score, invite and share projections carry the current avatar without exposing storage metadata', async () => {
  const owner = await player('avatar-projection'), friend = await player('avatar-friend');
  const digest = hash('projected-' + owner.id);
  await store.saveAvatar(owner.id, digest, key(owner.id, digest));
  await pool.execute('INSERT INTO game_best(game_id,user_id,score) VALUES (?,?,?)', [GAME_ID, owner.id, 250]);
  const board = await store.leaderboard(owner.id, 100);
  assert.equal(board.me?.avatarUrl, avatarPath(digest, owner.id));
  const invite = await store.invites(owner.id);
  assert.equal((await store.shareCard(invite.inviteCode, null))?.avatarUrl, avatarPath(digest, owner.id));
  await store.likeShare(invite.inviteCode, friend.id);
  await pool.execute('INSERT INTO game_referral(inviter_id,invitee_id,qualified_at) VALUES (?,?,UTC_TIMESTAMP(3))', [owner.id, friend.id]);
  const inviteBoard = await store.inviteLeaderboard(owner.id, 100);
  assert.equal(inviteBoard.me?.avatarUrl, avatarPath(digest, owner.id));
  assert.equal((await store.users(100)).find(user => user.id === owner.id)?.avatarUrl, avatarPath(digest, owner.id));
});

test('real MySQL cleanup waits for an in-flight metadata transaction before deciding whether its unique key is unused', async () => {
  const owner = await player('avatar-cleanup-commit'), db = await pool.getConnection();
  let checking: Promise<boolean> | undefined;
  try {
    for (const commit of [true, false]) {
      const digest = hash(owner.id + ':in-flight:' + commit), objectKey = key(owner.id, digest);
      await db.beginTransaction();
      await db.execute('UPDATE game_user SET avatar_hash=?,avatar_object_key=? WHERE id=?', [digest, objectKey, owner.id]);
      let settled = false;
      checking = store.avatarObjectInUse(objectKey).then(value => { settled = true; return value; });
      await delay(50);
      assert.equal(settled, false, 'Cleanup must wait for the user row save rather than reading the old committed metadata');
      if (commit) await db.commit(); else await db.rollback();
      assert.equal(await checking, commit);
    }
  } finally {
    await db.rollback(); db.release(); await checking?.catch(() => undefined);
  }
});
