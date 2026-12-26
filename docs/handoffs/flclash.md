# FlClash · flclash

- **2026-12-25 第八阶段**　复查手机投影落后一轮时的失败回退。同版本较新的成功零读数会替换旧缓存，显示实际成功时间。见 `tests/state-integration.test.cjs`。未读取真实订阅。

- **2026-12-24 第七阶段**　已修复旧版仅返回失败说明时，手机和健康中心仍判定为正常的问题。`quota.py` 明确区分无额度、有效零用量和读取失败。`plugins.cjs` 兼容旧输出，`business.cjs` 只投影有效用量。失败保留同一授权版本最近的成功时间，首次失败显示不可用。已通过 `tests/sample-quota.py` 的临时数据库和 `tests/sample-validation.test.cjs` 的移动端及健康中心验证。未读取真实订阅。

- 插件目录为 packages/flclash/，主要入口有 quota.py、services/flclash.py、mobile/public/index.html。
- **最近变更**　增加已授权的连接数与流量概况，控制器离线时仍可查看订阅快照。
- **验证**　字段投影和移动清单测试通过。
- **待验证和下一步**　需要 Windows 订阅与运行中的客户端验证端口、权限及连接数。
