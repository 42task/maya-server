# 码鸭制造后端与 Admin

[眼镜玩法与小程序养成](docs/design/workshop.md) · [周冠军 F 码核对](docs/weekly-champions.md) · [联网冲分回玩与回流报告](docs/play-retention.md)

从 `main` 接手，见 [CODEX_HANDOFF.md](CODEX_HANDOFF.md)。

Node.js 24 / TypeScript / Express 5 API、原生 Admin、微信小程序、MySQL 8.4 和 Redis 8.4。服务域名 `https://g.4mr.cn`，微信 AppID `wx2675a606d3bd242c`。小程序源码在 [apps/miniprogram](apps/miniprogram/README.md)，直接导入微信开发者工具；AIUI 源码在独立工程维护。接口契约见 [CONTRACT.md](CONTRACT.md)。

手机真实微信登录并授权手机号后生成两分钟一次性的普通二维码；眼镜扫码后，玩家在手机核对确认码，眼镜领取独立会话和签名密钥，为无尽冲分整局上传成绩。每个大关包含 11 个微游戏和 1 个验收大关，共 12 项挑战；每次成功通过微游戏加 1 分，通过验收大关（Boss）加 3 分，失败加 0 分，分数等于本局通过的挑战总数加上 Boss 通过数的两倍。连击和完美数仅作统计，不提供倍数或额外加分；同一局所有后续大关与周目持续累计，不封关数。本局结束（生命耗尽或验收大关失败）或正常退出时统一结算，切到后台仅暂停。总榜和本周榜每人取最高有效单局分数、同分并列，不跨局累加；周榜按服务端结算时间归属北京时间周一 00:00 起的一周。战役支持独立的版本化云存档。战役进度不计入冲分榜或养成经验，离线开局的成绩不补记为联网成绩。

绑定微信后，眼镜首页提供冲分与战役两个入口。战役按固定顺序安排 19 关，每关一种玩法。通过后解锁下一关并保存进度，重新进入时从首个未通过的关卡继续。失败后重试当前关，四颗生命耗尽时可单击补满并继续重试。通过第 19 关后显示 `to be continue～`，单击返回首页。再次进入已通关的战役仍显示结束页。

战役进度通过独立的 `GET/PUT /games/leqi-manufacturing/campaign` 接口按微信账号保存至 MySQL。新版眼镜沿用 V1 存档格式，以 `mutationId` 前缀 `ca19f17e31a9e001` 区分 19 关战役和旧版关位。旧档首次进入新版时从第 1 关开始，通过后才写入新版进度。版本校验防止旧设备覆盖新进度，同一次保存可凭原变更编号幂等重试。部署时执行 `017-campaign-progress.sql`。账号已同步的存档在解绑或更换设备后仍可恢复。

邀请只归因首次注册的新用户，完成手机号授权并首次成功绑定眼镜后立即计一次；重复绑定、解绑重绑及游戏成绩操作都不重复或撤销计数。MySQL 是业务数据源，Redis 保存临时票据、签名防重放记录和限流。

Admin 使用小程序扫码并明确确认登录，浏览器只持有 HttpOnly / Secure / SameSite Cookie。`ROOT_PHONE` 只从本 AppID 已验证手机号对应的唯一账号初始化一次管理员；之后绑定账号身份，修改号码不会转移权限。提供脱敏用户、邀请数、榜单、成绩作废审计及眼镜会话撤销。后台统计直接汇总有效结算、成就解锁、公开讨论和好友点赞。小程序浏览量和离线游戏时长无法从这些数据推算。分数做规则、身份、幂等与范围校验，不能保证完全防作弊。

当前 Root 可在小程序成绩榜和邀请榜查看同 AppID 前 50 名其他玩家的已验证号码。公开榜不返回号码，拨号前再次校验权限。

管理员和 root 的成绩正常保存并可在后台查看，但不参与总榜或周榜，撤销管理权限也不自动恢复参赛资格。排名与分页均从排除这些身份后的玩家集合计算，历史成绩立即适用；管理员结算仍获得真实个人最佳分，公开名次为空。

分享卡片使用稳定的公开邀请码，好友登录后可点赞，同一好友对同一玩家只计一次，不能给自己点赞。点赞榜、邀请榜与成绩榜独立，均有总榜/本周榜；周榜分别按首次点赞时间、有效邀请资格时间计算，同数并列。管理员和 root 同样不参与这两类榜单。查看、转发卡片或点击分享完成回调均不计数。后台可直接切换三类榜单。

