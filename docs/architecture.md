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
| [examples](../examples) | 静态 Hello 和只读磁盘余量示例 |
| [scripts](../scripts) · [assets](../assets) | 开发工具、通知客户端、图标源文件和发行打包 |
| [tests](../tests) · [skills](../skills) | 桌面启动测试和 Codex 开发规范 |

MAA 控制逻辑位于 [主进程适配层](../src/main/maa)，界面位于 [前端适配层](../src/renderer/maa)，[插件包](../packages/maa) 保存清单和调用外部程序的代码。当前主进程仍直接引用 MAA 授权策略，界面仍由宿主编译。普通插件优先使用清单、数据源和 HTML 详情页。

## 本地数据与发行

- 开发版从仓库根目录的 plugins/ 加载已安装副本。packages/ 里的源码改动不会自动同步。部分插件按约定使用 data/plugins/ 下的独立目录。
- [layout.cjs](../src/main/layout.cjs) 决定实际路径。普通模式使用 Electron userData 保存宿主状态，打包后在可执行文件旁查找 plugins/。使用 flyos.layout.json 的托管安装则从管理根目录读取 plugins/ 和 data/system/。
- 运行 `npm run pack` 会生成 Windows 发行目录，默认目标为 release/flyOS，已有目标时会停止。可用 `npm run pack -- release/test-build` 选择新目录。打包清单只包含宿主运行文件和 Hello 示例，不会收集本机安装的插件或个人数据。确认新版本可用后再单独发布 GitHub Release。
