# 开发进度

| 状态 | 范围 | 怎么验证 |
| --- | --- | --- |
| 可试用 | Windows 桌面宿主、快捷启动、记事本、每日任务、通知 | 按 [README](../README.md) 从源码启动并启用 Hello |
| 可试用 | 本地插件安装、Python 和回环 HTTP 采样、HTML 详情页 | 运行 [磁盘余量示例](first-plugin.md)，对照 [DDNS 清单](../packages/dorm-ddns/manifest.json) |
| 部分接入 | 音频、网络、充电站、额度等专用界面和服务 | 逐项查看[依赖与限制](plugins.md)，清单检查不代表外部应用联调通过 |
| 开发预览 | [手机看板与移动端接入规范 #1](https://github.com/flyOia/flyOS/issues/1) | 运行 `npm run test:mobile`，再按[外网手机验收步骤](mobile.md)验证配对、访问和撤权。业务插件分别接入 |
| 后续计划 | 从 GitHub 获取插件的市场 | 目前只支持本地安装，下载、更新与来源校验方案待定 |

要接手某一部分，请先查看 [开放任务](https://github.com/flyOia/flyOS/issues)，说明准备做的范围、依赖和验收方式。一个提案可以分多个 PR 完成。只有全部验收项完成后再关闭提案。
