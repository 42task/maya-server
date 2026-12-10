import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { GAME_ID, hash, secret } from '../src/domain.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from './support/memory.ts';

test('minimal events authenticate mini accounts, reject metadata and deduplicate independently of game progress', async t => {
  const store = new MemoryStore(), tickets = new MemoryTickets();
  const app = createApp({ store, tickets, wechat: new TestWeChat(), appId: 'events',
    publicOrigin: 'https://events.test', adminPassword: 'events-test-password-long-enough' });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/v1/games/`;
  const path = GAME_ID + '/play-events';
  async function login(name: string, kind: 'mini' | 'device') {
    const user = await store.login('events', name), token = secret();
    await store.createSession({ hash: hash(token), kind, userId: user.id, agentDeviceId: null,
      expiresAt: new Date(Date.now() + 60000).toISOString() });
    return token;
  }
  async function send(token: string, body: unknown, route = path) {
    return fetch(base + route, { method: 'POST', headers: {
      'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}),
    }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  }
  const mini = await login('a', 'mini'), device = await login('a', 'device'), other = await login('b', 'mini');
  const home = { event: 'home_view' };
  for (const token of ['', device]) assert.equal((await send(token, home)).status, 401);
  assert.equal((await send(mini, home, 'wrong/play-events')).status, 404);
  assert.equal((await send(mini, home, path + '?userId=2')).status, 422);
  assert.equal((await send(mini, { ...home, text: 'a'.repeat(256) })).status, 413);
  for (const invalid of [{}, { event: 'HOME_VIEW' }, { event: 'home_view ' }, { event: null }, { event: ['goal_set'] },
    { event: 'constructor' }, { ...home, userId: '2' }, { ...home, time: 1 }, { ...home, device: 'private' },
    { ...home, content: 'private' }, '{"event":"private","event":"home_view"}']) {
    const response = await send(mini, invalid);
    assert.equal(response.status, 422);
    assert.equal(JSON.stringify(await response.json()).includes('private'), false);
  }
  assert.equal(store.playEvents.size, 0);
  for (const event of ['home_view', 'board_view', 'board_more', 'prize_rules', 'calendar_open', 'album_open', 'first_build', 'goal_set']) {
    const response = await send(mini, { event });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { ok: true });
  }
  const first = [...store.playEvents];
  assert.equal(first.length, 8);
  assert.deepEqual(await (await send(mini, home)).json(), { ok: true });
  assert.deepEqual([...store.playEvents], first);
  assert.equal((await send(other, home)).status, 200);
  assert.equal(store.playEvents.size, 9);
  assert.equal(store.attempts.size, 0);
  assert.equal(store.achievements.size, 0);
  const owner = await store.login('events', 'a');
  tickets.counts.set('play-events:' + owner.id, { used: 60, until: Date.now() + 60000 });
  assert.equal((await send(mini, home)).status, 429);
  assert.equal((await send(other, home)).status, 200);
});
