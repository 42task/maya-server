-- Same Beijing bounds and admin exclusions as the retention snapshot.
-- game_share_like stores only the first like per (owner, liker) pair.
WITH RECURSIVE days(day_bj) AS (
  SELECT CAST(@from_day AS DATE)
  UNION ALL
  SELECT day_bj + INTERVAL 1 DAY FROM days
  WHERE day_bj + INTERVAL 1 DAY < CAST(@until_day AS DATE)
), eligible AS (
  SELECT u.id, u.appid FROM game_user u
  WHERE NOT EXISTS (
    SELECT 1 FROM game_admin_authority a WHERE a.appid=u.appid AND a.user_id=u.id
  )
), totals AS (
  SELECT DATE(l.created_at + INTERVAL 8 HOUR) AS day_bj,
    COUNT(*) AS new_likes, COUNT(DISTINCT l.owner_id) AS receivers,
    COUNT(DISTINCT l.liker_id) AS likers
  FROM game_share_like l
  JOIN eligible r ON r.id=l.owner_id
  JOIN eligible s ON s.id=l.liker_id AND s.appid=r.appid
  WHERE l.created_at >= CAST(@from_day AS DATE) - INTERVAL 8 HOUR
    AND l.created_at < CAST(@until_day AS DATE) - INTERVAL 8 HOUR
    AND l.owner_id <> l.liker_id
  GROUP BY day_bj
)
SELECT @from_day AS observed_from, @until_day AS until_exclusive, d.day_bj,
  COALESCE(t.new_likes,0) AS new_likes, COALESCE(t.receivers,0) AS receivers,
  COALESCE(t.likers,0) AS likers
FROM days d LEFT JOIN totals t ON d.day_bj=t.day_bj
ORDER BY d.day_bj;
