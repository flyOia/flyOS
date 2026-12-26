# 从仓库到运行目录

在仓库根目录运行 npm 命令。开发时只需克隆源码，无需复制别人的安装目录、用户配置或目录联接。

```mermaid
flowchart TD
  Main["src/main · Electron 主进程"] --> Loader["插件加载器"]
  UI["src/renderer · React 页面"] -->|Vite| Dist["dist"]
  Main -->|加载| Dist
  P["packages · 插件源码"] -->|本地安装| Installed["plugins · 运行副本"]
  Loader -->|读取清单并核对授权| Installed
  Installed -->|只读采样| Cards["卡片和详情页"]
  Dist --> Cards
  Main --> Profile["布局、授权、任务和通知"]
  Main -->|启用后提供已授权的采样| Mobile["flyOS Mobile · 127.0.0.1"]
  Phone["手机浏览器"] -->|HTTPS| Proxy["用户配置的专用反向代理"]
  Proxy -->|本机 HTTP 与 SSE| Mobile
  Installed --> State["插件自己的配置和数据"]
  Main --> Pack["scripts/pack.cjs"]
  Dist --> Pack
  Pack --> Release["release/flyOS · 本地发行目录"]
```

## 改动应该放在哪里

| 目录 | 职责 |
| --- | --- |
| [src/main](../src/main) | 窗口、IPC、插件授权、定时任务、系统状态、通知、快捷启动和 Windows 辅助脚本 |
| [src/renderer](../src/renderer) | 看板、侧栏、卡片、记事本、排序和样式 |
| [packages](../packages) | 每个插件一个目录。清单和入口位于插件根目录，较大插件按需拆分为 app、services、ui |
| [examples](../examples) | 静态 Hello、只读磁盘余量、[手机步行记录](../examples/mobile-demo)和[嵌套作业采样](../examples/mobile-homework) |
| [scripts](../scripts) · [assets](../assets) | 开发工具、通知客户端、图标源文件和发行打包 |
| [tests](../tests) · [skills](../skills) | 桌面启动测试和 Codex 开发规范 |

MAA 控制逻辑位于 [主进程适配层](../src/main/maa)，界面位于 [前端适配层](../src/renderer/maa)，[插件包](../packages/maa) 保存清单和调用外部程序的代码。当前主进程仍直接引用 MAA 授权策略，界面仍由宿主编译。普通插件优先使用清单、数据源和 HTML 详情页。

## 插件之间的异步操作

授权摘要只能判断版本是否相同。停用后再启用同一版本，之前的请求也要失效。MAA 在远程领取、截图交接、战报发送和取图时复核授权。已下发的任务仍可回报结果，已经确认的投递也保留成功结论。停用会关闭旧取图链接。

- [战报存储](../src/main/maa/maa-report-file.cjs)在暂存后核对读取时的原件。发生冲突时保留外部修改，不能用默认设置覆盖损坏文件。
- [充电站](../packages/charger-monitor/app/monitor.py)核对发起轮询时的配置与排队修订号。同一秒内结束、重开同一选择也属于新队列。旧轮询不应占用新队列的冷却。
- [手机看板](../packages/flyos-mobile/services/catalog.cjs)在刷新失败时核对同一授权版本的最近成功读数。投影无效、时间更早或版本不同的样本不能替换缓存。

在临时目录运行 `node --test tests/state-integration.test.cjs` 可复测这些边界。测试使用模拟远程请求、图片链接和通知，不需要真实订阅、账号或设备。

完整的七阶段交接检查、更新与补发顺序、冷启动调度和整合注意事项见[第八阶段架构审查](issue-4-5-stage-8-review.md)。

## 业务采样与统计校验

FlClash 采样区分已读取、当前配置没有额度和读取失败。宿主兼容旧版失败说明。刷新失败时，手机只保留该授权版本最后一次成功的投影和时间，开发者中心显示插件异常。连接概况不可用时仍可使用有效订阅快照。

