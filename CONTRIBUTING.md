# 协作指南

先在 [Issues](https://github.com/flyOia/flyOS/issues) 找任务或提交需求。明确要解决的场景、预期行为和验收方法。涉及多人协作时，在 Issue 中说明自己负责哪一部分。

## 从最新主线开始

已有未提交改动时，先在自己的分支保存。以下示例适用于有写入权限的协作者。通过 Fork 开发时，从上游最新 main 创建分支，再推送到自己的 Fork。

```powershell
git switch main
git pull --ff-only origin main
git switch -c feat/example-widget
npm ci
npm start
```

阅读[目录和运行关系](docs/architecture.md)。需要模拟手机、充电站和 MAA 时，用[开发沙盒](docs/developer.md)。宿主改动放 src/，插件改动放 packages/。安装副本、用户数据和打包结果不进入源码提交。

## 提交和评审

```powershell
npm test
git status --short
git add -p
git diff --cached
git commit -m "Add example widget"
git push -u origin HEAD
```

新文件请逐个用 git add 加入。`npm run check` 通过根目录的 [tsconfig.json](tsconfig.json) 检查 src/ 和 packages/ 下的 TypeScript，包括尚未接入宿主的插件界面。`npm run check:plugins` 校验插件目录和清单。`npm test` 依次运行以上两项检查、移动清单校验、[手机看板无窗口测试](docs/mobile.md)、桌面、授权、队列与更新回归、两个示例采样和前端构建。涉及窗口或目录变更时，用 npm start 检查实际页面。新增运行文件时同步维护 scripts/runtime-files.json，构建后运行 `npm run pack -- --check`，Windows 上另运行 npm run pack。修改插件后更新 docs/handoffs 里的对应交接记录。请勿对未审查的插件执行采样。

向 main 提交 PR，写明关联 Issue、可复现的验证步骤和未验证项。部分实现写 `Refs #1`，全部完成才使用自动关闭关键词。评审后合并。同步主线时在自己的分支执行 `git fetch origin` 和 `git merge origin/main`，不要强推共享分支。

.gitignore 只影响未跟踪文件。检查暂存内容，尤其是示例配置、截图、日志、密钥、设备标识、个人目录和第三方二进制文件。
