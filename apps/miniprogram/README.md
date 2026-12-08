# 码鸭制造微信小程序

独立新 AppID 的原生微信小程序，直接用微信开发者工具导入本目录。页面提供微信登录、微信手机号授权、生成眼镜绑定二维码、昵称和排行榜。眼镜采用 `navigator.id` 设备绑定，无需 Rokid 账号信息或三方服务授权；小程序通过服务端 `deviceBound`/`bound` 显示眼镜绑定状态，解绑设备调用 `DELETE /bindings/device`，同时兼容旧 Rokid 绑定。首屏采用暖白墨绿布局，身份、手机号授权和二维码收在主按钮展开的面板中；榜单默认展示前三名，可展开完整榜单。没有手机号手输入口，也不调用租赁或支付接口。

头像与昵称可在“我的资料”中自愿设置，用于公开排行榜和分享卡片，不是游戏或绑定的前置条件。头像使用原生 `chooseAvatar`，选择后只保留当前页临时预览，必须点击“保存资料”才上传；取消、隐藏或换账号会清理草稿。保存依次调用 `POST /me/avatar/uploads` 取得五分钟单文件凭证，将原图通过 `wx.uploadFile` 直传固定南京 COS 桶的私有 `avatar-uploads/` 精确对象，再调用 `POST /me/avatar/uploads/:uploadId/complete` 由服务端校验、压缩并与昵称原子保存。小程序 Bearer 只发给 API，不发给 COS；临时 COS 凭证仅在函数内存中，不进入页面、存储、日志或分享。失败不会自动重传，私有原图由服务端生命周期回收。

昵称使用原生 `type="nickname"` 输入框和表单最终值，支持 `bindnicknamereview` 的微信版本须审核通过且候选值匹配后才能保存，旧版本保留表单及 1–24 Unicode 字符校验。未选择头像时仍仅 `PATCH /me` 保存昵称；上传或昵称写请求恢复登录后需再次明确保存。客户端检查文件大小、类型及尺寸，服务端执行最终静态图片检查和安全重编码。

排行榜可切换成绩榜、点赞榜、邀请榜，各有总榜与本周榜，个人分数或人数、排名随选择同步更新。成绩总榜取每人历史最高分；本周榜取北京时间周一 00:00 至下周一 00:00 内每人最高分。点赞榜按独立好友数，邀请榜按有效邀请人数排序，同数并列。周榜分别按首次点赞时间、首次绑定资格生效时间计算。请求携带 `metric=score|likes|invites` 和 `period=all|week`，类型与周期切换中的过期响应不会覆盖当前榜单。管理员和 root 不参与三类榜单。

## 好友邀请与分享

游客可直接分享通用排行榜。登录后 `GET /invites` 返回公开 `inviteCode`（32 位十六进制）与 `invitedCount`。玩家分享卡片位于 `pages/share/index`，使用 `GET /shares/me` 获取自己的公开卡片、`GET /shares/:code` 预览收到的卡片。好友主动登录后可调用 `POST /shares/:code/likes` 点赞，不要求授权手机号或绑定眼镜；同一好友对同一玩家只计一次，不能给自己点赞。点赞数以服务端返回的 `likeCount` / `likedByMe` 为准。

好友经分享首次加入、授权手机号并首次成功绑定眼镜后，由服务端计为成功邀请，不再等待首局；仅查看、转发、点赞或点击分享完成回调不增加有效邀请人数。页面返回前台及下拉刷新时读取人数，无额外轮询。朋友圈按钮提示从右上角菜单进入，好友分享使用微信原生 `open-type="share"`。

`onShareAppMessage` 和 `onShareTimeline` 都显式使用静态本地 `assets/maya-programmer.png`，不使用当前页面截图。分享参数只包含可选公开 `ref`、`metric=likes|invites` 和 `period=all|week`，不包含登录凭证、手机号或眼镜绑定 ticket。好友卡片落到分享页，转发收到的卡片保留原分享者归属；“我的分享卡片”单独生成自己的卡片。

新访客打开邀请链接后，仅保留第一个合法 `ref`，首次真实微信登录时提交 `inviteCode`，登录失败可重试、成功后清除待提交值。已有登录态的访客不会退出、重新归因或重登；后端决定新用户归属和首次绑定资格。分享复用无品牌字样的真实透明码鸭插图，不截取设计稿或页面。

