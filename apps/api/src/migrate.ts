import 'dotenv/config';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { RowDataPacket } from 'mysql2/promise';
import { MysqlStore } from './store.ts';
export async function migrate(store: MysqlStore) {
  // Advisory locks belong to a MySQL connection. Keep that connection for every
  // schema read and DDL statement so concurrent startups cannot race an ALTER.
  const db = await store.pool.getConnection();
  let lockName = '', locked = false, failed = false;
  let migrationError: unknown;
  try {
    const [databases] = await db.query<RowDataPacket[]>('SELECT DATABASE() AS db');
    const database = databases[0]?.db;
    if (typeof database !== 'string' || !database) throw new Error('Schema migration requires a selected database');
    lockName = 'maya:migrate:' + createHash('sha256').update(database).digest('hex').slice(0, 48);
    const [lock] = await db.query<RowDataPacket[]>('SELECT GET_LOCK(?, 30) AS acquired', [lockName]);
    if (Number(lock[0]?.acquired) !== 1) throw new Error('Unable to acquire the schema migration lock');
    locked = true;
    // Initial schema and additive, idempotent migrations; no business data is deleted.
    const sql = await readFile(new URL('../database/001-init.sql', import.meta.url), 'utf8');
    for (const statement of sql.split(';').map(s => s.trim()).filter(Boolean)) await db.query(statement);
    const [index] = await db.query<RowDataPacket[]>("SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='game_run' AND index_name='ix_runs_week' LIMIT 1");
    if (!index.length) await db.query(await readFile(new URL('../database/002-week-index.sql', import.meta.url), 'utf8'));
    const referrals = await readFile(new URL('../database/003-referrals.sql', import.meta.url), 'utf8');
    for (const statement of referrals.split(';').map(s => s.trim()).filter(Boolean)) await db.query(statement);
  } catch (error) {
    failed = true;
    migrationError = error;
    throw error;
  } finally {
    let reusable = true;
    try {
      if (locked) {
        const [released] = await db.query<RowDataPacket[]>('SELECT RELEASE_LOCK(?) AS released', [lockName]);
        if (Number(released[0]?.released) !== 1) throw new Error('Unable to release the schema migration lock');
      }
    } catch (error) {
      // Never return a connection that might still hold the advisory lock.
      reusable = false;
      db.destroy();
      if (failed) throw new AggregateError([migrationError, error], 'Schema migration and lock cleanup both failed');
      throw error;
    } finally {
      if (reusable) db.release();
    }
  }
}
if (import.meta.main) { const store = new MysqlStore(); try { await migrate(store); console.log('Database schema ready'); } finally { await store.pool.end(); } }
