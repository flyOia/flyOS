#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
充电桩监控 · 本地图形界面

启动：
    python gui_server.py
然后浏览器自动打开 http://127.0.0.1:8777

界面能力：
    · 下拉框切换充电站（全部站点）
    · 列出该站点下所有车棚/电站的 共 / 充 / 闲
    · 点卡片上的按钮，把某个电站加入/移出监控
    · 改阈值、冷却时间，立即写回 config.json
    · 使用本地配置的令牌，界面右上角显示状态
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse, urlsplit

HERE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get("FLYOS_CHARGER_DATA") or os.path.join(os.path.dirname(HERE), "..", "..", "data", "plugins", "charger-monitor")
sys.path.insert(0, HERE)

import monitor  # noqa: E402
import history  # noqa: E402
import blocked  # noqa: E402
import queue_state  # noqa: E402

CFG_PATH = os.path.join(DATA_DIR, "config.json")
WEB_DIR = os.path.join(HERE, "web")
PORT = 8777

_lock = threading.RLock()  # 保护 config.json 的「读-改-写」全过程
_sites_cache = {"ts": 0.0, "data": []}


def load_cfg():
    with open(CFG_PATH, "r", encoding="utf-8") as f:
        return json.load(f)


def save_cfg(cfg):
    # 临时文件名带 线程id，避免并发写同一个 .tmp 互相踩踏
    tmp = f"{CFG_PATH}.{os.getpid()}.{threading.get_ident()}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(cfg, f, ensure_ascii=False, indent=2)
        # Windows 上杀软/索引服务会短暂持有句柄，os.replace 抛 WinError 5，退避重试
        for attempt in range(12):
            try:
                os.replace(tmp, CFG_PATH)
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


def mutate_cfg(fn):
    """在锁内完成 读 → 改 → 写，fn 接收并就地修改 cfg，返回其结果。"""
    with _lock:
        cfg = load_cfg()
        result = fn(cfg)
        save_cfg(cfg)
        return cfg, result


def on_change():
    pass


def set_armed(data):
    with _lock:
        cfg = load_cfg()
        result = queue_state.update(cfg, data)
        if result["armed"]:
            require_access(cfg)
            if not cfg.get("stage2", {}).get("enabled") and any(
                    cfg["watch"][i].get("target") == "sub" for i in result["selected"]):
                raise ValueError("请在配置中启用二级站点监控")
        save_cfg(cfg)
    on_change()
    return dict(ok=True, **result)


def bark_status(cfg):
    n=cfg.get('notify') or {}
    value=(n.get('bark_url') or '').strip().rstrip('/')
    return {'saved':bool(value),'enabled':bool(value and 'bark' in n.get('channels',[])),
            'suffix':value[-4:] if len(value.rsplit('/',1)[-1])>8 else ''}


def spec2_of(cfg):
    st2 = cfg.get("stage2") or {}
    return {
        "url": st2["url"],
        "method": st2.get("method", "POST"),
        "headers": st2.get("headers", {}),
        "body": st2.get("body"),
        "timeout": st2.get("timeout", 15),
    }, (st2.get("parse") or cfg.get("parse", {}))


def token_configured(cfg):
    header = cfg.get("stage2", {}).get("headers", {}).get("Authorization", "")
    return isinstance(header, str) and header.startswith("Bearer ") and bool(header[7:].strip()) and "PASTE_TOKEN" not in header


def access_status(cfg):
    status = monitor.access_status()
    if not token_configured(cfg):
        status["loginRequired"] = True
    return status


def token_ok(cfg):
    return not any(access_status(cfg).values())


def require_access(cfg):
    status = access_status(cfg)
    if status["stateUnavailable"]:
        raise ValueError("充电站状态暂不可读，请检查 state.json 后重试")
    if status["loginRequired"]:
        raise ValueError("请检查充电站授权，等待验证成功后再开始排队")


auth_scope = monitor.auth_scope


def begin_auth_check():
    with _lock:
        return monitor.begin_auth_check()


