import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import mysql from 'mysql2/promise';
import { MysqlStore } from '../../src/store.ts';
import { migrate } from '../../src/migrate.ts';
import { ApiError, GAME_ID, hash, secret, type User, type Session, type SessionToken } from '../../src/domain.ts';
import { createApp } from '../../src/app.ts';
import { DevicePairingStore } from '../../src/device-pairing-store.ts';
import { RedisTickets } from '../../src/tickets.ts';
import { MemoryTickets, TestWeChat } from '../support/memory.ts';

// Only the explicitly disposable local database may be modified by this suite.
const host = process.env.TEST_MYSQL_HOST || '127.0.0.1';
const database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host)); assert.equal(database, 'leqi_test');
const port = Number(process.env.TEST_MYSQL_PORT || 13316);
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const pool = mysql.createPool({ host, port, database, user: process.env.TEST_MYSQL_USER || 'leqi_test',
  password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password', charset: 'utf8mb4', timezone: 'Z',
  dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, connectionLimit: 12, connectTimeout: 2000 });
const store = new MysqlStore(pool), namespace = 'dev_' + randomBytes(8).toString('hex');
const users = new Set<string>();
async function user(name: string, verified = true, inviteCode?: string): Promise<User> {
  const owner = await store.login(namespace, name, inviteCode); users.add(owner.id);
  return verified ? store.updatePhone(owner.id, '+8613800138000') : owner;
}
function token(): SessionToken {
  return { hash: hash(randomBytes(32).toString('hex')), expiresAt: new Date(Date.now() + 180 * 86400000).toISOString() };
}
async function mini(owner: User): Promise<Session> {
  const value: Session = { ...token(), userId: owner.id, kind: 'mini', agentDeviceId: null };
  await store.createSession(value); return value;
}
async function deviceSession(credential: SessionToken): Promise<Session> {
  const value = await store.session(credential.hash); assert.ok(value?.deviceBindingId); return value;
}
const digest = (label: string) => hash('agent-device:' + namespace + '-' + label);
const errorCode = (code: string) => (error: unknown) => error instanceof ApiError && error.code === code;

before(async () => {
  assert.equal((await store.rows('SELECT DATABASE() AS db'))[0].db, 'leqi_test');
  await Promise.all(Array.from({ length: 4 }, () => migrate(store)));
});
after(async () => {
  try {
    const ids = [...users];
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      await pool.execute(`DELETE FROM game_referral WHERE invitee_id IN (${placeholders}) OR inviter_id IN (${placeholders})`, [...ids, ...ids]);
      await pool.execute(`DELETE FROM game_invite_code WHERE user_id IN (${placeholders})`, ids);
      for (const table of ['game_session', 'game_device_binding', 'game_rokid_binding'])
        await pool.execute(`DELETE FROM ${table} WHERE user_id IN (${placeholders})`, ids);
      await pool.execute(`DELETE FROM game_user WHERE id IN (${placeholders})`, ids);
    }
  } finally { await pool.end(); }
});

test('device migration is repeatable and preserves live bindings with unique device and owner keys', async () => {
  const owner = await user('migration'), credential = token();
  await store.bindDevice(owner.id, digest('migration'), credential);
  const original = await deviceSession(credential);
  await Promise.all(Array.from({ length: 4 }, () => migrate(store)));
  assert.deepEqual(await store.session(credential.hash), original);
  for (const [name, columns] of [['uq_device_identifier', ['device_hash']], ['uq_device_owner', ['user_id']]] as const) {
    const index = await store.rows('SHOW INDEX FROM game_device_binding WHERE Key_name=?', [name]);
    assert.deepEqual(index.map(row => row.Column_name), columns);
    assert.ok(index.every(row => Number(row.Non_unique) === 0));
  }
  const fk = await store.rows(`SELECT referenced_table_name AS parent FROM information_schema.key_column_usage
    WHERE table_schema=DATABASE() AND table_name='game_session' AND column_name='device_binding_id'`);
  assert.equal(fk[0].parent, 'game_device_binding');
});

