import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, type User } from '../src/domain.ts';
import { saveAvatarProfile, type AvatarStorage } from '../src/avatar-storage.ts';

// Storage orchestration does not import sharp or access a real bucket.
const data = Buffer.from('RIFF0000WEBPnormalized avatar');
const keyFor = (f: { events: Array<{ key?: string }> }) => f.events[0].key!;
const digestFor = (f: { events: Array<{ key?: string }> }) => keyFor(f).split('/').at(-1)!.slice(0, 64);
const oldKey = 'avatars/1/' + 'a'.repeat(64) + '.webp';
const user: User = { id: '1', nickname: '码鸭', phone: null, createdAt: '2026-12-08T00:00:00.000Z', avatarUrl: '/avatar.webp' };

function fixture(options: {
  putError?: Error; dbError?: Error; checkError?: Error; deleteError?: Error;
  previousObjectKey?: string | null; inUse?: boolean; loggerThrows?: boolean; completedUser?: User;
} = {}) {
  const savedUser = { ...user };
  const events: Array<{ operation: string; key?: string; args?: unknown[] }> = [], logs: string[] = [], objects = new Map<string, Buffer>();
  const storage: AvatarStorage = {
    async signUpload() { throw new Error('Not used by profile persistence'); },
    async put(key, bytes) {
      events.push({ operation: 'put', key });
      if (options.putError) throw options.putError;
      objects.set(key, Buffer.from(bytes));
    },
    async get(key) { events.push({ operation: 'get', key }); return objects.get(key) || null; },
    async delete(key) {
      events.push({ operation: 'delete', key });
      if (options.deleteError) throw options.deleteError;
      objects.delete(key);
    },
  };
  const store = {
    async saveAvatar(...args: [string, string, string, string?]) {
      events.push({ operation: 'save', args });
      if (options.dbError) throw options.dbError;
      Object.assign(savedUser, { id: args[0], avatarUrl: '/' + args[2] });
      return { user: options.completedUser ?? savedUser, previousObjectKey: options.previousObjectKey ?? null };
    },
    async avatarObjectInUse(key: string) {
      events.push({ operation: 'check', key });
      if (options.checkError) throw options.checkError;
      return options.inUse ?? false;
    },
  };
  const log = (message: string) => { logs.push(message); if (options.loggerThrows) throw new Error('logger failed'); };
  return { storage, store, log, logs, events, objects, user: savedUser };
}

test('put precedes the database transaction and returns exactly the user saved with nickname', async () => {
  const f = fixture();
  const result = await saveAvatarProfile('1', data, '新昵称', f);
  assert.equal(result, f.user);
  assert.deepEqual(f.events, [
    { operation: 'put', key: keyFor(f) },
    { operation: 'save', args: ['1', digestFor(f), keyFor(f), '新昵称'] },
  ]);
  assert.deepEqual(f.objects.get(keyFor(f)), data);
  assert.deepEqual(f.logs, []);
});

test('a provider put failure becomes a safe unavailable error without any database write or cleanup query', async () => {
  const secret = 'unsafe-provider-token=do-not-log';
  const f = fixture({ putError: new Error(secret) });
  await assert.rejects(saveAvatarProfile('1', data, undefined, f), error => {
    assert.ok(error instanceof ApiError); assert.equal(error.status, 503); assert.equal(error.code, 'AVATAR_UNAVAILABLE');
    assert.equal(error.message, '头像存储暂不可用，请稍后重试'); assert.equal(error.message.includes(secret), false);
    return true;
  });
  assert.deepEqual(f.events, [{ operation: 'put', key: keyFor(f) }]);
  assert.deepEqual(f.logs, []);
});

test('a database failure deletes an unused new object and rethrows the exact original error', async () => {
  const dbError = new Error('database transaction failed'), f = fixture({ dbError });
  await assert.rejects(saveAvatarProfile('1', data, undefined, f), error => error === dbError);
  assert.deepEqual(f.events.map(event => event.operation), ['put', 'save', 'check', 'delete']);
  assert.equal(f.events[2].key, keyFor(f)); assert.equal(f.events[3].key, keyFor(f));
  assert.equal(f.objects.has(keyFor(f)), false);
});

