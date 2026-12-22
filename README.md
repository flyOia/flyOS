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

## 插件源码

[packages](packages) 下每个目录对应一个插件。宿主和插件共用同一个 Git 仓库。插件市场尚未实现。

在仓库根目录执行以下命令，先校验全部插件，再安装一个本地副本。

~~~powershell
npm run check:plugins
npm run plugin:install -- codex
npm start
~~~

安装会复制到 plugins/，已有同名目录时会停止。请在 packages/ 中开发，运行配置放在 data/ 下。启用前请阅读插件代码，尤其是涉及本地会话、网络请求、通知和启动程序的部分。

| 目录 | 功能与依赖 |
| --- | --- |
| codex | 从本机 Codex 会话日志读取额度 |
| deepseek | DeepSeek Harness 用量和提醒。余额查询使用本机授权，关闭方法见 quota.py |
| ai-quota | AI 额度汇总界面及服务适配器 |
| charger-monitor | 充电站看板。本地复制 app/config.example.json 到 data/plugins/charger-monitor/config.json 后自行填写坐标和授权，按需启用第二级查询。手动启动 app/gui_server.py |
| dorm-ddns | 阿里云 DDNS。更新脚本需要阿里云 Python SDK、个人 RAM 配置以及 FLYOS_DDNS_DOMAIN、FLYOS_GATEWAY、FLYOS_GATEWAY_MAC。执行更新可能修改根域 A 记录 |
| flclash | 订阅余量和网络面板，需要本机 FlClash |
| homework | 学习通作业，需要 Edge、Playwright 和环境变量 FLYOS_HOMEWORK_URL 指定学校门户首页 |
| maa | MAA 与模拟器适配源码。需另行安装应用、编译 MaaControl 并配置托管目录和实例 |
| soundswitch | 音频控制与混音器源码。编译说明和第三方许可见 services/mixer |

清单校验仅检查插件结构。宿主默认不会加载 packages 中的原生服务或编译专用界面，部分集成仍需开发者接入。第三方应用、账号、证书和运行数据均不随仓库分发。

## 许可

采用 [MIT + No Claude (MITNC-1.0)](LICENSE)，对 Anthropic 等指定主体有限制。请在使用和分发前阅读许可全文。[许可原文来源](https://github.com/the-shop/mitnc)

第三方源文件保留各自许可，详见 [SoundRelay 声明](packages/soundswitch/services/mixer/NOTICE.txt)。
