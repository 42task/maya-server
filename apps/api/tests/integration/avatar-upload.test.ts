import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { before, after, test } from 'node:test';
import mysql from 'mysql2/promise';
import { ApiError, avatarPath, hash } from '../../src/domain.ts';
import { MysqlStore } from '../../src/store.ts';
import { AvatarUploadStore } from '../../src/avatar-upload-store.ts';
import { migrate } from '../../src/migrate.ts';

const host = process.env.TEST_MYSQL_HOST || '127.0.0.1', database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
const port = Number(process.env.TEST_MYSQL_PORT || 13316);
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host)); assert.equal(database, 'leqi_test');
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const pool = mysql.createPool({ host, port, database, user: process.env.TEST_MYSQL_USER || 'leqi_test',
  password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password', charset: 'utf8mb4', timezone: 'Z', dateStrings: true,
  supportBigNumbers: true, bigNumberStrings: true, connectionLimit: 12, connectTimeout: 2000 });
const store = new MysqlStore(pool), uploads = new AvatarUploadStore(store), appId = 'wx' + randomBytes(8).toString('hex');
const users: string[] = [];
let initialized = false;
const code = (name: string) => (error: unknown) => error instanceof ApiError && error.code === name;
const canonical = (userId: string, digest: string) => 'avatars/' + userId + '/' + digest + '.webp';
async function player() { const user = await store.login(appId, randomBytes(16).toString('hex')); users.push(user.id); return user; }
before(async () => { assert.equal((await store.rows('SELECT DATABASE() AS db'))[0].db, 'leqi_test'); await migrate(store); initialized = true; });
after(async () => {
  try {
    if (initialized && users.length) await pool.execute('DELETE FROM game_user WHERE id IN (' + users.map(() => '?').join(',') + ')', users);
  } finally { await pool.end(); }
});

test('real MySQL upload intents retain an owner-only nickname draft through migrations and repository recreation', async () => {
  const owner = await player(), intent = await uploads.create(owner.id, 123, '  待保存昵称  ');
  assert.match(intent.id, /^[a-f0-9]{32}$/); assert.equal(intent.objectKey, 'avatar-uploads/' + owner.id + '/' + intent.id);
  assert.equal(intent.size, 123); assert.equal(intent.nickname, '待保存昵称');
  assert.ok(Date.parse(intent.expiresAt) > Date.now() && Date.parse(intent.expiresAt) <= Date.now() + 300000);
  assert.equal((await store.user(owner.id))?.nickname, owner.nickname);
  await Promise.all([migrate(store), migrate(store)]);
  const restarted = new AvatarUploadStore(new MysqlStore(pool));
  const claim = await restarted.claim(owner.id, intent.id); assert.equal(claim.status, 'processing');
  assert.deepEqual(claim.intent, intent);
  if (claim.status === 'processing') await restarted.release(owner.id, intent.id, claim.token);
  await assert.rejects(uploads.create(owner.id, 0), code('INVALID_AVATAR'));
  await assert.rejects(uploads.create(owner.id, 2097153), code('AVATAR_TOO_LARGE'));
  await assert.rejects(uploads.create(owner.id, 1, '长'.repeat(25)), code('INVALID_NICKNAME'));
});

test('real MySQL upload ownership and expiration are enforced without exposing a foreign intent', async () => {
  const owner = await player(), other = await player(), intent = await uploads.create(owner.id, 10);
  await assert.rejects(uploads.claim(other.id, intent.id), code('AVATAR_UPLOAD_NOT_FOUND'));
  await assert.rejects(uploads.claim(owner.id, 'f'.repeat(32)), code('AVATAR_UPLOAD_NOT_FOUND'));
  await pool.execute('UPDATE game_avatar_upload_intent SET expires_at=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=?', [intent.id]);
  await assert.rejects(uploads.claim(owner.id, intent.id), code('AVATAR_UPLOAD_EXPIRED'));
  assert.equal((await store.user(owner.id))?.avatarUrl, null);
});

test('real MySQL permits one processing claim per user across concurrent requests and distinct intents', async () => {
  const owner = await player(), first = await uploads.create(owner.id, 10), second = await uploads.create(owner.id, 11);
  const claims = await Promise.allSettled(Array.from({ length: 6 }, () => uploads.claim(owner.id, first.id)));
  const success = claims.filter(value => value.status === 'fulfilled'); assert.equal(success.length, 1);
  assert.ok(claims.filter(value => value.status === 'rejected').every(value => value.status === 'rejected' && code('AVATAR_BUSY')(value.reason)));
  const won = success[0]; assert.equal(won.status, 'fulfilled'); if (won.status !== 'fulfilled' || won.value.status !== 'processing') assert.fail('Expected one claim');
  await assert.rejects(new AvatarUploadStore(store).claim(owner.id, second.id), code('AVATAR_BUSY'));
  await uploads.release(owner.id, first.id, '0'.repeat(64));
  await assert.rejects(uploads.claim(owner.id, first.id), code('AVATAR_BUSY'));
  await uploads.release(owner.id, first.id, won.value.token);
  const next = await uploads.claim(owner.id, second.id); assert.equal(next.status, 'processing');
});

