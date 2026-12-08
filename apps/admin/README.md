# 码鸭制造管理后台

独立原生 HTML/CSS/JavaScript 前端，由非 root NGINX 提供静态服务。管理后台从 `/` 打开；浏览器通过同源 `/api/v1` 请求 API。NGINX 将 `/api/`、`/health` 与 `/bind` 转发到 Compose 服务 `api:8080`；生产外层可使用 Traefik 统一 HTTPS 域名。

API 通过环境变量 `ADMIN_PASSWORD` 设置首版管理密码（至少 16 个字符），密码验证、Origin 校验和 HttpOnly Cookie 会话由后端负责。前端不会把密码或会话凭证写入浏览器存储。所有管理操作都需要后端鉴权。

支持总览、最近 100 位玩家、最近 100 条成绩、前 100 名总榜／本周榜、带理由作废成绩，以及撤销指定玩家的所有眼镜会话。本周按北京时间周一 00:00 至下周一计算，每位玩家取本周最高分；切换榜单后会忽略旧请求的异步响应。玩家列表只渲染 API 返回的 `phoneMasked` 字段；作废和撤销均需再次确认。

```sh
node --check public/admin.js
docker build -t maya-admin:local .
```

完整功能依赖同源 API；仅静态文件可访问不代表登录、数据库或 Redis 已就绪。`/health` 检查后端 DB/Redis。NGINX 对含绑定票据的 `/bind` 禁止访问日志；生产外层代理也应排除此路径的查询字符串日志。
