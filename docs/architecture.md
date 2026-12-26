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

## 采样与统计校验

[FlClash 采样](../packages/flclash/quota.py)区分未提供额度、已用零字节和读取失败。旧版只返回失败说明时，宿主也将其视为失败。失败不会推进同一授权版本的最后成功时间，未配置额度不会沿用上一份订阅的用量。

[MAA 日报读取](../src/main/maa/maa-records.cjs)区分缺失、有效空表、暂时不可读和内容异常。读取期间文件被替换，或有一条记录不满足计数与时间约束时，不发布当日部分合计。旧日报可用于只读统计，完整应用的授权检查仍要求完整结构。

[自选任务回调校验](../src/main/maa/maa_callbacks.py)可独立验证任务编号、关卡、回调顺序、数字类型和本轮上限。无法核验时不返回可累计的掉落。运行 `npm run test:validation` 可在临时目录复测这些行为，无需启动真实客户端。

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

## 每日调度与 MAA 受理

每日任务先核对当天记录，再按配置顺序为到点任务逐个保存启动标记并提交，最后等候受理回执。同一分钟内已经登记的请求可以按序等待到下一分钟，启动标记尚未保存就跨分钟的任务按错过处理。恢复日程、重试保存和重复心跳都不能重放已提交的请求。

等候中的任务按编号、目标、时间、启停状态和编辑版本复核。重读同一份配置或编辑其他任务不会取消它。真实停用、删除、调整时刻或替换目标会取消原请求，恢复旧副本也不会复活已取消的请求。

桌面明确区分独立手动任务和补跑。补跑提交前需核对原任务、日期和磁盘配置。每日记录暂不可读时暂停补跑，在「每日任务」中重新读取原件。独立执行不会清除错过记录。如果已受理后才保存失败，先核对执行状态，不要重复提交。

主线的 MAA 脚本在取得运行锁时确认启动。下一项定时任务会等到当前进程退出后再复核并启动。普通手动请求遇到占用时会收到提示，不自动重发。

## 手机看板的宿主接口和兼容性

移动端需要读取宿主已有采样，并在插件停用、移除、授权改变或桌面退出时同步失效。原有后台服务只管理内置 Python 进程，普通 HTML 组件也无法提供这些生命周期事件。为此新增一个受限的[主进程适配层](../src/main/mobile.cjs)。

- `scan()` 将已启用的插件交给 `sync()`。只有已安装、启用且摘要匹配随宿主提供的版本时，才加载[手机服务](../packages/flyos-mobile/services/server.cjs)。可执行模块只从宿主源码或发行包加载。未配置 HTTPS 地址时不会监听端口。
- [桌面清单解析](../src/main/plugins.cjs)保持原有 `apiVersion` 和摘要算法，额外记录 `mobile/` 下文件的内容哈希。移动校验器核对这些哈希并缓存声明的前端文件。普通插件可省略整个目录。移动清单错误仅影响自身手机入口。
- `sampleFor(id)` 提供桌面采样、采样时间、插件版本和独立的手动检查结果。手动检查失败也会照常更新桌面。`changed(id)` 先更新通过清单校验的移动数据缓存，再通知已授权的在线设备。手机断线不会暂停缓存更新。`resample(id, digest)` 核对启用状态后请求一次常规采样，不暴露桌面 `refreshEntry`、启动器或通用 IPC。授权和输出字段还须符合[移动端规范](../packages/flyos-mobile/docs/mobile-v1.md)。
- 桌面主框架通过 `fly.call("mobile", arg)` 管理服务，支持 `status`、`configure`、`pair`、`cancel`、`revoke`。手机只能调用[手机端接口](mobile.md)，不能签发配对码、改配置或操作其他设备。可选的业务处理器由宿主显式注册，默认集合为空。

## 插件复制与回滚复核

[安装检查](../src/main/plugin-update.cjs)按发布的文件路径和内容识别重复安装。MAA 的本机应用、适配器和个人数据不参与发布版本比较。整包授权独立核对，程序或脚本发生变化仍需检查。导入会对照源目录与临时副本中的运行数据，包括只改变部分字段的界面配置。两份数据不一致时中止导入，保留源目录。

启动遇到待复核的 MAA 回滚记录时，先暂停任务，核对已恢复版本、磁盘授权和备份队列，再进行一次采样。采样必须能读取任务列表。放行前再次检查文件、授权和恢复记录。若检查失败，保留记录并暂停执行，请核对配置和备份后重启。仍处于目录切换阶段的事务需由创建它的版本管理器恢复。不要直接删除恢复文件。

运行 `npm run test:update` 可在临时目录复测重复安装、复制时数据变化、采样失败、撤权和中断恢复。

## 本地数据与发行

- 开发版从仓库根目录的 plugins/ 加载已安装副本。packages/ 里的源码改动不会自动同步。部分插件按约定使用 data/plugins/ 下的独立目录。
- [layout.cjs](../src/main/layout.cjs) 决定实际路径。普通模式使用 Electron userData 保存宿主状态，打包后在可执行文件旁查找 plugins/。使用 flyos.layout.json 的托管安装则从管理根目录读取 plugins/ 和 data/system/。
- 运行 `npm run pack` 会生成 Windows 发行目录，默认目标为 release/flyOS，已有目标时会停止。可用 `npm run pack -- release/test-build` 选择新目录。打包清单包含宿主运行文件、Hello 示例和受信任的 flyOS Mobile 源文件，不会自动启用手机服务或收集本机安装的插件和个人数据。确认新版本可用后再单独发布 GitHub Release。

## MAA 日常结束与战报恢复

[日常执行器](../src/main/maa/maa-daily.py)核对远程回执和本次任务链，先把执行结论、结束时间及当时的推送设置写入 `state.json`，再请求关闭模拟器。日常记录用同一轮的开始时间关联结论和战报。收尾中断显示关闭结果未确认，重启不会重跑任务或再次关机。

[战报服务](../src/main/maa/maa-bark.cjs)在收尾前登记、收尾后投递。恢复时只处理原开启周期内、结束未满 24 小时且仍有插件授权的待发项。[战报存储](../src/main/maa/maa-report-store.cjs)在提交前写入防重记录。提交后未取得明确回执时显示「战报未确认送达」，避免自动重发。可运行 `npm run test:persistence` 模拟进程中断、写入失败、关机失败和回执超时。