test('secure QR confirms one claimant and signs writes, then an existing binding can upgrade without changing its run', async t => {
  const redisUrl = new URL(process.env.TEST_REDIS_URL || 'redis://127.0.0.1:16386');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(redisUrl.hostname));
  const redis = new RedisTickets(redisUrl.href);
  await redis.connect();
  t.after(() => redis.client.close());
  const publicOrigin = 'https://leqi.test';
  const configuration = {
    repository: new DevicePairingStore(store), masterKey: randomBytes(32), requireSignatures: false,
    reserveNonce: redis.reserveDeviceNonce.bind(redis),
  };
  const server = createApp({ store, deviceSecurity: configuration, tickets: new MemoryTickets(), wechat: new TestWeChat(),
    publicOrigin, appId: namespace, adminPassword: 'test-only-password-length' }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  type Signing = { bindingId: string; signingKey: string };
  const route = '/games/' + GAME_ID + '/runs';
  const signature = (signing: Signing, path: string, serialized: string, method = 'POST') => {
    const timestamp = Math.floor(Date.now() / 1000).toString(), nonce = randomBytes(16).toString('hex');
    const digest = createHash('sha256').update(serialized, 'utf8').digest('hex');
    const proof = createHmac('sha256', Buffer.from(signing.signingKey, 'hex'))
      .update(JSON.stringify(['leqi-device-v1', publicOrigin, method, '/api/v1' + path, digest, signing.bindingId, timestamp, nonce]))
      .digest('hex');
    return { 'X-Device-Timestamp': timestamp, 'X-Device-Nonce': nonce, 'X-Device-Signature': proof };
  };
  async function submit(path: string, bearer: string | null, body: unknown, headers: Record<string, string> = {}, method = 'POST') {
    const response = await fetch('http://127.0.0.1:' + address.port + '/api/v1' + path, {
      method, headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}) },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }
  async function miniCredential(owner: User) {
    const raw = secret();
    await store.createSession({ ...token(), hash: hash(raw), userId: owner.id, agentDeviceId: null, kind: 'mini' });
    return raw;
  }
  async function deviceCredential(owner: User, id: string) {
    const raw = secret();
    await store.bindDevice(owner.id, hash('agent-device:' + id), { ...token(), hash: hash(raw) });
    return raw;
  }
  const pending = '/bindings/device/pending';
  const owner = await user('secure-owner'), other = await user('secure-other');
  const ownerMini = await miniCredential(owner), otherMini = await miniCredential(other);
  const oldBearer = await deviceCredential(owner, namespace + '-old');
  const qr = await submit('/bindings', ownerMini, { secure: true });
  assert.equal(qr.status, 200);
  const url = new URL(qr.data.qrText);
  const ticket = url.searchParams.get('ticket');
  assert.equal(url.searchParams.get('mode'), 'secure');
  const [chosen, competing] = await Promise.all([
    submit(pending, null, { ticket, agentDeviceId: namespace + '-chosen' }),
    submit(pending, null, { ticket, agentDeviceId: namespace + '-competing' }),
  ]);
  assert.equal(chosen.status, 200); assert.equal(competing.status, 200);
  assert.match(chosen.data.confirmationCode, /^\d{6}$/);
  assert.notEqual(chosen.data.confirmationCode, competing.data.confirmationCode);
  assert.equal((await submit('/bindings/device/claim', null, { ticket, agentDeviceId: namespace + '-old' })).status, 410);
  const ownerList = (await submit(pending + '/list', ownerMini, { ticket })).data.items;
  assert.equal(ownerList.length, 2);
  assert.equal(JSON.stringify(ownerList).includes(chosen.data.claimSecret), false);
  assert.deepEqual((await submit(pending + '/list', otherMini, {})).data, { items: [] });
  const chosenPath = pending + '/' + chosen.data.requestId;
  const competingPath = pending + '/' + competing.data.requestId;
  assert.equal((await submit(chosenPath + '/confirm', otherMini, {})).status, 410);
  const chosenProof = { claimSecret: chosen.data.claimSecret };
  assert.deepEqual((await submit(chosenPath + '/redeem', null, chosenProof)).data, { status: 'pending' });
  assert.equal((await submit(chosenPath + '/confirm', ownerMini, {})).status, 200);
  assert.equal((await submit(competingPath + '/confirm', ownerMini, {})).status, 409);
  assert.ok(await store.session(hash(oldBearer)), 'confirmation alone must keep the current device active');
  assert.equal((await submit(chosenPath + '/redeem', null, { claimSecret: competing.data.claimSecret })).status, 410);
  const device = await submit(chosenPath + '/redeem', null, chosenProof);
  assert.equal(device.status, 200); assert.equal(device.data.status, 'confirmed');
  assert.deepEqual((await submit(chosenPath + '/redeem', null, chosenProof)).data, device.data);
  assert.equal(await store.session(hash(oldBearer)), null);
  const legacyQr = await submit('/bindings', ownerMini, {});
  assert.equal((await submit('/bindings/device/claim', null, {
    ticket: new URL(legacyQr.data.qrText).searchParams.get('ticket'), agentDeviceId: namespace + '-old',
  })).data.error.code, 'DEVICE_SIGNATURE_REQUIRED');
  const bearer = device.data.accessToken;
  const json = ' { } ';
  const missingSignature = await submit(route, bearer, {});
  assert.equal(missingSignature.data.error.code, 'DEVICE_SIGNATURE_REQUIRED');
  const headers = signature(device.data, route, json);
  assert.equal((await submit(route, bearer, '{}', headers)).data.error.code, 'DEVICE_SIGNATURE_INVALID');
  const opened = await submit(route, bearer, json, headers);
  assert.equal(opened.status, 200);
  assert.equal((await submit(route, bearer, json, headers)).data.error.code, 'DEVICE_SIGNATURE_REPLAY');
  await pool.execute('DELETE FROM game_run WHERE id=?', [opened.data.runId]);

  const upgradingUser = await user('secure-in-place');
  const upgradingMini = await miniCredential(upgradingUser);
  const identifier = namespace + '-upgrade';
  const upgradingBearer = await deviceCredential(upgradingUser, identifier);
  const original = await deviceSession({ hash: hash(upgradingBearer), expiresAt: '' });
  const oldRun = await submit(route, upgradingBearer, {});
  assert.equal(oldRun.status, 200);
  const upgrade = await submit(pending, upgradingBearer, { agentDeviceId: identifier });
  assert.equal(upgrade.status, 200);
  const upgradePath = pending + '/' + upgrade.data.requestId;
  assert.equal((await submit(upgradePath + '/confirm', upgradingMini, {})).status, 200);
  assert.equal((await submit(upgradePath + '/redeem', null, { claimSecret: upgrade.data.claimSecret })).status, 409);
  configuration.requireSignatures = true;
  assert.equal((await submit('/bindings', upgradingMini, {})).data.error.code, 'DEVICE_SIGNATURE_REQUIRED');
  assert.equal((await submit(route, upgradingBearer, {})).data.error.code, 'DEVICE_SIGNATURE_REQUIRED');
  const updated = await submit(upgradePath + '/redeem', upgradingBearer, { claimSecret: upgrade.data.claimSecret });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.accessToken, upgradingBearer);
  assert.equal(updated.data.expiresAt, original.expiresAt);
  assert.equal(updated.data.bindingId, original.deviceBindingId);
  const resultPath = '/runs/' + oldRun.data.runId + '/result';
  const result = JSON.stringify({ score: 1, attempted: 1, cleared: 1, maxCombo: 1, perfects: 1, durationMs: 1 });
  const game = '/games/' + GAME_ID;
  const campaign = game + '/campaign';
  const state = { version: 1, seed: 0, loop: 1, chapter: 0, offset: 0, lives: 4, score: 0,
    scoreRule: 'cleared-boss-v1', scoring: { points: 0, combo: 0, maxCombo: 0, perfects: 0, cleared: 0, bossCleared: 0, attempted: 0 } };
  const save = JSON.stringify({ revision: 0, mutationId: secret().slice(0, 32), state });
  assert.equal((await submit(campaign, upgradingBearer, save, {}, 'PUT')).data.error.code, 'DEVICE_SIGNATURE_REQUIRED');
  assert.equal((await submit(campaign, upgradingBearer, save, signature(updated.data, campaign, save, 'PUT'), 'PUT')).data.revision, 1);
  // An API restart reapplies all migration families while the signed run is open.
  await migrate(store);
  assert.equal((await store.session(hash(upgradingBearer)))?.deviceSigning, true);
  assert.deepEqual((await submit(campaign, upgradingBearer, undefined, {}, 'GET')).data.state, state);
  assert.deepEqual((await submit('/me', upgradingMini, undefined, {}, 'GET')).data.campaignProgress, { loop: 1, chapter: 0, offset: 0 });

  const growth = async () => (await submit(game + '/growth', upgradingMini, undefined, {}, 'GET')).data;
  const before = await growth();
  assert.equal(before.all.runs, 0);
  const choice = { kind: 'score', goal: 2, weekStartsAt: before.weekStartsAt };
  assert.equal((await submit(game + '/growth/challenge', upgradingMini, choice)).status, 200);
  assert.equal((await submit(resultPath, upgradingBearer, result)).data.error.code, 'DEVICE_SIGNATURE_REQUIRED');
  const receipt = await submit(resultPath, upgradingBearer, result, signature(updated.data, resultPath, result));
  assert.equal(receipt.status, 200);
  assert.equal(receipt.data.cartridgeSaved, true);
  assert.deepEqual(receipt.data.challenge, { ...choice, value: 1 });
  assert.equal((await submit(resultPath, upgradingBearer, result, signature(updated.data, resultPath, result))).status, 200);
  const afterRetry = await growth();
  assert.equal(afterRetry.all.runs, 1);
  assert.equal(afterRetry.week.bestScore, 1);
  assert.equal(afterRetry.checkIn.days[afterRetry.checkIn.today], true);
  const unlink = '/bindings/device';
  assert.equal((await submit(unlink, upgradingBearer, undefined, {}, 'DELETE')).data.error.code, 'DEVICE_SIGNATURE_REQUIRED');
  assert.equal((await submit(unlink, upgradingBearer, undefined, signature(updated.data, unlink, '', 'DELETE'), 'DELETE')).status, 200);
  assert.equal(await store.session(hash(upgradingBearer)), null);
  await pool.execute('DELETE FROM game_best WHERE user_id=?', [upgradingUser.id]);
  await pool.execute('DELETE FROM game_run WHERE id=?', [oldRun.data.runId]);
});

