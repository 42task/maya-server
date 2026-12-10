# 码鸭制造平台跨电脑接手

平台从 `main` 接手，包含 API、小程序、Admin、战役云存档迁移、公开协议和部署配置。配套眼镜仓库也从 `main` 接手。

在共同父目录中将眼镜工程克隆为 `xin-hao-ji-xiu`、本工程克隆为 `leqi-platform`，再从本地私密配置迁移包恢复平台 `.env`。新电脑自行重新登录开发工具。两仓的克隆、同步和验证命令见接手索引。[眼镜端接手索引](https://github.com/gdgeek/maya-aiui/blob/main/CODEX_HANDOFF.md)

## 阅读入口

- [README.md](README.md)：环境、产品及验证命令。
- [CONTRACT.md](CONTRACT.md)：HTTP、身份、计分和排行榜契约。
- [apps/miniprogram/README.md](apps/miniprogram/README.md)：小程序行为与微信开发工具配置。
- [apps/admin/README.md](apps/admin/README.md)：管理网页与扫码确认。
- [deploy/README.md](deploy/README.md)：生产发布与恢复。
- [docs/design/README.md](docs/design/README.md)：选定界面参考与创作提示词。
- [docs/brand/README.md](docs/brand/README.md)：平台头像成稿与当前应用状态。

小程序包含工位养成、成绩周榜、F 码和讨论区。上传前按小程序说明在本地配置企业微信入群链接。后台「数据统计」按有效联网结算查看回玩，并汇总成就、公开讨论和好友点赞。页面浏览、按钮点击和离线游玩不计入报告。旧版上报接口仅应答并丢弃请求，不能用于新功能。微信审核状态以公众平台为准。

本地测试无需生产凭据。私密迁移包、原始日志、预览二维码和业务会话不上传本仓库。小程序资料为自动更新，不能按历史“保存按钮”说明回退当前交互。
