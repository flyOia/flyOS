# flyOS Mobile 接入规范 v1

本规范面向业务插件维护者。手机侧只展示已启用、通过移动校验且当前设备获准访问的插件。桌面插件可独立运行，不接入时无需修改。超级插件提供配对、权限、导航与实时更新，业务插件负责数据、卡片和详情页。

## 先试读一个示例

仓库中的 [步行记录](../../../examples/mobile-demo) 用模拟数据展示今天的步数和近七天趋势。无需账号、外部程序或网络即可在仓库根目录检查它。

```powershell
node scripts/check-plugin.cjs examples/mobile-demo --sample
node scripts/check-mobile.cjs examples/mobile-demo
npm run check:mobile
```

第一条命令会运行数据源，仅对已审查的插件使用。第二条只检查桌面清单、移动清单和资源，传入插件根目录。最后一条批量检查 `packages/` 和 `examples/` 下已声明移动清单的插件。任一失败会返回非零退出码。命令行校验不代表设备已配对或外网已连通。

运行 `npm run sandbox` 后可在插件中心导入并启用 `examples/mobile-demo`，为手机授权「步行记录」。该示例只用于开发检查，日常版使用[六个业务插件](../../../docs/mobile.md)。禁用或移除插件后，它会从手机上消失。重新启用相同版本、相同内容的插件可恢复原授权。插件内容变化会改变桌面摘要，需在桌面重新启用，并在已配对设备中重新选择该版本的权限。

同一浏览器再次配对时，服务器以当前有效 Cookie 识别旧会话。新配对成功后，旧会话及其全部实时连接立即失效，权限以这次勾选的范围为准。设备名称只作展示。换浏览器、清除 Cookie 或使用独立浏览器配置后，需要在电脑上另行撤销旧设备。

`POST /api/logout` 立即撤销请求中的会话并断开它的全部实时连接。只有配对成功的响应会写入共享 Cookie。延长授权后读取状态会使用独立设备名续期，最长 365 天。服务器每次仍核对设备期限和权限。退出响应不发送 `Set-Cookie`，避免延迟响应覆盖同一浏览器稍后建立的新会话。旧凭据即使仍保存在浏览器中，也已无法通过服务端验证。

## 目录和清单

新增业务插件源码放在 `packages/<plugin-id>/`。根清单和采样器仍遵循桌面协议。接入手机时增加独立的 `mobile/` 目录。

```text
<plugin-id>/
  manifest.json
  mobile/
    manifest.json
    public/
      widget.html
      index.html
      assets/
        walk.css
        walk.js
```

下面是 [示例移动清单](../../../examples/mobile-demo/mobile/manifest.json)。[JSON Schema](../schemas/mobile.schema.json) 定义结构、数量和路径。运行时和 CLI 共用 [校验器](../services/manifest.cjs)，额外检查插件归属、敏感名称、文件完整性和大小。

```json
{
  "apiVersion": 1,
  "widget": "widget.html",
  "page": "index.html",
  "assets": ["assets/walk.css", "assets/walk.js"],
  "fields": ["value", "goal", "week"]
}
```

| 字段 | v1 约定 |
| --- | --- |
| `apiVersion` | 必填，数字 `1`。不兼容的版本仅跳过该插件的移动入口 |
| `widget`、`page` | 至少一个。分别提供首页卡片和详情页，均为 `mobile/public/` 根目录中的 HTML 文件。文件名主体可用 1–64 个英文字母、数字、下划线或短横线，扩展名为 `.html` |
| `assets` | 可选，最多 32 条。相对 `mobile/public/` 的 `assets/` 路径，限 CSS、JS、PNG、JPG、JPEG、WebP，小写扩展名 |
| `fields` | 必填，最多 32 个采样顶层字段。字段名由英文字母开头，可跟英文字母、数字和下划线，总长不超过 48。无需业务数据时用 `[]` |
| `actions` | 可选，默认 `[]`。仅允许下文按插件 ID 列出的操作 |

