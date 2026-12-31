# flyOS

在本仓库工作前，请阅读并遵循 [agent.md](agent.md) 中的项目协作指南。该文件统一维护源码入口、数据隔离、无窗口测试和交接要求。

## macOS 浏览器自动化测试

- 优先使用 Playwright 自带的 Chromium。
- 必须使用 Microsoft Edge 时，保留浏览器进程原有的用户主目录 `HOME`，不要将其指向临时目录。使用独立的临时浏览器数据目录，由 Playwright 自动创建或在直接启动时通过 `--user-data-dir` 指定，并启用 `--use-mock-keychain`。
- 禁止在自动化测试中使用个人浏览器配置文件。
