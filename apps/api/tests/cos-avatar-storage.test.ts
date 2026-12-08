import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import test from 'node:test';
import { ApiError } from '../src/domain.ts';
import { COS_AVATAR_BUCKET, COS_AVATAR_ORIGIN, COS_AVATAR_REGION, COS_AVATAR_ROLE, CosAvatarStorage,
  createCosAvatarStorageFromEnv, createCvmRoleCredentialProvider, type CosAvatarClient, type CosTemporaryCredentials } from '../src/cos-avatar-storage.ts';

const now = Date.parse('2026-12-08T08:00:00.000Z');
const temporary: CosTemporaryCredentials = { TmpSecretId: 'test-only-temporary-id', TmpSecretKey: 'test-only-temporary-secret',
  Token: 'test-only-session-token', ExpiredTime: Math.floor(now / 1000) + 3600 };
const raw = 'avatar-uploads/123/' + 'a'.repeat(32);
const canonical = 'avatars/123/' + 'b'.repeat(64) + '.webp';
const expiry = new Date(now + 300_000).toISOString();
const webp = Buffer.from('RIFF0000WEBPtest');
const unavailable = (error: unknown) => error instanceof ApiError && error.status === 503 && error.code === 'AVATAR_UNAVAILABLE' &&
  !error.message.includes(temporary.Token) && !error.message.includes(temporary.TmpSecretKey);

function fakeClient() {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let body: Buffer = webp, error: unknown;
  const client: CosAvatarClient = {
    async putObject(params) { calls.push({ method: 'put', params }); if (error) throw error; },
    async getObject(params) { calls.push({ method: 'get', params }); if (error) throw error; return { Body: body }; },
    async deleteObject(params) { calls.push({ method: 'delete', params }); if (error) throw error; },
  };
  return { client, calls, setBody: (value: Buffer) => { body = value; }, setError: (value: unknown) => { error = value; } };
}

test('COS POST policy binds the private bucket, exact key/length/expiry/token and uses hex-text HMAC intermediates', async () => {
  const storage = new CosAvatarStorage({ now: () => now, credentialProvider: async () => temporary });
  const result = await storage.signUpload(raw, 2 * 1024 * 1024, expiry);
  assert.equal(result.url, COS_AVATAR_ORIGIN + '/');
  const f = result.formFields, rawPolicy = Buffer.from(f.policy, 'base64').toString('utf8'), policy = JSON.parse(rawPolicy);
  const keyTime = Math.floor(now / 1000) + ';' + (Math.floor(now / 1000) + 300);
  assert.equal(f.key, raw); assert.equal(f['q-key-time'], keyTime); assert.equal(f['q-ak'], temporary.TmpSecretId);
  assert.equal(f['x-cos-security-token'], temporary.Token); assert.equal(f.success_action_status, '204');
  assert.equal(f['Content-Type'], 'application/octet-stream');
  assert.equal(f.acl, undefined); assert.equal(f['x-cos-acl'], undefined);
  assert.equal(f['x-cos-forbid-overwrite'], 'true'); assert.equal(f['x-cos-server-side-encryption'], 'AES256');
  assert.equal(policy.expiration, expiry);
  assert.ok(policy.conditions.some((c: unknown) => JSON.stringify(c) === JSON.stringify(['content-length-range', 2097152, 2097152])));
  for (const condition of [{ bucket: COS_AVATAR_BUCKET }, { key: raw }, { 'q-sign-time': keyTime }, { 'x-cos-security-token': temporary.Token },
    { 'x-cos-server-side-encryption': 'AES256' }, { 'x-cos-forbid-overwrite': 'true' }])
    assert.ok(policy.conditions.some((c: unknown) => JSON.stringify(c) === JSON.stringify(condition)));
  assert.ok(policy.conditions.every((c: object) => !Object.hasOwn(c, 'acl') && !Object.hasOwn(c, 'x-cos-acl')));
  assert.equal(f['q-sign-time'], undefined);
  const signKey = createHmac('sha1', temporary.TmpSecretKey).update(keyTime).digest('hex');
  const message = createHash('sha1').update(rawPolicy).digest('hex');
  assert.equal(f['q-signature'], createHmac('sha1', signKey).update(message).digest('hex'));
  assert.notEqual(f['q-signature'], createHmac('sha1', Buffer.from(signKey, 'hex')).update(message).digest('hex'));
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(temporary.TmpSecretKey), false); assert.equal(serialized.includes(signKey), false);
});