test('real MySQL reclaims an expired lease but an older worker cannot finalize or release the replacement claim', async () => {
  const owner = await player(), intent = await uploads.create(owner.id, 10);
  const first = await uploads.claim(owner.id, intent.id); if (first.status !== 'processing') assert.fail('Expected processing');
  await pool.execute('UPDATE game_avatar_upload_intent SET lease_until=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=?', [intent.id]);
  const next = await uploads.claim(owner.id, intent.id); if (next.status !== 'processing') assert.fail('Expected replacement');
  assert.notEqual(first.token, next.token);
  const digest = hash('lease-final-' + owner.id);
  await assert.rejects(uploads.finalize(owner.id, intent.id, first.token, digest, canonical(owner.id, digest)), code('AVATAR_UPLOAD_CONFLICT'));
  await uploads.release(owner.id, intent.id, first.token);
  const row = (await store.rows('SELECT status,lease_token FROM game_avatar_upload_intent WHERE id=?', [intent.id]))[0];
  assert.equal(row.status, 'processing'); assert.equal(row.lease_token, next.token);
  assert.equal((await store.user(owner.id))?.avatarUrl, null);
  await uploads.finalize(owner.id, intent.id, next.token, digest, canonical(owner.id, digest));
});

test('real MySQL completion commits draft nickname and metadata once and replay returns the current profile', async () => {
  const owner = await player(), intent = await uploads.create(owner.id, 10, '原草稿');
  const claim = await uploads.claim(owner.id, intent.id); if (claim.status !== 'processing') assert.fail('Expected processing');
  const digest = hash('completed-' + owner.id), result = await uploads.finalize(owner.id, intent.id, claim.token, digest, canonical(owner.id, digest));
  assert.equal(result.user.nickname, '原草稿'); assert.equal(result.user.avatarUrl, avatarPath(digest, owner.id));
  const later = hash('later-' + owner.id); await store.saveAvatar(owner.id, later, canonical(owner.id, later), '后续资料');
  await pool.execute('UPDATE game_avatar_upload_intent SET expires_at=UTC_TIMESTAMP(3)-INTERVAL 1 HOUR WHERE id=?', [intent.id]);
  const replay = await uploads.claim(owner.id, intent.id); assert.equal(replay.status, 'complete');
  if (replay.status === 'complete') { assert.equal(replay.user.nickname, '后续资料'); assert.equal(replay.user.avatarUrl, avatarPath(later, owner.id)); }
  assert.equal((await uploads.finalize(owner.id, intent.id, claim.token, digest, canonical(owner.id, digest))).user.nickname, '后续资料');
  assert.equal((await store.user(owner.id))?.avatarUrl, avatarPath(later, owner.id));
});

test('real MySQL rolls back both profile update and intent completion when final completion update fails', async () => {
  const owner = await player(), old = hash('before-rollback-' + owner.id);
  const original = await store.saveAvatar(owner.id, old, canonical(owner.id, old), '原资料');
  const intent = await uploads.create(owner.id, 10, '不能半保存');
  const claim = await uploads.claim(owner.id, intent.id); if (claim.status !== 'processing') assert.fail('Expected processing');
  // Inject one failure through a connection proxy while retaining the real
  // MySQL transaction/rollback. This needs no server SUPER or trigger changes.
  const failingStore = new MysqlStore(pool), transaction = failingStore.transaction.bind(failingStore), failure = new Error('injected completion failure');
  failingStore.transaction = operation => transaction(db => operation(new Proxy(db, { get(target, property) {
    if (property === 'execute') return (sql: string, ...args: unknown[]) => {
      if (sql.includes('game_avatar_upload_intent') && sql.includes("SET status='complete'")) throw failure;
      return Reflect.apply(target.execute, target, [sql, ...args]);
    };
    const value = Reflect.get(target, property); return typeof value === 'function' ? value.bind(target) : value;
  } })));
  const digest = hash('rollback-' + owner.id);
  await assert.rejects(new AvatarUploadStore(failingStore).finalize(owner.id, intent.id, claim.token, digest, canonical(owner.id, digest)), error => error === failure);
  assert.deepEqual(await store.user(owner.id), original.user);
  assert.equal((await store.rows('SELECT status FROM game_avatar_upload_intent WHERE id=?', [intent.id]))[0].status, 'processing');
  assert.equal(await store.avatar(digest), null);
  assert.equal((await uploads.finalize(owner.id, intent.id, claim.token, digest, canonical(owner.id, digest))).user.nickname, '不能半保存');
});

test('real MySQL intent retention cleanup deletes at most one hundred expired rows per preparation', async () => {
  const owner = await player(), old = Array.from({ length: 111 }, () => randomBytes(16).toString('hex'));
  await pool.execute('INSERT INTO game_avatar_upload_intent(id,user_id,object_key,expected_size,expires_at) VALUES ' +
    old.map(() => '(?,?,?,?,UTC_TIMESTAMP(3)-INTERVAL 48 HOUR)').join(','), old.flatMap(id => [id, owner.id, 'avatar-uploads/' + owner.id + '/' + id, 1]));
  await uploads.create(owner.id, 1);
  const count = (await store.rows('SELECT COUNT(*) AS n FROM game_avatar_upload_intent WHERE user_id=? AND expires_at<UTC_TIMESTAMP(3)', [owner.id]))[0];
  assert.equal(Number(count.n), 11);
});
