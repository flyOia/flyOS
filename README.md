# flyOS

面向 Windows 的个人桌面看板。用卡片组织本机信息、便签和快捷入口，支持定时任务、桌面通知和本地插件。

## 从源码运行

在 Windows 上安装 Node.js 24 和 Python 3，确保终端可以运行 python。使用独立的开发目录。

```powershell
git clone https://github.com/flyOia/flyOS.git
cd flyOS
npm ci
npm run check
npm start
```

首次启动会将 Hello 示例复制到 plugins/hello。可在插件管理中启用，查看静态指标、图表和 HTML 卡片。只启用你信任的插件，脚本和启动器可以在本机执行程序。

## 开发与协作

- 宿主入口为 main.cjs，React 入口为 src.tsx。插件清单解析和采样逻辑在 plugins.cjs。
- 参考 examples/hello 编写插件，运行 `node check-plugin.cjs examples/hello --sample` 检查示例。
- 请先 Fork，再从 main 创建功能分支，提交前运行 `npm run check` 和 `npm run build`，然后发起 Pull Request。界面改动请附脱敏截图。
- 请勿提交本地插件、个人配置、证书、日志或其他运行数据。

## 当前范围

本仓库提供桌面宿主和 Hello 示例。部分专用卡片和 MAA 适配代码仍保留在宿主中，对应的外部服务、应用及私人插件未随仓库提供。这些功能不可独立使用。optional.tsx 为缺少原生集成时的界面占位组件。

计划后续通过插件市场从 GitHub 下载插件，本版仅支持本地插件。

## 许可

采用 [MIT + No Claude (MITNC-1.0)](LICENSE)，对 Anthropic 等指定主体有限制。请在使用和分发前阅读许可全文。[许可原文来源](https://github.com/the-shop/mitnc)
