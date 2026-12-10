# 眼镜回玩与好友点赞

先看首局玩家的次日和第七日回玩，再看连续七天未玩的人有多少回来。周报把连续玩和隔周回来的玩家分开。所有结果只输出聚合数。

## 导出

需要 Node 24、已安装依赖的 `apps/api` 和 MySQL 8。以下命令从平台仓库根目录执行。日期为示例，请换成实际范围。

```sh
# 仅在本地隔离库运行测试。随机命名的合成表会在结束后删除。
docker compose -f compose.test.yml up -d --wait
node --test scripts/play-retention.test.mjs scripts/play-trends.test.mjs

# 查询包含起始日、不含截止日。省略截止日时取数据库北京时间今天零点。
node scripts/play-retention.mjs 2026-12-01 2026-12-10
mkdir -p artifacts
node scripts/play-retention.mjs 2026-12-01 > artifacts/retention.next && mv artifacts/retention.next artifacts/retention.tsv
node scripts/play-trends.mjs
node scripts/play-retention.mjs --weekly-return 2026-12-01
node scripts/play-retention.mjs --likes 2026-12-01
```

[导出命令](../scripts/play-retention.mjs)只连接本机回环地址，默认使用项目隔离库。分析获授权的本地副本时，通过安全环境注入 `REPORT_DB_PORT`、`REPORT_DB_NAME`、`REPORT_DB_USER`、`REPORT_DB_PASSWORD`。使用只有所需表 SELECT 权限的账号。不要把凭据写入命令参数、报告或仓库。

查询使用只读事务。起始日最早为北京时间今天往前 89 天，截止日最晚为今天。这个范围限制单次报告的跨度。确定历史首局和上次活跃周仍需要更早的战绩，请确认副本历史完整、已同步至截止日，优先在低峰运行。

## 每日回玩

[日报](../scripts/play-retention.sql)按北京时间有效结算日去重。仅计本游戏已完成的联网冲分，包含零分，排除作废、未结算、战役和离线局。排除所属应用有管理员权限记录的账号，包括已撤销者。结果合并同库应用，分析单一应用请使用相应范围的副本。历史作废和管理员资格变化会影响复算。

每行给出查询范围、起点日 `d0`、分组、指标、样本人数 `eligible_count`、命中人数 `matched_count` 和百分比 `pct`。D1 是起点日的下一个自然日。只在观察窗口完整结束后输出。缺行表示窗口未满或没有分母，不能填零。

| 分组 | 指标 | 分母与命中条件 |
| --- | --- | --- |
| first_run | play_d1 | 历史首局在 D0 的玩家中，D1 至少结算一局 |
| first_run | play_d7 | 同一批玩家中，恰好 D7 至少结算一局 |
| first_run | play_d1_7 | 同一批玩家中，D1 至 D7 任一天至少结算一局 |
| active_day | inactive_d1_7 | D0 有有效局的玩家中，D1 至 D7 完全没有有效局 |
| inactive | play_d8_14 | 上述沉默七天的玩家中，D8 至 D14 至少结算一局 |

例如玩家周一完成首局，周三再玩一次，之后一周没玩。他计入首周内回玩，次日和第七日均未命中。周三也算一个活跃日，可以从这一天继续看后续沉默和回流。

[趋势命令](../scripts/play-trends.mjs)离线读取日报 TSV。每项指标分别退到最后一个观察完整的起点日，比较相邻两个七天窗口。要看齐全部指标，请至少导出 28 个完整自然日。按分子、分母分别求和再相除。首局按账号，活跃和沉默按账号日。没有完整基线时留空。

## 周回玩

[周报](../scripts/weekly-return.sql)只输出完整覆盖的北京时间周一零点至下周一零点。每周以周一之前至少有一次有效结算的账号为分母，整周没玩的人也在分母中。本周首次玩的账号从下一周开始入组。

- `consecutive` 组上周玩过。
- `gap` 组上周未玩，更早玩过。该组会包含长期沉默的老玩家。

`monday` 是周一日期。命中条件为本周内至少一次有效结算。每个账号每周只计一次，合并周次按账号周计算。少于 10 人标记 `small_sample=1`，解读时同时查看人数。旧版周报分母不同，比较历史周次请用当前脚本统一重算。

## 每日好友赞

[点赞报表](../scripts/daily-likes.sql)单独按北京时间输出新增有效赞 `new_likes`、获赞人数 `receivers` 和点赞人数 `likers`。同一好友给同一玩家只计首次成功日期。没有新赞的日期填零，两类人数分别按天去重。

排除自赞、跨应用记录和任一侧在所属应用有管理员记录的赞，包括已撤销的管理员。普通卡、工位卡和转发共用同一点赞关系，无法区分分享渠道。

周报和点赞表请分别保存，趋势命令只读取日报。小样本仅供内部复盘，对外展示时合并或隐藏稀疏分组。回玩和点赞变化可用于提出下一轮设计问题，无法单独证明某次改动带来的效果。
