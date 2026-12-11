# Portainer 独立 maya 栈

目标环境：`https://port.f.01xr.com` environment 2 / Docker Standalone / linux amd64。域名 `https://g.4mr.cn`。保持栈名 `maya`、外部网络 `proxy`、HTTPS entrypoint `websecure`、证书解析器 `letsencrypt`。不修改或删除既有租借服务、数据库、卷或 Traefik。

DNSPod 为 `g.4mr.cn` 配置独立 A 记录 `146.56.194.31`，TTL 600 秒；该记录覆盖旧的通配解析。若 ACME 的 HTTP 验证返回 404，先核对公共 DNS 是否已指向当前入口，并等待旧缓存刷新。修正解析后可仅重启 `maya-admin`，触发该应用路由重新加载及证书重试。

## 首次接入

1. 将代码推送 `publish`，等待 CI 验证并发布两镜像，核对工作流摘要中的源提交和两条不可变 SHA 镜像。生产别名只在两镜像都验证通过后更新。
2. 使用服务器已有的 Watchtower；当前配置为 `WATCHTOWER_LABEL_ENABLE=true`、`WATCHTOWER_POLL_INTERVAL=180`，并使用已有 Docker Registry 配置。确认它能拉取香港 TCR 镜像，日志扫描没有认证错误。不增加新的 Docker socket 管理服务。
3. Portainer 新建 Web Editor 栈 `maya`，粘贴完整 `deploy/compose.portainer.yml`。仅 API/Admin 的 Watchtower 标签为 true；MySQL/Redis 为 false。访问限制 administrators，使用已经配置的腾讯香港 Registry 拉取凭据。
4. 在 Stack 环境变量区配置 `WECHAT_APP_ID`、`WECHAT_APP_SECRET`、`ROOT_PHONE`、`ADMIN_LOGIN_ENV_VERSION`、`MYSQL_DATABASE`、`MYSQL_USER`、`MYSQL_PASSWORD`、`MYSQL_ROOT_PASSWORD`。AppID 固定为 `wx2675a606d3bd242c`，库名和用户建议 `maya`。两个数据库密码不同；API 不使用 root。密钥和管理员手机号只保存在受控配置中，不提交 Git，不交给 CI。
5. 部署后检查四服务健康。API→MySQL/Redis、Admin→API 的依赖均须就绪；特别确认远端原生 x86 Redis 健康。
6. 后续推送或合并至 `publish` 会发布两个已验证镜像、更新 `:publish` 别名，由已有 Watchtower 拉取并更新两个应用容器。CI 最多等待八分钟，核对线上两端完整提交号。两容器更新不是事务，短暂混版时继续等待，不提前报告成功。
7. 首次建栈应在生产镜像发布后完成。若首次 CI 因尚未完成建栈而超时，完成上述配置后重新运行发布验收。新流程不使用 `PORTAINER_MAYA_WEBHOOK`、Git Sources 或服务器 Git 克隆。

## 从旧 Git 栈迁移

保留栈名 `maya`、完整环境变量和 `maya_mysql_data`。将已审阅的静态 Compose 保存到现有栈，通过 Detach from Git 切换到 Web Editor；它会执行实际的 Compose 更新，须保留当前 Env，使用 `prune:false`。不要把空 Env 数组提交给 Portainer。

若旧 Git 克隆失败导致栈的 `compose.yml` 缺失，需先仅恢复这个栈的公开 Compose 文本，确认可读取后再脱离 Git。保持原始密钥值由 Portainer 持久配置提供，不手工读取或复制 `stack.env`，不删除栈、数据卷或共享服务。Git 管理解除后，服务器仅访问 TCR 拉取应用镜像。

## 管理员扫码登录

将首个管理员的手机号只填写在本机 `.env` 与 Portainer 的 `ROOT_PHONE`，支持 11 位中国大陆号码或 E.164 格式。该用户须在码鸭制造小程序登录并完成微信手机号授权。第一次扫码时，服务器只在当前 AppID 内找到唯一已验证账号才初始化角色；手机重号会拒绝，既有或撤销角色均不因更换环境变量转移。无配置时网页明确提示，普通玩家不能登录后台。

`ADMIN_LOGIN_ENV_VERSION` 默认 `release`，要求小程序 `pages/admin/login` 已正式发布；联调选择 `develop` 或 `trial`，扫码微信须有相应开发/体验权限。未发布页面的微信错误返回安全提示 `ADMIN_CODE_PAGE_NOT_READY`。不要将开发版本冒充正式发布，也不要通过关闭微信路径检查来声称 release 已可用。

扫码后在小程序核对域名和六位确认码并确认，原浏览器消费一次后获八小时 Cookie。生产关闭旧密码入口，原 `ADMIN_PASSWORD` 不再参与启动或鉴权；Portainer 中残留旧值不会启用密码登录。`006-admin-login.sql` 只增量创建管理权限、审计和挑战表，不清理现有玩家/成绩/绑定数据。挑战五分钟过期，超过 24 小时按 AppID 有界清理；角色与权限审计保留。每个管理请求重查角色，撤销即时阻断已签 Cookie。

