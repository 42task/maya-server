import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { createApp } from '../src/app.ts';
import { ApiError, GAME_ID } from '../src/domain.ts';
import { telemetryBatch } from '../src/gameplay-telemetry.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';

const appId = 'wx-test-telemetry';
const envelope = {
  v: 1, id: 'a'.repeat(32), play: 'b'.repeat(32), mode: 0, build: 'glasses-1.2.0',
  events: [
    [0], [1, 1, 'endless-descent', 20, 2, 1, 4_294_967_295], [3, 0],
    [2, 1, 4, 600, 0, -1, 0], [4, 1], [5, 1],
  ],
};

async function fixture(t: TestContext) {
  const tickets = new MemoryTickets();
  const received: { appId: string; batch: ReturnType<typeof telemetryBatch> }[] = [];
  const store = new MemoryStore();
  const app = createApp({ appId, store, tickets, wechat: new TestWeChat(), publicOrigin: 'https://leqi.test',
    adminPassword: 'test-telemetry-password', gameplayTelemetry: {
      async save(appId, batch) { received.push({ appId, batch }); },
    } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const post = (body: string | Uint8Array, headers: Record<string, string> = {}, gameId = GAME_ID) => fetch(
    `http://127.0.0.1:${address.port}/api/v1/games/${gameId}/telemetry/batches`,
    { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body },
  );
  return { post, received, store, tickets };
}

test('telemetry accepts only a bounded versioned batch of compact event tuples', () => {
  assert.deepEqual(telemetryBatch(envelope), envelope);
  assert.deepEqual(telemetryBatch({ ...envelope, mode: 2, events: Array.from({ length: 40 }, () => [0]) }).events.length, 40);
  for (const invalid of [null, [], {}, { ...envelope, v: 2 }, { ...envelope, id: 'A'.repeat(32) }, { ...envelope, play: 'phone' },
    { ...envelope, mode: '0' }, { ...envelope, build: 'free text' }, { ...envelope, accountId: '1' },
    { ...envelope, events: [] }, { ...envelope, events: Array.from({ length: 41 }, () => [0]) }]) {
    assert.throws(() => telemetryBatch(invalid), (error: unknown) => error instanceof ApiError && error.code === 'INVALID_TELEMETRY_BATCH');
  }
  for (const event of [{ kind: 0 }, [0, 1], [1, 0, 'endless-descent', 20, 2, 1, 3], [1, 1, 'any game', 20, 2, 1, 3],
    [1, 1, 'endless-descent', 1, 2, 1, 4_294_967_296], [2, 1, 5, 10, 2, 2, 0], [2, 1, 0, 864_001, 5, 2, 0],
    [2, 1, 0, 20, 65_536, 2, 0], [2, 1, 1, 20, 0, -2, 0], [2, 1, 1, 20, 0, -1, 2_147_483_648], [3, '0'], [4, 0], [5, 2], [6]]) {
    assert.throws(() => telemetryBatch({ ...envelope, events: [event] }), (error: unknown) => error instanceof ApiError && error.status === 422);
  }
});

test('telemetry accepts identity-free JSON and gzip, with a decompressed body limit', async t => {
  const f = await fixture(t);
  const encoded = JSON.stringify(envelope);
  const uncompressed = await f.post(encoded);
  assert.equal(uncompressed.status, 200);
  assert.deepEqual(await uncompressed.json(), { ok: true });
  const compressed = await f.post(gzipSync(encoded), { 'Content-Encoding': 'gzip' });
  assert.equal(compressed.status, 200);
  assert.deepEqual(await compressed.json(), { ok: true });
  assert.deepEqual(f.received, [{ appId, batch: envelope }, { appId, batch: envelope }]);
  assert.equal(f.store.accounts.size + f.store.sessions.size + f.store.attempts.size, 0);

  const oversized = await f.post(gzipSync(' '.repeat(13_000) + encoded), { 'Content-Encoding': 'gzip' });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).error.code, 'BODY_TOO_LARGE');
  assert.equal((await f.post('invalid gzip', { 'Content-Encoding': 'gzip' })).status, 400);
  assert.equal((await f.post(encoded, { 'Content-Encoding': 'unknown' })).status, 415);
  assert.equal((await f.post(encoded, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await f.post(encoded, {}, 'other-game')).status, 404);
  assert.equal((await f.post(JSON.stringify({ ...envelope, deviceId: 'private' }))).status, 422);
  assert.equal(f.received.length, 2);
});

test('telemetry rate limit counts invalid submissions before JSON decoding', async t => {
  const f = await fixture(t);
  const responses = await Promise.all(Array.from({ length: 61 }, () => f.post('{')));
  assert.equal(responses.filter(response => response.status === 400).length, 60);
  const throttled = responses.find(response => response.status === 429);
  assert.equal((await throttled?.json()).error.code, 'TOO_MANY_REQUESTS');
  assert.equal(f.received.length, 0);
  const [key] = [...f.tickets.counts.keys()];
  assert.match(key, /^gameplay-telemetry-ingest:[a-f0-9]{64}$/);
});
