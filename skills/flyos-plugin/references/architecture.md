# 宿主与插件分工

| 需求 | 先检查的文件 |
| --- | --- |
| 清单校验、采样、完整性检查 | plugins.cjs、check-plugin.cjs |
| 本地安装与数据目录 | local-plugin.cjs、layout.cjs |
| 授权、窗口、后台进程 | main.cjs、plugin-services.cjs |
| IPC 和通用卡片 | preload.cjs、widgets.tsx |
| 侧栏、页面和显示偏好 | rail.tsx、src.tsx、paper.tsx |
| 每日任务、通知和记事本 | daily.cjs、alerts.cjs、notify.py、notepad.cjs |

业务请求、平台适配和数据清洗留在插件内。运行副本在 plugins/<id>/，可变数据放在 data/plugins/<id>/。从已确认的安装根目录解析路径，开发目录和打包目录可能不同。不要从当前工作目录猜用户的数据位置。

公开宿主不会自动编译 packages 下的 TSX，也不会因为存在 services 目录而启动服务。检查 optional.tsx 与 main.cjs 的实际调用，区分已有实现、占位组件和需要额外构建的适配器。需要新增公共接口时限制允许的动作和参数，校验当前插件授权，并实现停用时的清理。禁止通过改授权文件或跳过摘要校验来接入。
