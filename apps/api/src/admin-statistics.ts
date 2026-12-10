import { ApiError, GAME_ID } from './domain.ts';
import type { MysqlStore } from './store.ts';

const dayMs = 86400000;
const dateAt = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function statisticsRange(query: { from?: unknown; to?: unknown }, now = Date.now()) {
  const today = dateAt(now + 8 * 3600000);
  const midnight = Date.parse(today);
  const from = query.from ?? dateAt(midnight - 13 * dayMs);
  const to = query.to ?? today;
  const valid = (value: unknown): value is string => typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && dateAt(Date.parse(value)) === value;
  if (!valid(from) || !valid(to) || from > to || to > today || Date.parse(from) < midnight - 89 * dayMs ||
      Date.parse(to) - Date.parse(from) > 30 * dayMs)
    throw new ApiError(422, 'INVALID_STATISTICS_RANGE', '请在最近 90 天内选择连续的 1 至 31 天');
  return { from, to, today };
}

const eligible = `SELECT u.id FROM game_user u
  LEFT JOIN game_admin_authority a ON a.appid=u.appid AND a.user_id=u.id
  WHERE u.appid=? AND a.user_id IS NULL`;

// Find the actual first valid settlement across history. Follow-up days may
// fall beyond the selected cohort window, but must be complete Beijing days.
const retentionSql = `
WITH eligible AS (${eligible}), firsts AS (
  SELECT r.user_id,DATE(MIN(r.finished_at) + INTERVAL 8 HOUR) day_bj
  FROM game_run r JOIN eligible e ON e.id=r.user_id
  WHERE r.game_id=? AND r.status='finished'
  GROUP BY r.user_id HAVING day_bj BETWEEN ? AND ?
), returns_by_player AS (
  SELECT f.day_bj,f.user_id,MAX(r.user_id IS NOT NULL) returned,
    MAX(DATE(r.finished_at + INTERVAL 8 HOUR)=f.day_bj + INTERVAL 1 DAY) d1,
    MAX(DATE(r.finished_at + INTERVAL 8 HOUR)=f.day_bj + INTERVAL 7 DAY) d7
  FROM firsts f LEFT JOIN game_run r ON r.user_id=f.user_id AND r.game_id=? AND r.status='finished'
    AND r.finished_at>=f.day_bj + INTERVAL 1 DAY - INTERVAL 8 HOUR
    AND r.finished_at<f.day_bj + INTERVAL 8 DAY - INTERVAL 8 HOUR
  GROUP BY f.day_bj,f.user_id
)
SELECT /*+ MAX_EXECUTION_TIME(10000) */ day_bj,COUNT(*) players,
  IF(day_bj + INTERVAL 1 DAY < ?,COALESCE(SUM(d1),0),NULL) d1,
  IF(day_bj + INTERVAL 7 DAY < ?,COALESCE(SUM(d7),0),NULL) d7,
  IF(day_bj + INTERVAL 7 DAY < ?,SUM(returned=0),NULL) inactive7
FROM returns_by_player GROUP BY day_bj ORDER BY day_bj`;

// Inclusive Beijing dates, compared against the stored UTC timestamps.
const inRange = (column: string) =>
  `${column} >= CAST(? AS DATE) - INTERVAL 8 HOUR AND ${column} < CAST(? AS DATE) + INTERVAL 16 HOUR`;

// ROLLUP counts distinct players over the entire period as well as each day.
const runsSql = `
WITH eligible AS (${eligible})
SELECT /*+ MAX_EXECUTION_TIME(10000) */ DATE(r.finished_at + INTERVAL 8 HOUR) day_bj,
  COUNT(DISTINCT r.user_id) players,COUNT(*) runs
FROM game_run r JOIN eligible e ON e.id=r.user_id
WHERE r.game_id=? AND r.status='finished' AND ${inRange('r.finished_at')}
GROUP BY day_bj WITH ROLLUP ORDER BY day_bj`;

const activitySql = `
WITH eligible AS (${eligible}), actions AS (
  SELECT a.unlocked_at stamp,a.user_id earner,'achievement' kind
  FROM game_achievement a JOIN eligible e ON e.id=a.user_id
  WHERE ${inRange('a.unlocked_at')}
  UNION ALL
  SELECT f.published_at,NULL,IF(f.parent_id IS NULL,'post','reply')
  FROM game_design_feedback f JOIN eligible e ON e.id=f.user_id
  LEFT JOIN game_design_feedback p ON p.id=f.parent_id
  LEFT JOIN game_user author ON author.id=p.user_id
  WHERE f.status='approved' AND f.deleted_at IS NULL AND ${inRange('f.published_at')}
    AND (f.parent_id IS NULL OR (p.status='approved' AND p.deleted_at IS NULL AND author.appid=?))
  UNION ALL
  SELECT l.created_at,NULL,'like'
  FROM game_share_like l JOIN eligible e ON e.id=l.liker_id
  JOIN game_user recipient ON recipient.id=l.owner_id AND recipient.appid=?
  WHERE ${inRange('l.created_at')}
)
SELECT /*+ MAX_EXECUTION_TIME(10000) */ DATE(stamp + INTERVAL 8 HOUR) day_bj,
  COUNT(earner) achievements,COUNT(DISTINCT earner) earners,
  SUM(kind='post') posts,SUM(kind='reply') replies,SUM(kind='like') likes
FROM actions GROUP BY day_bj WITH ROLLUP ORDER BY day_bj`;

export async function adminStatistics(store: MysqlStore, appId: string, range: ReturnType<typeof statisticsRange>) {
  const { from, to, today } = range;
  const db = await store.pool.getConnection();
  try {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await db.query('START TRANSACTION READ ONLY');
    const runs = await store.rows(runsSql, [appId, GAME_ID, from, to], db);
    const retention = await store.rows(retentionSql, [appId, GAME_ID, from, to, GAME_ID, today, today, today], db);
    const activity = await store.rows(activitySql, [appId, from, to, from, to, appId, appId, from, to], db);
    await db.commit();
    const playCounts = (r?: typeof runs[number]) => ({ players: Number(r?.players ?? 0), runs: Number(r?.runs ?? 0) });
    const counts = (r?: typeof activity[number]) => ({
      achievements: Number(r?.achievements ?? 0), earners: Number(r?.earners ?? 0),
      posts: Number(r?.posts ?? 0), replies: Number(r?.replies ?? 0), likes: Number(r?.likes ?? 0)
    });
    const mature = (n: unknown) => n === null ? null : Number(n);
    return {
      from, to, ...playCounts(runs.find(r => r.day_bj === null)),
      daily: runs.filter(r => r.day_bj !== null).map(r => ({ day: String(r.day_bj), ...playCounts(r) })),
      retention: retention.map(r => ({ day: String(r.day_bj), players: Number(r.players),
        d1: mature(r.d1), d7: mature(r.d7), inactive7: mature(r.inactive7) })),
      activity: counts(activity.find(r => r.day_bj === null)),
      activityDaily: activity.filter(r => r.day_bj !== null).map(r => ({ day: String(r.day_bj), ...counts(r) }))
    };
  } catch (error) {
    await db.rollback();
    throw error;
  } finally { db.release(); }
}
