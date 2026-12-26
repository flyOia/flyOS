"""Single flyOS-owned process for the local GUI, queue and station reader."""
from pathlib import Path
from http.server import ThreadingHTTPServer
import json
import sys
import threading

import gui_server as gui
import monitor

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "services"))
import stations

channel = sys.stdout
sys.stdout = sys.stderr  # monitor log text is never a protocol frame
writer = threading.Lock()
stop = threading.Event()
wake = threading.Event()
released = threading.Event()
failed = False


def emit(**message):
    with writer:
        print(json.dumps(message, ensure_ascii=False, separators=(",", ":")), file=channel, flush=True)


def changed():
    wake.set()
    emit(changed=True)


def collect(cfg):
    try:
        return collect_once(cfg)
    except monitor.StateError:
        return False


def collect_once(cfg):
    # The poll is one snapshot. Do not publish any stale part of a snapshot
    # if a concurrent request revoked one of the scopes it depends on.
    started = gui.begin_auth_check()
    ok, payload, sites = monitor.collect(cfg)
    if monitor.auth_failed(payload):
        gui.record_auth(cfg, started, rejected={"sites"})
        return False
    if stop.is_set() or not ok or not sites:
        return False
    accepted, rejected, complete = monitor.poll_scopes(cfg, sites)
    # Network reads happen outside the lock. Check request order atomically
    # with the history write, cooldown reservation and current queue.
    with gui._lock:
        fresh_auth = gui.record_auth(cfg, started, accepted=accepted, rejected=rejected)
        if not fresh_auth or rejected or not gui.token_ok(cfg):
            return False
        current = gui.load_cfg()
        if gui.queue_state.snapshot(current)["revision"] != gui.queue_state.snapshot(cfg)["revision"]:
            return False
        monitor.record_history(current, sites)
        if not current.get("armed") or stop.is_set() or not gui.token_ok(current):
            return complete
        hits = monitor.evaluate(current, sites)
        fresh = monitor.reserve_notifications(current, hits)
        revision = gui.queue_state.snapshot(current)["revision"]
    for real in fresh.values():
        current = gui.load_cfg()
        if stop.is_set() or not gui.token_ok(current) or gui.queue_state.snapshot(current)["revision"] != revision:
            break
        monitor.notify_all(current, monitor.vacancy_title(real), monitor.build_message(real))
    return complete


def poll(started, permit):
    global failed
    started.set()
    permit.wait()
    while not stop.is_set():
        interval = 60
        wake.clear()
        try:
            cfg = gui.load_cfg()
            interval = max(10, int(cfg.get("poll_seconds", 180)))
            # Never start network calls with the example configuration.
            if cfg.get("watch") and gui.token_configured(cfg):
                failed = not collect(cfg)
                if not stop.is_set():
                    emit(changed=True)
        except Exception:
            # Prior readings retain their real timestamps and expire in the UI.
            failed = True
        wake.wait(interval)


def execute(op, arg):
    if op == "ready":
        gui.load_cfg()
        return True
    if not released.is_set():
        raise RuntimeError("监控尚未启动")
    if op == "reserve":
        return gui.set_armed(arg)
    if op == "snapshot":
        data = stations.snapshot(stations.root)
        status = gui.access_status(gui.load_cfg())
        data.update(**status, failed=failed and not any(status.values()))
        return data
    if op == "power":
        cfg = gui.load_cfg()
        scope = gui.auth_scope("ports", arg)
        started = gui.begin_auth_check()
        try:
            reading = stations.measure(stations.root, arg)
            if reading.get("items") and not gui.record_auth(cfg, started, accepted={scope}):
                return {"error": "授权状态已变化，请重新查询"}
            return reading
        except RuntimeError as exc:
            if monitor.auth_failed(str(exc)):
                gui.record_auth(cfg, started, rejected={scope})
            raise
    raise ValueError("unrecognized operation")


class Service:
    """Prepare threads while rollback is possible and enable effects only after commit."""
    def __init__(self, server):
        self.server = server
        self.permit = threading.Event()
        self.http_ready = threading.Event()
        self.monitor_ready = threading.Event()
        self.http = threading.Thread(target=self.serve, daemon=True)
        self.monitor = threading.Thread(target=poll, args=(self.monitor_ready, self.permit),
                                        name="charger-monitor", daemon=True)

    def serve(self):
        self.http_ready.set()
        self.permit.wait()
        if released.is_set():
            self.server.serve_forever()

    def running(self):
        return (self.http_ready.is_set() and self.monitor_ready.is_set() and
                self.http.is_alive() and self.monitor.is_alive() and not stop.is_set())

    def command(self, op, arg):
        if op == "lifecycle":
            return dict(running=self.running(), released=released.is_set())
        if op == "activate":
            if self.http.ident is None:
                self.http.start()
                self.monitor.start()
            if not self.http_ready.wait(3) or not self.monitor_ready.wait(3) or not self.running():
                raise RuntimeError("监控线程未正常启动")
            return True
        if op == "release":
            if not self.running():
                raise RuntimeError("监控服务尚未就绪")
            released.set()
            self.permit.set()
            return True
        return execute(op, arg)

    def close(self):
        stop.set()
        wake.set()
        self.permit.set()
        if released.is_set() and self.http.is_alive():
            self.server.shutdown()
        for thread in (self.http, self.monitor):
            if thread.ident is not None:
                thread.join(timeout=24)


def main():
    gui.on_change = changed
    gui.load_cfg()
    # Refuse a competing process instead of relying on a probe of a public port.
    with ThreadingHTTPServer(("127.0.0.1", gui.PORT), gui.Handler) as server:
        service = Service(server)
        try:
            for line in sys.stdin:
                msg = json.loads(line)
                try:
                    result = service.command(msg.get("op"), msg.get("payload"))
                    emit(id=msg["id"], ok=True, data=result)
                except Exception:
                    emit(id=msg["id"], ok=False)
        finally:
            service.close()


if __name__ == "__main__":
    main()
