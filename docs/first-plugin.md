# 动手做一张卡片

例如，想在批量处理视频前随时看到磁盘还剩多少空间。[磁盘余量示例](../examples/disk-free) 只有两个文件。

[status.py](../examples/disk-free/status.py) 负责取数。它只用 Python 标准库，读取插件所在磁盘的可用空间。

```python
import json
import shutil

free = shutil.disk_usage(".").free
print(json.dumps({"value": round(free / 1024**3, 1), "unit": "GiB"}))
```

[manifest.json](../examples/disk-free/manifest.json) 告诉 flyOS 每 60 秒运行一次脚本，把结果放进一张 2×2 的数字卡片。

```json
{
  "apiVersion": 1,
  "id": "disk-free",
  "name": "磁盘余量",
  "version": "1.0.0",
  "provider": { "type": "python", "entry": "status.py", "interval": 60 },
  "widgets": [
    { "id": "free", "name": "可用空间", "template": "metric", "size": "2x2" }
  ]
}
```

按[运行说明](../README.md#运行看板)准备好环境后，退出开发版看板，在仓库根目录运行一次以下命令。

```powershell
Copy-Item -Recurse examples/disk-free packages/disk-free
node scripts/check-plugin.cjs packages/disk-free --sample
npm run plugin:install -- disk-free
npm start
```

在「插件管理」里启用「磁盘余量」，再把「可用空间」加到首页。想换成压图队列？在自己的插件副本里，把取数逻辑换成统计待处理文件的数量，单位改成「张」，再给插件和卡片换个名字。展示和定时刷新仍由 flyOS 负责。
