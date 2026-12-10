-- MySQL 8. Beijing dates, inclusive start and exclusive cutoff.
WITH bounds AS (
  SELECT CAST(@from_day AS DATE) AS first_day,
    COALESCE(CAST(@until_day AS DATE), DATE(UTC_TIMESTAMP() + INTERVAL 8 HOUR)) AS cutoff,
    DATE(UTC_TIMESTAMP() + INTERVAL 8 HOUR) AS today
), plays AS (
  -- Collapse all earlier days to one marker so an old player never becomes new.
  SELECT r.user_id, GREATEST(DATE(r.finished_at + INTERVAL 8 HOUR),
    b.first_day - INTERVAL 1 DAY) AS day_bj
  FROM game_run r JOIN game_user u ON u.id=r.user_id CROSS JOIN bounds b
  WHERE r.game_id='leqi-manufacturing' AND r.status='finished'
    AND r.finished_at < b.cutoff - INTERVAL 8 HOUR
    AND NOT EXISTS (SELECT 1 FROM game_admin_authority a WHERE a.appid=u.appid AND a.user_id=u.id)
  GROUP BY r.user_id,day_bj
), history AS (
  SELECT user_id,day_bj,ROW_NUMBER() OVER days_played AS ordinal_day,
    DATEDIFF(LEAD(day_bj) OVER days_played,day_bj) AS next_in
  FROM plays WINDOW days_played AS (PARTITION BY user_id ORDER BY day_bj)
), observed AS (
  SELECT h.day_bj AS d0,h.ordinal_day=1 AS is_first,h.next_in,
    (h.next_in IS NULL OR h.next_in>7) AS inactive,
    d7.user_id IS NOT NULL AS on_seventh
  FROM history h CROSS JOIN bounds b
  LEFT JOIN plays d7 ON d7.user_id=h.user_id AND d7.day_bj=h.day_bj+INTERVAL 7 DAY
  WHERE h.day_bj>=b.first_day
), measures AS (
  SELECT d0,'first_run' AS cohort,'play_d1' AS metric,1 AS lag_days,IF(next_in=1,1,0) AS hit FROM observed WHERE is_first
  UNION ALL SELECT d0,'first_run','play_d7',7,on_seventh FROM observed WHERE is_first
  UNION ALL SELECT d0,'first_run','play_d1_7',7,1-inactive FROM observed WHERE is_first
  UNION ALL SELECT d0,'active_day','inactive_d1_7',7,inactive FROM observed
  UNION ALL SELECT d0,'inactive','play_d8_14',14,IF(next_in<=14,1,0) FROM observed WHERE inactive
)
SELECT b.first_day AS observed_from,b.cutoff AS until_exclusive,m.d0,m.cohort,m.metric,
  COUNT(*) AS eligible_count,SUM(m.hit) AS matched_count,ROUND(100*AVG(m.hit),2) AS pct
FROM measures m CROSS JOIN bounds b
WHERE b.first_day>=b.today-INTERVAL 89 DAY AND b.cutoff<=b.today
  AND DATE_ADD(m.d0,INTERVAL m.lag_days DAY)<b.cutoff
GROUP BY b.first_day,b.cutoff,m.d0,m.cohort,m.metric
ORDER BY m.d0,m.cohort,m.metric;
