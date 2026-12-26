#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
采样历史，供界面折线图使用。

设计取舍：
- 只记「正在监控的电站」，不是全部 50 个车棚，否则一天几十万行没意义
- 同一电站数值未变时 55 秒内只落一条，5 秒刷新也不会把库刷爆
- SQLite + WAL，monitor.py（计划任务）和 gui_server.py（界面）可以同时写
- 默认保留 30 天，每次写入顺手清一次过期数据

对外的 API：
    record(items)              批量写入，自动去重
    query(hours, keys=None)    返回按电站分组的时间序列，已降采样
    prune(days)                清过期
"""

from __future__ import annotations

import os
import sqlite3
import wait_time
from contextlib import closing
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get("FLYOS_CHARGER_DATA") or os.path.join(os.path.dirname(HERE), "..", "..", "data", "plugins", "charger-monitor")
DB_PATH = os.path.join(DATA_DIR, "history.db")

MIN_GAP = 55          # 同一电站数值未变时的采样间隔（秒）
KEEP_DAYS = 30
MAX_POINTS = 360      # 单条曲线最多返回的点数，超出按桶平均


def _conn():
    c = sqlite3.connect(DB_PATH, timeout=10)
    c.execute("PRAGMA journal_mode=WAL")
    c.execute("PRAGMA synchronous=NORMAL")
    return c


def init():
    with closing(_conn()) as c, c:
        c.execute("""
            CREATE TABLE IF NOT EXISTS samples(
                ts    INTEGER NOT NULL,
                key   TEXT    NOT NULL,
                name  TEXT,
                site  TEXT,
                idle  INTEGER,
                busy  INTEGER,
                total INTEGER
            )""")
        c.execute("CREATE INDEX IF NOT EXISTS idx_ts ON samples(ts)")
        c.execute("CREATE INDEX IF NOT EXISTS idx_key_ts ON samples(key, ts)")


def record(items, source=None):
    """
    items: [{key, name, site, idle, busy, total}, ...]
    返回实际写入的条数。
    """
    if not items:
        return 0
    init()
    now = int(time.time())
    written = 0
    try:
        with closing(_conn()) as c, c:
            for it in items:
                key = str(it.get("key") or "")
                if not key:
                    continue
                last = c.execute(
                    "SELECT ts,idle,busy,total FROM samples WHERE key=? ORDER BY ts DESC,rowid DESC LIMIT 1", (key,)
                ).fetchone()
                stats = tuple(int(it.get(k) or 0) for k in ("idle","busy","total"))
                if last and now - last[0] < MIN_GAP and last[1:] == stats:
                    continue
                c.execute(
                    "INSERT INTO samples(ts,key,name,site,idle,busy,total) VALUES(?,?,?,?,?,?,?)",
                    (now, key, it.get("name"), it.get("site"),
                     int(it.get("idle") or 0), int(it.get("busy") or 0), int(it.get("total") or 0)),
                )
                written += 1
            c.execute("DELETE FROM samples WHERE ts < ?", (now - KEEP_DAYS * 86400,))
    except sqlite3.OperationalError:
        # 另一个进程正在写，这一轮跳过，下次再来
        return 0
    return written


def _downsample(points, max_points):
    n = len(points)
    if n <= max_points:
        return points
    bucket = n / float(max_points)
    out = []
    i = 0
    while i < n:
        chunk = points[i:i + max(1, int(bucket))]
        if not chunk:
            break
        avg_ts = sum(p[0] for p in chunk) / len(chunk)
        avg_v = sum(p[1] for p in chunk) / len(chunk)
        out.append([int(avg_ts), round(avg_v, 2)])
        i += max(1, int(bucket))
    return out


def query(hours=24, keys=None):
    """返回 {'series': [{key,name,site,points:[[ts,idle]],last,min,max,avg}], 'now': ts}"""
    init()
    now = int(time.time())
    since = now - int(hours * 3600)

    sql = "SELECT key,name,site,ts,idle FROM samples WHERE ts>=?"
    args = [since]
    if keys:
        ph = ",".join("?" * len(keys))
        sql += f" AND key IN ({ph})"
        args += list(keys)
    sql += " ORDER BY key, ts, rowid"

    rows = []
    try:
        with closing(_conn()) as c, c:
            rows = c.execute(sql, args).fetchall()
            forecasts = {key: wait_time.forecast(c, key, now) for key in {row[0] for row in rows}}
    except sqlite3.OperationalError:
        rows = []

    grouped = {}
    for key, name, site, ts, idle in rows:
        g = grouped.setdefault(key, {"key": key, "name": name, "site": site, "points": []})
        g["points"].append([ts, idle])
        if name:
            g["name"] = name
        if site:
            g["site"] = site

    series = []
    for g in grouped.values():
        pts = g["points"]
        vals = [p[1] for p in pts]
        series.append({
            "key": g["key"],
            "name": g["name"] or g["key"],
            "site": g["site"] or "",
            "points": _downsample(pts, MAX_POINTS),
            "forecast": forecasts.get(s["key"]),
            "last": vals[-1] if vals else None,
            "min": min(vals) if vals else None,
            "max": max(vals) if vals else None,
            "avg": round(sum(vals) / len(vals), 1) if vals else None,
        })

    series.sort(key=lambda s: (s["site"], s["name"]))
    return {"now": now, "since": since, "series": series}


if __name__ == "__main__":
    init()
    info = query(hours=24)
    print(f"数据库: {DB_PATH}")
    print(f"24 小时内 {len(info['series'])} 条曲线")
    for s in info["series"]:
        print(f"  {s['name']}: {len(s['points'])} 点, 最新 {s['last']}, 均值 {s['avg']}")
