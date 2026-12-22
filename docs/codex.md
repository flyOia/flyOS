# 使用 Codex Skill

可选的 [$flyos-plugin](../skills/flyos-plugin/SKILL.md) 帮助 Codex 选择卡片模板、接入侧栏、检查插件和验证部署。运行看板无需安装 Skill。

在仓库根目录运行以下 PowerShell 命令。已有同名 Skill 时命令会停止，避免覆盖私人版本。

```powershell
$homeDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$skillsDir = Join-Path $homeDir 'skills'
$target = Join-Path $skillsDir 'flyos-plugin'
if (Test-Path -LiteralPath $target) { throw '已存在 flyos-plugin，请先检查已有版本' }
New-Item -ItemType Directory -Force -Path $skillsDir | Out-Null
Copy-Item -LiteralPath './skills/flyos-plugin' -Destination $target -Recurse
```

在仓库中开启新的 Codex 会话，试试下面的请求。

> 使用 $flyos-plugin 在 packages/sample-status 中创建一个静态列表插件，显示两条示例待办。运行清单检查和示例采样，不安装到我的看板。
