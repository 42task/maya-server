-- MySQL 8. Set @from_day and optionally @until_day (exclusive), both Beijing
-- YYYY-MM-DD. The companion command validates dates and sets a read-only snapshot.
WITH bounds AS (
  SELECT CAST(@from_day AS DATE) AS first_day,
    COALESCE(CAST(@until_day AS DATE), DATE(UTC_TIMESTAMP() + INTERVAL 8 HOUR)) AS cutoff,
    DATE(UTC_TIMESTAMP() + INTERVAL 8 HOUR) AS today
), eligible AS (
  SELECT u.id FROM game_user u
  LEFT JOIN game_admin_authority a ON a.appid=u.appid AND a.user_id=u.id
  WHERE a.user_id IS NULL
), plays AS (
  -- Keep history here so an established player never becomes a first run
  -- merely because the first run predates event retention.
  -- Collapse older history to one group per account.
  SELECT r.user_id, CASE WHEN r.finished_at>=b.first_day - INTERVAL 8 HOUR
    THEN DATE(r.finished_at + INTERVAL 8 HOUR) END AS day_bj,
    MIN(r.finished_at) AS first_at, MAX(r.finished_at) AS last_at
  FROM game_run r JOIN eligible e ON e.id=r.user_id CROSS JOIN bounds b
  WHERE r.game_id='leqi-manufacturing' AND r.status='finished'
    AND r.finished_at < b.cutoff - INTERVAL 8 HOUR
  GROUP BY r.user_id,day_bj
), events AS (
  SELECT p.user_id,p.event_day AS day_bj,p.event,MIN(p.first_at) AS first_at
  FROM game_play_event p JOIN eligible e ON e.id=p.user_id CROSS JOIN bounds b
  WHERE p.event_day>=b.first_day AND p.event_day<b.cutoff
    AND p.event IN ('home_view','board_view','board_more','prize_rules','calendar_open','album_open','first_build','goal_set')
  GROUP BY p.user_id,p.event_day,p.event
), firsts AS (
  SELECT user_id,event AS cohort,MIN(first_at) AS at_utc FROM events GROUP BY user_id,event
  UNION ALL
  SELECT user_id,'first_run',MIN(first_at) FROM plays GROUP BY user_id
), anchors AS (
  SELECT f.user_id,f.cohort,f.at_utc,DATE(f.at_utc + INTERVAL 8 HOUR) AS d0
  FROM firsts f CROSS JOIN bounds b WHERE f.at_utc>=b.first_day - INTERVAL 8 HOUR
  UNION ALL
  SELECT user_id,'active_day',first_at,day_bj FROM plays CROSS JOIN bounds WHERE day_bj>=first_day
), activity AS (
  SELECT user_id,day_bj,last_at AS played_at,0 AS home FROM plays CROSS JOIN bounds WHERE day_bj>=first_day
  UNION ALL
  SELECT user_id,day_bj,NULL,1 FROM events WHERE event='home_view'
), observed AS (
  SELECT a.user_id,a.cohort,a.d0,
    MAX(IF(v.day_bj=a.d0 AND v.played_at>a.at_utc,1,0)) AS later_same_day,
    MAX(IF(v.day_bj=a.d0 AND v.home=1,1,0)) AS home_d0,
    MAX(IF(v.day_bj=a.d0+INTERVAL 1 DAY AND v.home=1,1,0)) AS home_d1,
    MAX(IF(v.day_bj=a.d0+INTERVAL 1 DAY AND v.played_at IS NOT NULL,1,0)) AS play_d1,
    MAX(IF(v.day_bj=a.d0+INTERVAL 7 DAY AND v.home=1,1,0)) AS home_d7,
    MAX(IF(v.day_bj=a.d0+INTERVAL 7 DAY AND v.played_at IS NOT NULL,1,0)) AS play_d7,
    MAX(IF(v.day_bj>a.d0 AND v.day_bj<=a.d0+INTERVAL 7 DAY AND v.played_at IS NOT NULL,1,0)) AS play_1_7,
    MAX(IF(v.day_bj>a.d0+INTERVAL 7 DAY AND v.home=1,1,0)) AS home_8_14,
    MAX(IF(v.day_bj>a.d0+INTERVAL 7 DAY AND v.played_at IS NOT NULL,1,0)) AS play_8_14
  FROM anchors a LEFT JOIN activity v ON v.user_id=a.user_id
    AND v.day_bj BETWEEN a.d0 AND a.d0+INTERVAL 14 DAY
  GROUP BY a.user_id,a.cohort,a.d0
), comparable AS (
  -- Keep a common observable baseline for comparing the two return channels.
  SELECT d0,cohort,home_d1,home_d7,play_d1,play_d7 FROM observed WHERE cohort IN ('home_view','first_run')
  UNION ALL
  SELECT d0,'first_run_home',home_d1,home_d7,play_d1,play_d7 FROM observed WHERE cohort='first_run' AND home_d0=1
), funnel AS (
  SELECT h.user_id,DATE(h.at_utc+INTERVAL 8 HOUR) AS d0,
    h.at_utc AS home_at,r.at_utc AS run_at,i.at_utc AS build_at
  FROM firsts h LEFT JOIN firsts r ON r.user_id=h.user_id AND r.cohort='first_run'
  LEFT JOIN firsts i ON i.user_id=h.user_id AND i.cohort='first_build'
  WHERE h.cohort='home_view' AND (r.at_utc IS NULL OR r.at_utc>=h.at_utc)
), steps AS (
  SELECT d0,
    IF(run_at>home_at AND run_at<d0+INTERVAL 7 DAY-INTERVAL 8 HOUR,1,0) AS started,
    IF(run_at>home_at AND build_at>run_at AND build_at<d0+INTERVAL 7 DAY-INTERVAL 8 HOUR,1,0) AS built
  FROM funnel
), measures AS (
  -- One row per account, anchor and metric. lag_days is the last day needed.
  SELECT d0,'new_home' AS cohort,'first_run_d0_6' AS metric,6 AS lag_days,started AS hit FROM steps
  UNION ALL SELECT d0,'new_home','first_build_d0_6',6,built FROM steps
  UNION ALL SELECT d0,'new_home','build_after_first_run_d0_6',6,built FROM steps WHERE started=1
  UNION ALL SELECT d0,cohort,'home_observed_d0',0,home_d0 FROM observed WHERE cohort='first_run'
  UNION ALL SELECT d0,cohort,'home_d1',1,home_d1 FROM comparable
  UNION ALL SELECT d0,cohort,'home_d7',7,home_d7 FROM comparable
  UNION ALL SELECT d0,cohort,'play_d1',1,play_d1 FROM comparable
  UNION ALL SELECT d0,cohort,'play_d7',7,play_d7 FROM comparable
  UNION ALL SELECT d0,cohort,'play_later_d0',0,later_same_day FROM observed WHERE cohort NOT IN ('first_run','active_day')
  UNION ALL SELECT d0,cohort,'play_d1_7',7,play_1_7 FROM observed WHERE cohort<>'active_day'
  UNION ALL SELECT d0,cohort,'inactive_d1_7',7,1-play_1_7 FROM observed WHERE cohort='active_day'
  UNION ALL SELECT d0,'inactive','home_d8_14',14,home_8_14 FROM observed WHERE cohort='active_day' AND play_1_7=0
  UNION ALL SELECT d0,'inactive','play_d8_14',14,play_8_14 FROM observed WHERE cohort='active_day' AND play_1_7=0
  UNION ALL SELECT d0,'inactive_home','home_d8_14',14,home_8_14 FROM observed WHERE cohort='active_day' AND play_1_7=0 AND home_d0=1
  UNION ALL SELECT d0,'inactive_home','play_d8_14',14,play_8_14 FROM observed WHERE cohort='active_day' AND play_1_7=0 AND home_d0=1
)
SELECT b.first_day AS observed_from,b.cutoff AS until_exclusive,m.d0,m.cohort,m.metric,
  COUNT(*) AS eligible_count,SUM(m.hit) AS matched_count,ROUND(100*AVG(m.hit),2) AS pct
FROM measures m CROSS JOIN bounds b
WHERE b.first_day>=b.today-INTERVAL 89 DAY AND b.cutoff<=b.today
  AND DATE_ADD(m.d0,INTERVAL m.lag_days DAY)<b.cutoff
GROUP BY b.first_day,b.cutoff,m.d0,m.cohort,m.metric
ORDER BY m.d0,m.cohort,m.metric;
