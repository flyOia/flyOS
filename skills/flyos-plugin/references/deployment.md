# 校验与本地安装

在仓库根目录运行。以下命令以模板 ID 为例。

~~~powershell
node scripts/check-plugin.cjs packages/sample-status
node scripts/check-plugin.cjs packages/sample-status --sample
npm run check:plugins
~~~

第一步检查结构。第二步会真正执行采样，仅对已审查且允许执行的数据源使用。第三步检查所有包及目录名。若修改宿主，另跑 npm run check 和 npm run build。

需要试运行时，在独立开发副本中执行 npm run plugin:install -- sample-status，再运行 npm start，从插件管理中启用。安装器复制源码并核对摘要，遇到同名目录会停止。源码改动不会自动同步到已安装副本。更新前先停用、退出宿主并备份旧包和数据，在独立副本验证后再按用户要求替换。保留旧包以便回滚，变更后按界面提示重新授权。

验收至少覆盖首次加载、数据刷新、空状态、错误恢复、停用和重启。需要外部依赖时记录所需版本和配置项名称，避免展示真实值。