test('a database failure must not delete an object already referenced by a current profile', async () => {
  const dbError = new Error('ambiguous commit response'), f = fixture({ dbError, inUse: true });
  await assert.rejects(saveAvatarProfile('1', data, undefined, f), error => error === dbError);
  assert.deepEqual(f.events.map(event => event.operation), ['put', 'save', 'check']);
  assert.ok(f.objects.has(keyFor(f)));
});

test('a failed cleanup check or delete never masks the original database error or logs provider details', async t => {
  for (const phase of ['check', 'delete']) await t.test(phase, async () => {
    const secret = 'unsafe-provider-credential', dbError = new Error('original database failure');
    const f = fixture({ dbError, ...(phase === 'check' ? { checkError: new Error(secret) } : { deleteError: new Error(secret) }) });
    await assert.rejects(saveAvatarProfile('1', data, undefined, f), error => error === dbError);
    assert.equal(f.logs.length, 1); assert.equal(f.logs[0].includes(secret), false);
    assert.ok(f.objects.has(keyFor(f)));
    if (phase === 'check') assert.equal(f.events.some(event => event.operation === 'delete'), false);
  });
});

test('a successful database save removes a different canonical old object only after an unused check', async () => {
  const f = fixture({ previousObjectKey: oldKey });
  f.objects.set(oldKey, Buffer.from('old avatar'));
  assert.equal(await saveAvatarProfile('1', data, undefined, f), f.user);
  assert.deepEqual(f.events.map(event => event.operation), ['put', 'save', 'check', 'delete']);
  assert.equal(f.events[2].key, oldKey); assert.equal(f.events[3].key, oldKey);
  assert.equal(f.objects.has(oldKey), false); assert.ok(f.objects.has(keyFor(f)));
});

test('same-image replacement publishes a fresh key and removes only the older publication', async () => {
  const first = fixture();
  await saveAvatarProfile('1', data, undefined, first);
  const older = keyFor(first), f = fixture({ previousObjectKey: older });
  f.objects.set(older, data);
  assert.equal(await saveAvatarProfile('1', data, undefined, f), f.user);
  assert.notEqual(keyFor(f), older);
  assert.deepEqual(f.events.map(event => event.operation), ['put', 'save', 'check', 'delete']);
  assert.equal(f.objects.has(older), false); assert.ok(f.objects.has(keyFor(f)));
});

test('a referenced old object remains and old-object cleanup failures cannot fail a saved profile', async t => {
  await t.test('still referenced', async () => {
    const f = fixture({ previousObjectKey: oldKey, inUse: true });
    f.objects.set(oldKey, data);
    assert.equal(await saveAvatarProfile('1', data, undefined, f), f.user);
    assert.deepEqual(f.events.map(event => event.operation), ['put', 'save', 'check']);
    assert.ok(f.objects.has(oldKey));
  });
  for (const phase of ['check', 'delete']) await t.test(phase, async () => {
    const secret = 'unsafe-provider-response-and-secret';
    const f = fixture({ previousObjectKey: oldKey, ...(phase === 'check' ? { checkError: new Error(secret) } : { deleteError: new Error(secret) }) });
    assert.equal(await saveAvatarProfile('1', data, undefined, f), f.user);
    assert.equal(f.events.filter(event => event.operation === 'save').length, 1);
    assert.equal(f.logs.length, 1); assert.equal(f.logs[0].includes(secret), false);
  });
});

test('an unexpected old key cannot delete another user or unrelated bucket data', async () => {
  for (const previousObjectKey of ['avatars/2/' + 'a'.repeat(64) + '.webp', 'avatars/1/../../sensitive', 'documents/private-file',
    'avatars/1/' + 'A'.repeat(64) + '.webp', 'avatars/1/' + 'a'.repeat(64) + '.webp?version=1']) {
    const f = fixture({ previousObjectKey });
    assert.equal(await saveAvatarProfile('1', data, undefined, f), f.user);
    assert.deepEqual(f.events.map(event => event.operation), ['put', 'save']);
    assert.equal(f.logs.length, 1);
    assert.equal(f.logs[0].includes(previousObjectKey), false);
  }
});