## 眼镜设备扫码绑定

新版眼镜使用 `navigator.id` 标识当前智能体与设备。扫码后，眼镜和小程序显示同一组六位数字。账号持有人在小程序选择匹配的申请，确认后由发起该申请的眼镜领取设备凭证和独立签名密钥。已有有效绑定可以在眼镜账号页发起升级，由小程序核对一次，继续使用原会话补传成绩。

已有签名环境升级时沿用现有密钥、公开域名和强制验签设置。已启用强制验签的环境保持开启。先迁移，再切换所有 API 副本，避免未验签的旧进程接收写请求。迁移器按完整文件名执行，保留同编号的战役、设备、论坛和养成脚本。

1. 首次从未签名版本升级且需要兼容旧眼镜时，部署支持自动迁移 `019-device-security.sql` 的 API，过渡期可用 `DEVICE_SIGNING_REQUIRED=false`。所有副本使用同一个稳定的 `DEVICE_SIGNING_SECRET`（32 字节随机值的小写十六进制），在接收第一笔安全绑定前配置。留空时新版从 `WECHAT_APP_SECRET` 派生签名主密钥。首次绑定后切换签名主密钥，或轮换其派生所用的微信密钥，会使已登记的签名密钥失效。
2. 更新眼镜和小程序后，真机核对新绑定、错码提示、旧绑定就地升级、成绩补传、战役存档和解绑。设备开局、成绩提交、战役写入、设备端解绑和退出按绑定验签，Redis 对一次性随机数去重。
3. 确认新版已覆盖需要联网计分的玩家后，设 `DEVICE_SIGNING_REQUIRED=true`。过渡期由发布者控制，启用后旧版联网开局、提交成绩及写入战役进度会提示升级，玩家可使用新版在原绑定上完成一次核对。已确认安全绑定的设备从领到签名密钥起适用验签。

所有 API 副本需共享 Redis 并保持时钟同步。模板中的 Redis 无持久化，清空或重启会丢失限流和已用随机数。若发生丢失，先暂停设备写流量，等待完整验签窗口（至少 241 秒，另计副本时钟偏差）再恢复，防止仍在时效内的请求重放。安全配对申请和绑定记录保存在 MySQL。

邀请在首次成功绑定眼镜时计数，用户需已通过微信验证手机号。增量数据迁移 `005-invite-binding-qualification.sql` 会为已存在 Rokid 绑定或历史 device 会话的已验证受邀用户补记一次；不要求历史会话仍有效。迁移只更新尚未计数的记录，可重复运行，不清数据，也不改变已有资格时间戳。仅登录、查看分享或只授权手机号不会计数。

`007-social-sharing.sql` 增量创建好友点赞表，以玩家/点赞好友组合去重，重启迁移不会清除点赞或改变首次点赞时间。后台新增点赞榜、邀请榜（各有总榜/本周榜），保留既有邀请资格和管理员不参榜规则。[小程序源码](../apps/miniprogram/README.md) 已接入分享和两类新榜单，需在微信开发者工具联调并发布；服务端部署不会自动更新小程序。真机验收好友分享、朋友圈预览→进入小程序→登录点赞、重复点击不加数，以及被邀请人授权手机号并首次绑定后邀请榜加一。

## 无尽冲分与普通关一分、Boss 三分

`008-endless-score-counters.sql` 仅将 `game_run` 的 `attempted`、`cleared`、`max_combo`、`perfects` 四个计数字段扩为 `BIGINT UNSIGNED`，不清表或重置数据。API 与眼镜端需一同更新后联调：每个大关仍有 11 个微游戏和 1 个验收大关，每次成功通过微游戏加 1 分，通过验收大关（Boss）加 3 分，失败加 0 分，`score=cleared+2*bossCleared`，`cleared` 包含全部成功挑战，`bossCleared` 为其中通过的 Boss 数。连击与完美数仅作统计，不参与倍数或额外加分。同一局使用同一 `runId`，后续所有大关和周目持续累计，不封关数；本局结束或正常退出时统一结算，后台暂停不结算。上传失败仍以原 `runId` 和相同内容重试。

`009-simple-scoring.sql` 增加 `legacy_score`、`boss_cleared` 与 `scoring_version`，将本游戏旧版本已结算及作废记录的加权分数留存于 `legacy_score`，再以记录中的通过数 `cleared` 作为新分数，标记计分版本 2。旧记录没有可靠的 Boss 通过信息，因此 `boss_cleared` 设为 0，不推测或补记 Boss 额外分；原加权分仍保留可追溯。尚未结算的记录只更新版本标记，原始关卡统计、状态和结算时间保留。迁移在同一事务中重建本游戏的 `game_best`，只采用有效已结算成绩，作废记录不参榜；完成后写入 `game_schema_migration`。重复启动不会重新转换、覆盖原加权分数或改动新数据，新开局默认使用计分版本 2。部署验收应核对历史分数已按通过数转换、个人最佳与公开榜单一致，并确认旧加权值仍保留可追溯。