MAA 的[自选回调](../src/main/maa/maa_callbacks.py)先核对本轮归属和计数，队列接收进程结果时再核对任务参数。[日报与统计](../src/main/maa/maa-records.cjs)只累计读完且结构有效的会话，周月统计另列自选来源。详见[统计口径](maa.md#周月统计和读取异常)。

## 每日任务和战报的状态归属

- [每日调度](../src/main/daily.cjs)决定是否到点、任务是否仍有效以及当天是否已经触发。[配置存储](../src/main/daily-store.cjs)校验配置与原件，保存触发标记后才允许调用执行器。重试文件操作不能重新启动已受理的任务。
- 同分钟的任务按序逐个登记并提交，扫描结束后再等待回执。已登记的任务可跨分钟等待更新或队列恢复，未能及时登记的任务继续按错过处理。请求等待时按任务编号、目标、计划时间、启停状态和编辑版本复核。已取消的等待请求不能通过恢复旧配置复活。
- 桌面将补跑意图、任务编号、本地日期和编辑版本一起提交，主进程复核磁盘原件。存储异常时暂停补跑，显式独立执行可以继续，不能消费当天错过记录。
- MAA 的定时轮与对应的手动补跑共用任务 ID 和本地触发日生成的标识。调度器把标识与有效性检查一起传递，队列将受理编号和轮次同时保存。配置重读后可以用队列受理记录修复显示。普通手动轮和手机请求保持独立。
- [MAA 队列](../src/main/maa/queue.cjs)负责执行顺序和任务结果。执行结束时将该轮从待执行项移入历史，同时保存结果、结束时间和推送设置。写入成功后才允许关闭或复用 MuMu，收尾结果另存。重启时未核实的关闭记为未知，保留执行结论。
- [战报服务](../src/main/maa/maa-bark.cjs)把待发记录交给[战报存储](../src/main/maa/maa-report-store.cjs)。队列确认交接后，提交前先保存这一轮的防重编号。重启只恢复尚未提交的记录。已提交的轮次按编号同步回执，本地写入重试不会再次投递。

## 手机看板的宿主接口和兼容性

移动端需要读取宿主已有采样，并在插件停用、移除、授权改变或桌面退出时同步失效。原有后台服务只管理内置 Python 进程，普通 HTML 组件也无法提供这些生命周期事件。为此新增一个受限的[主进程适配层](../src/main/mobile.cjs)。

- `scan()` 将已启用的插件交给 `sync()`。只有已安装、启用且摘要匹配随宿主提供的版本时，才加载[手机服务](../packages/flyos-mobile/services/server.cjs)。可执行模块只从宿主源码或发行包加载。未配置 HTTPS 地址时不会监听端口。
- [桌面清单解析](../src/main/plugins.cjs)保持原有 `apiVersion` 和摘要算法，额外记录 `mobile/` 下文件的内容哈希。移动校验器核对这些哈希并缓存声明的前端文件。普通插件可省略整个目录。移动清单错误仅影响自身手机入口。
- `sampleFor(id)` 提供桌面采样、采样时间、插件版本和独立的手动检查结果。手动检查失败也会照常更新桌面。`changed(id)` 先更新通过清单校验的移动数据缓存，再通知已授权的在线设备。手机断线不会暂停缓存更新。`resample(id, digest)` 核对启用状态后请求一次常规采样，不暴露桌面 `refreshEntry`、启动器或通用 IPC。授权和输出字段还须符合[移动端规范](../packages/flyos-mobile/docs/mobile-v1.md)。
- 桌面主框架通过 `fly.call("mobile", arg)` 管理服务，支持 `status`、`configure`、`pair`、`cancel`、`revoke`。手机只能调用[手机端接口](mobile.md)，不能签发配对码、改配置或操作其他设备。[业务适配层](../src/main/business.cjs)注册了 MAA 任务、启动和充电站排队，动作只能由已授权设备向对应插件提交。

## 本地数据与发行

- 开发版从仓库根目录的 plugins/ 加载已安装副本。packages/ 里的源码改动不会自动同步。部分插件按约定使用 data/plugins/ 下的独立目录。
- [layout.cjs](../src/main/layout.cjs) 决定实际路径。普通模式使用 Electron userData 保存宿主状态，打包后在可执行文件旁查找 plugins/。使用 flyos.layout.json 的托管安装则从管理根目录读取 plugins/ 和 data/system/。
- 运行 `npm run pack` 会生成 Windows 发行目录，默认目标为 release/flyOS，已有目标时会停止。可用 `npm run pack -- release/test-build` 选择新目录。[发行清单](../scripts/runtime-files.json)包含宿主运行文件、Hello 示例、随宿主提供的 10 个插件源码和交接记录，不会自动启用手机服务或收集本机安装的插件和个人数据。确认新版本可用后再单独发布 GitHub Release。


## 开发沙盒与更新

[配置目录](../src/main/profile.cjs)按运行模式选择独立数据与插件目录。[开发者中心](developer.md)使用与宿主一致的插件加载器和移动字段检查。界面预览只传递模拟数据，服务调用通过已注册的适配器。验证版本存放在沙盒中，日常版只在用户选定并确认具体版本后才执行[本机更新](../src/main/devkit/versions.cjs)。插件备份、授权历史、用户偏好和业务数据不进入发行清单。

[插件更新检查](../src/main/plugin-update.cjs)分别核对三类信息。发布文件的路径和内容用于判断同版，完整安装的授权摘要用于决定能否执行，运行文件原始内容用于判断复制后是否发生新写入。更新器在独立数据备份后和切换时复查，保留上一目录直到业务检查与队列交接结束。

恢复旧文件后，启用中的 MAA 仍保留待复核记录。启动时暂停执行，重新采样并对照授权、程序、备份队列和事务记录。复核通过后才移除记录并恢复执行。详见[本机更新与回退](developer.md#本机更新与回退)。
