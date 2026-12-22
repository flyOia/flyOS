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

在桌面端的「插件管理」中导入并启用 `examples/mobile-demo`，为手机授权「步行记录」。模拟值固定，手动刷新会更新采样时间。禁用或移除插件后，它会从手机上消失。重新启用相同版本、相同内容的插件可恢复原授权。插件内容变化会改变桌面摘要，需在桌面重新启用，并为手机重新配对授权。

同一浏览器再次配对时，服务器以当前有效 Cookie 识别旧会话。新配对成功后，旧会话及其全部实时连接立即失效，权限以这次勾选的范围为准。设备名称只作展示。换浏览器、清除 Cookie 或使用独立浏览器配置后，需要在电脑上另行撤销旧设备。

`POST /api/logout` 立即撤销请求中的会话并断开它的全部实时连接。只有配对成功的响应会写入 Cookie。退出响应不发送 `Set-Cookie`，避免延迟响应覆盖同一浏览器稍后建立的新会话。旧凭据即使仍保存在浏览器中，也已无法通过服务端验证。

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

**业务插件维护者负责在采样器中筛选并生成手机可见的顶层字段**，再用 `fields` 逐一声明。框架只读取这些字段，不解析点路径，也不展开嵌套对象。手机页面不能直接查询桌面服务。筛选时请去掉原始响应、内部链接、账号信息、凭据和本地路径。

| 现有业务结构 | 维护者需要做的适配 |
| --- | --- |
| 学习通的 `widgets.board.rows` 和 `widgets.pending.value` | 保留桌面对象，额外生成未交数量和剩余小时数 |
| MAA 的 `maa` 对象 | 只提取获准展示的任务状态、次数等标量，避免直接传递配置和日志 |
| 充电站仅声明启动入口 | 先提供只读采样器，提取可用端口数等摘要。只有启动入口时没有业务采样 |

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
| `status` | `waiting` 等待采样、`refreshing` 正在刷新、`ready` 已更新、`stale` 刷新失败且正在显示历史数据、`error` 刷新失败且没有历史数据 |
| `error` | 失败时的通用提示，省略原始异常和本地路径 |
| `online` | 与电脑的实时连接是否就绪。断线时禁止发起操作 |
| `actions` | 当前可请求的操作名数组。离线、无权限或没有业务处理器时为空 |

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
| `{type:"fly:receipt",requestId,ok,error?}` | 父页回复刷新或业务操作的结果。按相同 `requestId` 关联。无效或未授权的消息可能直接被丢弃 |

每次操作使用新的 `crypto.randomUUID()`。操作 ID 使用 8–80 个英文字母、数字、下划线或短横线，不含业务信息。参数 `payload` 是最多 8 KiB 的 JSON 对象。若连接中断、回执缺失或结果不明，请先核对业务状态。不要排队、重连重发或自动重试。重连后框架重新获取电脑当前状态。

服务端在调用处理器之前按设备持久化请求 ID。授权有效期间，重复请求返回 HTTP 409，同一浏览器携有效 Cookie 重新配对时保留已用 ID。设备退出、授权撤销或过期后不再依赖这份记录。跨设备或跨授权的业务幂等检查由对应插件负责。

### 操作范围

| 桌面插件 ID | 可声明的操作 | 业务含义 |
| --- | --- | --- |
| `maa` | `setStage` | 手动指定明日方舟刷关任务 |
| `charger-monitor` | `reserve` | 手动预约充电站 |

两个业务插件分别负责参数结构、执行逻辑和结果核验。默认宿主未注册真实操作处理器。需要接入时，由宿主在受信任代码中向 `mobileBridge` 传入 `handlers`，类型为 `Map`，键为 `<插件 ID>:<操作名>`。对应函数接收 `{payload, requestId, deviceId}`，自行核验业务参数与状态，成功才返回 `{ok:true}`。服务端还会检查设备会话、授权的插件摘要、操作授权和处理器是否存在。处理器只调用预先约定的本机接口，禁止将前端参数解释为命令、程序路径、任意网络地址或通用 IPC 方法。

### 验证建议

用两个插件分别验证仅卡片、仅详情页，再检查无效清单是否影响可用插件。手机首次打开应直接看到已有采样与时间。更新、断线和撤权分别检查自动刷新、禁止操作、移除已授权内容。框架的无窗口测试可运行 `npm run test:mobile`。真实手机的 HTTPS 配对、访问与撤权需要单独验证。
