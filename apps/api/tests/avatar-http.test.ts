import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import sharp from 'sharp';
import { createApp, type AppOptions } from '../src/app.ts';
import { ApiError, hash, secret } from '../src/domain.ts';
import { AVATAR_BODY_LIMIT } from '../src/avatar.ts';
import type { AvatarStorage } from '../src/avatar-storage.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';
import { MemoryAvatarUploads } from './support/avatar-upload-memory.ts';

const origin = 'https://avatar.test';
const avatarOrigin = 'https://maya-avatars-1251022382.cos.ap-nanjing.myqcloud.com';
const password = 'avatar-test-only-password-at-least-16';
const png = (color = '#e0b040') => sharp({ create: { width: 400, height: 300, channels: 3, background: color } }).png().toBuffer();

async function fixture(t: TestContext, avatarDecoder?: AppOptions['avatarDecoder']) {
  const store = new MemoryStore(), tickets = new MemoryTickets();
  const uploads = new MemoryAvatarUploads(store);
  const objects = new Map<string, Buffer>();
  const storage: AvatarStorage = {
    async signUpload(key, _size, expiresAt) { return { url: avatarOrigin + '/', formFields: { key, success_action_status: '204', 'test-expires': expiresAt } }; },
    async put(key, data) { objects.set(key, Buffer.from(data)); },
    async get(key) { const data = objects.get(key); return data ? Buffer.from(data) : null; },
    async delete(key) { objects.delete(key); },
  };
  const app = createApp({ store, tickets, wechat: new TestWeChat(), rokid: { verify: async () => true },
    appId: 'wx-avatar-http', publicOrigin: origin, adminPassword: password, avatarDecoder, avatarStorage: storage, avatarUploads: uploads });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/v1`;
  t.after(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  async function req(path: string, options: { token?: string; cookie?: string; method?: string; body?: unknown; form?: FormData; raw?: Buffer; type?: string } = {}) {
    const response = await fetch(base + path, { method: options.method || 'GET', headers: {
      ...(options.token ? { Authorization: 'Bearer ' + options.token } : {}), ...(options.cookie ? { Cookie: options.cookie } : {}),
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(options.type ? { 'Content-Type': options.type } : {}), Origin: origin,
    }, ...(options.form ? { body: options.form } : options.raw ? { body: options.raw } : options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
    return { status: response.status, response, data: await response.json() };
  }
  const login = async (name: string, inviteCode?: string) => {
    const result = await req('/auth/wechat', { method: 'POST', body: { code: 'wx-' + name, inviteCode } });
    assert.equal(result.status, 200); return result.data;
  };
  const upload = (token: string | undefined, data: Buffer, nickname?: string, type = 'image/png') => {
    const form = new FormData(); form.append('avatar', new Blob([new Uint8Array(data)], { type }), '../../ignored.png');
    if (nickname !== undefined) form.append('nickname', nickname);
    return req('/me/avatar', { method: 'POST', token, form });
  };
  const device = async (token: string) => {
    await req('/auth/phone', { method: 'POST', token, body: { code: 'wx-phone-authorized' } });
    const binding = await req('/bindings', { method: 'POST', token, body: {} });
    const ticket = new URL(binding.data.qrText).searchParams.get('ticket');
    const accountId = 'avatar-rokid-' + store.sessions.get(hash(token))!.userId;
    const result = await req('/bindings/claim', { method: 'POST', body: { ticket, accountId, accountCode: 'verified-code' } });
    assert.equal(result.status, 200); return { ...result.data, accountId };
  };
  return { store, tickets, objects, storage, uploads, base, req, login, upload, device };
}

test('avatar upload authenticates mini first and relaxes JSON parsing only for the exact upload route', async t => {
  let decoded = 0;
  const f = await fixture(t, async data => { decoded++; return data; });
  const owner = await f.login('avatar-owner'), raw = await png();
  const missing = await f.req('/me/avatar', { method: 'POST', body: { avatarUrl: 'https://example.invalid/a' } });
  assert.equal(missing.status, 401); assert.equal(missing.data.error.code, 'LOGIN_REQUIRED');
  const device = secret();
  await f.store.createSession({ hash: hash(device), userId: owner.user.id, kind: 'device', agentDeviceId: null, expiresAt: new Date(Date.now() + 60000).toISOString() });
  assert.equal((await f.upload(device, raw)).status, 401);
  const admin = await f.req('/admin/login', { method: 'POST', body: { password } });
  assert.equal((await f.req('/me/avatar', { method: 'POST', cookie: admin.response.headers.get('set-cookie')!.split(';')[0], raw, type: 'image/png' })).status, 401);
  const json = await f.req('/me/avatar', { method: 'POST', token: owner.accessToken, body: { avatarUrl: 'https://example.invalid/a' } });
  assert.equal(json.status, 415); assert.equal(json.data.error.code, 'UNSUPPORTED_AVATAR_TYPE');
  const form = new FormData(); form.append('nickname', '昵称');
  assert.equal((await f.req('/me', { method: 'PATCH', token: owner.accessToken, form })).data.error.code, 'INVALID_JSON');
  assert.equal(decoded, 0); assert.equal(f.objects.size, 0);
});

test('avatar upload normalizes pixels and persists nickname with an absolute public URL and safe cache headers', async t => {
  const f = await fixture(t), owner = await f.login('avatar-normalized');
  assert.equal(owner.user.avatarUrl, null);
  const result = await f.upload(owner.accessToken, await png(), '  码鸭🙂  ', 'application/octet-stream');
  assert.equal(result.status, 200); assert.equal(result.data.user.nickname, '码鸭🙂');
  assert.equal(new URL(result.data.user.avatarUrl).origin, avatarOrigin);
  assert.match(new URL(result.data.user.avatarUrl).pathname, /^\/avatars\/[1-9][0-9]*\/[a-f0-9]{64}\.webp$/);
  assert.deepEqual(Object.keys(result.data.user).sort(), ['avatarUrl', 'id', 'nickname', 'phoneMasked', 'phoneVerified']);
  const image = await fetch(f.base + '/avatars/' + new URL(result.data.user.avatarUrl).pathname.split('/').at(-1));
  assert.equal(image.status, 200); assert.equal(image.headers.get('content-type'), 'image/webp');
  assert.equal(image.headers.get('cache-control'), 'public, max-age=300'); assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  const bytes = Buffer.from(await image.arrayBuffer()), metadata = await sharp(bytes).metadata();
  assert.equal(metadata.width, 256); assert.equal(metadata.height, 256); assert.equal(metadata.format, 'webp');
  assert.equal(metadata.exif, undefined); assert.ok(bytes.length <= 256 * 1024);
  assert.equal((await f.login('avatar-normalized')).user.avatarUrl, result.data.user.avatarUrl);
  assert.equal((await f.req('/me', { token: owner.accessToken })).data.user.avatarUrl, result.data.user.avatarUrl);
});

test('avatar URLs follow profile, binding, admin, score and social/share responses without accepting URL assignment', async t => {
  const f = await fixture(t), owner = await f.login('avatar-dto-owner');
  const updated = await f.upload(owner.accessToken, await png(), '头像玩家'), url = updated.data.user.avatarUrl;
  const eye = await f.device(owner.accessToken); assert.equal(eye.user.avatarUrl, url);
  assert.equal((await f.req('/auth/rokid', { method: 'POST', body: { accountId: eye.accountId, accountCode: 'verified-code' } })).data.user.avatarUrl, url);
  assert.equal((await f.req('/me', { token: eye.accessToken })).data.user.avatarUrl, url);
  assert.equal((await f.req('/me', { method: 'PATCH', token: owner.accessToken, body: { nickname: '改名后', avatarUrl: 'https://evil.invalid/avatar' } })).data.user.avatarUrl, url);
  const share = (await f.req('/shares/me', { token: owner.accessToken })).data;
  assert.equal(share.avatarUrl, url); assert.equal((await f.req('/shares/' + share.shareCode)).data.avatarUrl, url);
  const friend = await f.login('avatar-friend', share.shareCode); await f.device(friend.accessToken);
  assert.equal((await f.req('/shares/' + share.shareCode + '/likes', { method: 'POST', token: friend.accessToken, body: {} })).data.avatarUrl, url);
  const run = await f.req('/games/leqi-manufacturing/runs', { method: 'POST', token: eye.accessToken, body: {} });
  await f.req('/runs/' + run.data.runId + '/result', { method: 'POST', token: eye.accessToken,
    body: { score: 2, attempted: 2, cleared: 2, bossCleared: 0, maxCombo: 2, perfects: 0, durationMs: 1000 } });
  for (const metric of ['score', 'likes', 'invites']) for (const period of ['all', 'week']) {
    const board = (await f.req('/leaderboard?metric=' + metric + '&period=' + period, { token: owner.accessToken })).data;
    assert.equal(board.me.avatarUrl, url); assert.equal(board.items.find((row: any) => row.userId === owner.user.id).avatarUrl, url);
    assert.equal('avatar_hash' in board.me, false);
  }
  const admin = await f.req('/admin/login', { method: 'POST', body: { password } });
  const cookie = admin.response.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await f.req('/admin/users', { cookie })).data.items.find((user: any) => user.id === owner.user.id).avatarUrl, url);
  assert.equal((await f.req('/admin/runs', { cookie })).data.items[0].avatarUrl, url);
});

test('replacement removes the old server URL and the same image gets a different URL for another account', async t => {
  const f = await fixture(t), first = await f.login('avatar-first'), second = await f.login('avatar-second'), image = await png();
  const a = await f.upload(first.accessToken, image), b = await f.upload(second.accessToken, image);
  assert.notEqual(a.data.user.avatarUrl, b.data.user.avatarUrl);
  const replacement = await f.upload(first.accessToken, await png('#2020c0'));
  assert.notEqual(replacement.data.user.avatarUrl, a.data.user.avatarUrl);
  const getImage = (url: string) => fetch(f.base + '/avatars/' + new URL(url).pathname.split('/').at(-1));
  assert.equal((await getImage(a.data.user.avatarUrl)).status, 404);
  assert.equal((await getImage(b.data.user.avatarUrl)).status, 200);
  assert.equal(f.objects.size, 2);
});

test('invalid nickname, unexpected fields and oversized uploads leave stored nickname and avatar unchanged', async t => {
  const f = await fixture(t), owner = await f.login('avatar-rejected'), image = await png();
  const first = await f.upload(owner.accessToken, image, '原昵称');
  const invalid = await f.upload(owner.accessToken, await png('#303030'), '长'.repeat(25));
  assert.equal(invalid.status, 422); assert.equal(invalid.data.error.code, 'INVALID_NICKNAME');
  const form = new FormData(); form.append('avatar', new Blob([new Uint8Array(image)], { type: 'image/png' }), 'ok.png');
  form.append('avatarUrl', 'https://example.invalid/anything');
  assert.equal((await f.req('/me/avatar', { method: 'POST', token: owner.accessToken, form })).status, 422);
  const tooLarge = await f.upload(owner.accessToken, Buffer.alloc(2 * 1024 * 1024 + 1));
  assert.equal(tooLarge.status, 413); assert.equal(tooLarge.data.error.code, 'AVATAR_TOO_LARGE');
  const wireLarge = await f.req('/me/avatar', { method: 'POST', token: owner.accessToken,
    raw: Buffer.alloc(AVATAR_BODY_LIMIT + 1), type: 'multipart/form-data; boundary=bounded' });
  assert.equal(wireLarge.status, 413); assert.equal(wireLarge.data.error.code, 'AVATAR_TOO_LARGE');
  const current = (await f.req('/me', { token: owner.accessToken })).data.user;
  assert.equal(current.avatarUrl, first.data.user.avatarUrl); assert.equal(current.nickname, '原昵称');
});

test('avatar uploads share a five-per-minute user limit and busy errors remain sanitized', async t => {
  const f = await fixture(t), owner = await f.login('avatar-rate'), image = await png();
  const same = await f.login('avatar-rate');
  for (let index = 0; index < 5; index++) assert.equal((await f.upload(index % 2 ? owner.accessToken : same.accessToken, image)).status, 200);
  const sixth = await f.upload(owner.accessToken, image);
  assert.equal(sixth.status, 429); assert.equal(sixth.data.error.code, 'TOO_MANY_REQUESTS');
  const other = await f.login('avatar-independent'); assert.equal((await f.upload(other.accessToken, image)).status, 200);
  const busy = await fixture(t, async () => { throw new ApiError(503, 'AVATAR_BUSY', '头像处理繁忙，请稍后重试'); });
  const mini = await busy.login('avatar-busy');
  const response = await busy.upload(mini.accessToken, image);
  assert.equal(response.status, 503); assert.equal(response.data.error.code, 'AVATAR_BUSY');
  assert.equal(busy.objects.size, 0);
});

test('the process-wide upload slots reject work before buffering raw bodies and are released after completion', async t => {
  const image = await png(), normalized = await sharp(image).resize(256, 256).webp().toBuffer();
  const release: (() => void)[] = [];
  let started = 0;
  const f = await fixture(t, async () => {
    if (++started <= 2) await new Promise<void>(resolve => release.push(resolve));
    return normalized;
  });
  const owner = await f.login('avatar-slot-owner'), other = await f.login('avatar-slot-other'), thirdUser = await f.login('avatar-slot-third');
  const uploads = Promise.all([f.upload(owner.accessToken, image), f.upload(other.accessToken, image)]);
  try {
    for (let attempt = 0; started < 2 && attempt < 1000; attempt++) await setImmediate();
    assert.equal(started, 2);
    const third = await f.req('/me/avatar', { method: 'POST', token: thirdUser.accessToken,
      raw: Buffer.alloc(AVATAR_BODY_LIMIT + 1), type: 'multipart/form-data; boundary=bounded' });
    assert.equal(third.status, 503); assert.equal(third.data.error.code, 'AVATAR_BUSY');
    assert.equal(started, 2);
  } finally { release.forEach(resolve => resolve()); }
  assert.ok((await uploads).every(result => result.status === 200));
  assert.equal((await f.upload(owner.accessToken, image)).status, 200);
});

test('direct COS preparation keeps the nickname draft private until complete and completion replays current profile without rewrites', async t => {
  const f = await fixture(t), owner = await f.login('avatar-direct-owner'), image = await png();
  const prepared = await f.req('/me/avatar/uploads', { method: 'POST', token: owner.accessToken, body: { size: image.length, nickname: '草稿昵称' } });
  assert.equal(prepared.status, 200); assert.match(prepared.data.uploadId, /^[a-f0-9]{32}$/);
  assert.equal(prepared.data.url, avatarOrigin + '/'); assert.equal(prepared.data.maxBytes, 2097152);
  assert.equal(prepared.data.formFields.key, 'avatar-uploads/' + owner.user.id + '/' + prepared.data.uploadId);
  assert.equal(prepared.data.formFields.success_action_status, '204');
  assert.ok(Object.values(prepared.data.formFields).every(value => typeof value === 'string'));
  assert.ok(Date.parse(prepared.data.expiresAt) > Date.now() && Date.parse(prepared.data.expiresAt) <= Date.now() + 300000);
  assert.equal((await f.req('/me', { token: owner.accessToken })).data.user.nickname, '');
  f.objects.set(prepared.data.formFields.key, image); // Simulate only the private COS file upload.
  const path = '/me/avatar/uploads/' + prepared.data.uploadId + '/complete';
  const completed = await f.req(path, { method: 'POST', token: owner.accessToken, body: { nickname: '不能覆盖草稿' } });
  assert.equal(completed.status, 200); assert.equal(completed.data.user.nickname, '草稿昵称');
  assert.equal(new URL(completed.data.user.avatarUrl).origin, avatarOrigin); assert.equal(new URL(completed.data.user.avatarUrl).search, '');
  assert.equal(f.objects.has(prepared.data.formFields.key), false); assert.equal(f.objects.size, 1);
  const later = await f.upload(owner.accessToken, await png('#1122dd'), '更新后的昵称');
  f.storage.get = async () => { assert.fail('Completed intent must not fetch the old raw image again'); };
  f.storage.put = async () => { assert.fail('Completed intent must not publish a new image'); };
  f.uploads.finalize = async () => { assert.fail('Completed intent must not save the old profile again'); };
  const replay = await f.req(path, { method: 'POST', token: owner.accessToken, body: {} });
  assert.equal(replay.status, 200); assert.deepEqual(replay.data.user, later.data.user);
});

test('direct upload intent ownership, mini-only authorization, input sizes and five-minute expiry are enforced', async t => {
  const f = await fixture(t), owner = await f.login('avatar-direct-auth'), other = await f.login('avatar-direct-other');
  const preparePath = '/me/avatar/uploads';
  assert.equal((await f.req(preparePath, { method: 'POST', body: { size: 10 } })).status, 401);
  const device = secret(); await f.store.createSession({ hash: hash(device), userId: owner.user.id, kind: 'device', agentDeviceId: null,
    expiresAt: new Date(Date.now() + 60000).toISOString() });
  assert.equal((await f.req(preparePath, { method: 'POST', token: device, body: { size: 10 } })).status, 401);
  const good = await f.req(preparePath, { method: 'POST', token: owner.accessToken, body: { size: 10 } });
  for (const size of [0, -1, '10']) assert.equal((await f.req(preparePath, { method: 'POST', token: owner.accessToken, body: { size } })).data.error.code, 'INVALID_AVATAR');
  assert.equal((await f.req(preparePath, { method: 'POST', token: owner.accessToken, body: { size: 2097153 } })).data.error.code, 'AVATAR_TOO_LARGE');
  assert.equal((await f.req(preparePath, { method: 'POST', token: other.accessToken, body: { size: 10, nickname: '长'.repeat(25) } })).data.error.code, 'INVALID_NICKNAME');
  const path = preparePath + '/' + good.data.uploadId + '/complete';
  let reads = 0; f.storage.get = async () => { reads++; return null; };
  const foreign = await f.req(path, { method: 'POST', token: other.accessToken, body: {} });
  assert.equal(foreign.status, 404); assert.equal(foreign.data.error.code, 'AVATAR_UPLOAD_NOT_FOUND');
  assert.equal((await f.req(path, { method: 'POST', token: device, body: {} })).status, 401); assert.equal(reads, 0);
  f.uploads.intents.get(good.data.uploadId)!.expiresAt = new Date(Date.now() - 1).toISOString();
  const expired = await f.req(path, { method: 'POST', token: owner.accessToken, body: {} });
  assert.equal(expired.status, 422); assert.equal(expired.data.error.code, 'AVATAR_UPLOAD_EXPIRED'); assert.equal(reads, 0);
  assert.equal((await f.req(preparePath + '/' + 'f'.repeat(32) + '/complete', { method: 'POST', token: owner.accessToken, body: {} })).status, 404);
});

test('failed direct completion cleans an unreferenced canonical object while keeping the raw file for a safe retry', async t => {
  const f = await fixture(t), owner = await f.login('avatar-direct-retry'), image = await png();
  const prepared = await f.req('/me/avatar/uploads', { method: 'POST', token: owner.accessToken, body: { size: image.length, nickname: '重试成功' } });
  const rawKey = prepared.data.formFields.key, path = '/me/avatar/uploads/' + prepared.data.uploadId + '/complete';
  f.objects.set(rawKey, image);
  const finalize = f.uploads.finalize.bind(f.uploads);
  f.uploads.finalize = async () => { throw new Error('test database failure with unsafe details'); };
  const failed = await f.req(path, { method: 'POST', token: owner.accessToken, body: {} });
  assert.equal(failed.status, 500); assert.equal(failed.data.error.code, 'INTERNAL_ERROR');
  assert.deepEqual([...f.objects.keys()], [rawKey]); assert.equal(f.uploads.intents.get(prepared.data.uploadId)!.status, 'pending');
  assert.equal((await f.req('/me', { token: owner.accessToken })).data.user.avatarUrl, null);
  f.uploads.finalize = finalize;
  const success = await f.req(path, { method: 'POST', token: owner.accessToken, body: {} });
  assert.equal(success.status, 200); assert.equal(success.data.user.nickname, '重试成功'); assert.equal(f.objects.has(rawKey), false);
});

test('missing, corrupt or size-mismatched raw files cannot replace the current profile', async t => {
  const f = await fixture(t), owner = await f.login('avatar-direct-invalid'), image = await png();
  const original = await f.upload(owner.accessToken, image, '原资料');
  const corrupt = Buffer.alloc(image.length); image.copy(corrupt, 0, 0, 8);
  for (const raw of [null, corrupt, Buffer.alloc(image.length + 1)]) {
    const prepared = await f.req('/me/avatar/uploads', { method: 'POST', token: owner.accessToken, body: { size: image.length, nickname: '不能保存' } });
    if (raw) f.objects.set(prepared.data.formFields.key, raw);
    const result = await f.req('/me/avatar/uploads/' + prepared.data.uploadId + '/complete', { method: 'POST', token: owner.accessToken, body: {} });
    assert.equal(result.status, 422); assert.equal(result.data.error.code, 'INVALID_AVATAR');
    const user = (await f.req('/me', { token: owner.accessToken })).data.user;
    assert.deepEqual(user, original.data.user);
  }
});

test('direct upload rejects unsafe signing output and storage errors stay recoverable without exposing provider details', async t => {
  const f = await fixture(t), owner = await f.login('avatar-direct-provider'), image = await png();
  const sign = f.storage.signUpload.bind(f.storage);
  for (const signed of [null, { url: 'https://other.invalid/', formFields: { key: 'secret-provider-detail' } },
    { url: avatarOrigin + '/', formFields: null }]) {
    f.storage.signUpload = async () => signed as any;
    const failed = await f.req('/me/avatar/uploads', { method: 'POST', token: owner.accessToken, body: { size: image.length } });
    assert.equal(failed.status, 503); assert.equal(failed.data.error.code, 'AVATAR_UNAVAILABLE');
    assert.equal(JSON.stringify(failed.data).includes('secret-provider-detail'), false);
  }
  f.storage.signUpload = sign;
  const prepared = await f.req('/me/avatar/uploads', { method: 'POST', token: owner.accessToken, body: { size: image.length } });
  const path = '/me/avatar/uploads/' + prepared.data.uploadId + '/complete';
  f.storage.get = async () => { throw new Error('secret-provider-detail'); };
  const failed = await f.req(path, { method: 'POST', token: owner.accessToken, body: {} });
  assert.equal(failed.status, 503); assert.equal(failed.data.error.code, 'AVATAR_UNAVAILABLE');
  assert.equal(JSON.stringify(failed.data).includes('secret-provider-detail'), false);
  assert.equal(f.uploads.intents.get(prepared.data.uploadId)!.status, 'pending');
  f.storage.get = async () => image;
  assert.equal((await f.req(path, { method: 'POST', token: owner.accessToken, body: {} })).status, 200);
});

test('a superseded direct completion becomes a retryable busy response and raw cleanup failure keeps committed profile', async t => {
  const f = await fixture(t), owner = await f.login('avatar-direct-finalize'), image = await png();
  const prepared = await f.req('/me/avatar/uploads', { method: 'POST', token: owner.accessToken, body: { size: image.length, nickname: '保存成功' } });
  const rawKey = prepared.data.formFields.key, path = '/me/avatar/uploads/' + prepared.data.uploadId + '/complete';
  f.objects.set(rawKey, image);
  const finalize = f.uploads.finalize.bind(f.uploads);
  f.uploads.finalize = async () => { throw new ApiError(409, 'AVATAR_UPLOAD_CONFLICT', 'internal lease state'); };
  const busy = await f.req(path, { method: 'POST', token: owner.accessToken, body: {} });
  assert.equal(busy.status, 503); assert.equal(busy.data.error.code, 'AVATAR_BUSY');
  assert.deepEqual([...f.objects.keys()], [rawKey]);
  f.uploads.finalize = finalize;
  const remove = f.storage.delete.bind(f.storage);
  f.storage.delete = async key => { if (key === rawKey) throw new Error('test cleanup failure'); await remove(key); };
  const saved = await f.req(path, { method: 'POST', token: owner.accessToken, body: {} });
  assert.equal(saved.status, 200); assert.equal(saved.data.user.nickname, '保存成功');
  assert.deepEqual((await f.req('/me', { token: owner.accessToken })).data.user, saved.data.user);
  assert.equal(f.uploads.intents.get(prepared.data.uploadId)!.status, 'complete');
});
