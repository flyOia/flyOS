---
name: flyos-plugin
description: 为 Windows flyOS 副屏看板创建、修改、验证本地插件，接入卡片、侧栏详情页、通知和宿主能力。仅在任务明确涉及 flyOS 时使用。
---

# flyOS 插件开发

先在用户指定的仓库定位 README.md、src/main/plugins.cjs、scripts/local-plugin.cjs 和 packages/。确认开发副本与实际运行目录，避免改动用户正在使用的安装。用户只要设计、代码或文档时，不自动安装或运行服务。

## 选择入口

- 快捷打开文件或应用优先用宿主快速启动。展示数据优先用标准卡片。先看[插件协议](references/plugin-api.md)。
- 需要侧栏页面时先用 detail 指向 HTML 组件，参阅[侧栏接入](references/sidebar.md)。涉及排版时读[设计规范](references/design.md)。
- 需要后台服务、原生接口或新 IPC 时读[宿主与插件分工](references/architecture.md)。不要让外部插件直接加载进 Electron 主进程。

## 开发与交付

1. 在 packages/ 下维护源码。新建时复制[模板](assets/plugin-template/manifest.json)到 packages/sample-status/manifest.json，替换示例名称、目录和 ID。升级时保留稳定 ID、用户配置与授权边界。
2. 用静态样本核对单位、时间和布局，再接入只读采样。区分真实零值、无数据、过期和失败。定时采样不提交业务请求、不发通知。
3. 运行 [校验与本地安装](references/deployment.md) 中适合本次任务的检查。说明哪些只检查了结构、哪些实际启动过、哪些仍需外部程序或授权。
4. 发布前检查 Git 暂存区。凭据、学校地址、具体位置、设备标识、会话、日志、运行数据和第三方程序留在本机。用虚构值编写示例。仅提交用户指定公开的插件。