def record_auth(cfg, started, *, accepted=(), rejected=()):
    with _lock:
        current = load_cfg()
        if current.get("stage2") != cfg.get("stage2") or current.get("endpoint") != cfg.get("endpoint"):
            return False
        if rejected:
            _sites_cache.update(ts=0.0, data=[])
            _dev_cache.clear()
            _port_cache.clear()
        fresh, changed = monitor.record_auth(started, accepted, rejected)
    if changed:
        on_change()
    return fresh


def get_sites(cfg, force=False):
    with _lock:
        if not force and time.time() - _sites_cache["ts"] < 30 and _sites_cache["data"]:
            return _sites_cache["data"]
        started = begin_auth_check()
    ok, payload = monitor.call(cfg, cfg["endpoint"])
    if not ok:
        if monitor.auth_failed(payload):
            record_auth(cfg, started, rejected={"sites"})
            raise RuntimeError("站点授权失效，请更新令牌")
        raise RuntimeError(str(payload))
    sites = monitor.parse_items(cfg, payload, cfg.get("parse", {}))
    with _lock:
        if not record_auth(cfg, started, accepted={"sites"} if sites else ()):
            return []
        _sites_cache.update(ts=time.time(), data=sites)
        return sites


_dev_cache = {}     # site -> (ts, devices)，5 秒刷新时挡住重复的上游请求
DEV_TTL = 4.0


def get_devices(cfg, area_name, force=False):
    with _lock:
        hit = _dev_cache.get(area_name)
        if not force and hit and time.time() - hit[0] < DEV_TTL:
            return hit[1]

    spec2, pspec2 = spec2_of(cfg)
    pspec2 = {**pspec2, "distance_keys": []}
    ctx = {
        "areaName": area_name, "siteName": area_name, "name": area_name,
        "stationId": area_name, "siteId": area_name, "id": area_name,
    }
    scope = auth_scope("devices", area_name)
    started = begin_auth_check()
    ok, payload = monitor.call(cfg, spec2, ctx)
    if not ok:
        if monitor.auth_failed(payload):
            record_auth(cfg, started, rejected={scope})
            raise RuntimeError("站点授权失效，请更新令牌")
        raise RuntimeError(str(payload))
    devs = monitor.parse_items(cfg, payload, pspec2)
    monitor.apply_blocked(devs, cfg, lambda cfg, key: get_ports(cfg, key, force))
    if any(d.get("login_required") for d in devs):
        # get_ports recorded the specific device whose request failed.
        raise RuntimeError("站点授权失效，请更新令牌")
    with _lock:
        if not record_auth(cfg, started, accepted={scope} if devs else ()):
            return []
        _dev_cache[area_name] = (time.time(), devs)
        return devs


_port_cache = {}


def get_ports(cfg, dev, force=False):
    """拉某台设备的每个端口状态。GET /devicelists/port/getDevicePortStatus/<stMac>"""
    scope = auth_scope("ports", dev)
    with _lock:
        hit = _port_cache.get(dev)
        if not force and hit and time.time() - hit[0] < DEV_TTL:
            return hit[1]
        started = begin_auth_check()

    try:
        out = monitor.fetch_ports(cfg, dev)
    except RuntimeError as exc:
        if monitor.auth_failed(str(exc)):
            record_auth(cfg, started, rejected={scope})
        raise
    valid = out and len({port["port"] for port in out}) == len(out)
    with _lock:
        if not record_auth(cfg, started, accepted={scope} if valid else ()):
            return []
        _port_cache[dev] = (time.time(), out)
        return out


def record_watched(cfg, site_name, devices):
    """把当前站点里、正在监控的那几个电站写进历史。"""
    watch_keys = {str(w.get("id") or "") for w in cfg.get("watch", []) if w.get("id")}
    if not watch_keys:
        return 0
    items = []
    for d in devices:
        k = str(d.get("key") or "")
        if k in watch_keys and d.get("port_source") != "unknown":
            items.append({
                "key": k, "name": d.get("name"), "site": site_name,
                "idle": d.get("idle", 0), "busy": d.get("busy", 0), "total": d.get("total", 0),
            })
    return history.record(items) if items else 0


