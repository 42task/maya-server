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

// A result can arrive before its start or in a later upload. Group all retained
// batches first, then attribute each play or attempt to its first start receipt.
const glassesSql = `
WITH events AS (
  SELECT JSON_VALUE(b.payload,'$.build') build, JSON_VALUE(b.payload,'$.mode' RETURNING UNSIGNED) mode_no,
    JSON_VALUE(b.payload,'$.play') play_id, DATE(b.received_at + INTERVAL 8 HOUR) day_bj,
    e.kind,e.n,e.detail,e.stage_no,e.tier
  FROM game_telemetry_batch b
  CROSS JOIN JSON_TABLE(b.payload,'$.events[*]' COLUMNS (
    kind INT PATH '$[0]', n INT PATH '$[1]', detail VARCHAR(64) PATH '$[2]',
    stage_no INT PATH '$[3]', tier INT PATH '$[4]'
  )) e
  WHERE b.appid=? AND b.game_id=? AND b.schema_version=1
    AND b.received_at >= UTC_TIMESTAMP(3) - INTERVAL 30 DAY
), plays AS (
  SELECT build,mode_no,play_id,MIN(IF(kind=0,day_bj,NULL)) day_bj,
    MAX(kind=1 AND n=1) first_attempt,MAX(kind=2 AND n=1) first_result,
    MAX(kind=5 AND n=0) ended,MAX(kind=5 AND n=1) quit
  FROM events GROUP BY build,mode_no,play_id HAVING day_bj BETWEEN ? AND ?
), attempts AS (
  SELECT build,mode_no,play_id,n,MIN(IF(kind=1,day_bj,NULL)) day_bj,
    MAX(IF(kind=1,detail,NULL)) game_key,MAX(IF(kind=1,stage_no,NULL)) stage_no,
    MAX(IF(kind=1,tier,NULL)) tier,MAX(IF(kind=2,detail,NULL)) outcome,
    MAX(kind=3) helped,MAX(kind=4) replayed
  FROM events WHERE kind BETWEEN 1 AND 4 AND n>0
  GROUP BY build,mode_no,play_id,n HAVING day_bj BETWEEN ? AND ?
), days AS (
  SELECT day_bj,COUNT(*) plays,0 attempts FROM plays GROUP BY day_bj
  UNION ALL SELECT day_bj,0,COUNT(*) FROM attempts GROUP BY day_bj
), modes AS (
  SELECT build,mode_no,COUNT(*) started,SUM(first_attempt) first_attempt,SUM(first_result) first_result,
    SUM(ended) ended,SUM(quit) quit,SUM(ended=0 AND quit=0) missing
  FROM plays GROUP BY build,mode_no ORDER BY started DESC,build,mode_no LIMIT 501
), stages AS (
  SELECT build,mode_no,stage_no,game_key,tier,COUNT(*) attempts,
    COUNT(IF(outcome IN ('1','2'),1,NULL)) passed,COUNT(IF(outcome='0',1,NULL)) failed,
    COUNT(IF(outcome='4',1,NULL)) timed_out,COUNT(IF(outcome='3',1,NULL)) abandoned,
    SUM(outcome IS NULL) missing,SUM(helped) helped,SUM(replayed) replayed
  FROM attempts GROUP BY build,mode_no,stage_no,game_key,tier
  ORDER BY attempts DESC,build,mode_no,stage_no,game_key,tier LIMIT 501
)
SELECT /*+ MAX_EXECUTION_TIME(10000) */ 'daily' section,
  JSON_OBJECT('day',day_bj,'plays',SUM(plays),'attempts',SUM(attempts)) item
FROM days GROUP BY day_bj
UNION ALL SELECT 'modes',JSON_OBJECT('build',build,'mode',mode_no,'started',started,
  'firstAttempt',first_attempt,'firstResult',first_result,'naturalEnd',ended,'quit',quit,'unknown',missing) FROM modes
UNION ALL SELECT 'stages',JSON_OBJECT('build',build,'mode',mode_no,'stage',stage_no,'gameKey',game_key,
  'tier',tier,'attempts',attempts,'passed',passed,'failed',failed,'timedOut',timed_out,
  'abandoned',abandoned,'unknown',missing,'helped',helped,'replayed',replayed) FROM stages`;

