import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import mysql from 'mysql2/promise';
import { ApiError, GAME_ID } from '../../src/domain.ts';
import { GameplayTelemetryStore, telemetryBatch } from '../../src/gameplay-telemetry.ts';
import { migrate } from '../../src/migrate.ts';
import { MysqlStore } from '../../src/store.ts';

const host = process.env.TEST_MYSQL_HOST || '127.0.0.1';
const database = process.env.TEST_MYSQL_DATABASE || 'leqi_test';
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host)); assert.equal(database, 'leqi_test');
const pool = mysql.createPool({ host, port: Number(process.env.TEST_MYSQL_PORT || 13316), database,
  user: process.env.TEST_MYSQL_USER || 'leqi_test', password: process.env.TEST_MYSQL_PASSWORD || 'disposable-test-password',
  timezone: 'Z', dateStrings: true, connectTimeout: 2000 });
const store = new MysqlStore(pool);
const repository = new GameplayTelemetryStore(store);
const newId = () => randomBytes(16).toString('hex');
const appId = 'telemetry_' + newId(), otherAppId = 'other_telemetry_' + newId();

before(async () => {
  assert.equal((await store.rows('SELECT DATABASE() AS db'))[0].db, 'leqi_test');
  await Promise.all([migrate(store), migrate(store)]);
});
after(async () => {
  try { await pool.execute('DELETE FROM game_telemetry_batch WHERE appid IN (?,?)', [appId, otherAppId]); }
  finally { await pool.end(); }
});

test('MySQL stores one anonymous batch across concurrent replays and prunes expired data by AppID', async () => {
  const id = newId(), play = newId(), build = 'integration-1';
  const batch = telemetryBatch({ v: 1, id, play, build, mode: 1, events: [[0], [5, 0]] });
  await Promise.all(Array.from({ length: 8 }, () => repository.save(appId, batch)));
  const rows = () => store.rows(`SELECT schema_version,payload,received_at,batch_id FROM game_telemetry_batch
    WHERE appid=? AND game_id=?`, [appId, GAME_ID]);
  const saved = await rows();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].schema_version, 1);
  assert.deepEqual(saved[0].payload, { play, mode: 1, build, events: [[0], [5, 0]] });
  await repository.save(appId, batch);
  assert.deepEqual(await rows(), saved);
  await assert.rejects(repository.save(appId, { ...batch, mode: 2 }),
    (error: unknown) => error instanceof ApiError && error.code === 'TELEMETRY_BATCH_CONFLICT');
  await repository.save(otherAppId, { ...batch, mode: 2 });

  const freshId = newId();
  await repository.save(appId, { ...batch, id: freshId });
  await pool.execute(`UPDATE game_telemetry_batch SET received_at=UTC_TIMESTAMP() - INTERVAL 31 DAY
    WHERE appid IN (?,?) AND batch_id=?`, [appId, otherAppId, id]);
  assert.equal(await repository.pruneExpired(appId), 1);
  assert.deepEqual((await rows()).map(row => row.batch_id), [freshId]);
  assert.equal(await repository.pruneExpired(appId), 0);
  assert.equal(await repository.pruneExpired(otherAppId), 1);
});
