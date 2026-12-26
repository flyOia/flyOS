"""Read the current subscription without treating a failed read as zero usage."""
import json
import os
import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path


def amount(value):
    if isinstance(value, str) and value.isascii() and value.isdecimal():
        value = int(value)
    if type(value) is not int or not 0 <= value <= 2**53 - 1:
        raise ValueError("invalid byte count")
    return value


def read():
    root = Path(os.environ["APPDATA"]) / "com.follow/clash"
    prefs = json.loads((root / "shared_preferences.json").read_text("utf-8"))
    key = json.loads(prefs["flutter.config"])["currentProfileId"]
    empty = {"status": "unconfigured", "note": "当前配置未提供额度"}
    if key is None or key == "":
        return empty
    uri = (root / "database.sqlite").as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=1)) as db:
        raw, updated = db.execute(
            "select subscription_info,last_update_date from profiles where id=?", (key,)
        ).fetchone()
    info = json.loads(raw or "{}")
    total = amount(info.get("total", 0))
    if not total:
        return empty
    used = amount(amount(info["upload"]) + amount(info["download"]))
    stamp = datetime.fromtimestamp(updated / (1000 if updated > 1e11 else 1)).strftime("%m/%d %H:%M") if updated else ""
    return dict(status="ready", value=min(100, round(100 * used / total, 1)), used=used, total=total, stamp=stamp,
                note=f"{used/2**30:.2f} / {total/2**30:g} GiB · 订阅快照")


try:
    result = {"widgets": {"quota": read()}}
except (OSError, sqlite3.Error, ValueError, TypeError, KeyError, OverflowError, AttributeError):
    message = "暂时无法读取订阅信息"
    result = {"error": message, "widgets": {"quota": {"status": "error", "note": message}}}
print(json.dumps(result))