清单使用 UTF-8 JSON，最多 16 KiB。请勿添加其他键，数组内各项必须唯一。每个声明文件大小为 1 字节至 1 MiB，全部原文件合计不超过 4 MiB。路径区分大小写，只使用正斜杠。校验器拒绝路径穿越、链接、Windows 保留设备名及常见的服务、配置、凭据和数据路径。只提供桌面授权时纳入摘要且通过移动校验的文件快照。

## 从嵌套业务数据提取手机字段

**业务插件维护者负责筛选并生成手机可见的顶层字段**，再用 `fields` 逐一声明。可从采样器生成字段，或复用宿主中随版本审核的[业务适配器](../../../src/main/business.cjs)。框架只读取这些字段，不解析点路径，也不展开嵌套对象。手机页面不能直接查询桌面服务。筛选时请去掉原始响应、内部链接、账号信息、凭据和本地路径。

| 现有业务结构 | 维护者需要做的适配 |
| --- | --- |
| 学习通的 `widgets.board.rows` 和 `widgets.pending.value` | 保留桌面对象，额外生成未交数量和剩余小时数 |
| MAA 的 `maa` 对象 | 只提取获准展示的任务状态、次数等标量，避免直接传递配置和日志 |
| 充电站 `widgets.availability` | 来自电脑端监控，按关注列表顺序投影空位、采样时间、时段均值和排队状态。站点选择使用索引和版本号 |

[作业提醒示例](../../../examples/mobile-homework/provider.py)用四条模拟作业演示这一过程。桌面保留 `widgets`，手机仅收到 `{"pendingCount":3,"dueInHours":[5,36]}`。已完成作业不计入未交数，未设置截止时间的作业计入未交数但不进入剩余时间数组。示例无须真实账号或网络。

```powershell
node scripts/check-plugin.cjs examples/mobile-homework --sample
node scripts/check-mobile.cjs examples/mobile-homework
```

## 写页面和卡片

两个入口分别在 `sandbox="allow-scripts"` 的 iframe 中运行。用自包含 HTML，或在 HTML 中使用下列占位符引用清单内资源。校验时会将其替换为对应的 `data:` URL。资源占位符只在入口 HTML 中展开，单个入口展开后上限为 4 MiB。

```html
<link rel="stylesheet" href="{{asset:assets/walk.css}}">
<script defer src="{{asset:assets/walk.js}}"></script>
```

沙箱允许内联脚本、样式以及 `data:` 脚本、样式和图片，禁止直连业务服务。不要依赖 Cookie、本地存储、相对路径加载、远程 CDN 或 Electron IPC。前端文件必须可以完整交给获授权的手机。只放展示代码，不要写入业务服务代码、配置、凭据、日志或用户数据。

也可以在入口 HTML 中写一次 `{{fly:ui}}`，复用宿主的[移动样式](../ui/card.css)和[消息辅助函数](../ui/card.js)。加载器将其展开为内联样式与脚本，不向手机开放服务目录。卡片和详情可共用一个文件。下面的写法保留数值 0，并用 `detail` 切换显示。

```html
<!doctype html><meta charset="utf-8">
{{fly:ui}}
<main id="content"><big id="remaining"></big><small data-detail>本周剩余额度</small></main>
<script>
fly.mount(data => {
  fly.$("remaining").textContent = data.value == null ? "暂无记录" : data.value + "%";
});
</script>
```

`fly.mount((data,state) => …)` 管理加载、错误和高度。用户点击后用 `fly.open()` 进入详情，用 `fly.can(action)` 检查操作是否可用，再用 `fly.action(action,payload)` 发起一次确认。参考[充电站](../../charger-monitor/mobile/public/index.html)和[明日方舟](../../maa/mobile/public/index.html)。

父页面在 iframe 加载、采样更新和连接状态变化时发送完整的 `fly:data` 消息。检查消息来源，使用 `textContent` 渲染来自采样的数据。