test('concurrent owners cannot steal one device identifier, and concurrent owner rebindings leave exactly one active credential', async () => {
  const owners = await Promise.all(Array.from({ length: 8 }, (_, index) => user('claim-' + index)));
  const claims = owners.map(owner => ({ owner, token: token() }));
  const shared = digest('shared');
  const results = await Promise.allSettled(claims.map(({ owner, token }) => store.bindDevice(owner.id, shared, token)));
  const winnerIndex = results.findIndex(result => result.status === 'fulfilled'); assert.notEqual(winnerIndex, -1);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  results.forEach((result, index) => { if (index !== winnerIndex) {
    assert.equal(result.status, 'rejected');
    assert.ok(errorCode('DEVICE_ALREADY_BOUND')((result as PromiseRejectedResult).reason));
  } });
  const winner = claims[winnerIndex];
  assert.ok(await store.session(winner.token.hash));
  assert.equal((await store.rows('SELECT user_id FROM game_device_binding WHERE device_hash=?', [shared])).length, 1);
  const replacements = Array.from({ length: 10 }, (_, index) => ({ token: token(), hash: digest('replacement-' + index) }));
  await Promise.all(replacements.map(value => store.bindDevice(winner.owner.id, value.hash, value.token)));
  assert.equal(await store.session(winner.token.hash), null);
  const active = await Promise.all(replacements.map(value => store.session(value.token.hash)));
  assert.equal(active.filter(Boolean).length, 1);
  assert.equal((await store.rows('SELECT id FROM game_device_binding WHERE user_id=?', [winner.owner.id])).length, 1);
});

