#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
充电站空位监控（两级：站点 → 站点下的车棚/电站）

零第三方依赖，纯标准库。Python 3.8+。

用法
    python monitor.py --list           # 打印完整树状明细：每个站点下每个电站的 共/充/闲
    python monitor.py --dump           # 抓原始响应，定位字段路径（含第二级）
    python monitor.py --test-notify    # 测通知渠道
    python monitor.py --once           # 只跑一轮
    python monitor.py                  # 常驻轮询
"""

from __future__ import annotations

import argparse
import queue_state
import hashlib
import json
import math
import os
import random
import re
import ssl
import stat
import sys
import time
import urllib.error
import urllib.request
import uuid
from contextlib import contextmanager
from datetime import datetime

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get("FLYOS_CHARGER_DATA") or os.path.join(os.path.dirname(HERE), "..", "..", "data", "plugins", "charger-monitor")
DEFAULT_CFG = os.path.join(DATA_DIR, "config.json")
STATE_FILE = os.path.join(DATA_DIR, "state.json")
CFG_PATH = DEFAULT_CFG

DEFAULT_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.49(0x18003128) "
    "NetType/WIFI Language/zh_CN"
)

FREE_TOKENS = {0, "0", "free", "idle", "空闲", "闲置", "未使用", "available", None, False}


# ---------------------------------------------------------------- 基础工具


LOG_FILE = None


def log(msg: str) -> None:
    line = f"[{datetime.now():%Y-%m-%d %H:%M:%S}] {msg}"
    print(line, flush=True)
    if LOG_FILE:
        try:
            if os.path.exists(LOG_FILE) and os.path.getsize(LOG_FILE) > 5_000_000:
                os.replace(LOG_FILE, LOG_FILE + ".1")
            with open(LOG_FILE, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except Exception:
            pass


def dig(obj, path: str):
    if not path:
        return obj
    cur = obj
    for part in path.split("."):
        if not part:
            continue
        if isinstance(cur, list):
            if not part.lstrip("-").isdigit():
                return None
            idx = int(part)
            if idx >= len(cur) or idx < -len(cur):
                return None
            cur = cur[idx]
        elif isinstance(cur, dict):
            if part not in cur:
                return None
            cur = cur[part]
        else:
            return None
    return cur


def pick(d, keys, default=None):
    if not isinstance(d, dict):
        return default
    for k in keys:
        if k in d and d[k] is not None:
            return d[k]
    return default


def to_int(v, default=0) -> int:
    try:
        if isinstance(v, bool):
            return int(v)
        if isinstance(v, (int, float)):
            return int(v)
        s = str(v).strip()
        return int(float(s)) if s else default
    except Exception:
        return default


def to_float(v, default=None):
    try:
        return float(v)
    except Exception:
        return default


def fill(obj, ctx):
    """把 {stationId} 这类占位符替换掉，递归处理 dict / list。"""
    if isinstance(obj, str):
        for k, v in ctx.items():
            obj = obj.replace("{" + k + "}", str(v))
        return obj
    if isinstance(obj, dict):
        return {k: fill(v, ctx) for k, v in obj.items()}
    if isinstance(obj, list):
        return [fill(v, ctx) for v in obj]
    return obj


def is_free(val) -> bool:
    if isinstance(val, str):
        v = val.strip().lower()
        return v in {str(t).lower() for t in FREE_TOKENS}
    return val in FREE_TOKENS


# ---------------------------------------------------------------- HTTP


def http_request(url, method="GET", headers=None, body=None, timeout=15):
    headers = dict(headers or {})
    headers.setdefault("User-Agent", DEFAULT_UA)
    headers.setdefault("Accept", "application/json, text/plain, */*")

    data = None
    if body is not None:
        if isinstance(body, (dict, list)):
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers.setdefault("Content-Type", "application/json;charset=UTF-8")
        elif isinstance(body, str):
            data = body.encode("utf-8")
        else:
            data = body

    req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")
    except Exception as e:
        return -1, f"{type(e).__name__}: {e}"


def auth_failed(value):
    """Recognize explicit transport or provider status, not free-form error bodies."""
    if isinstance(value, dict):
        return any(str(value.get(key)) in ("401", "403") for key in ("code", "status", "statusCode"))
    if not isinstance(value, str):
        return False
    return any(value == code or value.startswith((code + ":", code + "：", code + " "))
               for code in ("HTTP 401", "HTTP 403"))


def call(cfg, spec, ctx_vals=None):
    """按 spec 发请求，返回 (ok, payload)。"""
    vals = dict(ctx_vals or {})
    url = fill(spec["url"], vals)
    body = fill(spec.get("body"), vals) if spec.get("body") is not None else None
    status, text = http_request(
        url,
        method=spec.get("method", "GET"),
        headers=fill(spec.get("headers", {}), vals),
        body=body,
        timeout=spec.get("timeout", cfg.get("timeout", 15)),
    )
    if status < 0:
        return False, f"网络层失败：{text}"
    if status >= 400:
        return False, f"HTTP {status}：{text[:400]}"
    try:
        payload = json.loads(text)
        if auth_failed(payload):
            return False, "HTTP 401"
        return True, payload
    except Exception:
        return False, f"响应不是 JSON（前 400 字）：{text[:400]}"


# ---------------------------------------------------------------- 解析


def norm_distance(val, unit):
    d = to_float(val)
    if d is None:
        return None
    if (unit or "km").lower() == "m":
        return round(d / 1000.0, 2)
    return d


def parse_items(cfg, payload, spec):
    """
    把任意一层响应解析成 [{name,total,busy,idle,distance,raw}]

    两种模式：
      aggregate —— 每项就是一个电站/桩组，自带 总台数 / 占用数
      devices   —— 每项是一个具体设备，按 group_keys 聚合成电站
    """
    path = spec.get("list_path", "data.list")
    raw = dig(payload, path)
    if isinstance(raw, dict):
        for v in raw.values():
            if isinstance(v, list):
                raw = v
                break
    if not isinstance(raw, list):
        return []

    mode = (spec.get("mode") or "auto").lower()
    if mode == "auto":
        has_total = any(
            isinstance(it, dict) and pick(it, spec.get("total_keys", [])) is not None for it in raw[:5]
        )
        mode = "aggregate" if has_total else "devices"

    name_keys = spec.get("name_keys", ["name"])
    distance_keys = spec.get("distance_keys", ["distance"])
    total_keys = spec.get("total_keys", ["totalCount", "deviceCount", "total"])
    busy_keys = spec.get("busy_keys", ["chargingCount", "useCount", "busy"])
    idle_keys = spec.get("idle_keys", ["idleCount", "freeCount", "idle"])

    out = []

    if mode == "aggregate":
        online_keys = spec.get("online_keys", [])
        unit = spec.get("distance_unit", "km")
        key_keys = spec.get("key_keys", ["stMac", "deviceBindId", "areaId", "id"])
        for it in raw:
            if not isinstance(it, dict):
                continue
            total = to_int(pick(it, total_keys, 0))
            busy = to_int(pick(it, busy_keys, 0))
            idle_raw = pick(it, idle_keys)
            idle = to_int(idle_raw) if idle_raw is not None else max(0, total - busy)
            offline = False
            if online_keys:
                on = pick(it, online_keys)
                if on is not None and to_int(on) == 0:
                    offline = True
                    idle = 0  # 设备离线，端口不可用
            out.append(
                {
                    "name": str(pick(it, name_keys, "") or "").strip(),
                    "key": str(pick(it, key_keys, "") or ""),
                    "total": total,
                    "busy": busy,
                    "idle": idle,
                    "offline": offline,
                    "distance": norm_distance(pick(it, distance_keys), unit),
                    "raw": it,
                }
            )
        return out

    # devices 模式：按电站名分组
    group_keys = spec.get("group_keys", ["stationName", "siteName", "subStationName", "name"])
    status_keys = spec.get("status_keys", ["status", "state"])
    key_keys = spec.get("key_keys", ["stMac", "id"])
    unit = spec.get("distance_unit", "km")
    groups = {}
    for it in raw:
        if not isinstance(it, dict):
            continue
        gname = str(pick(it, group_keys, "") or "").strip() or "未分组"
        g = groups.setdefault(
            gname,
            {"name": gname, "key": str(pick(it, key_keys, "") or ""),
             "total": 0, "busy": 0, "idle": 0, "distance": None, "raw": it},
        )
        g["total"] += 1
        st = pick(it, status_keys)
        if is_free(st):
            g["idle"] += 1
        else:
            g["busy"] += 1
        if g["distance"] is None:
            g["distance"] = norm_distance(pick(it, distance_keys), unit)
    return list(groups.values())


def fetch_ports(cfg, dev):
    from urllib.parse import urlsplit, quote
    dev = quote(str(dev), safe="")
    st2 = cfg.get("stage2") or {}
    base = "{0.scheme}://{0.netloc}".format(urlsplit(st2.get("url", "")))
    if not base.startswith("http"):
        raise RuntimeError("config 里 stage2.url 不是合法地址")

    headers = dict(st2.get("headers") or {})
    headers.pop("Content-Type", None)
    status, text = http_request(
        f"{base}/devicelists/port/getDevicePortStatus/{dev}", "GET", headers, None, 5)
    if status < 0:
        raise RuntimeError(text)
    if status >= 400:
        raise RuntimeError(f"HTTP {status}")

    js = json.loads(text)
    if auth_failed(js):
        raise RuntimeError("HTTP 401")
    rows = js.get("data") or []
    out = []
    for r in rows:
        if not r.get("port") or str(r.get("onLine")) not in ("0", "1"):
            raise ValueError("端口状态不完整")
        out.append({
            "port": str(r.get("port") or "").zfill(2),
            "onLine": str(r.get("onLine") or "0"),
            "isDisabled": int(r.get("isDisabled") or 0),
            "power": r.get("power"),
            "current": r.get("current"),
            "kwh": r.get("quantityOfElectricity"),
            "updateTime": r.get("updateTime"),
        })
    out.sort(key=lambda x: x["port"])
    return out


def apply_blocked(nodes, cfg, reader=fetch_ports):
    """Count only usable ports. Never infer that a masked port was idle."""
    import blocked
    masks = blocked.load()
    watched = {str(w.get("id") or w.get("match") or "") for w in cfg.get("watch", [])}
    for n in nodes:
        key = str(n.get("key") or "")
        mask = set(masks.get(key, []))
        if not key or not (mask or key in watched or n.get("name") in watched):
            continue
        raw = n["raw_total"] = n.get("total", 0)
        try:
            ports = reader(cfg, key)
            ids = {x["port"] for x in ports}
            if not ports or len(ids) != len(ports) or (raw and len(ports) != raw):
                raise ValueError("端口数量不匹配")
            if any(x.get("onLine") not in ("0", "1") for x in ports):
                raise ValueError("未知端口状态")
            valid = [x for x in ports if x["port"] not in mask and not x.get("isDisabled")]
            busy = sum(x["onLine"] == "1" for x in valid)
            n.update(raw_total=len(ports), blocked=len(ids & mask), total=len(valid),
                     busy=busy, idle=0 if n.get("offline") else len(valid)-busy, port_source="ports",
                     free_ports=[] if n.get("offline") else [x["port"] for x in valid if x["onLine"]=="0"])
        except (OSError, RuntimeError, ValueError, TypeError, KeyError, AttributeError) as exc:
            if auth_failed(str(exc)):
                n["login_required"] = True
            # A failed detail request must not cause a false vacancy notification.
            n.update(blocked=len(mask), total=max(0, raw-len(mask)), idle=0, port_source="unknown")
    return nodes


def collect(cfg):
    """抓完所有层级，返回站点树。"""
    ok, p1 = call(cfg, cfg["endpoint"])
    if not ok:
        return False, p1, []

    sites = parse_items(cfg, p1, cfg.get("parse", {}))
    for s in sites:
        s.setdefault("children", [])

    st2 = cfg.get("stage2") or {}
    if not st2.get("enabled"):
        return True, p1, sites

    id_keys = st2.get("id_keys", ["stationId", "siteId", "id"])
    spec2 = {
        "url": st2["url"],
        "method": st2.get("method", "POST"),
        "headers": st2.get("headers", cfg.get("endpoint", {}).get("headers", {})),
        "body": st2.get("body"),
        "timeout": st2.get("timeout", 15),
    }
    pspec2 = st2.get("parse") or cfg.get("parse", {})
    # 二级响应里通常没有距离字段，关掉，避免覆盖
    pspec2 = {**pspec2, "distance_keys": []}

    filters = [f for f in (st2.get("filter") or []) if f]
    max_sites = to_int(st2.get("max_sites", 0), 0)
    fetched = 0

    for s in sites:
        if filters and not any(f in s["name"] for f in filters):
            continue
        if max_sites and fetched >= max_sites:
            break
        sid = pick(s["raw"], id_keys)
        if sid is None:
            continue
        s["id"] = sid
        ctx = {
            "stationId": sid,
            "siteId": sid,
            "id": sid,
            "areaName": s["name"],
            "siteName": s["name"],
            "name": s["name"],
            "areaId": sid,
        }
        ok2, p2 = call(cfg, spec2, ctx)
        fetched += 1
        if not ok2:
            s["error"] = str(p2)[:120]
            continue
        s["stage2_checked"] = True
        s["children"] = parse_items(cfg, p2, pspec2)
        apply_blocked(s["children"], cfg)
        if s["children"]:
            s["total"] = sum(c["total"] for c in s["children"])
            s["busy"] = sum(c["busy"] for c in s["children"])
            s["idle"] = sum(c["idle"] for c in s["children"])

    return True, p1, sites


# ---------------------------------------------------------------- 规则


def iter_candidates(sites):
    """产出 (site, sub_or_None)。没有二级时 sub 为 None。"""
    for s in sites:
        if s.get("children"):
            for c in s["children"]:
                yield s, c
        else:
            yield s, None


def matches(rule, site, sub):
    target = (rule.get("target") or "any").lower()
    if target == "site" and sub is not None:
        return False
    if target == "sub" and sub is None:
        return False

    node = sub or site
    if node.get("offline") or node.get("port_source") == "unknown":
        return False

    rid = rule.get("id")
    if rid:
        # 按设备 id 精确匹配（同一站点下可能有重名电站）
        # 注意：这里只做「是不是这一台」，阈值判断必须继续往下走
        if str(node.get("key") or "") != str(rid):
            return False
    else:
        kw = (rule.get("match") or "").strip()
        if kw:
            hay = f"{site['name']} {sub['name']}" if sub else site["name"]
            if kw not in hay:
                return False
        elif not rule.get("match_all"):
            return False

    max_d = to_float(rule.get("max_distance_km"))
    if max_d is not None:
        d = site.get("distance")
        if d is not None and d > max_d:
            return False

    return to_int(node.get("idle", 0)) >= to_int(rule.get("min_idle", 1), 1)


def evaluate(cfg, sites, force=False):
    """返回 {site_name: [hit, ...]}，按站点聚合。"""
    hits = {}
    selected = cfg.get("armed_stations") if cfg.get("armed") else None
    for site, sub in iter_candidates(sites):
        for rule in cfg.get("watch", []):
            if selected is not None and queue_state.watch_key(rule) not in selected:
                continue
            if matches(rule, site, sub):
                hits.setdefault(site["name"], []).append(
                    {"site": site, "sub": sub, "idle": to_int((sub or site).get("idle", 0))}
                )
                break
    return hits


def dedupe(cfg, state, hits, force=False):
    """按站点做冷却，返回真正要提醒的 {site_name: [...]}。"""
    # 排队模式用单独的、更短的冷却：等位时空位可能一分钟内就被抢走
    if cfg.get("armed"):
        cooldown = to_int(cfg.get("armed_cooldown_seconds", 90), 90)
    else:
        cooldown = to_int(cfg.get("cooldown_seconds", 900), 900)
    now = time.time()
    fresh = {}
    for sname, items in hits.items():
        # Keep reserved metadata distinct even if a provider reuses its name.
        if sname in ("_login_required", "_auth_revision", "_auth_alert_ts", "_last_run"):
            continue
        last = to_float(state.get(sname), 0) or 0
        if not force and now - last < cooldown:
            left = int(cooldown - (now - last))
            log(f"  {sname}：命中 {len(items)} 个电站，冷却中（{left}s 后可再提醒）")
            continue
        fresh[sname] = items
        state[sname] = now
    return fresh


# ---------------------------------------------------------------- 通知


def notify_windows(title, body):
    """Windows 托盘气泡通知，不需要装任何东西。"""
    if sys.platform != "win32":
        return
    import base64
    import subprocess

    ps = (
        "Add-Type -AssemblyName System.Windows.Forms\n"
        "Add-Type -AssemblyName System.Drawing\n"
        "$n = New-Object System.Windows.Forms.NotifyIcon\n"
        "$n.Icon = [System.Drawing.SystemIcons]::Information\n"
        "$n.Visible = $true\n"
        "$n.ShowBalloonTip(15000, @'\n" + title + "\n'@, @'\n" + body + "\n'@, "
        "[System.Windows.Forms.ToolTipIcon]::Info)\n"
        "Start-Sleep -Seconds 10\n"
        "$n.Dispose()\n"
    )
    enc = base64.b64encode(ps.encode("utf-16-le")).decode("ascii")
    try:
        subprocess.Popen(
            ["powershell", "-NoProfile", "-WindowStyle", "Hidden", "-EncodedCommand", enc],
            creationflags=0x08000000,
        )
    except Exception as e:
        log(f"Windows 通知失败：{e}")


def notify_flyos(title, body):
    """Atomically enqueue a plain-text notice even if the dashboard is offline."""
    from pathlib import Path
    import uuid
    target = os.getenv("FLYOS_CHARGER_INBOX")
    if target:
        folder = Path(target)
        if not folder.is_absolute():
            raise ValueError("通知目录必须为绝对路径")
    else:
        # Standalone command-line use outside the host.
        profile = os.getenv("FLYOS_PROFILE_DIR")
        if profile and not Path(profile).is_absolute():
            raise ValueError("个人目录必须为绝对路径")
        folder = (Path(profile) / "data" / "system" if profile else Path(os.environ["APPDATA"]) / "flyOS") / "inbox"
    folder.mkdir(parents=True, exist_ok=True)
    temp = folder / (uuid.uuid4().hex + ".tmp")
    # Raw authentication failures may include sensitive response data.
    if "登录态" in title:
        body = "请打开充电站监控检查登录状态。"
    payload = {"app": "充电站监控", "title": str(title)[:150], "body": str(body)[:4000]}
    temp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    temp.replace(temp.with_suffix(".json"))


def send_bark(n,title,body):
    import urllib.parse
    from http.client import HTTPSConnection
    url=urllib.parse.urlsplit(n["bark_url"].strip().rstrip("/"))
    if url.scheme!="https" or not url.hostname:
        raise ValueError("invalid Bark URL")
    data=urllib.parse.urlencode({"title":title,"body":body,"group":n.get("bark_group") or "充电桩",
        "ttl":600,"level":n.get("bark_level","timeSensitive"),"sound":"bell"}).encode()
    conn=HTTPSConnection(url.hostname,url.port or 443,timeout=12)
    try:
        conn.request("POST",url.path+("?"+url.query if url.query else ""),data,
                     {"Content-Type":"application/x-www-form-urlencoded; charset=utf-8"})
        response=conn.getresponse()
        if response.status!=200 or str(json.loads(response.read(65536)).get("code"))!="200":
            raise RuntimeError("Bark rejected request")
    finally:
        conn.close()


def notify_all(cfg, title, body):
    outcome={"flyos":False,"bark":None}
    if "登录态" in title:
        body="请打开充电站监控检查登录状态。"
    if any(os.getenv(k) for k in ("FLYOS_CHARGER_INBOX", "FLYOS_PROFILE_DIR", "APPDATA")):
        try:
            notify_flyos(title, body)
            outcome["flyos"]=True
        except Exception as exc:
            log(f"flyOS 通知写入失败：{type(exc).__name__}")
    n = cfg.get("notify", {})
    for ch in n.get("channels", ["console"]):
        try:
            if ch == "console":
                log(f"*** {title}")
                for line in body.splitlines():
                    log(f"    {line}")
                if sys.platform == "win32":
                    try:
                        import winsound

                        winsound.MessageBeep(0x00000040)
                    except Exception:
                        pass
            elif ch == "windows":
                notify_windows(title, body)
            elif ch == "wecom" and n.get("wecom_webhook"):
                http_request(
                    n["wecom_webhook"],
                    "POST",
                    {"Content-Type": "application/json"},
                    {"msgtype": "text", "text": {"content": f"{title}\n{body}"}},
                )
            elif ch == "bark" and n.get("bark_url"):
                outcome['bark']=False
                send_bark(n,title,body)
                outcome['bark']=True
            elif ch == "serverchan" and n.get("serverchan_url"):
                http_request(
                    n["serverchan_url"],
                    "POST",
                    {"Content-Type": "application/json"},
                    {"title": title, "desp": body},
                )
            elif ch == "dingtalk" and n.get("dingtalk_webhook"):
                http_request(
                    n["dingtalk_webhook"],
                    "POST",
                    {"Content-Type": "application/json"},
                    {"msgtype": "text", "text": {"content": f"{title}\n{body}"}},
                )
            elif ch == "telegram":
                tg = n.get("telegram", {})
                if tg.get("bot_token") and tg.get("chat_id"):
                    http_request(
                        f"https://api.telegram.org/bot{tg['bot_token']}/sendMessage",
                        "POST",
                        {"Content-Type": "application/json"},
                        {"chat_id": tg["chat_id"], "text": f"{title}\n{body}"},
                    )
        except Exception as e:
            log(f"通知渠道 {ch} 发送失败：{type(e).__name__}")
    return outcome


def vacancy_label(item, brief=False):
    node = item["sub"] or item["site"]
    ports = node.get("free_ports", [])
    if not ports:
        return f"{node['name']} · 空闲 {item['idle']} 个"
    where = "、".join(ports[:2] if brief else ports)
    tail = f"等 {len(ports)} 个空位" if brief and len(ports)>2 else "空闲"
    return f"{node['name']} · {where} 号口{tail}"


def vacancy_title(items):
    suffix = f"（另有 {len(items)-1} 站）" if len(items)>1 else ""
    return vacancy_label(items[0], True) + suffix


def build_message(items):
    lines = [items[0]["site"]["name"]]
    if len(items)>1 or len((items[0]["sub"] or items[0]["site"]).get("free_ports", []))>2:
        lines.extend(vacancy_label(it) for it in items)
    lines.append(f"采样于 {datetime.now():%H:%M:%S}")
    return "\n".join(lines)


# ---------------------------------------------------------------- 状态


class StateError(RuntimeError):
    """The monitor cannot safely determine consent or the last notification."""


_seen = set()
_pending = {}  # A failed write must not lift a denial in this process.


def _unique(pairs):
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError("duplicate state key")
    return data


def _validate(state):
    if not isinstance(state, dict):
        raise ValueError("invalid state")
    for key, value in state.items():
        if key == "_login_required":
            if isinstance(value, bool):  # older installations
                continue
            if not isinstance(value, list) or not all(isinstance(v, str) and v for v in value):
                raise ValueError("invalid authorization state")
        elif key == "_auth_revision":
            if type(value) is not int or value < 0:
                raise ValueError("invalid revision")
        elif type(value) not in (int, float) or not math.isfinite(value) or value < 0:
            raise ValueError("invalid cooldown")


def load_state():
    try:
        try:
            st = os.lstat(STATE_FILE)
        except FileNotFoundError:
            # A nonempty lock file records an established store across restarts.
            try:
                established = os.lstat(STATE_FILE + ".lock").st_size > 0
            except FileNotFoundError:
                established = False
            if established or STATE_FILE in _seen:
                raise
            return {}
        _seen.add(STATE_FILE)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            raise ValueError("invalid state file")
        with open(STATE_FILE, "r", encoding="utf-8-sig") as f:
            state = json.load(f, object_pairs_hook=_unique)
        _validate(state)
        return state
    except (OSError, ValueError, OverflowError, RecursionError) as exc:
        _seen.add(STATE_FILE)
        raise StateError("充电站状态暂不可读，请检查 state.json") from exc


@contextmanager
def edit_state():
    # The standalone monitor and desktop GUI can be separate processes.
    # Lock a stable sibling because saving replaces the state file itself.
    try:
        with open(STATE_FILE + ".lock", "a+b") as lock:
            if os.name == "nt":
                import msvcrt
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            state = load_state()
            original = state.copy()
            yield state
            if state != original:
                _validate(state)
                save_state(state, expected=original)
            if STATE_FILE in _seen and not os.fstat(lock.fileno()).st_size:
                lock.write(b"1")
                lock.flush()
    except OSError as exc:
        raise StateError("充电站状态暂不可写，请稍后重试") from exc


def auth_scope(kind, key):
    return kind + ":" + hashlib.sha256(str(key).encode("utf8")).hexdigest()


def _denials():
    # One immutable marker per failed write. Clearing one must never remove a
    # concurrent denial. The filename contains only a scope (opaque ID) and nonce.
    folder = STATE_FILE + ".denied"
    try:
        if not stat.S_ISDIR(os.lstat(folder).st_mode):
            raise StateError("授权恢复目录无效")
        entries = {}
        for name in os.listdir(folder):
            match = re.fullmatch(r"(sites|(?:devices|ports)-[a-f0-9]{64})\.([a-f0-9]{32})", name)
            if match:
                entries[os.path.join(folder, name)] = match[1].replace("-", ":", 1)
        return entries
    except FileNotFoundError:
        return {}
    except OSError as exc:
        raise StateError("无法核对待保存的授权状态") from exc


def begin_auth_check():
    if _pending.get(STATE_FILE) or _denials():
        record_auth(None)
    return load_state().get("_auth_revision", 0)


def record_auth(started, accepted=(), rejected=()):
    pending = _pending.setdefault(STATE_FILE, set())
    pending.update(rejected)
    try:
        markers = _denials()
        pending.update(markers.values())
        result = _commit_auth(started, accepted, pending)
    except StateError:
        if rejected:
            try:
                folder = STATE_FILE + ".denied"
                os.makedirs(folder, exist_ok=True)
                for scope in rejected:
                    name = scope.replace(":", "-") + "." + uuid.uuid4().hex
                    with open(os.path.join(folder, name), "xb"):
                        pass
            except OSError:
                pass  # Retain the denial in memory if the whole directory is unavailable.
        raise
    pending.clear()
    for marker in markers:
        try:
            os.unlink(marker)
        except FileNotFoundError:
            pass
        except OSError as exc:
            raise StateError("授权记录尚未完成恢复") from exc
    return result


def _commit_auth(started, accepted, pending):
    # Every denial invalidates checks already in flight, even if a later
    # request successfully revalidates the same scope before they finish.
    with edit_state() as state:
        revision = state.get("_auth_revision", 0)
        fresh = started == revision and not pending
        old = state.get("_login_required", [])
        prior = set(old) if isinstance(old, list) else ({"legacy"} if old else set())
        denied = prior.difference(accepted if fresh else ()).union(pending)
        if pending:
            state["_auth_revision"] = revision + 1
        if denied != prior:
            if denied:
                state["_login_required"] = sorted(denied)
            else:
                state.pop("_login_required", None)
    return fresh, denied != prior


def access_status():
    try:
        state = load_state()
        denied = bool(state.get("_login_required") or _pending.get(STATE_FILE) or _denials())
    except StateError:
        return {"stateUnavailable": True, "loginRequired": False}
    return {"stateUnavailable": False, "loginRequired": denied}


def reserve_notifications(cfg, hits, force=False):
    # Reserve only actual vacancies, before contacting any notification service.
    with edit_state() as state:
        if state.get("_login_required") or _pending.get(STATE_FILE) or _denials():
            return {}
        real = {key: [item for item in rows if to_int(item.get("idle", 0)) > 0] for key, rows in hits.items()}
        return dedupe(cfg, state, {k: rows for k, rows in real.items() if rows}, force)


def save_state(state, expected=None):
    tmp = f"{STATE_FILE}.{os.getpid()}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2, allow_nan=False)
            f.flush()
            os.fsync(f.fileno())
        # Windows 上杀软可能短暂占用目标文件，os.replace 抛 WinError 5，退避重试
        for attempt in range(12):
            try:
                if expected is not None and load_state() != expected:
                    raise StateError("充电站状态已更改，请重新读取")
                os.replace(tmp, STATE_FILE)
                _seen.add(STATE_FILE)
                return
            except PermissionError:
                if attempt == 11:
                    raise
                time.sleep(0.04 * (attempt + 1))
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


# ---------------------------------------------------------------- 输出


def print_tree(cfg, sites):
    for s in sites:
        dist = f"{s['distance']}km" if s.get("distance") is not None else "-"
        head = f"{s['name']}"
        if s.get("children"):
            head += f"　共{s.get('total', 0)} 充{s.get('busy', 0)} 闲{s.get('idle', 0)}"
        elif s.get("idle") is not None:
            head += f"　闲{s['idle']}"
        print(f"\n[{head}]  {dist}")
        if s.get("error"):
            print(f"    二级请求失败：{s['error']}")
            continue
        for c in s.get("children", []):
            mark = "●" if c["idle"] > 0 else "○"
            print(f"   {mark} {c['name']:<24} 共{c['total']:<3} 充{c['busy']:<3} 闲{c['idle']}")
        if not s.get("children") and not s.get("error"):
            print("   （没有二级数据，看 parse 配置对不对）")


# ---------------------------------------------------------------- 主流程


def record_history(cfg, sites):
    """把监控中电站的当前空位数落一份到 history.db，供界面画折线。"""
    try:
        import history
    except Exception:
        return

    watch_keys = {str(w.get("id") or "") for w in cfg.get("watch", []) if w.get("id")}
    if not watch_keys:
        return

    items = []
    for site in sites:
        children = site.get("children") or []
        if children:
            for d in children:
                k = str(d.get("key") or "")
                if k in watch_keys and d.get("port_source") != "unknown":
                    items.append({
                        "key": k, "name": d.get("name"), "site": site.get("name"),
                        "idle": d.get("idle", 0), "busy": d.get("busy", 0), "total": d.get("total", 0),
                    })
        else:
            k = str(site.get("key") or "")
            if k in watch_keys:
                items.append({
                    "key": k, "name": site.get("name"), "site": site.get("name"),
                    "idle": site.get("idle", 0), "busy": site.get("busy", 0), "total": site.get("total", 0),
                })
    if items:
        history.record(items)


def poll_scopes(cfg, sites):
    accepted, rejected = {"sites"}, set()
    complete = True
    for site in sites:
        devices = auth_scope("devices", site.get("name", ""))
        if site.get("error"):
            complete = False
            if auth_failed(site["error"]):
                rejected.add(devices)
            continue
        if site.get("children"):
            accepted.add(devices)
        for child in site.get("children", []):
            key = child.get("key")
            device = auth_scope("ports", key) if key else devices
            if child.get("login_required"):
                rejected.add(device)
            elif child.get("port_source") == "ports" and key:
                accepted.add(device)
            if child.get("port_source") == "unknown":
                complete = False
    watched = {auth_scope("ports", w["id"]) for w in cfg.get("watch", []) if w.get("id")}
    if complete and not rejected and (not cfg.get("stage2", {}).get("enabled") or
            (watched and watched.issubset(accepted))):
        accepted.add("legacy")
    return accepted, rejected, complete


def read_config():
    with open(CFG_PATH, "r", encoding="utf-8") as f:
        return json.load(f)


def run_round(cfg, state, force=False, verbose=False, refresh=None):
    started = begin_auth_check()
    ok, payload, sites = collect(cfg)
    original = cfg
    if refresh:
        current = refresh()
        if any(cfg.get(k) != current.get(k) for k in ("stage2", "endpoint")):
            return load_state(), {}
        cfg = current
    if not ok or auth_failed(payload):
        if auth_failed(payload):
            record_auth(started, rejected={"sites"})
            with edit_state() as current:
                alert = time.time() - current.get("_auth_alert_ts", 0) > 3600
                if alert:
                    current["_auth_alert_ts"] = time.time()
            if alert:
                notify_all(cfg, "充电桩监控：登录态可能失效", "请检查充电站授权")
        log("请求失败，请检查网络或站点授权")
        return load_state(), {}

    if not sites:
        log("没解析出站点，检查 parse.list_path")
        return state, {}

    log(f"抓到 {len(sites)} 个站点、{sum(len(s.get('children', [])) for s in sites)} 个电站")
    if verbose:
        print_tree(cfg, sites)

    accepted, rejected, _ = poll_scopes(cfg, sites)
    fresh_auth, _ = record_auth(started, accepted, rejected)
    if not fresh_auth or rejected or any(access_status().values()):
        return load_state(), {}
    # Keep scoped denials, but never apply an earlier observation to a
    # replacement queue, even if it started in the same second.
    if cfg != original or (refresh and refresh() != original):
        return load_state(), {}
    record_history(cfg, sites)
    hits = evaluate(cfg, sites)

    if not cfg.get("armed"):
        # 排队模式没开：只采集数据，不打扰
        if hits:
            log(f"  有 {sum(len(v) for v in hits.values())} 个电站符合条件，但「排队模式」没开，不提醒")
        else:
            log("  目标电站暂时没有空位")
        return load_state(), hits

    if refresh and refresh() != original:
        return load_state(), {}
    fresh = reserve_notifications(cfg, hits, force)
    for real in fresh.values():
        if any(access_status().values()) or (refresh and refresh() != cfg):
            break
        notify_all(cfg, vacancy_title(real), build_message(real))

    if not fresh:
        log("  有命中但都在冷却期内" if hits else "  排队中：目标电站暂时没有空位")

    return load_state(), hits


def cmd_list(cfg):
    ok, payload, sites = collect(cfg)
    if not ok:
        print(payload, file=sys.stderr)
        return 1
    print_tree(cfg, sites)
    hits = evaluate(cfg, sites)
    print("\n按当前 watch 规则命中的电站：")
    if not hits:
        print("  （无）")
    for sname, items in hits.items():
        print(f"  [{sname}]")
        for it in items:
            sub = it["sub"]
            print(f"    - {sub['name'] if sub else '整站'}：闲 {it['idle']}")
    return 0


def cmd_dump(cfg):
    ok, payload, _ = collect(cfg)
    levels = []
    ok1, p1 = call(cfg, cfg["endpoint"])
    if not ok1:
        print(p1, file=sys.stderr)
        return 1
    levels.append(("一级（站点列表）", p1))
    st2 = cfg.get("stage2") or {}
    if st2.get("enabled"):
        sites = parse_items(cfg, p1, cfg.get("parse", {}))
        if sites:
            sid = pick(sites[0]["raw"], st2.get("id_keys", ["stationId", "id"]))
            ok2, p2 = call(
                cfg,
                {
                    "url": st2["url"],
                    "method": st2.get("method", "POST"),
                    "headers": st2.get("headers", {}),
                    "body": st2.get("body"),
                },
                {"stationId": sid, "siteId": sid, "id": sid},
            )
            levels.append((f"二级（站点 {sid} 下的电站）", p2 if ok2 else {"error": p2}))

    out_path = os.path.join(os.path.dirname(DEFAULT_CFG), "raw_response.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump({k: v for k, v in levels}, f, ensure_ascii=False, indent=2)

    for title, payload_lv in levels:
        print(f"\n===== {title} =====")
        text = json.dumps(payload_lv, ensure_ascii=False, indent=2)
        print(text[:4000])
        guesses = []
        stack = [("", payload_lv)]
        seen = 0
        while stack and seen < 400:
            seen += 1
            path, node = stack.pop()
            if isinstance(node, dict):
                for k, v in node.items():
                    np = f"{path}.{k}" if path else k
                    low = k.lower()
                    if any(t in low for t in ("idle", "free", "left", "surplus", "count", "num", "total", "status", "name")):
                        guesses.append(f"{np} = {v!r}")
                    stack.append((np, v))
            elif isinstance(node, list) and node:
                stack.append((f"{path}.0", node[0]))
        if guesses:
            print("\n关键字段候选：")
            for g in guesses[:25]:
                print("  " + g)
    print(f"\n完整响应已存到 {out_path}")
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-c", "--config", default=DEFAULT_CFG)
    ap.add_argument("--list", action="store_true", help="打印树状明细并退出")
    ap.add_argument("--dump", action="store_true", help="打印原始响应并猜字段")
    ap.add_argument("--once", action="store_true", help="只跑一轮")
    ap.add_argument("--test-notify", action="store_true", help="发测试通知")
    ap.add_argument("-v", "--verbose", action="store_true", help="每轮都打印明细")
    ap.add_argument("--force", action="store_true", help="忽略冷却强制提醒")
    ap.add_argument("--log", default=None, help="同时写日志到文件（pythonw 后台运行时用）")
    args = ap.parse_args()

    if args.log:
        global LOG_FILE
        LOG_FILE = os.path.abspath(args.log)

    if not os.path.exists(args.config):
        print(f"找不到配置文件 {args.config}，先复制 config.example.json 改名。", file=sys.stderr)
        return 2
    global CFG_PATH, STATE_FILE
    CFG_PATH = os.path.abspath(args.config)
    STATE_FILE = os.path.join(os.path.dirname(CFG_PATH), "state.json")
    cfg = read_config()

    if args.dump:
        return cmd_dump(cfg)
    if args.list:
        return cmd_list(cfg)
    if args.test_notify:
        notify_all(cfg, "充电桩监控：通知测试", f"看到这条说明通知链路正常。\n{datetime.now():%Y-%m-%d %H:%M:%S}")
        log("测试通知已发出")
        return 0

    if args.once:
        run_round(cfg, load_state(), force=args.force, verbose=args.verbose, refresh=read_config)
        return 0

    interval = to_int(cfg.get("poll_seconds", 120), 120)
    jitter = to_int(cfg.get("jitter_seconds", 20), 20)
    log(f"开始轮询，间隔 {interval}s（±{jitter}s 抖动），Ctrl+C 停止")
    while True:
        try:
            run_round(read_config(), load_state(), force=args.force, verbose=args.verbose, refresh=read_config)
            args.force = False
        except KeyboardInterrupt:
            log("已停止")
            return 0
        except Exception as e:
            log(f"本轮异常：{type(e).__name__}: {e}")
        time.sleep(max(10, interval + random.randint(-jitter, jitter)))


if __name__ == "__main__":
    sys.exit(main())
