"""Read local trends, or fetch measured power for one watched device."""
import sys, math
import json
import sqlite3
import time
from pathlib import Path

import os
base = Path(os.environ["FLYOS_ROOT"]) if "FLYOS_ROOT" in os.environ else next(d for d in Path(__file__).resolve().parents if (d / "plugins" / "charger-monitor").is_dir())
root = base / "plugins" / "charger-monitor" / "app"
data_dir = Path(os.environ.get("FLYOS_CHARGER_DATA", base / "data" / "plugins" / "charger-monitor"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
import queue_state
import wait_time


def trend(con, key, now, limit):
    # Split before reducing the series so missing samples never become a line.
    points = con.execute(
        "SELECT ts,idle FROM samples WHERE key=? AND ts BETWEEN ? AND ? "
        "AND idle>=0 AND idle<=total ORDER BY ts,rowid",
        (key, now-72*3600, now)).fetchall()
    if not points:
        return []
    groups = [[]]
    for ts, idle in points:
        group = groups[-1]
        if group and ts-group[-1][0] > 420:
            groups.append([])
            group = groups[-1]
        group.append((ts, idle))
    if len(points) <= limit:
        return groups
    # Keep both sides of changes and short peaks, with more detail near the present.
    step = max(1, len(points)*4//limit+1)
    result = []
    remaining = limit
    for group in reversed(groups):
        reduced = []
        for i in range(0,len(group),step):
            chunk = group[i:i+step]
            values = [v for t,v in chunk]
            for j in sorted({0,values.index(min(values)),values.index(max(values)),len(chunk)-1}):
                reduced.append(chunk[j])
        result.append(reduced[-remaining:])
        remaining -= len(reduced)
        if remaining <= 0:
            break
    return result[::-1]


def snapshot(folder):
    cfg = json.loads((data_dir / "config.json").read_text(encoding="utf-8-sig"))
    watch = cfg.get("watch", [])
    rows = []
    now = int(time.time())
    limit = max(8, min(2000, 9500//max(1,len(watch))))
    db = data_dir / "history.db"
    con = sqlite3.connect(db.as_uri()+"?mode=ro", uri=True, timeout=2) if db.exists() else None
    try:
        for i, w in enumerate(watch):
            key = str(w.get("id") or w.get("match"))
            row = con.execute("SELECT ts,name,idle,total FROM samples WHERE key=? ORDER BY ts DESC,rowid DESC LIMIT 1",
                              (key,)).fetchone() if con else None
            name = w.get("match") or f"关注站点 {i + 1}"
            if row:
                ts, label, idle, total = row
                stamp = time.strftime("%H:%M", time.localtime(ts))
                detail = f"{idle} / {total} 空闲 · {stamp}" if 0 <= time.time()-ts <= 420 else "数据已过期 · "+stamp
                recent = 0 <= time.time()-ts <= 420
                rows.append(dict(device=w.get("id"), label=label if label and label != key else name, detail=detail,
                                 forecast=wait_time.forecast(con, key, now) if recent and idle == 0 else None,
                                 idle=idle if recent else None, total=total, ts=ts,
                                 trend=trend(con,key,now,limit)))
            else:
                rows.append(dict(device=w.get("id"), label=name, detail="等待采样"))
    finally:
        if con:
            con.close()
    return dict(now=now,**queue_state.snapshot(cfg),
                label="排队中" if cfg.get("armed") else "未排队", items=rows,
                note=f"正在监控 {len(rows)} 个电站" if rows else "打开充电站监控，选择要关注的车棚")


def measure(folder, device):
    cfg = json.loads((data_dir / "config.json").read_text(encoding="utf-8-sig"))
    if not device or not any(str(item.get("id") or "") == device for item in cfg.get("watch", [])):
        return {"error": "该电站已移出监控"}
    import monitor, blocked
    rows = monitor.fetch_ports(cfg, device)
    if not rows or len({row["port"] for row in rows}) != len(rows):
        return {"error": "端口数据不完整，请重试"}
    mask = set(blocked.get(device))
    items = []
    for row in rows:
        state = ("已屏蔽" if row["port"] in mask else "停用" if row["isDisabled"]
                 else "充电中" if row["onLine"] == "1" else "空闲")
        try:
            watts = float(row["power"])
            if not math.isfinite(watts) or watts < 0:
                watts = None
        except (TypeError, ValueError):
            watts = None
        items.append(dict(port=row["port"], state=state, watts=watts, updated=row.get("updateTime")))
    return dict(items=items, sampled=int(time.time()))


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--ports":
        try:
            result = measure(root, sys.argv[2])
        except Exception:
            result = {"error": "功率读取失败，请检查监控登录和网络"}
    else:
        result = snapshot(root)
    print(json.dumps(result, ensure_ascii=False, separators=(",",":")))