def node_out(n):
    return {
        "name": n["name"],
        "key": n.get("key", ""),
        "total": n.get("total", 0),
        "busy": n.get("busy", 0),
        "idle": n.get("idle", 0),
        "distance": n.get("distance"),
        "blocked": n.get("blocked", 0),
        "offline": n.get("offline", False),
        "portSource": n.get("port_source","summary"),
        "rawTotal": n.get("raw_total", n.get("total", 0)),
    }


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=WEB_DIR, **kw)

    def log_message(self, fmt, *args):
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if not n:
            return {}
        try:
            return json.loads(self.rfile.read(n).decode("utf-8"))
        except Exception:
            return {}

    def _local(self):
        expected = f"127.0.0.1:{PORT}"
        return self.headers.get("Host") == expected and self.headers.get("Origin", "http://" + expected) == "http://" + expected

    def do_GET(self):
        if not self._local():
            return self._json({"error": "请从本机访问"}, 403)
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}

        if not u.path.startswith("/api/"):
            if u.path in ("/", ""):
                self.path = "/index.html"
            return super().do_GET()

        try:
            cfg = load_cfg()

            if u.path == "/api/bark-status":
                return self._json(bark_status(cfg))

            if u.path == "/api/bootstrap":
                sites = get_sites(cfg, force=q.get("refresh") == "1")
                ok = token_ok(cfg)
                return self._json({
                    "ok": ok,
                    "sites": [node_out(s) for s in sites],
                    "watch": cfg.get("watch", []),
                    "settings": {
                        "poll_seconds": cfg.get("poll_seconds", 180),
                        "cooldown_seconds": cfg.get("cooldown_seconds", 900),
                        "channels": (cfg.get("notify") or {}).get("channels", []),
                    },
                })

            if u.path == "/api/devices":
                name = q.get("site", "")
                if not name:
                    return self._json({"error": "缺少 site 参数"}, 400)
                if not token_configured(cfg):
                    return self._json({"error": "请在本地配置中更新令牌"}, 503)
                devs = get_devices(cfg, name, force=q.get("force") == "1")
                try:
                    record_watched(cfg, name, devs)
                except Exception:
                    pass
                return self._json({
                    "site": name,
                    "devices": [node_out(d) for d in devs],
                    "watch": cfg.get("watch", []),
                    "ts": time.strftime("%H:%M:%S"),
                })

            if u.path == "/api/ports":
                dev = q.get("dev", "").strip()
                if not dev:
                    return self._json({"error": "缺少 dev 参数"}, 400)
                if not token_configured(cfg):
                    return self._json({"error": "token 失效"}, 503)
                ports = get_ports(cfg, dev)
                return self._json({
                    "dev": dev,
                    "ports": ports,
                    "blocked": blocked.get(dev),
                })

            if u.path == "/api/history":
                try:
                    hours = float(q.get("hours", 24))
                except (TypeError, ValueError):
                    hours = 24
                hours = max(0.5, min(24 * 30, hours))
                keys = [k for k in (q.get("keys") or "").split(",") if k] or None
                return self._json(history.query(hours, keys))

            if u.path == "/api/armed":
                return self._json(dict(queue_state.snapshot(cfg), **access_status(cfg)))

            if u.path == "/api/status":
                status = access_status(cfg)
                return self._json({"ok": not any(status.values()), **status, "ts": time.strftime("%H:%M:%S")})

            return self._json({"error": "not found"}, 404)

        except Exception as e:
            return self._json({"error": f"{type(e).__name__}: {e}"}, 500)

    def do_POST(self):
        if not self._local() or self.headers.get_content_type() != "application/json":
            return self._json({"error": "请从本机提交 JSON"}, 403)
        u = urlparse(self.path)
        data = self._body()
        try:
            cfg = load_cfg()

            if u.path == "/api/watch":
                watch = data.get("watch")
                if not isinstance(watch, list):
                    return self._json({"error": "watch 必须是数组"}, 400)

                def _set_watch(c):
                    queue_state.set_watch(c, watch)

                mutate_cfg(_set_watch)
                on_change()
                _dev_cache.clear()
                return self._json({"ok": True, "count": len(watch)})

            if u.path == "/api/settings":
                address=(data.get('bark_url') or '').strip().rstrip('/')
                if address:
                    parsed=urlsplit(address)
                    if parsed.scheme!='https' or not parsed.hostname or parsed.username or parsed.password or not parsed.path.strip('/') or any(x.isspace() for x in address):
                        return self._json({'error':'请输入完整的 HTTPS Bark 推送地址'},400)
                if "bark_enabled" in data and not isinstance(data['bark_enabled'],bool):
                    return self._json({'error':'推送状态无效'},400)
                def _set_settings(c):
                    if "poll_seconds" in data:
                        c["poll_seconds"] = max(5, int(data["poll_seconds"]))
                    if "cooldown_seconds" in data:
                        c["cooldown_seconds"] = max(60, int(data["cooldown_seconds"]))
                    n = c.setdefault("notify", {})
                    if "channels" in data and isinstance(data["channels"], list):
                        n["channels"] = data["channels"]
                    if address:
                        n['bark_url']=address
                    if address or 'bark_enabled' in data:
                        ch=[v for v in n.get('channels',['console']) if v!='bark']
                        if n.get('bark_url') and data.get('bark_enabled',True):
                            ch.append('bark')
                        n['channels']=ch

                cfg, _ = mutate_cfg(_set_settings)
                return self._json({"ok": True,"bark":bark_status(cfg)})

            if u.path == "/api/armed":
                try:
                    return self._json(set_armed(data))
                except ValueError as err:
                    return self._json({"error": str(err)}, 409)

            if u.path == "/api/blocked":
                dev = str(data.get("dev") or "").strip()
                ports = data.get("ports")
                if not dev or not isinstance(ports, list):
                    return self._json({"error": "需要 dev 和 ports 数组"}, 400)
                saved = blocked.set_ports(dev, ports)
                _dev_cache.clear()          # 屏蔽变了，列表页的空闲数要重算
                _port_cache.pop(dev, None)  # 详情页重新拉一次
                return self._json({"ok": True, "dev": dev, "ports": saved, "blocked": len(saved)})

            if u.path == "/api/test":
                outcome=monitor.notify_all(cfg, "充电桩监控：通知测试",
                                   "看到这条说明通知链路正常。\n" + time.strftime("%Y-%m-%d %H:%M:%S"))
                return self._json({"ok": True, **outcome})

            if u.path == "/api/refresh_token":
                cfg = load_cfg()
                ok = token_ok(cfg)
                return self._json({"ok": ok})

            return self._json({"error": "not found"}, 404)

        except Exception as e:
            return self._json({"error": f"{type(e).__name__}: {e}"}, 500)


