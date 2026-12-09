# 码鸭制造平台跨电脑接手

当前完整源码分支为 `codex/maya-full-source-20261209`，包含 API、小程序、Admin、战役云存档迁移、生产公开协议和部署配置。`codex/handoff-20261208` 保留 12 月 8 日的交接快照。

完整跨仓库索引在 [眼镜工程 CODEX_HANDOFF.md](https://github.com/gdgeek/maya-aiui/blob/codex/maya-full-source-20261209/CODEX_HANDOFF.md)。请按索引在共同父目录下克隆眼镜工程为 `xin-hao-ji-xiu`、本工程为 `leqi-platform`，并从本地私密配置迁移包恢复 `.env`。新电脑自行重新登录开发工具。

## 阅读入口

- [README.md](README.md)：环境、产品及验证命令。
- [CONTRACT.md](CONTRACT.md)：HTTP、身份、计分和排行榜契约。
- [apps/miniprogram/README.md](apps/miniprogram/README.md)：小程序行为与微信开发工具配置。
- [apps/admin/README.md](apps/admin/README.md)：管理网页与扫码确认。
- [deploy/README.md](deploy/README.md)：生产发布与恢复。
- [docs/design/README.md](docs/design/README.md)：选定界面参考与创作提示词。
- [docs/brand/README.md](docs/brand/README.md)：平台头像成稿与当前应用状态。

合并后小程序 171 项、Admin/发布脚本 51 项及静态检查通过；API 与已通过 126 项单元和 46 项真实数据库集成的源码一致，TypeScript 构建通过。真实微信与眼镜新版全流程以及正式审核发布仍需分别确认。

本地测试无需生产凭据。私密迁移包、原始日志、预览二维码和业务会话不上传本仓库。小程序资料为自动更新，不能按历史“保存按钮”说明回退当前交互。
