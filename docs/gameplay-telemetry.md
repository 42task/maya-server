# 玩法埋点分析

用有 `game_telemetry_batch` 只读权限的 MySQL 8.4 连接执行以下查询。两段 SQL 均按 AppID 和游戏过滤，统计近 15 天收到的批次，并给开局或尝试至少留出 24 小时接收后续事件。离线补传会影响收到时间，临近窗口边界的事件也可能分落两侧。`play_id` 表示一次游玩，可跨批次关联同局事件。每个样本代表一次游玩或关卡尝试。字段定义见 [接口契约](../CONTRACT.md)。

## 游玩漏斗

按版本和模式比较开局、开始首关、收到首关结果和结束的局次。战役另外统计抵达第 20、21、40 关，其中第 20 到第 21 关的变化可用来检查无限下落和跨章过场的衔接。

```sql
WITH events AS (
  SELECT b.received_at,
         JSON_VALUE(b.payload, '$.build') AS build,
         JSON_VALUE(b.payload, '$.mode' RETURNING UNSIGNED) AS mode_no,
         JSON_VALUE(b.payload, '$.play') AS play_id,
         e.kind, e.event_data
  FROM game_telemetry_batch AS b
  CROSS JOIN JSON_TABLE(b.payload, '$.events[*]' COLUMNS (
    kind INT PATH '$[0]',
    event_data JSON PATH '$'
  )) AS e
  WHERE b.appid = 'wx2675a606d3bd242c'
    AND b.game_id = 'leqi-manufacturing'
    AND b.schema_version = 1
    AND b.received_at >= UTC_TIMESTAMP(3) - INTERVAL 15 DAY
    AND b.received_at < UTC_TIMESTAMP(3)
), plays AS (
  SELECT build, mode_no, play_id,
         MIN(CASE WHEN kind = 0 THEN received_at END) AS start_received_at,
         MAX(CASE WHEN kind = 1 THEN JSON_VALUE(event_data, '$[1]' RETURNING UNSIGNED) = 1 ELSE 0 END) AS first_attempt,
         MAX(CASE WHEN kind = 2 THEN JSON_VALUE(event_data, '$[1]' RETURNING UNSIGNED) = 1 ELSE 0 END) AS first_result,
         MAX(CASE WHEN kind = 1 THEN JSON_VALUE(event_data, '$[3]' RETURNING UNSIGNED) ELSE 0 END) AS max_stage,
         MAX(CASE WHEN kind = 5 THEN JSON_VALUE(event_data, '$[1]' RETURNING UNSIGNED) = 0 ELSE 0 END) AS natural_end,
         MAX(CASE WHEN kind = 5 THEN JSON_VALUE(event_data, '$[1]' RETURNING UNSIGNED) = 1 ELSE 0 END) AS quit
  FROM events
  GROUP BY build, mode_no, play_id
)
SELECT build, ELT(mode_no + 1, '战役', '挑战', '收藏') AS mode,
       COUNT(*) AS started,
       SUM(first_attempt) AS first_attempt,
       SUM(first_result) AS first_result,
       IF(mode_no = 0, SUM(max_stage >= 20), NULL) AS campaign_reached_20,
       IF(mode_no = 0, SUM(max_stage >= 21), NULL) AS campaign_reached_21,
       IF(mode_no = 0, SUM(max_stage >= 40), NULL) AS campaign_reached_40,
       SUM(natural_end) AS natural_end,
       SUM(quit) AS explicit_quit,
       SUM(natural_end = 0 AND quit = 0) AS end_unknown
FROM plays
WHERE start_received_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY
GROUP BY build, mode_no
ORDER BY build, mode_no;
```

## 关卡难度、提示与回看

按版本、模式、玩法 ID、关位和难度分组。普通关和 Boss 的通过率以收到成功、精准、失败或超时结果的尝试为分母。显式退出和缺少结果分别计数。`p50_endless_metric` 和 `p90_endless_metric` 用已结算且未主动退出的无尽尝试计算，`endless-descent` 的单位为层，`endless-flight` 的单位为秒。

