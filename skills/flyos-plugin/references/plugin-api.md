# flyOS 插件协议 v1

## 从最小示例开始

复制 [模板目录](../assets/plugin-template/manifest.json) 的整个父文件夹到活动扫描目录之外。示例只有一个静态列表，可直接校验，无需网络或 Python。新建项目时修改目录名、插件 ID、名称和组件 ID，接入真实数据后再交付。升级已有项目时保持原有 ID。

## 清单约束

- 根目录使用 UTF-8 `manifest.json`。`apiVersion` 为数字 1，`id` 匹配 `^[a-z][a-z0-9_-]{0,47}$`，`name` 非空，`version` 建议显式填写。`widgets` 至少一项。
- 每个组件显式设置稳定且唯一的 `id`，使用 ASCII 字母、数字、下划线或短横线。填写 `name`、`template` 和 `size`。尺寸为 `1x1` 到 `8x4`，实际排版由容器决定。
- 每个插件最多 100,000 个文件、5 GiB（5,368,709,120 字节）。清单、图标、内嵌 HTML 各自最多 5 MiB。禁止符号链接和目录联接。完整程序及第三方依赖放在 plugins/<id>/app/，清单可声明 "application": true。app/ 内的 node_modules 和 .venv 随包校验，其他位置忽略这两类目录。忽略 .git 和 __pycache__。入口文件使用包内相对路径。根级 `icon` 支持 png、svg、jpg、ico。
- 启动入口用 `"launch":{"type":"url","url":"https://example.org"}` 或 `"launch":{"type":"file","path":"start.cmd"}`。文件必须在包内。脚本按自身目录解析路径并正确处理空格。打开 URL 不会启动本地服务。

## 数据源与视图

一个插件共用一个 `provider`。返回 JSON 对象，多视图优先用 `{"widgets":{"summary":{"items":[{"label":"名称","detail":"说明"}]}}}`。渲染器按组件 ID 取值，找不到时回退到顶层对象。单视图可直接返回对应字段。

| 模板 | 数据或入口 |
| --- | --- |
| `metric` | `value`、`unit` |
| `progress` | 剩余或完成比例 `value`，0 至 100，明确标明方向 |
| `chart` | `values` 数字数组，按时间升序，当前柱图最多显示最后 60 项 |
| `list` | `items` 为字符串数组或含 `label` 和 `detail` 的对象数组 |
| `html` | `entry` 指向包内单文件 HTML |
| `icon` | 需要根级 `launch`，用于入口 |

通用展示字段包括 `label`、`note`、`error`。错误消息只提供可操作的简短原因。缺失值不填零，空列表仍传 `items: []`。明确时间单位、数据时点、来源和有效期限。

| provider | 最小用法与限制 |
| --- | --- |
| `static` | 从 `data` 直接读取对象，适合静态内容和预览 |
| `python` | `{"type":"python","entry":"status.py","interval":60}`。工作目录为插件根，调用 `python -B -X utf8`，10 秒超时，标准输出只写一个 JSON 对象，诊断写入标准错误 |
| `http` | `{"type":"http","url":"http://127.0.0.1:8910/status","interval":60}`。仅本机回环 HTTP GET，拒绝重定向，8 秒超时 |

动态响应上限 256 KiB。`interval` 单位为秒，默认 60，最小 5。根据来源限制选择刷新频率。状态变化与事件发送交给业务进程处理，采样只读。

## HTML 沙箱

脚本和样式内联，使用本地渲染，不依赖网络、Node、父窗口 DOM 或文件系统。数据通过宿主单向消息到达，使用 `textContent` 展示外部文本。

```js
window.addEventListener("message", event => {
  if (event.source !== parent || event.data?.type !== "fly:data") return
  const data = event.data.data
  document.querySelector("main").textContent = data?.error || data?.label || "暂无数据"
})
```

宿主使用 `src/main/plugins.cjs` 解析与采样、`src/renderer/widgets.tsx` 渲染、`src/main/main.cjs` 校验自定义协议与访问权限。遇到差异先核对目标发行版。

## 完整应用插件

清单继续使用 apiVersion 1。将下列字段合并进原清单，保留原有 ID、入口和 widgets。

    "application": true,
    "runtimeFiles": ["app/config/state.json", "app/debug/latest.log"]

- 程序、DLL、资源与运行依赖放 app/，脚本以自身路径定位，启动时设置工作目录。优先把可写状态放 data/plugins/<id>，日志放 logs/<id>。第三方程序必须原地写的纯数据才逐个列入 runtimeFiles。该字段可省略，最多 128 个精确相对路径，限 app 下 config、debug、logs、cache、data 中的 log、txt、json、bak。使用正斜杠。不支持通配符。不得放入脚本、启动指令或影响执行的配置。
- 声明的运行数据仍计入体积和数量，变动不改变授权摘要，不能用作启动、采样或页面入口。新增或更新程序及其他受保护文件会触发重新授权。不能修改 enabled.json 绕开确认。分层校验采用文件摘要与整包摘要。小型旧包默认沿用旧算法。
## 优先复用 detail

在清单根级添加 "detail": "status"，同时声明 id 为 status、template 为 html 的组件，并提供包内 HTML 文件。启用后 src/renderer/src.tsx 会收集详情页，src/renderer/rail.tsx 生成导航入口，标题取组件名称。可参考 packages/dorm-ddns/manifest.json。仅新增这种页面时无需硬编码侧栏分支。

可选 refreshEntry 指向包内 Python 脚本。宿主手动调用时传入 --trigger manual，标准输出最后一行写 JSON 结果。保持刷新只读，单独授权任何写操作。
