import type { Pool, PoolConnection, ResultSetHeader } from 'mysql2/promise';
import { ApiError } from './domain.ts';

const events = ['home_view', 'board_view', 'board_more', 'prize_rules',
  'calendar_open', 'album_open', 'first_build', 'goal_set'] as const;
export type PlayEvent = typeof events[number];

export function playEvent(body: Record<string, unknown>, extraData: boolean): PlayEvent {
  const event = events.find(value => value === body.event);
  if (extraData || Object.keys(body).length !== 1 || !event)
    throw new ApiError(422, 'INVALID_PLAY_EVENT', '仅可提交支持的事件名称');
  return event;
}

type Database = Pool | PoolConnection;
export async function recordPlayEvent(db: Database, userId: string, event: PlayEvent) {
  // UTC_TIMESTAMP is constant within the statement. Concurrent arrivals may
  // acquire the primary-key lock out of order, so retain the earliest instant.
  await db.execute(`INSERT INTO game_play_event (user_id,event_day,event,first_at)
    VALUES (?,DATE(UTC_TIMESTAMP(3) + INTERVAL 8 HOUR),?,UTC_TIMESTAMP(3))
    ON DUPLICATE KEY UPDATE first_at=LEAST(first_at,UTC_TIMESTAMP(3))`, [userId, event]);
}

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

export function schedulePlayEventCleanup(db: Pool) {
  let running = false;
  const clean = async () => {
    if (running) return;
    running = true;
    try { await purgePlayEvents(db); }
    catch { console.warn('Play event retention cleanup failed; retrying next hour.'); }
    finally { running = false; }
  };
  void clean();
  const timer = setInterval(clean, 3600000);
  timer.unref();
  return () => clearInterval(timer);
}
