# Portainer 独立 maya 栈

目标环境：`https://port.f.01xr.com` environment 2 / Docker Standalone / linux amd64。域名 `https://g.4mr.cn`。保持栈名 `maya`、外部网络 `proxy`、HTTPS entrypoint `websecure`、证书解析器 `letsencrypt`。不修改或删除既有租借服务、数据库、卷或 Traefik。

DNSPod 为 `g.4mr.cn` 配置独立 A 记录 `146.56.194.31`，TTL 600 秒；该记录覆盖旧的通配解析。若 ACME 的 HTTP 验证返回 404，先核对公共 DNS 是否已指向当前入口，并等待旧缓存刷新。修正解析后可仅重启 `maya-admin`，触发该应用路由重新加载及证书重试。

## 首次接入

1. 将代码推送 `publish`，等待 CI 验证并发布两镜像、生成 `deploy` 分支。核对工作流摘要与 `deploy/release.json`。
2. Portainer Sources 添加公开 Git 源 `https://github.com/42task/maya-server`，关闭 Authentication，匿名读取。保持 TLS 校验，访问限制 administrators，不配置个人令牌。
3. 新建 Repository 栈 `maya`，选择上述源，reference `refs/heads/deploy`，Compose path `compose.yml`，开启 Git stack 的 webhook。使用已经配置的腾讯香港 Registry 拉取凭据。
4. 在 Stack 环境变量区配置 `WECHAT_APP_ID`、`WECHAT_APP_SECRET`、`ROOT_PHONE`、`ADMIN_LOGIN_ENV_VERSION`、`MYSQL_DATABASE`、`MYSQL_USER`、`MYSQL_PASSWORD`、`MYSQL_ROOT_PASSWORD`。AppID 固定为 `wx2675a606d3bd242c`，库名和用户建议 `maya`。两个数据库密码不同；API 不使用 root。密钥和管理员手机号只保存在受控配置中，不提交 Git，不交给 CI。
5. 部署后检查四服务健康。API→MySQL/Redis、Admin→API 的依赖均须就绪；特别确认远端原生 x86 Redis 健康。
6. 将栈专属 webhook 保存为本仓库 Actions Secret `PORTAINER_MAYA_WEBHOOK`。该 URL 允许更新此栈，是凭据，不贴聊天或日志。不要提供 Portainer 全环境管理员 API key。
7. 后续推送或合并至 `publish` 会自动发布、更新和验收。首次接入完成后重新运行 `publish` 工作流，确认 CI 实际触发 webhook 并核对线上两端提交号。

## 管理员扫码登录

将首个管理员的手机号只填写在本机 `.env` 与 Portainer 的 `ROOT_PHONE`，支持 11 位中国大陆号码或 E.164 格式。该用户须在码鸭制造小程序登录并完成微信手机号授权。第一次扫码时，服务器只在当前 AppID 内找到唯一已验证账号才初始化角色；手机重号会拒绝，既有或撤销角色均不因更换环境变量转移。无配置时网页明确提示，普通玩家不能登录后台。

`ADMIN_LOGIN_ENV_VERSION` 默认 `release`，要求小程序 `pages/admin/login` 已正式发布；联调选择 `develop` 或 `trial`，扫码微信须有相应开发/体验权限。未发布页面的微信错误返回安全提示 `ADMIN_CODE_PAGE_NOT_READY`。不要将开发版本冒充正式发布，也不要通过关闭微信路径检查来声称 release 已可用。

扫码后在小程序核对域名和六位确认码并确认，原浏览器消费一次后获八小时 Cookie。生产关闭旧密码入口，原 `ADMIN_PASSWORD` 不再参与启动或鉴权；Portainer 中残留旧值不会启用密码登录。`006-admin-login.sql` 只增量创建管理权限、审计和挑战表，不清理现有玩家/成绩/绑定数据。挑战五分钟过期，超过 24 小时按 AppID 有界清理；角色与权限审计保留。每个管理请求重查角色，撤销即时阻断已签 Cookie。

## Rokid 账号绑定

在 Portainer 的 `maya` 栈环境变量中配置 `ROKID_DEVELOPER_SK`，值来自创建此智能体的中国版 Rokid 开发者账号中心。AIUI Studio 需为该智能体声明「Rokid 账号信息」权限并保存新版本，用户需在 Rokid AI App 完成三方服务授权。服务端向 Rokid 校验一次性账号码，缺少 `ROKID_DEVELOPER_SK` 时账号绑定和恢复不可用。 [Rokid 账号授权文档](https://open.rokid.com/aiui/guide/account/authorization?lang=zh-CN&version=latest)

邀请在首次成功绑定眼镜时计数，用户需已通过微信验证手机号。增量数据迁移 `005-invite-binding-qualification.sql` 会为已存在 Rokid 绑定或历史 device 会话的已验证受邀用户补记一次；不要求历史会话仍有效。迁移只更新尚未计数的记录，可重复运行，不清数据，也不改变已有资格时间戳。仅登录、查看分享或只授权手机号不会计数。

`007-social-sharing.sql` 增量创建好友点赞表，以玩家/点赞好友组合去重，重启迁移不会清除点赞或改变首次点赞时间。后台新增点赞榜、邀请榜（各有总榜/本周榜），保留既有邀请资格和管理员不参榜规则。[小程序源码](../apps/miniprogram/README.md) 已接入分享和两类新榜单，需在微信开发者工具联调并发布；服务端部署不会自动更新小程序。真机验收好友分享、朋友圈预览→进入小程序→登录点赞、重复点击不加数，以及被邀请人授权手机号并首次绑定后邀请榜加一。

## 隔离与验收

MySQL/Redis 仅加入栈内 internal 数据库网络。Admin 挂 `proxy`，API 经新建 app 网络出站访问微信；无宿主端口。两级受控反代为 Traefik→NGINX→API，`TRUST_PROXY=2`。API/Admin 非 root、根文件系统只读。新服务关闭 Watchtower，由同一 Git 发布清单管理两镜像。

MySQL 使用独立 `maya_mysql_data` 持久卷；不要删除或改名。Redis 仅临时内存，无 AOF。内存限制依次为 MySQL 640 MiB、API 256 MiB、Admin 64 MiB、Redis 128 MiB。

MySQL 和 Redis 同样固定官方镜像 digest，应用发布不会顺带升级基础服务。更新这些 digest 要单独审阅并验证兼容性。

访问 `/health` 必须返回 HTTP 200、`ok:true`，并检查 `gitCommit`；访问 `/version.json` 核对 Admin 同一提交。保持 TLS 证书链验证。Admin 登录、总榜/周榜、鉴权与微信/眼镜真机流程另做功能验收；健康成功不等于已完成真实微信登录。

## 发布失败与恢复

镜像构建或校验失败不会晋级清单。Webhook 或版本验收失败时 CI 标记失败，保留日志中的安全错误信息；不要通过关闭 TLS、删除卷、清空数据库或跳过版本比较来消除失败。

Compose 替换服务不是事务切换，可能短暂出现混合版本。自动部署不自动回退数据库迁移。恢复前记录现行清单并备份 MySQL；先判断旧代码与当前数据库兼容，再在 `publish` 提交修复并重新发布。历史 `deploy` 提交与 `release.json` 留存两镜像 digest 和源提交，供管理员审阅恢复。避免同时通过 Watchtower、手工标签更新或其他流水线管理同一栈。
