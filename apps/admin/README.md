# 码鸭制造管理后台

独立原生 HTML/CSS/JavaScript 前端，由非 root NGINX 提供静态服务。管理后台从 `/` 打开；浏览器通过同源 `/api/v1` 请求 API。NGINX 将 `/api/`、`/health` 与 `/bind` 转发到 Compose 服务 `api:8080`；生产外层可使用 Traefik 统一 HTTPS 域名。

网页生成五分钟有效的小程序码，管理员用码鸭制造小程序扫描、核对 `g.4mr.cn` 和六位确认码并明确确认。只有生成二维码的原浏览器可以消费一次确认结果，取得八小时 HttpOnly / Secure / SameSite=Strict Cookie。二维码和 JavaScript 不含 mini Bearer 或管理凭证，前端不写浏览器存储。

服务器 `ROOT_PHONE` 只从当前 AppID 已通过微信验证手机号的唯一账号初始化一次管理员，存在重号会拒绝初始化。已绑定或撤销的角色保留记录，更换环境变量不会转移或恢复权限。每次管理请求重新检查角色。生产关闭旧密码入口，原密码 Cookie 不能继续使用。小程序确认页尚未正式发布时，须显式选择 `ADMIN_LOGIN_ENV_VERSION=develop` 或 `trial`，并保证扫码微信有对应版本权限。

支持总览、最近 100 位玩家、最近 100 条成绩、前 100 名总榜／本周榜、带理由作废成绩，以及撤销指定玩家的所有眼镜会话。本周按北京时间周一 00:00 至下周一计算，每位玩家取本周最高分；切换榜单后会忽略旧请求的异步响应。玩家列表只渲染 API 返回的 `phoneMasked` 字段；作废和撤销均需再次确认。

```sh
node --check public/admin.js
docker build -t maya-admin:local .
```

完整功能依赖同源 API；仅静态文件可访问不代表登录、数据库或 Redis 已就绪。`/health` 检查后端 DB/Redis。NGINX 对含绑定票据的 `/bind` 禁止访问日志；生产外层代理也应排除此路径的查询字符串日志。
