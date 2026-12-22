import json
import shutil

free = shutil.disk_usage(".").free
print(json.dumps({"value": round(free / 1024**3, 1), "unit": "GiB"}))
