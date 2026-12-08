import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { MysqlStore } from './store.ts';
export async function migrate(store: MysqlStore) {
  // Initial schema and additive, idempotent migrations; no business data is deleted.
  const sql = await readFile(new URL('../database/001-init.sql', import.meta.url), 'utf8');
  for (const statement of sql.split(';').map(s => s.trim()).filter(Boolean)) await store.pool.query(statement);
  const index = await store.rows("SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='game_run' AND index_name='ix_runs_week' LIMIT 1");
  if (!index.length) await store.pool.query(await readFile(new URL('../database/002-week-index.sql', import.meta.url), 'utf8'));
  const referrals = await readFile(new URL('../database/003-referrals.sql', import.meta.url), 'utf8');
  for (const statement of referrals.split(';').map(s => s.trim()).filter(Boolean)) await store.pool.query(statement);
}
if (import.meta.main) { const store = new MysqlStore(); try { await migrate(store); console.log('Database schema ready'); } finally { await store.pool.end(); } }