test('identical images from different users receive distinct digest and object keys', async () => {
  const first = fixture(), second = fixture();
  await saveAvatarProfile('1', data, undefined, first);
  await saveAvatarProfile('2', data, undefined, second);
  assert.notEqual(digestFor(first), digestFor(second)); assert.notEqual(keyFor(first), keyFor(second));
  assert.match(keyFor(first), /^avatars\/1\/[a-f0-9]{64}\.webp$/); assert.match(keyFor(second), /^avatars\/2\/[a-f0-9]{64}\.webp$/);
});

test('logger failures cannot turn cleanup into a failed save or replace the original database error', async () => {
  const successful = fixture({ previousObjectKey: oldKey, deleteError: new Error('private storage detail'), loggerThrows: true });
  assert.equal(await saveAvatarProfile('1', data, undefined, successful), successful.user);
  const dbError = new Error('database failed');
  const failed = fixture({ dbError, checkError: new Error('private detail'), loggerThrows: true });
  await assert.rejects(saveAvatarProfile('1', data, undefined, failed), error => error === dbError);
});

test('untrusted normalized input and noncanonical user ids never reach storage or database', async () => {
  const f = fixture();
  for (const bytes of [Buffer.alloc(0), Buffer.from('<svg/>'), Buffer.alloc(256 * 1024 + 1)]) {
    await assert.rejects(saveAvatarProfile('1', bytes, undefined, f), error => error instanceof ApiError && error.code === 'INVALID_AVATAR');
  }
  for (const id of ['../other', '0', '-1', '1/../../other']) {
    await assert.rejects(saveAvatarProfile(id, data, undefined, f), error => error instanceof ApiError && error.code === 'INVALID_AVATAR');
  }
  assert.deepEqual(f.events, []);
});

test('an old cleanup interleaved with re-publishing the same image cannot delete the current publication', async () => {
  const objects = new Map<string, Buffer>();
  let current: string | null = null, first: string | null = null, interleaved = false;
  const storage: AvatarStorage = {
    async signUpload() { throw new Error('not used'); },
    async put(key, bytes) { objects.set(key, Buffer.from(bytes)); },
    async get(key) { return objects.get(key) ?? null; },
    async delete(key) { objects.delete(key); },
  };
  const store = {
    async saveAvatar(_userId: string, _digest: string, key: string) {
      const previousObjectKey = current; current = key;
      return { user: { ...user, avatarUrl: '/' + key }, previousObjectKey };
    },
    async avatarObjectInUse(key: string) {
      const inUse = current === key;
      if (key === first && !inUse && !interleaved) {
        interleaved = true;
        // A third request re-publishes the first image after the second request
        // checked the old key, but before its pending delete reaches storage.
        await saveAvatarProfile('1', data, undefined, { store, storage });
      }
      return inUse;
    },
  };
  await saveAvatarProfile('1', data, undefined, { store, storage }); first = current;
  await saveAvatarProfile('1', Buffer.from('RIFF0000WEBPsecond image'), undefined, { store, storage });
  assert.equal(interleaved, true); assert.notEqual(current, first);
  assert.ok(current && objects.has(current)); assert.equal(objects.size, 1);
  assert.deepEqual(objects.get(current!), data); assert.equal(objects.has(first!), false);
});

test('a stale worker returning an already-completed current profile removes only its unique unused publication', async () => {
  const completedUser = { ...user, avatarUrl: '/' + oldKey }, f = fixture({ completedUser });
  f.objects.set(oldKey, data);
  assert.equal(await saveAvatarProfile('1', data, undefined, f), completedUser);
  assert.deepEqual(f.events.map(event => event.operation), ['put', 'save', 'check', 'delete']);
  assert.equal(f.objects.has(keyFor(f)), false); assert.ok(f.objects.has(oldKey));
  assert.equal(f.events.at(-1)?.key, keyFor(f));
});