test('phone checks, occupied-device conflicts and credential insert failures leave the original binding intact', async () => {
  const unverified = await user('unverified', false);
  await assert.rejects(store.bindDevice(unverified.id, digest('no-phone'), token()), errorCode('PHONE_REQUIRED'));
  assert.equal(await store.hasDeviceBinding(unverified.id), false);
  const owner = await user('rollback-owner'), other = await user('rollback-other');
  const first = token(), occupied = token();
  await store.bindDevice(owner.id, digest('original'), first);
  await store.bindDevice(other.id, digest('occupied'), occupied);
  const original = await deviceSession(first);
  await assert.rejects(store.bindDevice(owner.id, digest('occupied'), token()), errorCode('DEVICE_ALREADY_BOUND'));
  assert.deepEqual(await store.session(first.hash), original);
  assert.ok(await store.session(occupied.hash));
  const duplicate = await mini(owner);
  await assert.rejects(store.bindDevice(owner.id, digest('failed-replacement'), duplicate),
    (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY');
  assert.deepEqual(await store.session(first.hash), original);
  assert.ok(await store.session(duplicate.hash));
  assert.equal((await store.rows('SELECT id FROM game_device_binding WHERE device_hash=?', [digest('failed-replacement')])).length, 0);
});

test('an owner QR replaces legacy and Rokid credentials atomically, and stale devices cannot unlink a later binding', async () => {
  const owner = await user('migration-owner'), legacy = token();
  await store.createSession({ ...legacy, userId: owner.id, kind: 'device', agentDeviceId: 'old-legacy-device-label' });
  const firstRokid = token(), recoveredRokid = token(), accountHash = digest('old-rokid');
  await store.bindRokid(owner.id, accountHash, firstRokid);
  await store.recoverRokid(accountHash, recoveredRokid);
  const next = token();
  await store.bindDevice(owner.id, digest('migrated-device'), next);
  for (const old of [legacy, firstRokid, recoveredRokid]) assert.equal(await store.session(old.hash), null);
  assert.equal(await store.hasRokidBinding(owner.id), false);
  await assert.rejects(store.recoverRokid(accountHash, token()), errorCode('ROKID_NOT_BOUND'));
  await assert.rejects(store.bindRokid(owner.id, accountHash, token()), errorCode('DEVICE_ALREADY_BOUND'));
  const stale = await deviceSession(next), replacement = token();
  await store.bindDevice(owner.id, digest('migrated-device'), replacement);
  const active = await deviceSession(replacement);
  assert.notEqual(active.deviceBindingId, stale.deviceBindingId);
  assert.equal(active.agentDeviceId, digest('migrated-device'));
  await assert.rejects(store.unbindDevice(owner.id, stale), errorCode('DEVICE_NOT_BOUND'));
  assert.ok(await store.session(replacement.hash));
  await store.unbindDevice(owner.id, await mini(owner));
  assert.equal(await store.session(replacement.hash), null);
  assert.equal(await store.hasDeviceBinding(owner.id), false);
});

test('rebind and old-device unbind races cannot revoke the replacement; Rokid recovery races cannot restore a migrated binding', async () => {
  const owner = await user('racing-owner'), old = token();
  await store.bindDevice(owner.id, digest('racing-old'), old);
  const stale = await deviceSession(old), next = token();
  const results = await Promise.allSettled([
    store.bindDevice(owner.id, digest('racing-new'), next),
    store.unbindDevice(owner.id, stale),
  ]);
  assert.equal(results[0].status, 'fulfilled');
  if (results[1].status === 'rejected') assert.ok(errorCode('DEVICE_NOT_BOUND')(results[1].reason));
  assert.ok(await store.session(next.hash)); assert.equal(await store.session(old.hash), null);
  await store.unbindDevice(owner.id, await mini(owner));
  const rokid = token(), accountHash = digest('racing-rokid');
  await store.bindRokid(owner.id, accountHash, rokid);
  const recovered = token(), migrated = token();
  const recovery = await Promise.allSettled([
    store.recoverRokid(accountHash, recovered),
    store.bindDevice(owner.id, digest('racing-migrated'), migrated),
  ]);
  assert.equal(recovery[1].status, 'fulfilled');
  if (recovery[0].status === 'rejected') assert.ok(errorCode('ROKID_NOT_BOUND')(recovery[0].reason));
  assert.equal(await store.session(rokid.hash), null); assert.equal(await store.session(recovered.hash), null);
  assert.ok(await store.session(migrated.hash));
});

test('cross-mode claims serialize on the same owner and the device transition leaves one binding mode', async () => {
  const owner = await user('cross-mode'), rokid = token(), device = token();
  const results = await Promise.allSettled([
    store.bindRokid(owner.id, digest('cross-mode-rokid'), rokid),
    store.bindDevice(owner.id, digest('cross-mode-device'), device),
  ]);
  assert.equal(results[1].status, 'fulfilled');
  if (results[0].status === 'rejected') assert.ok(errorCode('DEVICE_ALREADY_BOUND')(results[0].reason));
  assert.equal(await store.hasRokidBinding(owner.id), false);
  assert.equal(await store.hasDeviceBinding(owner.id), true);
  assert.equal(await store.session(rokid.hash), null); assert.ok(await store.session(device.hash));
});

test('device scan qualifies invitations exactly once across unbind, replacement and repeated migration', async () => {
  const inviter = await user('inviter'), code = (await store.invites(inviter.id)).inviteCode;
  const friend = await user('invitee', true, code), actor = await mini(friend);
  assert.equal((await store.invites(inviter.id)).invitedCount, 0);
  const first = token(); await store.bindDevice(friend.id, digest('invited-first'), first);
  const qualification = async () => (await store.rows('SELECT qualified_at FROM game_referral WHERE invitee_id=?', [friend.id]))[0].qualified_at;
  const original = await qualification(); assert.ok(original);
  assert.equal((await store.invites(inviter.id)).invitedCount, 1);
  await store.unbindDevice(friend.id, actor);
  const second = token(); await store.bindDevice(friend.id, digest('invited-second'), second);
  await store.bindDevice(friend.id, digest('invited-third'), token());
  await migrate(store);
  assert.equal(await qualification(), original);
  assert.equal((await store.invites(inviter.id)).invitedCount, 1);
});