test('upload signing rejects non-owner-key shapes, invalid sizes and expiry beyond five minutes before asking for credentials', async () => {
  let requested = 0;
  const storage = new CosAvatarStorage({ now: () => now, credentialProvider: async () => { requested++; return temporary; } });
  for (const key of [canonical, 'avatar-uploads/0/' + 'a'.repeat(32), 'avatar-uploads/0123/' + 'a'.repeat(32), raw + '/suffix', '../' + raw, raw.replace('123', '123/..')])
    await assert.rejects(storage.signUpload(key, 1, expiry), unavailable);
  for (const size of [0, -1, 1.1, 2097153, NaN, Infinity]) await assert.rejects(storage.signUpload(raw, size, expiry), unavailable);
  for (const date of ['invalid', new Date(now).toISOString(), new Date(now + 300_001).toISOString()])
    await assert.rejects(storage.signUpload(raw, 1, date), unavailable);
  assert.equal(requested, 0);
  await storage.signUpload(raw, 1, expiry); assert.equal(requested, 1);
});

test('a signing credential must remain valid beyond the complete requested policy lifetime', async () => {
  for (const value of [{ ...temporary, ExpiredTime: Math.floor(now / 1000) + 310 }, { ...temporary, Token: '' }, { ...temporary, TmpSecretKey: 'line\nbreak' }]) {
    const storage = new CosAvatarStorage({ now: () => now, credentialProvider: async () => value });
    await assert.rejects(storage.signUpload(raw, 1, expiry), unavailable);
  }
});

test('CVM metadata is fixed, bounded and cached with single-flight refresh before expiration', async () => {
  let time = now, requests = 0;
  const provider = createCvmRoleCredentialProvider({ now: () => time, request: async (url, init) => {
    requests++;
    assert.equal(url, 'http://169.254.0.23/latest/meta-data/cam/security-credentials/maya-avatar-writer');
    assert.equal(init?.method, 'GET'); assert.equal(init?.redirect, 'error'); assert.ok(init?.signal instanceof AbortSignal);
    await new Promise(resolve => setImmediate(resolve));
    return Response.json({ Code: 'Success', ...temporary, ExpiredTime: Math.floor(time / 1000) + 3600 });
  } });
  const first = await Promise.all(Array.from({ length: 10 }, () => provider()));
  assert.equal(requests, 1); assert.ok(first.every(value => value === first[0]));
  await provider(); assert.equal(requests, 1);
  time += (3600 - 329) * 1000;
  const refreshed = await Promise.all([provider(), provider()]); assert.equal(requests, 2);
  assert.ok(refreshed[0].ExpiredTime > first[0].ExpiredTime);
});

test('invalid, oversized or unavailable metadata fails closed without leaking provider details and can retry', async () => {
  const values = [Response.json({ Code: 'Failure', ...temporary }), Response.json({ Code: 'Success', ...temporary, Token: '' }),
    Response.json({ Code: 'Success', ...temporary, ExpiredTime: Math.floor(now / 1000) }),
    new Response('not json'), new Response('x'.repeat(16385)), new Response('{}', { headers: { 'Content-Length': '16385' } }),
    new Response('{}', { status: 500 })];
  for (const response of values) {
    const provider = createCvmRoleCredentialProvider({ now: () => now, request: async () => response });
    await assert.rejects(provider(), unavailable);
  }
  let requests = 0;
  const provider = createCvmRoleCredentialProvider({ now: () => now, request: async () => {
    if (++requests === 1) throw new Error(temporary.Token + temporary.TmpSecretKey);
    return Response.json({ Code: 'Success', ...temporary });
  } });
  await assert.rejects(provider(), unavailable); assert.deepEqual(await provider(), temporary); assert.equal(requests, 2);
});

