import { GAME_ID } from './domain.ts';
import type { Pool, PoolConnection, ResultSetHeader } from 'mysql2/promise';

type Database = Pool | PoolConnection;
export async function purgePlayEvents(db: Database) {
  // Keep today and the preceding 89 Beijing dates. Each indexed batch commits
  // separately, including when catching up after downtime.
  let removed = 0;
  for (;;) {
    const [batch] = await db.execute<ResultSetHeader>(`DELETE FROM game_play_event
      WHERE event_day < DATE(UTC_TIMESTAMP(3) + INTERVAL 8 HOUR) - INTERVAL 89 DAY
      ORDER BY event_day,event,user_id LIMIT 1000`);
    removed += batch.affectedRows;
    if (batch.affectedRows < 1000) return removed;
  }
}

// Only expire data saved by earlier releases, using the original deadlines.
export async function purgeGlassesBatches(db: Database, appId: string) {
  const [result] = await db.execute<ResultSetHeader>(`DELETE FROM game_telemetry_batch
    WHERE appid=? AND game_id=? AND received_at<UTC_TIMESTAMP(3) - INTERVAL 30 DAY
    ORDER BY received_at LIMIT 10000`, [appId, GAME_ID]);
  return result.affectedRows;
}

export function scheduleLegacyCleanup(db: Pool, appId: string) {
  let running: Promise<void> | undefined;
  const clean = () => {
    running ??= Promise.all([purgePlayEvents(db), purgeGlassesBatches(db, appId)])
      .then(() => {}, () => { console.warn('Legacy retention cleanup failed; retrying next minute.'); })
      .finally(() => { running = undefined; });
  };
  clean();
  const timer = setInterval(clean, 60000).unref();
  return async () => { clearInterval(timer); await running; };
}