小程序首页和好友卡片页各保留一个好友分享按钮，朋友圈分享从微信右上角菜单进入。好友分享使用 `pages/share/index`，朋友圈单页预览只展示公开卡片，进入完整小程序后再登录点赞。源码和联调说明见 [apps/miniprogram](apps/miniprogram/README.md)，服务端部署不会自动发布小程序。

## 自动发布与部署

沿用 AR 眼镜租借项目的 `GitHub Actions → 腾讯香港 TCR → Portainer` 路径。本项目独立使用 `42task/maya-server`，不修改租借栈或数据卷。

- `main` / `develop` / `publish` 先运行 API 单元、真实 MySQL/Redis 集成、TypeScript 构建和 Admin 测试，再构建两个 `linux/amd64` 镜像。
- 镜像仓库为 `hkccr.ccs.tencentyun.com/gdgeek/maya-api` 和 `.../maya-admin`，沿用 `TENCENT_DOCKER_USERNAME` / `TENCENT_DOCKER_PASSWORD` Actions Secrets。微信密钥、管理员手机号和生产数据库密码不进入 CI。
- 只有 `publish` 分支晋级生产。CI 在生产串行锁内确认源分支最新提交、复核两个 SHA 镜像的 digest 和内置提交号，再推进两镜像的 `:publish` 别名，避免旧流水线覆盖新发布。
- Portainer environment 2 的独立 `maya` 栈使用 Web Editor 保存 [Compose](deploy/compose.portainer.yml)，API/Admin 直接引用香港 TCR 的 `:publish` 镜像。复用服务器已有、按标签选择容器的 Watchtower，每 180 秒检查更新；仅两个应用容器启用更新，MySQL/Redis 固定镜像并禁用更新。
- CI 轮询 `/health` 的 API `gitCommit` 和 `/version.json` 的 Admin `gitCommit`，两者健康且均等于本次提交才算部署成功。服务器不再克隆 GitHub；CI 不调用 Portainer webhook，也不持有 Portainer 管理员令牌。

完整设置与恢复操作见 [deploy/README.md](deploy/README.md)。发布工作流见 [.github/workflows/ci.yml](.github/workflows/ci.yml)。运行标签用于自动拉取，实际部署以两端提交号验收；不可变 SHA 标签保留用于审阅与恢复。

`42task` 使用 GitHub Free，组织级 Secrets 不能注入私有仓库。此仓库按用户授权公开源码，直接复用与租赁 API 相同的组织级 TCR Secrets；若以后改为私有，需先配置同名仓库级 Secrets 或调整组织套餐。所有生产密钥仍只在部署环境中配置。

## 本机启动

```sh
cp .env.example .env
# 在本机 .env 填入独立微信 AppSecret、首个管理员 ROOT_PHONE 和两个不同数据库密码。
docker compose up -d --build --wait
```

默认 `http://127.0.0.1:3000`，所有管理请求必须与 `PUBLIC_ORIGIN` 同源。API、MySQL、Redis 不发布宿主机端口。生产模板为 `deploy/compose.portainer.yml`；镜像先经 CI 验证再更新生产标签，不能直接把本机 `.env` 写入 Git 或镜像。

MySQL 使用独立命名卷。迁移幂等创建表和索引，不删除业务数据。安全配对申请存在 MySQL。默认 Redis 重启会清空旧版二维码票据和短期防重放记录，维护步骤见 [部署说明](deploy/README.md)。数据库备份与真实微信/眼镜验收需在部署环境完成。

## 验证

```sh
cd apps/api
pnpm install --frozen-lockfile --ignore-scripts
pnpm test
pnpm build
```

真实数据库测试使用专用本机容器，不连接生产：

```sh
docker compose -f compose.test.yml up -d --wait
cd apps/api
TEST_MYSQL_PORT=13316 TEST_REDIS_URL=redis://127.0.0.1:16386 pnpm test:integration
```

Admin：`node --check apps/admin/public/admin.js` 和 `node --test apps/admin/tests/*.test.mjs`。CI 的数据库凭据仅用于随流水线销毁的测试服务。测试注入微信替身；生产不提供模拟登录接口。

小程序：`node apps/miniprogram/scripts/check.js` 和 `node --test apps/miniprogram/tests/*.test.js`。这些测试覆盖模拟微信环境的分享参数、预览与交互；实际微信好友/朋友圈展示仍需微信开发者工具和真机验收。

集成测试文件串行运行，因为它们共用一个临时数据库，迁移包含全库历史邀请回填；跨文件并行会改变其他测试正在构造的历史样本。各文件中的并发登录、绑定、成绩和单次管理登录消费测试仍真实并行。
