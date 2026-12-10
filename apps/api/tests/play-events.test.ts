import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { GAME_ID } from '../src/domain.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';

test('retired reporting endpoints acknowledge old clients without parsing JSON or decompressing payloads', async t => {
  const store = new MemoryStore(), tickets = new MemoryTickets();
  const app = createApp({ store, tickets, wechat: new TestWeChat(), appId: 'events',
    publicOrigin: 'https://events.test', adminPassword: 'events-test-password-long-enough' });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/v1/games/`;
  for (const path of ['play-events', 'telemetry/batches']) {
    const response = await fetch(base + GAME_ID + '/' + path, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }, body: 'discard this invalid payload' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal((await fetch(base + 'wrong/' + path, { method: 'POST' })).status, 404);
  }
});
