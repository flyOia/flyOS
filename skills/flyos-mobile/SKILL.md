---
name: flyos-mobile
description: 为 flyOS 业务插件新增或修改手机看板的首页组件、详情页、数据字段与操作声明，检查移动清单和授权边界。用于明确涉及 flyOS Mobile 的开发与排查。
---

# flyOS Mobile 插件接入

在用户指定的 flyOS 仓库中读取 `packages/flyos-mobile/docs/mobile-v1.md`，按 `packages/flyos-mobile/schemas/mobile.schema.json` 检查清单。版本以目标仓库为准。开发示例见 `examples/mobile-demo/`。仅在需要新增桌面插件时再读 `skills/flyos-plugin/references/plugin-api.md`。

1. 先判断需要卡片、详情页还是两者。保留桌面清单和已有采样，业务插件源码写在 `packages/<id>/`，移动清单独立写入 `mobile/manifest.json`。不要覆盖已安装副本或运行数据。
2. 只声明手机需要的脱敏采样字段。遇到嵌套对象时，参照 `examples/mobile-homework/provider.py` 在采样器中生成顶层摘要，保留原有桌面数据。使用 `mobile/public/` 内自包含 HTML 或按 v1 规范声明资源并引用。按父页发送的 `fly:data` 更新页面。刷新中或失败时保留有效数据和原时间，分别处理零值、无数据和断线。检查消息来源，避免将业务字符串当作 HTML。
3. 默认只读。涉及手动预约或刷关时，检查宿主是否已为该插件注册对应的受信任处理器。由用户确认操作，按请求 ID 处理回执。结果不明时核对业务状态，重连不重发。不要为插件新增通用命令或直连本地服务的入口。
4. 在仓库根目录运行 `node scripts/check-mobile.cjs packages/<id>`。框架变更还要运行 `npm run test:mobile`。用模拟数据检查卡片和详情页，只对已审查的采样器使用 `--sample`。交付时区分清单校验、无窗口测试和真机 HTTPS 验证，说明实际覆盖范围。