test('canonical puts are fixed to this bucket, WebP metadata and bounded normalized bytes', async () => {
  const f = fakeClient(), storage = new CosAvatarStorage({ client: f.client });
  await storage.put(canonical, webp);
  assert.deepEqual(f.calls, [{ method: 'put', params: { Bucket: COS_AVATAR_BUCKET, Region: COS_AVATAR_REGION, Key: canonical,
    Body: webp, ContentLength: webp.length, ContentType: 'image/webp', CacheControl: 'public,max-age=300', ServerSideEncryption: 'AES256' } }]);
  for (const key of [raw, 'avatars/0/' + 'b'.repeat(64) + '.webp', canonical + '.jpg', 'avatars/123/../' + 'b'.repeat(64) + '.webp'])
    await assert.rejects(storage.put(key, webp), unavailable);
  for (const body of [Buffer.alloc(0), Buffer.alloc(256 * 1024 + 1), Buffer.from('not a WebP image')]) await assert.rejects(storage.put(canonical, body), unavailable);
  assert.equal(f.calls.length, 1);
});

test('GET requests a bounded inclusive range, accepts exact 2MiB, maps only missing objects to null and sanitizes errors', async () => {
  const f = fakeClient(), storage = new CosAvatarStorage({ client: f.client });
  f.setBody(Buffer.alloc(2 * 1024 * 1024)); assert.equal((await storage.get(raw))?.length, 2 * 1024 * 1024);
  assert.deepEqual(f.calls[0], { method: 'get', params: { Bucket: COS_AVATAR_BUCKET, Region: COS_AVATAR_REGION, Key: raw, Range: 'bytes=0-2097152' } });
  await storage.get(canonical);
  f.setBody(Buffer.alloc(2 * 1024 * 1024 + 1)); await assert.rejects(storage.get(raw), unavailable);
  f.setError({ statusCode: 404, message: temporary.Token }); assert.equal(await storage.get(raw), null);
  for (const statusCode of [403, 416, 500]) { f.setError({ statusCode, message: temporary.TmpSecretKey }); await assert.rejects(storage.get(raw), unavailable); }
  const count = f.calls.length;
  await assert.rejects(storage.get('https://example.test/secret'), unavailable); await assert.rejects(storage.get('other/file'), unavailable);
  assert.equal(f.calls.length, count);
});

test('a credential-provider 404 is an unavailable backend, never a missing avatar object', async () => {
  const storage = new CosAvatarStorage({ credentialProvider: async () => { throw { statusCode: 404, message: temporary.Token }; } });
  await assert.rejects(storage.get(raw), unavailable);
});

test('deletion is restricted to the two avatar key shapes and storage errors are sanitized', async () => {
  const f = fakeClient(), storage = new CosAvatarStorage({ client: f.client });
  await storage.delete(raw); await storage.delete(canonical);
  for (const key of ['avatar-uploads/*', 'avatars/123/', 'other/object', raw + '?versionid=x']) await assert.rejects(storage.delete(key), unavailable);
  assert.equal(f.calls.length, 2);
  f.setError(new Error(temporary.TmpSecretKey));
  await assert.rejects(storage.delete(raw), unavailable); await assert.rejects(storage.put(canonical, webp), unavailable);
});

test('the environment factory is disabled only when all COS settings are absent and rejects partial or redirected configuration', () => {
  const good = { AVATAR_COS_BUCKET: COS_AVATAR_BUCKET, AVATAR_COS_REGION: COS_AVATAR_REGION, AVATAR_COS_ROLE_NAME: COS_AVATAR_ROLE };
  assert.equal(createCosAvatarStorageFromEnv({}), undefined); assert.equal(createCosAvatarStorageFromEnv({ AVATAR_COS_BUCKET: '' }), undefined);
  assert.ok(createCosAvatarStorageFromEnv(good, { client: fakeClient().client }) instanceof CosAvatarStorage);
  for (const env of [{ AVATAR_COS_BUCKET: COS_AVATAR_BUCKET }, { ...good, AVATAR_COS_BUCKET: 'another-bucket' },
    { ...good, AVATAR_COS_REGION: 'ap-hongkong' }, { ...good, AVATAR_COS_ROLE_NAME: '../another-role' }, { ...good, AVATAR_COS_BUCKET: ' ' }])
    assert.throws(() => createCosAvatarStorageFromEnv(env), { message: 'Invalid avatar COS configuration' });
});
