# flyOS

**把你用 AI 写的零散小工具，拼成自己的 Windows 桌面工作台。**

用 Vibe Coding 写了十个小工具，查额度要开终端，压缩图片要翻文件夹，下载进度还在另一个浏览器标签页里。用 flyOS 可以把这些入口、数字和任务提醒放在同一页，常驻副屏。

**当前为开发预览版**，从源码运行。宿主提供卡片、快捷启动、任务和通知。10 个插件按需安装，部分原生集成仍需单独开发或配置。

[快速运行](#运行看板) · [桌面插件管理](docs/desktop.md) · [开发沙盒](docs/developer.md) · [第一个插件](docs/first-plugin.md) · [插件目录](docs/plugins.md) · [Codex Skill](docs/codex.md) · [架构图](docs/architecture.md) · [开发进度](docs/roadmap.md) · [参与协作](CONTRIBUTING.md) · [Agent 指南](agent.md)

## 运行看板

准备 Windows、Git、Node.js 24（含 npm）和 Python 3。确认终端能运行 `python`。在独立目录里打开 PowerShell，执行以下命令。

```powershell
git clone https://github.com/flyOia/flyOS.git
cd flyOS
npm ci
npm start
```

首次安装会下载 Electron 等依赖，磁盘占用会明显大于源码。后续启动只需在仓库根目录运行 `npm start`。依赖版本由 [package-lock.json](package-lock.json) 固定。

**第一次体验**可以先打开侧栏的「插件管理」，启用 Hello 示例，在首页添加计数、图表或 HTML 卡片。示例使用本地静态数据，无需登录外部服务。正式使用前请检查插件来源，Python 采样器和启动脚本能在本机执行代码。

## 已经写好的工具怎么接进来

假设你写了一个批量压图工具。最开始只想一键打开它，往快捷启动里加个入口就够了。后来想知道还有几张没处理，就让脚本读一下任务队列，把剩余数量显示在首页。等你需要看失败记录了，再加一个详情页。**原来的压图程序可以继续独立运行。**

| 你手上已经有的东西 | 接入方式 | 在工作台上看到的效果 |
| --- | --- | --- |
| 一个 EXE、脚本或常用网址 | 用快捷启动，或在插件清单里声明 `launch` | 点一下打开原工具 |
| 一段能查数据的 Python 代码 | 用 `python` 数据源，向标准输出写一份 JSON | 数值、进度条、趋势图或列表，按设定间隔刷新 |
| 一个已经在本机运行的服务 | 用 `http` 数据源读取回环地址上的 JSON 接口 | 保留原服务，首页只显示你关心的几个数 |
| 一张自己设计的 HTML 页面 | 将样式和脚本内联，用 `html` 组件接收宿主数据，按需用 `detail` 指定详情页 | 首页看摘要，点侧栏展开看细节 |
| 一个跑很久的后台任务 | 让原程序在结束时调用 [scripts/notify.py](scripts/notify.py) | 收到完成提醒，不用一直盯着终端 |

### 框架替你做了什么

你决定**数据从哪来、工具做什么**。flyOS 负责读取插件清单、管理启用和授权、定时取数、渲染通用卡片、保存布局和组织导航。用标准卡片时，只要准备一份 `manifest.json` 和数据源，无需为每个脚本再写一套 Electron 窗口或 React 界面。

普通卡片只读数据。已有网页可以直接作为网址打开，要嵌进看板则需适配 HTML 沙箱。需要控制硬件、启动常驻服务或调用原生接口时，还要在宿主侧接入相应能力。仓库里的 [10 个插件](packages) 可以按需选用，也可以当作开发参考。

## 看板能做什么

| 想做的事 | 从哪里开始 |
| --- | --- |
| 把副屏变成工作台 | 用 F11 切换全屏。在设置中配置侧边栏，长按拖动调整顺序，隐藏暂时不用的入口 |
| 快速打开程序和文件 | 通过侧栏搜索应用，或在「插件管理 → 快速启动」整理常用入口 |
| 查看日期、安排任务 | 侧栏可查看月历。在「每日任务」中选本机文件和启动时间，查看上次运行状态或暂停任务。调度依赖宿主运行 |
| 随手记文字、查看小日志 | 搜索「记事本」，新建、查找、替换或保存文本。支持打开 1 MiB 以内的 TXT、MD、LOG、CSV 文件 |
| 在桌面查看服务状态 | 在「插件管理」启用插件，再配置首页小组件。部分插件还有侧栏详情页 |
| 在手机上查看已授权的卡片 | 按[手机看板指南](docs/mobile.md)安装 flyOS Mobile，配置 HTTPS 入口，用手机扫码配对。可查看 AI 额度、充电站、DDNS、FlClash、明日方舟和学习通作业 |
| 手机提交任务 | 通过[双端队列](docs/maa.md)指定关卡或执行多项任务。充电站支持远程开关空位提醒 |
| 在隔离环境调试 | 运行 `npm run sandbox`，从[开发者中心](docs/developer.md)查看模拟数据、预览两端、检查诊断和管理版本 |
| 接收本机任务提醒 | 本地工具可通过 [scripts/notify.py](scripts/notify.py) 提交通知。用 `python scripts/notify.py --help` 查看参数 |

记事本、快捷启动、月历、任务调度和通知随宿主提供。手机看板仅显示已接入[移动端规范 v1](packages/flyos-mobile/docs/mobile-v1.md)的插件，电脑退出后停止服务。当前版本通过本地目录安装插件，GitHub 插件市场尚未提供。

## 开发插件

宿主和插件共用一个 Git 仓库。先看 [Hello 示例](examples/hello) 或 [最小清单](skills/flyos-plugin/assets/plugin-template/manifest.json)，再阅读[插件协议](skills/flyos-plugin/references/plugin-api.md)。简单数据显示用标准卡片，复杂页面可用 HTML 组件和 `detail` 字段接入侧栏。

| 路径 | 用途 |
| --- | --- |
| [src/main/main.cjs](src/main/main.cjs)、[src/renderer/src.tsx](src/renderer/src.tsx) | Electron 主进程和 React 界面入口 |
| [src/main/plugins.cjs](src/main/plugins.cjs)、[src/renderer/widgets.tsx](src/renderer/widgets.tsx) | 清单解析、采样、组件渲染 |
| [packages/](packages) | 可提交的插件源码，每个目录名与清单 ID 一致 |
| `plugins/`、`data/` | 已安装副本和运行数据，Git 忽略 |
| [skills/flyos-plugin/](skills/flyos-plugin) | Codex 开发指南、参考文档和模板 |

## 参与协作

从 [开发进度](docs/roadmap.md) 和 [Issues](https://github.com/flyOia/flyOS/issues) 选择任务。在独立分支开发，运行 `npm test` 后提 PR。详见[协作指南](CONTRIBUTING.md)。

## 许可

采用 [MIT + No Claude (MITNC-1.0)](LICENSE)，对 Anthropic 等指定主体有限制。请在使用和分发前阅读许可全文。[许可原文来源](https://github.com/the-shop/mitnc)

第三方源文件保留各自许可，详见 [SoundRelay 声明](packages/soundswitch/services/mixer/NOTICE.txt)和 [qrcode-generator 许可](assets/qrcode-generator-LICENSE.txt)。
