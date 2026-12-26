#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
端口屏蔽表。

有些口是坏的，或者设备只有 8 个口但系统按 10 个算 —— 这些口永远不可能是"空位"，
留在总数里会让人白跑一趟。这里手动把它们从分母里剔掉。

存储：blocked.json
    {
      "example-device-a": ["05", "06"],
      "example-device-b": ["10"]
    }
键是设备的 stMac，值是端口号字符串（接口里 port 就是 "01".."10" 这种两位字符串）。
"""

from __future__ import annotations

import json
import os
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get("FLYOS_CHARGER_DATA") or os.path.join(os.path.dirname(HERE), "..", "..", "data", "plugins", "charger-monitor")
PATH = os.path.join(DATA_DIR, "blocked.json")
_lock = threading.RLock()


def _norm_port(p):
    """统一成接口里的两位字符串形式：1 / '1' / '01' 都变成 '01'。"""
    s = str(p).strip()
    if not s:
        return None
    if s.isdigit():
        return s.zfill(2)
    return s


def load():
    try:
        with open(PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            return {}
        out = {}
        for k, v in data.items():
            if isinstance(v, list):
                ports = sorted({_norm_port(p) for p in v if _norm_port(p)})
                if ports:
                    out[str(k)] = ports
        return out
    except FileNotFoundError:
        return {}
    except Exception:
        return {}


def save(data):
    tmp = f"{PATH}.{os.getpid()}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2, sort_keys=True)
        for attempt in range(12):
            try:
                os.replace(tmp, PATH)
                return
            except PermissionError:
                if attempt == 11:
                    raise
                import time
                time.sleep(0.04 * (attempt + 1))
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def get(dev_key):
    with _lock:
        return list(load().get(str(dev_key), []))


def set_ports(dev_key, ports):
    """整组覆盖某个设备的屏蔽端口。ports 传空数组就是全部恢复。"""
    key = str(dev_key)
    clean = sorted({_norm_port(p) for p in (ports or []) if _norm_port(p)})
    with _lock:
        data = load()
        if clean:
            data[key] = clean
        else:
            data.pop(key, None)
        save(data)
        return clean


def counts():
    """{devKey: 屏蔽数量}，给列表页做快速扣减。"""
    with _lock:
        return {k: len(v) for k, v in load().items()}
