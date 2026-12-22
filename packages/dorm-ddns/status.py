"""Read-only status provider for flyOS and other local plugins.

No network, credential, SDK, or write access happens in this process.  The
scheduled updater refreshes status.json/subdomains.json atomically.
"""
from pathlib import Path
import json
import sys
import time

import ddns_monitor as monitor

data = monitor.data_dir()
state = data / "status.json"
ROOT_SUCCESS = ("已同步", "已新增 A 记录")


def _root_state():
    value = monitor.read_json(state, {})
    return value if isinstance(value, dict) else {}


def _root_success(s):
    ts = s.get("last_success")
    if ts:
        return ts, s.get("last_success_checked") or monitor.now_text(ts)
    if s.get("message") in ROOT_SUCCESS and s.get("timestamp"):
        return s["timestamp"], s.get("checked") or monitor.now_text(s["timestamp"])
    return None, None


def build_summary(s, view, now=None):
    now = time.time() if now is None else now
    counts = view.get("counts") or monitor._counts([])
    ip = s.get("ip") or "未确认"
    if not s:
        root_detail = "等待检查"
    else:
        root_detail = s.get("message") or "等待检查"
        if now - float(s.get("timestamp") or 0) >= monitor.EXPIRE_AFTER:
            root_detail = "数据过期 · " + root_detail
    if not view.get("available"):
        sub_detail = "暂无检查数据"
        if view.get("last_error"):
            sub_detail += " · " + str(view["last_error"])
    elif view.get("expired"):
        sub_detail = "缓存过期 · 上次 共 %d · 异常 %d · 待确认 %d" % (
            counts.get("total", 0), counts.get("abnormal", 0), counts.get("pending", 0))
    else:
        sub_detail = "共 %d · 异常 %d · 待确认 %d" % (
            counts.get("total", 0), counts.get("abnormal", 0), counts.get("pending", 0))
    root_ts, root_text = _root_success(s)
    candidates = [(float(ts), txt) for ts, txt in [(root_ts, root_text), (view.get("generated_at"), view.get("generated_at_text"))] if ts]
    last_success, last_text = max(candidates, key=lambda x: x[0]) if candidates else (None, None)
    return {
        "label": s.get("domain") or monitor.DOMAIN,
        "ip": s.get("ip"),
        "root_message": s.get("message"),
        "root_checked": s.get("checked"),
        "total": counts.get("total", 0),
        "abnormal": counts.get("abnormal", 0),
        "pending": counts.get("pending", 0),
        "normal": counts.get("normal", 0),
        "paused": counts.get("paused", 0),
        "propagating": counts.get("propagating", 0),
        "subdomains_available": bool(view.get("available")),
        "subdomains_expired": bool(view.get("expired")),
        "last_success": last_success,
        "last_success_text": last_text or "—",
        "items": [
            {"label": "本地公网 IPv4", "detail": ip},
            {"label": "根域名同步", "detail": root_detail},
            {"label": "子域名状态", "detail": sub_detail},
            {"label": "最后成功检查", "detail": last_text or "—"},
        ],
    }


def widgets(now=None):
    s = _root_state()
    view = monitor.freshness_view(monitor.read_json(data / "subdomains.json"), monitor.read_json(data / "monitor-state.json", {}), now=now)
    return {"widgets": {"summary": build_summary(s, view, now=now), "subdomains": view}}


if __name__ == "__main__":
    argv = sys.argv[1:]
    s = _root_state()
    view = monitor.freshness_view(monitor.read_json(data / "subdomains.json"), monitor.read_json(data / "monitor-state.json", {}))
    if "--subdomains" in argv:
        print(json.dumps(view, ensure_ascii=False, separators=(",", ":")))
    elif "--json" in argv:
        result = dict(s)
        result["subdomains"] = monitor.subdomain_summary(view)
        print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    else:
        print(json.dumps({"widgets": {"summary": build_summary(s, view), "subdomains": view}}, ensure_ascii=False, separators=(",", ":")))