```js
window.addEventListener("message", event => {
  if (event.source !== parent || event.data?.type !== "fly:data") return;
  const { data, status, online } = event.data;
  document.getElementById("steps").textContent = data?.value ?? "—";
  document.getElementById("refresh").disabled = !online || status === "refreshing";
});
```

| 消息字段 | 含义 |
| --- | --- |
| `data` | 上次成功筛选的数据。仅含 `fields` 声明的自有字段，支持字符串、有限数字、布尔值、`null` 和这些值组成的扁平数组。跳过对象和嵌套数组。尚无有效数据时为 `null` |
| `updatedAt` | 上次成功采样的 Unix 毫秒时间，尚未成功时为 `null`。刷新期间和失败后保持原时间 |
| `now` | 可选。外壳发送消息时估算的电脑当前 Unix 毫秒时间。未同步时为 `undefined` 或省略。与 `updatedAt` 相减可判断采样距今多久，切换详情或重连后也可使用 |
| `status` | `waiting` 等待采样、`refreshing` 正在刷新、`ready` 已更新、`stale` 刷新失败且正在显示历史数据、`error` 刷新失败且没有历史数据 |
| `error` | 失败时的通用提示，省略原始异常和本地路径 |
| `online` | 与电脑的实时连接是否就绪。断线时禁止发起操作 |
| `detail` | 详情页为 `true`，首页小组件为 `false` |
| `actions` | 当前可请求的操作名数组。离线、无权限或没有业务处理器时为空 |

外壳通过 JSON 响应头 `X-Flyos-Now` 和事件流心跳校时。发起 HTTP 请求、收到心跳时依次编号，较早请求的迟到响应不能覆盖新校时。外壳保存有效的电脑时间和接收时的 `performance.now()`，发送消息时加上单调经过的毫秒数。调整手机系统时间不改变校时顺序和采样年龄。切换设备后重新校时。读取 `state.now` 前先用 `Number.isFinite` 检查，兼容未校时的会话和旧外壳。插件自行声明的 `data.now` 仍按业务约定解释，例如充电站的采样时间以秒计。时间估算只用于显示和数据时效判断，设备授权由电脑核验。

刷新时继续渲染已有内容。采样报错、结果超过 256 KiB 或非空白名单没有匹配到任何有效字段时，框架保留同一已授权版本的上次有效数据并提示失败。下一次成功采样会清除提示。历史数据不会跨插件版本复用。连接状态 `online` 与采样状态 `status` 分开处理。

电脑在每次采样后筛选移动字段，即使当前没有手机连接也会保留最新有效结果。桌面手动检查脚本失败后仍会调用采样器并更新桌面，手机端单独标记本次刷新失败。连接写入较慢时，框架可能合并相邻的状态更新。页面应能直接渲染最新的完整 `fly:data`，不要依赖每次都会收到中间的 `refreshing` 状态。

## 从 iframe 发出请求

用 `parent.postMessage(message, "*")` 向父页发消息。框架从发送消息的窗口识别插件，不接收业务插件自行指定的目标 ID。只发送必要参数。

| 消息 | 行为 |
| --- | --- |
| `{type:"fly:open"}` | 打开本插件的详情页，需声明 `page` |
| `{type:"fly:resize",height:186}` | 建议高度，单位为 CSS 像素。卡片限制在 90–480，详情页限制在 240–1800 |
| `{type:"fly:refresh",requestId}` | 请求电脑重新采样。成功仅表示收到请求，新数据随 `fly:data` 到达。可省略 `requestId` |
| `{type:"fly:action",action,requestId,payload}` | 请求一次业务操作。只在用户明确点击且 `online` 为真、`actions` 包含对应操作时发送。父页显示参数并再次征求确认 |
| `{type:"fly:receipt",requestId,ok,message?,error?}` | 父页回复刷新或操作受理情况。按相同 `requestId` 关联。无效或未授权的消息可能直接被丢弃 |

