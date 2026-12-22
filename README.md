# flyOS

**把你用 AI 写的零散小工具，拼成自己的 Windows 桌面工作台。**

Vibe Coding 最开心的是「这个小功能我自己就能写」。写到第十个，你可能会发现，查额度要开终端，图片压缩器藏在某个文件夹里，下载进度得去浏览器找，昨天写的脚本今天已经忘了怎么启动。

flyOS 是一个**可用插件扩展的桌面看板框架**。你可以把这些小工具放到同一个页面上，常看的数据做成卡片，偶尔用的工具留个启动按钮，复杂的内容点进侧栏看详情。放在副屏上，它就是一块按你自己的习惯长出来的仪表盘。

[运行看板](#运行看板) · [动手做一张卡片](#动手做一张卡片) · [浏览插件](#选择插件) · [让 Codex 帮你接入](#使用-codex-skill)

## 已经写好的工具怎么接进来

假设你写了一个批量压图工具。最开始只想一键打开它，往快捷启动里加个入口就够了。后来想知道还有几张没处理，就让脚本读一下任务队列，把剩余数量显示在首页。等你需要看失败记录了，再加一个详情页。**原来的压图程序可以继续独立运行。**

| 你手上已经有的东西 | 接入方式 | 在工作台上看到的效果 |
| --- | --- | --- |
| 一个 EXE、脚本或常用网址 | 用快捷启动，或在插件清单里声明 `launch` | 点一下打开原工具 |
| 一段能查数据的 Python 代码 | 用 `python` 数据源，向标准输出写一份 JSON | 数值、进度条、趋势图或列表，按设定间隔刷新 |
| 一个已经在本机运行的服务 | 用 `http` 数据源读取回环地址上的 JSON 接口 | 保留原服务，首页只显示你关心的几个数 |
| 一张自己设计的 HTML 页面 | 将样式和脚本内联，用 `html` 组件接收宿主数据，按需用 `detail` 指定详情页 | 首页看摘要，点侧栏展开看细节 |
| 一个跑很久的后台任务 | 让原程序在结束时调用 [notify.py](notify.py) | 收到完成提醒，不用一直盯着终端 |

### 框架替你做了什么

你决定**数据从哪来、工具做什么**。flyOS 负责读取插件清单、管理启用和授权、定时取数、渲染通用卡片、保存布局和组织导航。用标准卡片时，只要准备一份 `manifest.json` 和数据源，无需为每个脚本再写一套 Electron 窗口或 React 界面。

普通卡片只读数据。已有网页可以直接作为网址打开；要嵌进看板，则需适配 HTML 沙箱。需要控制硬件、启动常驻服务或调用原生接口时，还要在宿主侧接入相应能力。仓库里的 [9 个插件](packages) 可以按需选用，也可以当作开发参考。

## 动手做一张卡片

例如，想在批量处理视频前随时看到磁盘还剩多少空间。[磁盘余量示例](examples/disk-free) 只有两个文件。

[status.py](examples/disk-free/status.py) 负责取数。它只用 Python 标准库，读取插件所在磁盘的可用空间。

```python
import json
import shutil

free = shutil.disk_usage(".").free
print(json.dumps({"value": round(free / 1024**3, 1), "unit": "GiB"}))
```

[manifest.json](examples/disk-free/manifest.json) 告诉 flyOS 每 60 秒运行一次脚本，把结果放进一张 2×2 的数字卡片。

```json
{
  "apiVersion": 1,
  "id": "disk-free",
  "name": "磁盘余量",
  "version": "1.0.0",
  "provider": { "type": "python", "entry": "status.py", "interval": 60 },
  "widgets": [
    { "id": "free", "name": "可用空间", "template": "metric", "size": "2x2" }
  ]
}
```

按[运行说明](#运行看板)准备好环境后，退出开发版看板，在仓库根目录运行一次以下命令。

```powershell
Copy-Item -Recurse examples/disk-free packages/disk-free
node check-plugin.cjs packages/disk-free --sample
npm run plugin:install -- disk-free
npm start
```

在「插件管理」里启用「磁盘余量」，再把「可用空间」加到首页。想换成压图队列？在自己的插件副本里，把取数逻辑换成统计待处理文件的数量，单位改成「张」，再给插件和卡片换个名字。展示和定时刷新仍由 flyOS 负责。

## 看板能做什么

| 想做的事 | 从哪里开始 |
| --- | --- |
| 把副屏变成工作台 | 用 F11 切换全屏。在设置中配置侧边栏，长按拖动调整顺序，隐藏暂时不用的入口 |
| 快速打开程序和文件 | 通过侧栏搜索应用，或在设置中选择「编辑快捷启动」整理常用入口 |
| 查看日期、安排任务 | 侧栏可查看月历。在「每日任务」中选本机文件和启动时间，查看上次运行状态或暂停任务。调度依赖宿主运行 |
| 随手记文字、查看小日志 | 搜索「记事本」，新建、查找、替换或保存文本。支持打开 1 MiB 以内的 TXT、MD、LOG、CSV 文件 |
| 在桌面查看服务状态 | 在「插件管理」启用插件，再配置首页小组件。部分插件还有侧栏详情页 |
| 接收本机任务提醒 | 本地工具可通过 [notify.py](notify.py) 提交通知。用 `python notify.py --help` 查看参数 |

记事本、快捷启动、月历、任务调度和通知随宿主提供。手机看板、远程控制面板和 GitHub 插件市场尚未提供。当前版本通过本地目录安装插件。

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

## 选择插件

[packages](packages) 收录 9 个独立插件的源码。只安装需要的包。下表区分了卡片可以展示的内容和需要额外接入的功能。

| 插件 | 用途 | 使用条件与限制 |
| --- | --- | --- |
| [Codex](packages/codex) | 查看 Codex 用量额度 | 读取当前用户的本地会话日志。需要存在可解析的额度记录 |
| [DeepSeek](packages/deepseek) | 查看 Harness 用量、周额度和任务完成提醒 | 需要 DeepSeek Harness。余额查询使用本机授权，可按 [quota.py](packages/deepseek/quota.py) 的说明关闭。提醒需运行监听器 |
| [AI 额度](packages/ai-quota) | 将多种 AI 服务的额度汇总到同一面板 | 提供面板和余额适配源码，汇总视图需接入宿主。只看单项时可先安装上面对应的插件 |
| [学习通作业](packages/homework) | 查看待交作业和截止时间，手动同步 | 需要 Edge、Playwright 和学校门户地址 `FLYOS_HOMEWORK_URL`。使用自己的账号登录，页面结构不同可能需要调整解析逻辑 |
| [DDNS](packages/dorm-ddns) | 查看公网 IPv4、根域同步结果和子域名解析状态 | 详情页用于只读检查。根域更新另行配置，见下文 |
| [充电站监控](packages/charger-monitor) | 按站点查看车棚、设备、空闲端口和趋势 | 需要本地配置和站点服务。可以先使用浏览器打开服务，专用看板需宿主适配 |
| [FlClash](packages/flclash) | 查看订阅余量，启动客户端 | 需要本机 FlClash。网络详情和模式控制另需接入宿主服务 |
| [SoundSwitch](packages/soundswitch) | 选择音频设备、调整应用音量和音频路由 | 提供音频面板与混音器源码。需要 SoundSwitch、[编译混音器](packages/soundswitch/services/mixer/NOTICE.txt)并接入宿主 |
| [MAA](packages/maa) | 配合明日方舟助手查看任务状态、运行记录和战报 | 仅含 flyOS 适配代码。需另装 MAA、MuMu 模拟器，编译 MaaControl，并核对托管目录和模拟器实例 |

### 安装一个插件

关闭开发版看板后，在仓库根目录运行以下命令。把 `codex` 换成目标插件的目录名即可。

```powershell
npm run check:plugins
npm run plugin:install -- codex
npm start
```

到「插件管理」确认并启用。安装器从 `packages/<id>/` 复制到 `plugins/<id>/`，遇到同名目录会停止。更新源码不会覆盖已安装副本。换版本前先停用插件、退出看板并备份旧包及数据，更新后按提示重新授权。

### 需要个人配置的服务

- **DDNS** 的状态卡读取本地结果。使用阿里云更新脚本前，需安装阿里云 Python SDK，配置自己的 RAM 凭据和环境变量 `FLYOS_DDNS_DOMAIN`、`FLYOS_GATEWAY`、`FLYOS_GATEWAY_MAC`。运行 `update.py` 可能新增或更新根域 A 记录。只查看状态时无需运行更新脚本。
- **充电站** 安装后将[示例配置](packages/charger-monitor/app/config.example.json) 复制到 `data/plugins/charger-monitor/config.json`，填写自己的坐标，按需配置二级查询和授权。运行 `python -B plugins/charger-monitor/app/gui_server.py` 后，在本机打开 [充电站页面](http://127.0.0.1:8777/index.html)。
- **原生集成** 的 TSX 和后台服务不会因为复制插件而自动编译或启动。[optional.tsx](optional.tsx) 中仍有占位组件。通过清单校验仅表示包结构符合要求。

## 开发插件

宿主和插件共用一个 Git 仓库。先看 [Hello 示例](examples/hello) 或 [最小清单](skills/flyos-plugin/assets/plugin-template/manifest.json)，再阅读[插件协议](skills/flyos-plugin/references/plugin-api.md)。简单数据显示用标准卡片，复杂页面可用 HTML 组件和 `detail` 字段接入侧栏。

| 路径 | 用途 |
| --- | --- |
| [main.cjs](main.cjs)、[src.tsx](src.tsx) | Electron 主进程和 React 界面入口 |
| [plugins.cjs](plugins.cjs)、[widgets.tsx](widgets.tsx) | 清单解析、采样、组件渲染 |
| [packages/](packages) | 可提交的插件源码，每个目录名与清单 ID 一致 |
| `plugins/`、`data/` | 已安装副本和运行数据，Git 忽略 |
| [skills/flyos-plugin/](skills/flyos-plugin) | Codex 开发指南、参考文档和模板 |

## 使用 Codex Skill

可选的 [$flyos-plugin](skills/flyos-plugin/SKILL.md) 帮助 Codex 选择卡片模板、接入侧栏、检查插件和验证部署。运行看板无需安装 Skill。

在仓库根目录运行以下 PowerShell 命令。已有同名 Skill 时命令会停止，避免覆盖私人版本。

```powershell
$homeDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$skillsDir = Join-Path $homeDir 'skills'
$target = Join-Path $skillsDir 'flyos-plugin'
if (Test-Path -LiteralPath $target) { throw '已存在 flyos-plugin，请先检查已有版本' }
New-Item -ItemType Directory -Force -Path $skillsDir | Out-Null
Copy-Item -LiteralPath './skills/flyos-plugin' -Destination $target -Recurse
```

在仓库中开启新的 Codex 会话，试试下面的请求。

> 使用 $flyos-plugin 在 packages/sample-status 中创建一个静态列表插件，显示两条示例待办。运行清单检查和示例采样，不安装到我的看板。

## 参与协作

有写入权限的协作者可从 main 创建功能分支，其他贡献者先 Fork。提交 Pull Request 时说明改动、测试结果和外部依赖。界面截图请先脱敏。

```powershell
npm run check
npm run check:plugins
node check-plugin.cjs examples/hello --sample
npm run build
```

提交前检查 `git diff --cached`。不要提交账号、证书、令牌、设备标识、真实坐标、私人插件、运行日志或第三方程序。


## 许可

采用 [MIT + No Claude (MITNC-1.0)](LICENSE)，对 Anthropic 等指定主体有限制。请在使用和分发前阅读许可全文。[许可原文来源](https://github.com/the-shop/mitnc)

第三方源文件保留各自许可，详见 [SoundRelay 声明](packages/soundswitch/services/mixer/NOTICE.txt)。
