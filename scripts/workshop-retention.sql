-- Read-only MySQL 8 report. D0 is the first sync of the debut achievement,
-- not registration. A NULL rate means the entire observation day has not elapsed.
WITH cohort AS (
  SELECT a.user_id, u.appid, DATE(a.unlocked_at + INTERVAL 8 HOUR) AS d0,
    IF(COALESCE(w.builds,'') <> '',1,0) AS built, IF(w.title_id IS NULL,0,1) AS wearing
  FROM game_achievement a JOIN game_user u ON u.id=a.user_id
  LEFT JOIN game_workshop w ON w.user_id=a.user_id
  WHERE a.achievement_id='debut'
), visits AS (
  SELECT c.appid,c.d0,c.user_id,c.built,c.wearing,
    MAX(IF(DATEDIFF(r.finished_at + INTERVAL 8 HOUR,c.d0)=1,1,0)) AS d1,
    MAX(IF(DATEDIFF(r.finished_at + INTERVAL 8 HOUR,c.d0)=7,1,0)) AS d7
  FROM cohort c LEFT JOIN game_run r ON r.user_id=c.user_id
    AND r.game_id='leqi-manufacturing' AND r.status='finished'
    AND r.finished_at >= c.d0 + INTERVAL 16 HOUR
    AND r.finished_at < c.d0 + INTERVAL 8 DAY - INTERVAL 8 HOUR
  GROUP BY c.appid,c.d0,c.user_id,c.built,c.wearing
)
SELECT appid,d0,COUNT(*) AS players,SUM(built) AS built_now,SUM(wearing) AS wearing_now,
  IF(DATE(UTC_TIMESTAMP() + INTERVAL 8 HOUR)>d0 + INTERVAL 1 DAY,ROUND(100*AVG(d1),1),NULL) AS d1_pct,
  IF(DATE(UTC_TIMESTAMP() + INTERVAL 8 HOUR)>d0 + INTERVAL 7 DAY,ROUND(100*AVG(d7),1),NULL) AS d7_pct
FROM visits GROUP BY appid,d0 ORDER BY d0 DESC,appid;