验收普通微游戏成功加 1、Boss 成功加 3、失败不加分，连击与完美不额外加分；每个大关 11 个微游戏和 1 个 Boss 全过得 14 分，连续两个大关全过得 28 分；同时验收生命耗尽或验收失败时的结算、正常退出后的提交与失败重试，以及总榜/周榜按每人最高有效单局分数排序。周榜按服务端结算时间归属北京时间的一周，不跨局累加；战役及离线开局的成绩不导入联网榜。

## 隔离与验收

MySQL/Redis 仅加入栈内 internal 数据库网络。Admin 挂 `proxy`，API 经新建 app 网络出站访问微信；无宿主端口。两级受控反代为 Traefik→NGINX→API，`TRUST_PROXY=2`。API/Admin 非 root、根文件系统只读，仅这两个应用容器启用现有 Watchtower；数据库和 Redis 禁用自动更新。

MySQL 使用独立 `maya_mysql_data` 持久卷；不要删除或改名。Redis 仅临时内存，无 AOF。内存限制依次为 MySQL 640 MiB、API 256 MiB、Admin 64 MiB、Redis 128 MiB。

MySQL 和 Redis 同样固定官方镜像 digest，应用发布不会顺带升级基础服务。更新这些 digest 要单独审阅并验证兼容性。

访问 `/health` 必须返回 HTTP 200、`ok:true`，并检查 `gitCommit`；访问 `/version.json` 核对 Admin 同一提交。保持 TLS 证书链验证。Admin 登录、总榜/周榜、鉴权与微信/眼镜真机流程另做功能验收；健康成功不等于已完成真实微信登录。

保留 `017-campaign-progress.sql` 和旧版战役云存档。启动迁移执行 `021-minigame-records.sql`、`022-campaign-records.sql` 和 `023-campaign-forty.sql`。眼镜段落进度留在本机，微信账号同步前 40 关的历史最高关位以及两款小游戏的收藏和最高纪录。验收下落 0 层、飞行 0 秒、高分覆盖、解绑撤销旧设备、同一账号换设备恢复、其他账号隔离和断网补传。

同时验收同账号更换眼镜后续玩、不同账号之间的存档隔离、解绑后旧设备访问失效、断网队列重试，以及两个设备的版本冲突保护。首次无法读取云存档且没有本账号缓存时，眼镜留在首页提示重试。匿名本地存档继续保留在眼镜端。

## 发布失败与恢复

镜像构建或校验失败不会推进生产别名。TCR 别名更新或版本验收失败时 CI 标记失败，保留日志中的安全错误信息；健康超时不表示已经回滚。先检查现有 Watchtower 的目标标签、Registry 认证和最近拉取记录，再核对两个 HTTPS 版本端点。

自动部署不自动回退数据库迁移。恢复前记录现行镜像与源提交并备份 MySQL；先判断旧代码与当前数据库兼容，再在 `publish` 提交修复。需要临时回退时，可将两应用一起固定为同一已核验提交的 `:sha-完整SHA` 镜像并暂停其更新标签；修复后恢复两者 `:publish` 与更新标签。CI 摘要及不可变 SHA 标签保留版本依据。生产别名统一由本仓库发布流水线管理。

## 微信头像直传 COS

头像桶为南京 `maya-avatars-1251022382`，默认 ACL 私有读写、SSE-COS。仅 `avatars/*` 允许匿名 GetObject；`avatar-uploads/*` 为私有原图，生命周期在最后修改一天后删除，不开启低频或归档转换。服务器角色 `maya-avatar-writer` 绑定 `ins-g93bzg2s`，只允许私有目录 PostObject/GetObject/DeleteObject 以及公开目录 PutObject/GetObject/DeleteObject，不授予 List、ACL 或桶管理权限。

Compose 给 API 配置三个非秘密字段 `AVATAR_COS_BUCKET`、`AVATAR_COS_REGION`、`AVATAR_COS_ROLE_NAME`。服务通过 CVM 本机元数据读取轮换临时凭据，不配置永久 Key，不给 GitHub Actions 传云密钥。同机进程可能使用该角色凭据，此范围已由用户确认。数据库和缓存继续保留现有卷与容器。

小程序只在用户明确保存时调用 prepare→COS POST→complete。票据五分钟、限定当前用户一个随机对象及精确文件大小；微信 Bearer 只发本服务，不发送 COS。服务端校验并解码图片、旋转裁切为256×256 WebP、去除元数据，再发布唯一对象 URL 并原子保存昵称及头像元数据。MySQL 不保存图片二进制；010 迁移仅增加可空用户资料字段及有租约的上传意图表，不删除原数据。成功后尽力删除私有原图及旧头像，失败原图由生命周期兜底。旧公开头像可能在缓存中保留最多五分钟。

小程序 request/uploadFile 保留 `https://g.4mr.cn`，uploadFile/downloadFile 需加入 `https://maya-avatars-1251022382.cos.ap-nanjing.myqcloud.com`。用户已配置并经官方开发工具原生传输检查。送审前仍须在微信隐私声明填写用户昵称、头像及榜单/分享用途；开发上传不等于已声明或已正式发布。真实资料验收由用户原生选择并保存，不用测试图片覆盖实际账号。