```sql
WITH events AS (
  SELECT b.received_at,
         JSON_VALUE(b.payload, '$.build') AS build,
         JSON_VALUE(b.payload, '$.mode' RETURNING UNSIGNED) AS mode_no,
         JSON_VALUE(b.payload, '$.play') AS play_id,
         e.kind, e.attempt_no, e.event_data
  FROM game_telemetry_batch AS b
  CROSS JOIN JSON_TABLE(b.payload, '$.events[*]' COLUMNS (
    kind INT PATH '$[0]',
    attempt_no INT PATH '$[1]',
    event_data JSON PATH '$'
  )) AS e
  WHERE b.appid = 'wx2675a606d3bd242c'
    AND b.game_id = 'leqi-manufacturing'
    AND b.schema_version = 1
    AND b.received_at >= UTC_TIMESTAMP(3) - INTERVAL 15 DAY
    AND b.received_at < UTC_TIMESTAMP(3)
), attempts AS (
  SELECT build, mode_no, play_id, attempt_no,
         MIN(CASE WHEN kind = 1 THEN received_at END) AS start_received_at,
         MAX(CASE WHEN kind = 1 THEN JSON_VALUE(event_data, '$[2]') END) AS game_key,
         MAX(CASE WHEN kind = 1 THEN JSON_VALUE(event_data, '$[3]' RETURNING UNSIGNED) END) AS stage_no,
         MAX(CASE WHEN kind = 1 THEN JSON_VALUE(event_data, '$[4]' RETURNING UNSIGNED) END) AS tier,
         MAX(CASE WHEN kind = 1 THEN JSON_VALUE(event_data, '$[5]' RETURNING UNSIGNED) END) AS retry_no,
         MAX(CASE WHEN kind = 2 THEN JSON_VALUE(event_data, '$[2]' RETURNING UNSIGNED) END) AS outcome,
         MAX(CASE WHEN kind = 2 THEN JSON_VALUE(event_data, '$[3]' RETURNING UNSIGNED) END) AS active_ds,
         MAX(CASE WHEN kind = 2 THEN JSON_VALUE(event_data, '$[4]' RETURNING UNSIGNED) END) AS taps,
         MAX(CASE WHEN kind = 2 THEN JSON_VALUE(event_data, '$[5]' RETURNING SIGNED) END) AS first_ds,
         MAX(CASE WHEN kind = 2 THEN JSON_VALUE(event_data, '$[6]' RETURNING UNSIGNED) END) AS metric,
         MAX(kind = 3) AS used_help,
         MAX(kind = 4) AS used_replay
  FROM events
  WHERE kind IN (1, 2, 3, 4) AND attempt_no > 0
  GROUP BY build, mode_no, play_id, attempt_no
  HAVING start_received_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY
), metrics AS (
  SELECT attempts.*,
         CASE WHEN outcome <> 3 AND game_key IN ('endless-descent', 'endless-flight')
              THEN metric END AS endless_metric
  FROM attempts
), ranked AS (
  SELECT metrics.*,
         COUNT(endless_metric) OVER stage_group AS metric_count,
         ROW_NUMBER() OVER (stage_group ORDER BY endless_metric IS NULL, endless_metric) AS metric_rank
  FROM metrics
  WINDOW stage_group AS (PARTITION BY build, mode_no, game_key, stage_no, tier)
)
SELECT build, ELT(mode_no + 1, '战役', '挑战', '收藏') AS mode,
       stage_no, game_key, tier,
       COUNT(DISTINCT play_id) AS plays,
       COUNT(*) AS attempts,
       SUM(retry_no > 1) AS retries,
       COUNT(CASE WHEN outcome IN (1, 2) THEN 1 END) AS passed,
       COUNT(CASE WHEN outcome = 2 THEN 1 END) AS perfect,
       COUNT(CASE WHEN outcome = 0 THEN 1 END) AS failed,
       COUNT(CASE WHEN outcome = 4 THEN 1 END) AS timed_out,
       COUNT(CASE WHEN outcome = 3 THEN 1 END) AS abandoned,
       COUNT(*) - COUNT(outcome) AS result_unknown,
       CASE WHEN game_key NOT IN ('endless-descent', 'endless-flight') THEN
         ROUND(100.0 * COUNT(CASE WHEN outcome IN (1, 2) THEN 1 END)
           / NULLIF(COUNT(CASE WHEN outcome IN (0, 1, 2, 4) THEN 1 END), 0), 1)
       END AS pass_pct,
       SUM(used_help) AS helped_attempts,
       SUM(used_replay) AS replayed_attempts,
       COUNT(CASE WHEN first_ds = -1 THEN 1 END) AS no_input_results,
       ROUND(AVG(active_ds) / 10, 1) AS avg_active_seconds,
       ROUND(AVG(taps), 1) AS avg_taps,
       ROUND(AVG(NULLIF(first_ds, -1)) / 10, 1) AS avg_first_tap_seconds,
       COUNT(endless_metric) AS endless_results,
       MAX(CASE WHEN metric_rank = CEIL(metric_count * 0.5) THEN endless_metric END) AS p50_endless_metric,
       MAX(CASE WHEN metric_rank = CEIL(metric_count * 0.9) THEN endless_metric END) AS p90_endless_metric
FROM ranked
GROUP BY build, mode_no, stage_no, game_key, tier
ORDER BY build, mode_no, stage_no, game_key, tier;
```

小关同时出现高超时、较晚的首次点击和较多帮助时，可优先试玩该版本的提示与操作时机。验证改动时，比较同模式、同玩法、同关位及同难度，并同时查看样本量、缺失结果和重试情况。对比回看使用时，先检查两组具备回看条件的已结算尝试数量，再用试玩反馈确认回看能否帮助理解失误。数据来自自愿开启并成功上传的游玩，适合定位设计假设和比较这些样本。评价趣味、跨局留存或全体玩家表现需要分别结合试玩反馈、适当的实验设计和相应数据。
