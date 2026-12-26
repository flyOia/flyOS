# 选择插件

[packages](../packages) 收录 10 个独立插件的源码。只安装需要的包。下表区分了卡片可以展示的内容和需要额外接入的功能。

| 插件 | 用途 | 使用条件与限制 |
| --- | --- | --- |
| [flyOS Mobile](../packages/flyos-mobile) | 手机扫码配对、查看卡片和详情页、接收更新 | 使用随宿主提供的版本，需专用 HTTPS 入口和已接入的业务插件。见[配置与示例](mobile.md) |
| [Codex](../packages/codex) | 查看 Codex 额度，设置对话完成提醒 | 额度来自可解析的本机会话记录。[电脑提醒](desktop.md#在电脑上接收-codex-对话完成提醒)使用本地 notify 脚本，需单独配置 |
| [DeepSeek](../packages/deepseek) | 查看 Harness 用量、周额度和任务完成提醒 | 需要 DeepSeek Harness。余额查询使用本机授权，可按 [quota.py](../packages/deepseek/quota.py) 的说明关闭。提醒需运行监听器 |
| [AI 额度](../packages/ai-quota) | 汇总各来源剩余额度或余额 | 启用对应数据源，再从 AI 额度插件设置中选择来源。手机端遵循同一份选择 |
| [学习通作业](../packages/homework) | 查看待交作业和截止时间，手动同步 | 需要 Edge、Playwright 和学校门户地址 `FLYOS_HOMEWORK_URL`。使用自己的账号登录，页面结构不同可能需要调整解析逻辑 |
| [DDNS](../packages/dorm-ddns) | 查看公网 IPv4、根域同步结果和子域名解析状态 | 详情页用于只读检查。根域更新另行配置，见下文 |
| [充电站监控](../packages/charger-monitor) | 关注站点、空位、历史趋势和排队提醒 | 配置后由电脑统一监控。手机可在已有关注列表里选择排队范围 |
| [FlClash](../packages/flclash) | 查看订阅用量、连接概况和模式，启动客户端 | 需要本机 FlClash。读取连接概况需安装 Python 的 `psutil`，并在 FlClash 中开启带认证的回环控制器 |
| [SoundSwitch](../packages/soundswitch) | 选择音频设备、调整应用音量和音频路由 | 提供音频面板与混音器源码。需要 SoundSwitch、[编译混音器](../packages/soundswitch/services/mixer/NOTICE.txt)并接入宿主 |
| [MAA](../packages/maa) | 电脑和手机提交自选关卡，与定时日常共用队列，查看战报及周月统计 | 需另装 MAA 和 MuMu 12，按[双端任务队列指南](maa.md)配置本机远程接口。沙盒可用模拟任务验证 |

### 安装一个插件

关闭开发版看板后，在仓库根目录运行以下命令。把 `codex` 换成目标插件的目录名即可。

```powershell
npm run check:plugins
npm run plugin:install -- codex
npm start
```

到「插件管理」确认并启用。安装器从 `packages/<id>/` 复制到 `plugins/<id>/`，遇到同名目录会停止。更新源码不会覆盖已安装副本。换版本前先停用插件、退出看板并备份旧包及数据，更新后按提示重新授权。

### MAA 运行文件复核

仅 MAA 在 `app/debug/oper/` 生成、按 `YYYY.MM.DD-HH.mm.ss.fff_raw.png` 命名且通过图片校验的干员识别截图可作为运行数据。脚本、依赖、未知路径和敏感配置仍参与完整性校验。旧授权若已包含这些截图，升级后可能需要核对一次原安装。

已知运行文件正在写入或属性暂时不可读时，电脑显示「复核中」。定时任务首次下发前最多等待约 3.2 秒，期间不允许手动下发。MAA 领取启动指令前还会核对原授权。撤权、受保护文件变化或超时都会停止这一请求，恢复后不会自动重发已下达的指令。

### 需要个人配置的服务

- **DDNS** 的状态卡读取本地结果。使用阿里云更新脚本前，需安装阿里云 Python SDK，配置自己的 RAM 凭据和环境变量 `FLYOS_DDNS_DOMAIN`、`FLYOS_GATEWAY`、`FLYOS_GATEWAY_MAC`。运行 `update.py` 可能新增或更新根域 A 记录。只查看状态时无需运行更新脚本。
- **充电站** 安装后将[示例配置](../packages/charger-monitor/app/config.example.json) 复制到 `data/plugins/charger-monitor/config.json`，填写坐标、二级查询授权并设置 `stage2.enabled`。检查 `filter` 和 `max_sites` 覆盖关注站点。启用随宿主提供的版本后，在电脑打开[充电站页面](http://127.0.0.1:8777/index.html)添加关注站点、设置阈值和通知。旧的 `gui_server.py`、`monitor.py` 实例或相应的系统定时任务应先停止，避免端口冲突或重复提醒。不要将 8777 端口转发到外网。
- **原生集成** 仅对与当前宿主提供的版本摘要一致且已启用的插件开放。AI 额度、充电站监控和 FlClash 已接入专用界面。SoundSwitch 混音器仍需独立编译和接入。见[手机看板](mobile.md)中的授权、趋势估算和模拟测试说明。

### 充电站状态与通知

- 接口明确返回 401 或 403 后，不能开始新排队，仍可结束已有排队。重新验证需要相同范围的有效结果。超时、空响应和其他设备的数据不会解除限制。
- 状态文件 `state.json` 无法读取或已损坏时，暂停新排队和空位提醒。请保留原件及同目录的 `state.json.lock` 和 `state.json.denied`（如有），检查占用或从可信备份恢复。拒绝记录尚未合并时，下一次检查会先尝试保存该记录，再核验授权。
- 开始、结束或重新启动监控都保留站点冷却。监控先保存冷却，再调用通知服务。若已发出但回执不明，冷却期内不会因普通轮询重复发送。

### MAA 公告与版本缓存

宿主单独检查 [WPF 公告](https://api.maa.plus/MaaAssistantArknights/api/announcements/wpf.md) 对应的 `app/cache/announcement.md` 和 [版本摘要](https://api.maa.plus/MaaAssistantArknights/api/version/summary.json) 对应的 `app/cache/version/summary.json`。公告限制为 64 KiB 的 UTF-8 标题和正文，只允许已核对的链接及表格。摘要限制为 8 KiB，三个渠道的版本、详情地址和可选镜像必须一致。未经识别的链接、格式和其他文件继续拦截。旧版已经计入这两份缓存的授权可能需复核一次。运行 `node --test tests/maa-cache.test.cjs` 验证。

### MAA 资源更新豁免

在「插件管理 → MAA → 运行文件规则」可选择「资源更新豁免」。默认关闭。智能和自定义模式均可单独打开，严格模式关闭此选项。点击「复核并应用」，在宿主对话框确认。规则变化需要重新核对手机共享权限。

- 只覆盖 `app/resource/item_index.json` 和 `app/resource/template/items/` 下单层、限定文件名的 PNG。索引核对数据字段、物品编号和图标文件名。图标检查真实 PNG 结构和解压结果。每个变化还须在同一路径匹配官方大小和完整 Git blob 标识。已批准文件删除仍需复核。
- 随宿主附带[官方资源树](https://github.com/MaaAssistantArknights/MaaResource/tree/7f8d8a5d9e1f8334ff3e4a0b9ba398b1759a0ad7/resource)的路径、大小及摘要，不含资源原件。启用后，遇到未收录的合规物品变化，宿主向固定的 [GitHub 资源清单接口](https://api.github.com/repos/MaaAssistantArknights/MaaResource/git/trees/main?recursive=1) 查询。只取公开元数据，不上传文件名、内容或账户数据。2.6 秒超时，一分钟内合并请求。在线清单只缓存在本次进程中，重启后非内置版本可能需要再次联网核对。手动日常若撞上本次官方清单核验，会在原请求内等候，随后再核对完整授权。截止时间从首次查询计算，最长约 3.2 秒。取消、撤权、任务变化或超时后不会自动重发。
- 规则不覆盖任务、战斗数据、OCR 修正、关卡、版本配置、其他目录、脚本或程序。若同一次更新另含这些文件，或来源无法确认，宿主继续提示复核。核实差异后再决定是否重新授权，不要整体忽略资源目录。
- 维护者可运行 `node scripts/refresh-maa-items.cjs` 生成发布清单，检查来源、路径和差异，再运行 `node --test tests/maa-resources.test.cjs tests/maa-followup.test.cjs`。清单由宿主管理，插件不能指定来源。
