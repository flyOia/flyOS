# Codex · codex

- 插件目录为 packages/codex/，主要入口有 quota.py、src/main/codex-notice.cjs、src/main/codex-complete.py。
- **最近变更**　电脑端完成通知改为可关闭的本地信号，保留已有偏好。
- **验证**　模拟完成事件和偏好恢复通过，测试未读取个人会话。
- **待验证和下一步**　在已有 notify 配置的机器上检查接入方式，避免覆盖用户原来的命令。
