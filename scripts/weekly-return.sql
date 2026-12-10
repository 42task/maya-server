-- A proxy for returning players, never proof that a suggestion appeared.
-- All stored timestamps are UTC. Use Beijing calendar Mondays across year ends.
WITH visits AS (
  SELECT e.user_id, DATE_SUB(e.event_day, INTERVAL WEEKDAY(e.event_day) DAY) AS monday,
    MIN(IF(e.event='home_view',e.first_at,NULL)) AS home_at,
    MIN(IF(e.event='goal_set',e.first_at,NULL)) AS goal_at
  FROM game_play_event e JOIN game_user u ON u.id=e.user_id
  WHERE e.event_day>=@from_day AND e.event_day<@until_day
    AND e.event IN ('home_view','goal_set')
    AND NOT EXISTS (SELECT 1 FROM game_admin_authority a WHERE a.user_id=u.id AND a.appid=u.appid)
  GROUP BY e.user_id,monday
  HAVING monday>=CAST(@from_day AS DATE) AND monday+INTERVAL 7 DAY<=CAST(@until_day AS DATE)
    AND home_at IS NOT NULL AND (goal_at IS NULL OR goal_at>home_at)
), players AS (
  SELECT DISTINCT user_id FROM visits
), settled AS (
  SELECT r.user_id, DATE(r.finished_at+INTERVAL 8 HOUR) AS day_bj, r.created_at, r.finished_at, r.score
  FROM players p JOIN game_run r ON r.user_id=p.user_id
  WHERE r.game_id='leqi-manufacturing' AND r.status='finished'
    AND r.finished_at<CAST(@until_day AS DATE)-INTERVAL 8 HOUR
), weeks AS (
  -- Scan history once per observed account, including play before event retention.
  SELECT user_id, DATE_SUB(day_bj, INTERVAL WEEKDAY(day_bj) DAY) AS monday,
    COUNT(*) AS runs, MAX(score) AS best, MIN(created_at) AS first_start, MIN(finished_at) AS first_finish
  FROM settled GROUP BY user_id,monday
), calendar AS (
  SELECT user_id,monday FROM visits UNION SELECT user_id,monday FROM weeks
), history AS (
  SELECT c.user_id,c.monday,w.first_start,w.first_finish,
    SUM(w.runs) OVER prior_weeks AS prior_runs,
    MAX(IF(w.runs>0,c.monday,NULL)) OVER prior_weeks AS last_played
  FROM calendar c LEFT JOIN weeks w ON w.user_id=c.user_id AND w.monday=c.monday
  WINDOW prior_weeks AS (PARTITION BY c.user_id ORDER BY c.monday
    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
), sample AS (
  SELECT h.monday, IF(h.last_played=h.monday-INTERVAL 7 DAY,'consecutive','gap') AS segment,
    h.first_finish IS NOT NULL AS replayed
  FROM visits v JOIN history h ON h.user_id=v.user_id AND h.monday=v.monday
  JOIN weeks prev ON prev.user_id=h.user_id AND prev.monday=h.last_played
  WHERE h.prior_runs>=3 AND prev.best<99999
    -- Avoid counting a run already underway at the first home observation.
    AND (h.first_finish IS NULL OR (h.first_finish>v.home_at AND h.first_start>v.home_at))
)
SELECT @from_day AS observed_from,@until_day AS until_exclusive,monday,segment,
  COUNT(*) AS eligible_count,SUM(replayed) AS matched_count,
  ROUND(100*AVG(replayed),2) AS pct,IF(COUNT(*)<10,1,0) AS small_sample
FROM sample GROUP BY monday,segment ORDER BY monday,segment;