def main():
    if not os.path.exists(CFG_PATH):
        print("找不到 config.json", file=sys.stderr)
        input("按回车关闭窗口…")
        return 2

    url = f"http://127.0.0.1:{PORT}"

    try:
        srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError as e:
        # 端口已占用：绝大多数情况是界面已经开着了，直接打开浏览器就行
        print(f"端口 {PORT} 已被占用。")
        print("界面应该已经在运行了，正在帮你打开浏览器…")
        if "--no-browser" not in sys.argv:
            try:
                webbrowser.open(url)
            except Exception:
                pass
        print(f"如果浏览器打不开，说明是别的程序占了 {PORT} 端口，")
        print("把 gui_server.py 里的 PORT 改成 8778 再试。")
        time.sleep(2)
        return 0
    except Exception as e:
        print(f"启动失败：{type(e).__name__}: {e}", file=sys.stderr)
        input("按回车关闭窗口…")
        return 1

    print(f"充电桩监控界面：{url}")
    print("关掉这个窗口即停止界面服务（Ctrl+C 也可以）")
    if "--no-browser" not in sys.argv:
        try:
            webbrowser.open(url)
        except Exception:
            pass
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已退出")
    except Exception as e:
        print(f"运行出错：{type(e).__name__}: {e}", file=sys.stderr)
        input("按回车关闭窗口…")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