const eligible = `SELECT u.id FROM game_user u
  LEFT JOIN game_admin_authority a ON a.appid=u.appid AND a.user_id=u.id
  WHERE u.appid=? AND a.user_id IS NULL`;

const miniSql = `
WITH eligible AS (${eligible}), visits AS (
  SELECT p.user_id,p.event_day,p.event FROM game_play_event p JOIN eligible e ON e.id=p.user_id
  WHERE p.event_day BETWEEN ? AND ?
)
SELECT 'total' section,NULL label,COUNT(DISTINCT user_id) users,COUNT(*) events FROM visits
UNION ALL SELECT 'day',event_day,COUNT(DISTINCT user_id),COUNT(*) FROM visits GROUP BY event_day
UNION ALL SELECT 'event',event,COUNT(DISTINCT user_id),COUNT(*) FROM visits GROUP BY event`;

// Find the actual first valid settlement across history. Follow-up days may
// fall beyond the selected cohort window, but must be complete Beijing days.
const retentionSql = `
WITH eligible AS (${eligible}), firsts AS (
  SELECT r.user_id,DATE(MIN(r.finished_at) + INTERVAL 8 HOUR) day_bj
  FROM game_run r JOIN eligible e ON e.id=r.user_id
  WHERE r.game_id=? AND r.status='finished'
  GROUP BY r.user_id HAVING day_bj BETWEEN ? AND ?
), returns_by_player AS (
  SELECT f.day_bj,f.user_id,
    MAX(DATE(r.finished_at + INTERVAL 8 HOUR)=f.day_bj + INTERVAL 1 DAY) d1,
    MAX(DATE(r.finished_at + INTERVAL 8 HOUR)=f.day_bj + INTERVAL 7 DAY) d7
  FROM firsts f LEFT JOIN game_run r ON r.user_id=f.user_id AND r.game_id=? AND r.status='finished'
    AND r.finished_at>=f.day_bj + INTERVAL 1 DAY - INTERVAL 8 HOUR
    AND r.finished_at<f.day_bj + INTERVAL 8 DAY - INTERVAL 8 HOUR
  GROUP BY f.day_bj,f.user_id
)
SELECT /*+ MAX_EXECUTION_TIME(10000) */ day_bj,COUNT(*) players,
  IF(day_bj + INTERVAL 1 DAY < ?,COALESCE(SUM(d1),0),NULL) d1,
  IF(day_bj + INTERVAL 7 DAY < ?,COALESCE(SUM(d7),0),NULL) d7
FROM returns_by_player GROUP BY day_bj ORDER BY day_bj`;

export async function adminStatistics(store: MysqlStore, appId: string, range: ReturnType<typeof statisticsRange>) {
  const { from, to, today } = range;
  const rows = await store.rows(glassesSql, [appId, GAME_ID, from, to, from, to]);
  const items = (section: string) => rows.filter(row => row.section === section)
    .map(row => typeof row.item === 'string' ? JSON.parse(row.item) : row.item);
  const daily: {day: string; plays: number; attempts: number}[] = items('daily');
  daily.sort((a,b) => a.day.localeCompare(b.day));
  const modes = items('modes'), stages = items('stages');
  const visits = await store.rows(miniSql, [appId, from, to]);
  const counts = (row: typeof visits[number]) => ({ users: Number(row.users), events: Number(row.events) });
  const retention = await store.rows(retentionSql, [appId, GAME_ID, from, to, GAME_ID, today, today]);
  return { from, to, glasses: {
    plays: daily.reduce((sum,row) => sum + row.plays, 0),
    attempts: daily.reduce((sum,row) => sum + row.attempts, 0),
    daily, modes: modes.slice(0,500), stages: stages.slice(0,500), truncated: modes.length > 500 || stages.length > 500
  }, mini: {
    ...counts(visits.find(row => row.section === 'total')!),
    daily: visits.filter(row => row.section === 'day').map(row => ({ day: String(row.label), ...counts(row) }))
      .sort((a,b) => a.day.localeCompare(b.day)),
    byEvent: visits.filter(row => row.section === 'event').map(row => ({ event: String(row.label), ...counts(row) })),
    retention: retention.map(row => ({ day: row.day_bj, players: Number(row.players),
      d1: row.d1 === null ? null : Number(row.d1), d7: row.d7 === null ? null : Number(row.d7) }))
  } };
}
