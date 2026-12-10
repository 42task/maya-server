-- Every account with a prior valid settlement is eligible, including silent weeks.
WITH RECURSIVE bounds AS (
  SELECT DATE_ADD(CAST(@from_day AS DATE),INTERVAL MOD(7-WEEKDAY(@from_day),7) DAY) AS first_monday,
    LEAST(CAST(@until_day AS DATE),DATE(UTC_TIMESTAMP()+INTERVAL 8 HOUR)) AS cutoff
), calendar(monday) AS (
  SELECT first_monday FROM bounds WHERE first_monday+INTERVAL 7 DAY<=cutoff
  UNION ALL
  SELECT monday+INTERVAL 7 DAY FROM calendar CROSS JOIN bounds WHERE monday+INTERVAL 14 DAY<=cutoff
), settled AS (
  SELECT r.user_id, DATE(r.finished_at+INTERVAL 8 HOUR) AS day_bj
  FROM game_run r JOIN game_user u ON u.id=r.user_id CROSS JOIN bounds b
  WHERE r.game_id='leqi-manufacturing' AND r.status='finished'
    AND r.finished_at<b.cutoff-INTERVAL 8 HOUR
    AND NOT EXISTS (SELECT 1 FROM game_admin_authority a WHERE a.user_id=u.id AND a.appid=u.appid)
), weeks AS (
  -- Keep only the latest week before the window and one row per later active week.
  SELECT user_id, MAX(DATE_SUB(day_bj,INTERVAL WEEKDAY(day_bj) DAY)) AS monday
  FROM settled CROSS JOIN bounds
  GROUP BY user_id, CASE WHEN day_bj>=first_monday THEN DATE_SUB(day_bj,INTERVAL WEEKDAY(day_bj) DAY) END
), intervals AS (
  SELECT monday, LEAD(monday) OVER (PARTITION BY user_id ORDER BY monday) AS next_week FROM weeks
), sample AS (
  -- The last played week supplies the denominator up to and including the next return.
  SELECT c.monday, IF(i.monday=c.monday-INTERVAL 7 DAY,'consecutive','gap') AS segment,
    IF(i.next_week=c.monday,1,0) AS replayed
  FROM calendar c JOIN intervals i ON i.monday<c.monday AND (i.next_week IS NULL OR i.next_week>=c.monday)
)
SELECT @from_day AS observed_from,@until_day AS until_exclusive,monday,segment,
  COUNT(*) AS eligible_count,SUM(replayed) AS matched_count,
  ROUND(100*AVG(replayed),2) AS pct,IF(COUNT(*)<10,1,0) AS small_sample
FROM sample GROUP BY monday,segment ORDER BY monday,segment;
