import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { hash, secret, weekWindow } from '../src/domain.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';

async function fixture(t: TestContext) {
  const store = new MemoryStore(), tickets = new MemoryTickets();
  const app = createApp({ store, tickets, wechat: new TestWeChat(), appId: 'wx-test-app',
    publicOrigin: 'https://leqi.test', adminPassword: 'test-password-at-least-sixteen',
    rokid: { verify: async (accountId, accountCode) => accountCode === 'verified-' + accountId } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  async function req(path: string, token?: string, body?: unknown) {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST', headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json(), cacheControl: response.headers.get('cache-control') };
  }
  async function login(name: string, inviteCode?: string) {
    const response = await req('/auth/wechat', undefined, { code: 'wx-' + name, inviteCode });
    assert.equal(response.status, 200); return response.data;
  }
  async function bind(token: string, accountId: string) {
    const qr = await req('/bindings', token, {}); assert.equal(qr.status, 200);
    const claim = await req('/bindings/claim', undefined, { ticket: new URL(qr.data.qrText).searchParams.get('ticket'),
      accountId, accountCode: 'verified-' + accountId }); assert.equal(claim.status, 200); return claim.data;
  }
  return { store, tickets, req, login, bind };
}

test('share cards are public metadata, friend likes require mini login and retries cannot add likes', async t => {
  const f = await fixture(t), owner = await f.login('owner'), friend = await f.login('friend');
  assert.equal((await f.req('/shares/me')).status, 401);
  const emptyCodeCount = f.store.inviteCodes.size;
  assert.equal((await f.req('/shares/' + 'f'.repeat(32))).status, 404);
  assert.equal(f.store.inviteCodes.size, emptyCodeCount);
  const own = await f.req('/shares/me', owner.accessToken); assert.equal(own.status, 200);
  assert.match(own.data.shareCode, /^[a-f0-9]{32}$/);
  assert.equal(own.data.shareCode, (await f.req('/invites', owner.accessToken)).data.inviteCode);
  assert.equal((await f.req('/shares/me', owner.accessToken)).data.shareCode, own.data.shareCode);
  const path = '/shares/' + own.data.shareCode;
  const publicCard = await f.req(path); assert.equal(publicCard.status, 200);
  assert.equal(publicCard.data.likeCount, 0); assert.equal(publicCard.data.likedByMe, false);
  const publicText = JSON.stringify(publicCard.data);
  for (const hidden of ['openid', 'phone', 'session', 'token', owner.accessToken]) assert.equal(publicText.includes(hidden), false);
  assert.equal((await f.req(path + '/likes', undefined, {})).status, 401);
  assert.equal((await f.req(path + '/likes', own.data.shareCode, {})).status, 401);
  const self = await f.req(path + '/likes', owner.accessToken, {});
  assert.equal(self.status, 422); assert.equal(self.data.error.code, 'SELF_LIKE');
  const deviceToken = secret();
  await f.store.createSession({ hash: hash(deviceToken), kind: 'device', userId: friend.user.id, agentDeviceId: null, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  assert.equal((await f.req(path + '/likes', deviceToken, {})).status, 401);
  const retries = await Promise.all(Array.from({ length: 8 }, () => f.req(path + '/likes', friend.accessToken,
    { userId: owner.user.id, likerId: owner.user.id, likeCount: 999, invitedCount: 999 })));
  assert.ok(retries.every(response => response.status === 200 && response.data.likeCount === 1 && response.data.likedByMe));
  assert.equal(f.store.shareLikes.size, 1);
  assert.equal((await f.req(path, friend.accessToken)).data.likedByMe, true);
  assert.equal((await f.req(path)).data.likedByMe, false);
  assert.equal((await f.req(path)).data.invitedCount, 0);
  assert.equal((await f.req('/leaderboard?metric=likes', owner.accessToken)).data.me.count, 1);
  const invalid = await f.req('/shares/invalid/likes', friend.accessToken, {}); assert.equal(invalid.status, 404);
  const expired = secret(); assert.equal((await f.req(path, expired)).status, 401);
  const foreign = await f.store.login('another-app', 'foreign');
  const foreignToken = secret();
  await f.store.createSession({ hash: hash(foreignToken), kind: 'mini', userId: foreign.id, agentDeviceId: null, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  assert.equal((await f.req(path + '/likes', foreignToken, {})).status, 404);
  assert.equal((await f.req(path, foreignToken)).status, 404);
  assert.equal((await f.req(path)).data.likeCount, 1);
});

test('share referral becomes an invite rank only after verified first binding and remains independent of likes', async t => {
  const f = await fixture(t), owner = await f.login('inviter');
  const card = (await f.req('/shares/me', owner.accessToken)).data;
  const friend = await f.login('new-friend', card.shareCode);
  await f.req('/shares/' + card.shareCode + '/likes', friend.accessToken, {});
  assert.equal((await f.req('/leaderboard?metric=invites', owner.accessToken)).data.me, null);
  assert.equal((await f.req('/auth/phone', friend.accessToken, { code: 'wx-phone-authorized' })).status, 200);
  assert.equal((await f.req('/shares/' + card.shareCode)).data.invitedCount, 0);
  const eye = await f.bind(friend.accessToken, 'invited-rokid');
  assert.equal((await f.req('/leaderboard?metric=invites', owner.accessToken)).data.me.count, 1);
  assert.equal((await f.req('/shares/' + card.shareCode)).data.invitedCount, 1);
  await f.bind(friend.accessToken, 'invited-rokid');
  // Repeated successful authorization and binding preserves one qualification.
  await f.req('/auth/phone', friend.accessToken, { code: 'wx-phone-authorized' });
  assert.equal((await f.req('/leaderboard?metric=invites&period=week')).data.items[0].count, 1);
  assert.equal((await f.req('/leaderboard?metric=likes')).data.items[0].count, 1);
  assert.equal((await f.req('/leaderboard')).data.items.length, 0);
  assert.equal((await f.req('/shares/me', eye.accessToken)).status, 401);
});

test('social rank ties, out-of-limit me, zero activity and persistent administrator exclusion apply to both metrics', async t => {
  const f = await fixture(t);
  const players = await Promise.all(['root', 'first', 'tie', 'third', 'inactive'].map(name => f.login(name)));
  for (const [index, player] of players.entries()) {
    const ownerId = player.user.id;
    for (let j = 0; j < [4, 2, 2, 1, 0][index]; j++) {
      const likerId = 'liker-' + index + '-' + j;
      f.store.shareLikes.set(ownerId + ':' + likerId, { ownerId, likerId, createdAt: new Date().toISOString() });
      f.store.referrals.set(likerId, { inviterId: ownerId, qualifiedAt: new Date().toISOString() });
    }
  }
  f.store.adminAuthorities.set('wx-test-app', { appId: 'wx-test-app', userId: players[0].user.id, active: false, createdAt: new Date().toISOString() });
  for (const metric of ['likes', 'invites']) for (const period of ['all', 'week']) {
    const board = await f.req('/leaderboard?metric=' + metric + '&period=' + period + '&limit=1', players[3].accessToken);
    assert.equal(board.status, 200); assert.equal(board.data.metric, metric); assert.equal(board.data.period, period);
    assert.deepEqual(board.data.items.map((row: any) => [row.userId, row.rank, row.count]), [[players[1].user.id, 1, 2]]);
    assert.equal(board.data.me.rank, 3); assert.equal(board.data.me.count, 1);
    assert.equal((await f.req('/leaderboard?metric=' + metric, players[0].accessToken)).data.me, null);
    assert.equal((await f.req('/leaderboard?metric=' + metric, players[4].accessToken)).data.me, null);
    const all = await f.req('/leaderboard?metric=' + metric);
    assert.deepEqual(all.data.items.map((row: any) => row.rank), [1, 1, 3]); assert.equal(all.data.me, null);
  }
  for (const query of ['metric=other', 'metric=likes&metric=invites', 'metric=likes&period=month', 'metric=invites&limit=0', 'metric=likes&gameId=other']) {
    assert.ok([404, 422].includes((await f.req('/leaderboard?' + query)).status));
  }
});

test('an active administrator can opt into only their own leaderboard row from a mini session', async t => {
  const f = await fixture(t);
  const admin = await f.login('private-admin'), player = await f.login('private-player');
  const foreign = await f.store.login('other-app', 'foreign-admin');
  const now = Date.now(), timestamp = new Date(now).toISOString();
  t.mock.method(Date, 'now', () => now);
  async function session(userId: string, kind: 'mini' | 'device') {
    const token = secret();
    await f.store.createSession({ hash: hash(token), kind, userId, agentDeviceId: null, expiresAt: new Date(now + 60_000).toISOString() });
    return token;
  }
  const devices = new Map<string, string>();
  for (const [userId, value] of [[admin.user.id, 2], [player.user.id, 3], [foreign.id, 4]] as const) {
    await f.store.updatePhone(userId, '+8613800138000');
    const token = await session(userId, 'device');
    devices.set(userId, token);
    const runId = await f.store.createRun(userId, hash(token));
    await f.store.finishRun(runId, userId, hash(token), { score: value, attempted: value, cleared: value,
      bossCleared: 0, maxCombo: 1, perfects: 0, durationMs: 0 });
    for (let index = 0; index < value; index++) {
      const friendId = `${userId}-${index}`;
      f.store.shareLikes.set(friendId, { ownerId: userId, likerId: friendId, createdAt: timestamp });
      f.store.referrals.set(friendId, { inviterId: userId, qualifiedAt: timestamp });
    }
  }
  const authority = { appId: 'wx-test-app', userId: admin.user.id, active: true, createdAt: timestamp };
  f.store.adminAuthorities.set(authority.appId, authority);
  f.store.adminAuthorities.set('other-app', { ...authority, appId: 'other-app', userId: foreign.id });
  const foreignToken = await session(foreign.id, 'mini');
  f.store.titles.set(player.user.id, 'debut');
  f.store.titles.set(admin.user.id, 'debut');
  for (const metric of ['score', 'likes', 'invites']) for (const period of ['all', 'week']) {
    const path = `/leaderboard?metric=${metric}&period=${period}`;
    const optIn = `${path}&includeSelf=true&userId=${foreign.id}`;
    const own = await f.req(optIn, admin.accessToken);
    assert.equal(own.status, 200);
    assert.equal(own.cacheControl, 'no-store');
    assert.equal(own.data.privateView, true);
    assert.deepEqual(own.data.items.map((row: any) => [row.userId, row.rank]), [[player.user.id, 1], [admin.user.id, 2]]);
    assert.equal(own.data.me.userId, admin.user.id);
    const limited = await f.req(optIn + '&limit=1', admin.accessToken);
    assert.equal(limited.data.items.length, 1);
    assert.equal(limited.data.me.rank, 2);
    assert.equal(limited.data.me.title, metric === 'score' ? '开机新鸭' : undefined);
    assert.equal(limited.data.items[0].title, metric === 'score' ? '开机新鸭' : undefined);
    for (const row of [limited.data.me, limited.data.items[0]]) {
      assert.equal(row.outfit, metric === 'score' ? 'debut' : undefined);
      for (const key of ['titleId', 'achievements', 'workshop', 'room', 'challenge']) assert.equal(key in row, false);
    }
    assert.equal(limited.data.nextHigherScore, metric === 'score' ? 3 : undefined);
    assert.equal(limited.data.privateView, true);
    assert.equal((await f.req(path, admin.accessToken)).data.me, null);
    for (const token of [undefined, player.accessToken, devices.get(admin.user.id), foreignToken]) {
      const publicView = await f.req(optIn, token);
      assert.equal(publicView.data.privateView, undefined);
      assert.equal(publicView.data.nextHigherScore, undefined);
      assert.deepEqual(publicView.data.items.map((row: any) => [row.userId, row.rank]), [[player.user.id, 1]]);
      assert.equal(publicView.data.me?.userId ?? null, token === player.accessToken ? player.user.id : null);
    }
    authority.active = false;
    const revoked = await f.req(optIn, admin.accessToken);
    assert.equal(revoked.data.me, null);
    assert.equal(revoked.data.privateView, undefined);
    assert.deepEqual(revoked.data.items.map((row: any) => row.userId), [player.user.id]);
    authority.active = true;
  }
});

test('weekly social counts use Beijing event boundaries and duplicate likes retain their original week', async t => {
  const f = await fixture(t), owner = await f.login('historical-owner'), friend = await f.login('historical-friend');
  const card = (await f.req('/shares/me', owner.accessToken)).data;
  const anchor = Date.parse('2026-12-09T04:00:00Z'), window = weekWindow(anchor);
  t.mock.method(Date, 'now', () => anchor);
  const start = Date.parse(window.start), end = Date.parse(window.end);
  const times = [start - 1, start, end - 1, end];
  times.forEach((time, index) => {
    const likerId = index === 0 ? friend.user.id : 'boundary-' + index;
    f.store.shareLikes.set(owner.user.id + ':' + likerId, { ownerId: owner.user.id, likerId, createdAt: new Date(time).toISOString() });
    f.store.referrals.set('invite-boundary-' + index, { inviterId: owner.user.id, qualifiedAt: new Date(time).toISOString() });
  });
  for (const metric of ['likes', 'invites']) {
    assert.equal((await f.req('/leaderboard?metric=' + metric + '&period=all', owner.accessToken)).data.me.count, 4);
    assert.equal((await f.req('/leaderboard?metric=' + metric + '&period=week', owner.accessToken)).data.me.count, 2);
  }
  assert.equal((await f.req('/shares/' + card.shareCode + '/likes', friend.accessToken, {})).data.likeCount, 4);
  assert.equal((await f.req('/leaderboard?metric=likes&period=week', owner.accessToken)).data.me.count, 2);
  assert.equal(f.store.shareLikes.get(owner.user.id + ':' + friend.user.id)!.createdAt, new Date(start - 1).toISOString());
});
