-- MySQL 8, read only. In this session SET @week_monday = '2026-12-07'
-- for a specific Beijing Monday, or SET @week_monday = NULL for last week.
-- Only public score-board eligibility applies. Never choose among ties here.
WITH clock AS (
  SELECT DATE(UTC_TIMESTAMP(3) + INTERVAL 8 HOUR) AS today
), requested AS (
  SELECT DATE_SUB(today, INTERVAL WEEKDAY(today) DAY) AS current_monday,
    CAST(@week_monday AS CHAR) AS raw_date
  FROM clock
), parsed AS (
  SELECT current_monday,raw_date,
    CASE
      WHEN raw_date IS NULL THEN current_monday - INTERVAL 7 DAY
      WHEN CHAR_LENGTH(raw_date)=10 AND REGEXP_LIKE(raw_date,'^[1-9][0-9]{3}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$')
        THEN DATE_ADD(CAST(CONCAT(LEFT(raw_date,7),'-01') AS DATE), INTERVAL (CAST(RIGHT(raw_date,2) AS UNSIGNED)-1) DAY)
    END AS monday
  FROM requested
), bounds AS (
  SELECT monday,monday - INTERVAL 8 HOUR AS start_utc,
    CASE
      WHEN monday IS NULL OR WEEKDAY(monday)<>0 OR (raw_date IS NOT NULL AND DATE_FORMAT(monday,'%Y-%m-%d')<>raw_date)
        THEN 'invalid_week'
      WHEN monday>=current_monday THEN 'unfinished_week'
    END AS problem
  FROM parsed
), personal AS (
  SELECT r.user_id,MAX(r.score) AS score
  FROM bounds b JOIN game_run r ON b.problem IS NULL
    AND r.game_id='leqi-manufacturing' AND r.status='finished'
    AND r.finished_at>=b.start_utc AND r.finished_at<b.start_utc + INTERVAL 7 DAY
  JOIN game_user u ON u.id=r.user_id
  LEFT JOIN game_admin_authority a ON a.user_id=u.id AND a.appid=u.appid
  WHERE a.user_id IS NULL
  GROUP BY r.user_id
), ranked AS (
  SELECT user_id,score,RANK() OVER (ORDER BY score DESC) AS place FROM personal
)
SELECT COALESCE(b.problem,IF(r.user_id IS NULL,'no_scores','champion')) AS status,
  IF(b.problem='invalid_week',NULL,DATE_FORMAT(b.monday,'%Y-%m-%d')) AS week_monday,
  CAST(r.user_id AS CHAR) AS user_id,r.score,COUNT(r.user_id) OVER () AS champion_count
FROM bounds b LEFT JOIN ranked r ON r.place=1
ORDER BY r.user_id;
