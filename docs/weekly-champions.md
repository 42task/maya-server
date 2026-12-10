# 每周 F 码核对

[周冠军查询](../scripts/weekly-champions.sql) 只读，列出指定已结束周的全部公开榜第一名。没有发码、通知或抽签操作。并列时保留全部候选人，按活动已公布规则人工处理。规则尚未明确时，先记录并列情况，不按结果行顺序决定归属。

## 运行

在平台仓库根目录，用已有的只读 MySQL 8 会话执行。使用现有安全登录配置，不将密码写入命令、脚本或核对记录。

```sql
-- 核对上一完整周。新会话未设参数时也默认上一周。
SET @week_monday = NULL;
SOURCE scripts/weekly-champions.sql

-- 回看指定周，填北京时间周一的日期。
SET @week_monday = '2020-12-28';
SOURCE scripts/weekly-champions.sql
```

使用图形客户端时，在同一会话设置参数后执行 SQL 文件内容。变量保留到会话结束，换周时显式重设并核对返回的 `week_monday`。

| status | 处理 |
| --- | --- |
| champion | 按文本保存 `user_id`，核对最高分 `score` 与总人数 `champion_count`。多行表示并列。 |
| no_scores | 本周没有合格成绩，名单为空。 |
| invalid_week | 日期无效或不是周一，改用 YYYY-MM-DD。 |
| unfinished_week | 本周或未来周，结束后再查。 |

口径与公开成绩周榜一致。按北京时间周一零点起至下周一零点前的联网结算，每人取最高有效单局，零分也可参榜。排除已作废、未完成、其他游戏，以及本应用有管理员权限记录的账号，包括已撤销者。查询不启用管理员个人视图。

核对时记下周一日期、查询时间、账号编号和分数。只在授权后台核验身份，结果不含昵称、手机号、凭据或兑换码。发放前再查一次，作废或资格变动会改变历史结果。按周和账号检查已有发放记录，避免重复。

## 边界测试

安装 `apps/api` 依赖后，在仓库根目录运行。测试只连接本机隔离库，连接关闭即释放测试表。

```sh
docker compose -f compose.test.yml up -d --wait
node --test scripts/weekly-champions.test.mjs
```