朋友圈单页预览（scene 1154）只请求公开卡片及榜单，不读取登录缓存、不注册、不点赞、不跳转。提示访客使用微信底部“前往小程序”后再登录点赞或加入，完整小程序中继续保留公开 `ref`。参见 [微信分享带参接入说明](https://docs.cloudbase.net/recipes/add-share-with-params-miniprogram)。App 生命周期不会在浏览分享时自动注册，用户点击点赞/加入/生成自己卡片时才首次登录并提交待归因的邀请码。

`apps/miniprogram` 现已纳入当前 Git 仓库及 CI。开发工具个人配置 `project.private.config.json`、服务端 `.env` 和构建产物继续忽略。小程序代码提交到 Git 不等于微信审核发布；真实好友/朋友圈分享、单页到完整小程序及新好友首次绑定需要在已配置 HTTPS 后端的微信真机环境验收。

## 管理后台扫码确认

电脑登录二维码指向 `pages/admin/login`，`scene` 为 32 位十六进制 challenge ID。该页隐藏分享入口，challenge 仅保留在页面实例内存，不进入邀请参数或本地存储。

页面复用真实微信登录与原生手机号授权，并通过 `GET /me` 重新核实身份。手机号验证完成后，用户点击“核验本次登录”，小程序以自身 Bearer 凭证调用 `POST /admin/auth/challenges/:id/scan`。只有服务端返回 `scanned`，且请求来源严格等于配置的 HTTPS origin、六位确认码有效、请求未过期，才显示确认或取消按钮。普通玩家登录不代表有管理员资格，403 会明确显示权限拒绝。

用户核对电脑网站与六位数字后，明确点击确认或取消，再调用 `POST /admin/auth/challenges/:id/confirm`。小程序不调用浏览器专属的 GET/qrcode/consume 接口，也不接收或传递浏览器 Cookie。401 恢复登录后不会重放 POST，需用户重新核验；隐藏或卸载页面会停止计时、使旧响应失效。新后台接口部署和手机实际管理登录仍需另行联调，本地测试或开发工具编译不代表该真实链路已通过。

## 配置

1. 已配置独立 AppID `wx2675a606d3bd242c`。用有此 AppID 开发权限的微信账号导入工程，项目不会回退到模拟登录。
2. `utils/config.js` 的 `API_BASE` 当前为 `https://g.4mr.cn/api/v1`，需将该域名加入微信后台的 request 合法域名。原图直传使用固定 `AVATAR_COS_ORIGIN`，需按平台要求配置该 COS 域名的 uploadFile/downloadFile 合法域名。本机开发工具可改用本地 API，提交版本保持 HTTPS 和 `urlCheck: true`。
3. 后端为此新 AppID 配置 AppSecret，并开通该主体可用的微信手机号能力。AppSecret 永远只在后端配置。前端使用 `getPhoneNumber` 返回的一次性 code，不提交手工手机号。
4. 后端 `POST /bindings` 需返回 `{ qrText, expiresAt, qrPngBase64 }`，`expiresAt` 为可解析的 ISO 日期字符串，`qrPngBase64` 为纯 PNG base64（不含 data URL 前缀）。图片内容是带一次性 ticket 的普通二维码，供 AIUI 眼镜扫描。

## 请求与身份

`utils/session.js` 负责 `wx.login`、会话缓存和 AppID 隔离。`request.js` 统一附加 Bearer 凭证：401 时重新微信登录，GET 重试一次；POST/PATCH 不自动重放，提示用户重新确认。网络错误不重放请求。后端返回的内部用户 ID 是排行榜身份，眼镜凭证由眼镜在扫码成功后独立获得。

生成二维码前必须完成微信登录及手机号授权。二维码图片写入 `wx.env.USER_DATA_PATH`，到期、替换、退出登录、页面隐藏或卸载时删除。ticket/qrText 不写入页面数据、会话缓存或日志。绑定面板展示二维码时，每两秒通过 `GET /me` 确认状态。成功后清除二维码并显示「解除眼镜绑定」。确认解绑后可重新生成绑定码。

成绩榜的「我的战绩」查询当前微信账号自己的有效联网短局，支持全部和本周。Root 和管理员可以查看自己的战绩。

`apps/miniprogram` 仅依赖 API 契约，不接触 MySQL/Redis，也不包含管理员凭证。

## 验证

```sh
npm run check
npm test
```

静态检查与测试不需要依赖安装。环境只有 Node 时也可直接运行 `node scripts/check.js` 与 `node --test tests/*.test.js`。真实微信登录、手机号能力和扫码必须使用新 AppID、已配置的 HTTPS 后端和真机联调。

角色插图来自内置 ImageGen，真实透明 PNG。主按钮箭头使用 Tabler Icons 的 arrow-right（MIT），许可位于 assets/arrow-right.LICENSE.txt。
