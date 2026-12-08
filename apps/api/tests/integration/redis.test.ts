import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { RedisTickets } from '../../src/tickets.ts';
import { ApiError, hash } from '../../src/domain.ts';

const redisUrl = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:16386';
const target = new URL(redisUrl);
assert.equal(target.protocol, 'redis:', 'Integration Redis must be a local disposable Redis service');
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname), 'Integration tests require localhost Redis');
const tickets = new RedisTickets(redisUrl);
const namespace = 'integration-' + randomBytes(12).toString('hex');
const keys: string[] = [];

function ticket(label: string) {
  const value = hash(namespace + '-' + label);
  keys.push('leqi:bind:' + value);
  return value;
}

before(async () => {
  // RedisTickets reconnects in production; fail this disposable test promptly.
  const timeout = setTimeout(() => {
    if (tickets.client.isOpen) tickets.client.destroy();
  }, 5000);
  try { await tickets.connect(); await tickets.ping(); }
  finally { clearTimeout(timeout); }
});

after(async () => {
  try {
    // Never FLUSHDB: remove only uniquely namespaced keys made by this process.
    if (tickets.client.isReady && keys.length) await tickets.client.del(keys);
  } finally {
    if (tickets.client.isOpen) tickets.client.destroy();
  }
});

test('a Redis binding ticket is consumed exactly once under concurrent claims', async () => {
  const key = ticket('one-use');
  const binding = { userId: 'integration-user', expiresAt: new Date(Date.now() + 60_000).toISOString() };
  await tickets.put(key, binding, 60);
  const results = await Promise.all(Array.from({ length: 20 }, () => tickets.take(key)));
  assert.equal(results.filter(Boolean).length, 1);
  assert.deepEqual(results.find(Boolean), binding);
  assert.equal(await tickets.take(key), null);
  assert.equal(await tickets.client.exists('leqi:bind:' + key), 0);
});

test('a ticket has a real Redis TTL and disappears when it expires', async () => {
  const key = ticket('expires');
  await tickets.put(key, { userId: 'integration-user', expiresAt: new Date(Date.now() + 1000).toISOString() }, 1);
  const ttl = await tickets.client.pTTL('leqi:bind:' + key);
  assert.ok(ttl > 0 && ttl <= 1000);
  await delay(ttl + 80);
  assert.equal(await tickets.take(key), null);
  assert.equal(await tickets.client.exists('leqi:bind:' + key), 0);
});

test('the Redis rate counter applies one shared atomic limit and expires', async () => {
  const key = namespace + '-rate';
  keys.push('leqi:rate:' + key);
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => tickets.limit(key, 3, 1)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 3);
  const failures = results.filter(result => result.status === 'rejected');
  assert.ok(failures.every(result => result.status === 'rejected' && result.reason instanceof ApiError && result.reason.code === 'TOO_MANY_REQUESTS'));
  const ttl = await tickets.client.pTTL('leqi:rate:' + key);
  assert.ok(ttl > 0 && ttl <= 1000);
  await delay(ttl + 80);
  await tickets.limit(key, 3, 1);
  assert.equal(await tickets.client.get('leqi:rate:' + key), '1');
});
