-- Current selections only. Replaced/cancelled goals are not an event history.
-- Includes people who selected a goal before their first game of the week.
WITH local_clock AS (
  SELECT DATE(UTC_TIMESTAMP() + INTERVAL 8 HOUR) AS today
), bounds AS (
  SELECT DATE_SUB(today, INTERVAL WEEKDAY(today) DAY) - INTERVAL 8 HOUR AS start_utc
  FROM local_clock
), progress AS (
  SELECT u.appid,c.user_id,c.kind,c.goal,COUNT(r.id) AS runs,
    COALESCE(CASE c.kind WHEN 'score' THEN MAX(r.score)
      WHEN 'combo' THEN MAX(r.max_combo) WHEN 'boss' THEN SUM(r.boss_cleared) END,0) AS current_value
  FROM bounds b JOIN game_weekly_challenge c ON c.week_start=b.start_utc
  JOIN game_user u ON u.id=c.user_id
  LEFT JOIN game_run r ON r.user_id=c.user_id AND r.game_id='leqi-manufacturing'
    AND r.status='finished' AND r.finished_at>=c.week_start AND r.finished_at<c.week_start + INTERVAL 7 DAY
  GROUP BY u.appid,c.user_id,c.kind,c.goal
)
SELECT appid,kind,COUNT(*) AS selected,SUM(runs=0) AS no_run_this_week,
  SUM(current_value>=goal) AS reached_now,
  ROUND(100*AVG(current_value>=goal),1) AS reached_pct
FROM progress GROUP BY appid,kind ORDER BY appid,kind;