每次操作使用新的 `crypto.randomUUID()`。操作 ID 使用 8–80 个英文字母、数字、下划线或短横线，不含业务信息。参数 `payload` 是最多 8 KiB 的 JSON 对象。若连接中断、回执缺失或结果不明，请先核对业务状态。不要排队、重连重发或自动重试。重连后框架重新获取电脑当前状态。

服务端在调用处理器之前按设备持久化请求 ID。授权有效期间，重复请求返回 HTTP 409，同一浏览器携有效 Cookie 重新配对时保留已用 ID。设备退出、授权撤销或过期后不再依赖这份记录。跨设备或跨授权的业务幂等检查由对应插件负责。

### 操作范围

| 桌面插件 ID | 可声明的操作 | 业务含义 |
| --- | --- | --- |
| `maa` | `setStage` | 提交一轮自选任务，示例 `{"tasks":["Fight","Infrast"],"fight":{"stage":"1-7","times":6,"series":1}}` |
| `maa` | `launch` | 单独启动 MAA 或 MuMu 12，只允许 `{"launch":"maa"}` 或 `{"launch":"vm"}` |
| `charger-monitor` | `reserve` | 开始空位提醒用 `{"armed":true,"stations":[0,2],"revision":"…" }`，结束用 `{"armed":false,"revision":"…"}` |

宿主通过 `mobileBridge` 的 `business.handlers` 注册操作，类型为 `Map`，键为 `<插件 ID>:<操作名>`。对应函数接收 `{payload, requestId, deviceId}`，自行核验业务参数与状态。服务端检查设备会话、授权的插件摘要、操作授权和处理器。处理器只调用预先约定的本机接口，禁止将前端参数解释为命令、程序路径、任意网络地址或通用 IPC 方法。

`setStage` 可按顺序选择 `Fight`、`Infrast`、`Recruit`、`Mall`、`Award`。仅选中 `Fight` 时传入 `fight`。关卡和材料须来自电脑提供的列表。药剂 `medicine` 和源石 `stone` 缺省为零，上限 999。指定次数 `times`、指定材料 `material:{id,count}` 中的数量取 1–999。代理倍率 `series` 取 0–10，0 为自动，固定倍率不可高于指定次数。客户端不得提交完整日常或命令路径。

`reserve` 必须使用当前快照的 `revision`。站点索引从零开始，限 1–100 个不同的当前关注站点。外壳按会话和插件摘要记录当前修订号的完整有序站点列表，以 `stationRefs` 识别各站，缺少代号时按名称核对。名称无效、数量或任一位置的站点身份改变后，立即取消开始排队的确认，当前修订号下禁止再次开始，列表恢复或 iframe 重建也不会解锁。提交前还须核对选中站点名称、登录与排队状态。结束已有排队只核对当前修订号和操作权限，无需选择站点。电脑会再次检查关注范围和版本。开始排队只开启现有空位监控，不会锁定充电口。

操作等待回执时，原样保存权限、延长期限或调整无关授权不影响本次回执。插件停用、换版、撤销动作后再恢复等情况会中断原授权，此时请在电脑端核对原操作，不自动重试。设备过期或撤销仍要求重新配对。

成功回执的 `outcome` 区分 `queued`（已入队）、`launch`（已发送启动请求）和 `applied`（电脑已更新排队状态）。用 SSE 的历史和当前状态核验执行结果。操作失败时仅返回通用提示，不向设备外发异常栈和本机路径。

### 验证建议

用两个插件分别验证仅卡片、仅详情页，再检查无效清单是否影响可用插件。手机首次打开应直接看到已有采样与时间。更新、断线和撤权分别检查自动刷新、禁止操作、移除已授权内容。框架的无窗口测试可运行 `npm run test:mobile`。真实手机的 HTTPS 配对、访问与撤权需要单独验证。
