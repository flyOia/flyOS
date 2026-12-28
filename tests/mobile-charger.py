"""Exercise the private service in a temporary directory with no HTTP requests."""
import json
import os
from pathlib import Path
import sys
import time
from unittest.mock import patch

started_at = time.monotonic()

root = Path(os.environ["FLYOS_CHARGER_DATA"])
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "packages/charger-monitor/app"))

import gui_server as gui
import host
import monitor
import wait_time
import queue_state


sites = [{"name": "ABC", "children": [
    {"name": "A", "key": "a", "idle": 2, "busy": 8, "total": 10},
    {"name": "B", "key": "b", "idle": 1, "busy": 9, "total": 10},
]}]

if sys.argv[1:] == ["--worker"]:
    # Use the production stdin protocol, polling loop and cooldown writer with
    # a fake socket and station response. Only the isolated test inbox exists.
    assert os.environ["FLYOS_CHARGER_INBOX"] == os.environ["TEST_INBOX"]
    assert Path(os.environ["TEST_BASE"]).resolve() in Path(os.environ["TEST_INBOX"]).resolve().parents

    def collect(cfg):
        with open(os.environ["TEST_POLLS"], "a", encoding="utf8") as log:
            log.write("poll\n")
        return True, None, sites

    def notice(cfg, title, body):
        monitor.notify_flyos(title, body)

    import threading
    start_thread = threading.Thread.start

    def start(thread):
        if thread.name == "charger-monitor" and os.getenv("TEST_FAIL_START") == "1":
            assert Path(os.environ["TEST_JOURNAL"]).is_file()
            raise RuntimeError("simulated activation failure")
        return start_thread(thread)

    with patch.object(host, "ThreadingHTTPServer") as server, patch.object(monitor, "collect", collect), \
         patch.object(threading.Thread, "start", start), \
         patch.object(monitor, "http_request", side_effect=AssertionError("no network")), \
         patch.object(monitor, "notify_all", notice):
        server.return_value.__enter__.return_value.serve_forever.side_effect = host.stop.wait
        host.main()
    raise SystemExit()

# Emit only stage names, timings and counters. The Node parent can still
# report the last flushed checkpoint if a blocked child has to be killed.
retries = 0
replace = os.replace


def stage(name):
    elapsed = round((time.monotonic() - started_at) * 1000)
    print(f"[charger] {name} elapsed_ms={elapsed} retries={retries}", file=sys.stderr, flush=True)


def tracked_replace(*args, **kwargs):
    global retries
    try:
        return replace(*args, **kwargs)
    except PermissionError:
        retries += 1
        stage("replace-busy")
        raise


def prepare():
    assert not (root / "config.json").exists()
    cfg = {
        "watch": [{"id": "a", "match": "A"}, {"id": "b", "match": "B"}],
        "stage2": {"enabled": True, "headers": {"Authorization": "Bearer demo"}},
        "armed_cooldown_seconds": 3600,
    }
    assert Path(gui.CFG_PATH).parent == root and Path(monitor.STATE_FILE).parent == root
    gui.save_cfg(cfg)


def check_queue():
    cfg = gui.load_cfg()
    rev = queue_state.snapshot(cfg)["revision"]
    payload = {"revision": rev, "armed": True, "stations": [1]}
    with patch.object(gui, "on_change"):
        result = gui.set_armed(payload)
        try:
            gui.set_armed(payload)
            raise AssertionError("accepted a duplicate request")
        except ValueError:
            pass
    stage("cooldown")
    cfg = gui.load_cfg()
    hits = monitor.evaluate(cfg, sites)
    assert len(hits["ABC"]) == 1 and hits["ABC"][0]["sub"]["key"] == "b"
    with patch.object(monitor, "collect", return_value=(True, None, sites)), patch.object(monitor, "notify_all") as notify:
        host.collect(cfg)
        assert notify.call_count == 1
        cooldown = monitor.load_state()
        host.collect(gui.load_cfg())
        assert notify.call_count == 1 and monitor.load_state() == cooldown
        snapshot = host.stations.snapshot(root)
        assert snapshot["selected"] == [1] and snapshot["since"] == result["since"]
        assert snapshot["items"][0]["idle"] == 2 and snapshot["items"][1]["idle"] == 1
        with patch.object(gui, "on_change"):
            gui.set_armed({"revision": result["revision"], "armed": False})
        host.collect(cfg)  # stale pending poll must honour the new stop
        assert notify.call_count == 1

    # A format-valid token can be rejected by area, device or port endpoints.
    # Network failures alone must neither set nor clear this durable state.
    stage("login")
    assert host.execute("ready", None)
    try:
        host.execute("reserve", payload)
        raise AssertionError("a probe accepted a queue action")
    except RuntimeError:
        pass
    # Exercise data operations in-process; the worker-mode tests above run
    # the actual prepare/activate/release protocol with an isolated inbox.
    host.released.set()
    cfg = gui.load_cfg()
    cfg["endpoint"] = {"url": "https://example.invalid/area"}
    gui.save_cfg(cfg)
    start = {"revision": queue_state.snapshot(cfg)["revision"], "armed": True, "stations": [1]}
    with patch.object(monitor, "notify_all") as notify, patch.object(gui, "on_change"):
        with patch.object(monitor, "http_request", return_value=(-1, "timeout")):
            assert not host.collect(cfg)
        assert not host.execute("snapshot", None)["loginRequired"]
        with patch.object(monitor, "http_request", return_value=(401, "server message")):
            assert not host.collect(cfg)
        assert host.execute("snapshot", None)["loginRequired"]
        assert "server message" not in Path(monitor.STATE_FILE).read_text(encoding="utf8")
        assert monitor.load_state()["ABC"] == cooldown["ABC"]
        for fail in [(False, "HTTP 500", []), (False, "network timeout", []),
                     (True, None, [{"name": "ABC", "error": "HTTP 403"}]),
                     (True, None, [{"name": "ABC", "children": [{"login_required": True}]}])]:
            with patch.object(monitor, "collect", return_value=fail):
                assert not host.collect(cfg)
            assert not gui.token_ok(cfg)
            try:
                gui.set_armed(start)
                raise AssertionError("started after confirmed token rejection")
            except ValueError:
                pass
            assert not gui.load_cfg()["armed"]
        with patch.object(monitor, "collect", return_value=(True, None, sites)):
            assert host.collect(cfg)
        assert not host.execute("snapshot", None)["loginRequired"]
        active = host.execute("reserve", start)
        with patch.object(monitor, "http_request", return_value=(200, '{"code":403}')):
            assert not host.collect(gui.load_cfg())
        assert host.execute("snapshot", None)["loginRequired"]
        stopped = gui.set_armed({"armed": False, "revision": active["revision"]})
        assert not stopped["armed"] and not gui.token_ok(cfg)
        notify.assert_not_called()


port = '{"data":[{"port":"1","onLine":"0"}]}'
devices = '{"data":[{"name":"x","id":"unwatched"}]}'


def remote_config():
    host.released.set()
    cfg = gui.load_cfg()
    cfg["endpoint"] = {"url": "https://example.invalid/area"}
    cfg["stage2"].update(url="https://example.invalid/devices", parse={"mode":"aggregate", "list_path":"data"})
    gui.save_cfg(cfg)
    start = {"revision": queue_state.snapshot(cfg)["revision"], "armed": True, "stations": [1]}
    return cfg, start


def check_access():
    # A different area, empty device response, successful site lookup, or even
    # another valid port measurement cannot clear a specific device rejection.
    cfg, start = remote_config()
    with patch.object(monitor, "notify_all") as notify, patch.object(gui, "on_change"):
        with patch.object(monitor, "collect", return_value=(True, None, sites)):
            assert host.collect(cfg) and gui.token_ok(cfg)
        with patch.object(monitor, "http_request", return_value=(403, "denied")):
            for device in ("a", "b"):
                try:
                    gui.get_ports(cfg, device, True)
                    raise AssertionError("denied device returned ports")
                except RuntimeError:
                    pass
        assert not gui.token_ok(cfg)
        with patch.object(monitor, "http_request", return_value=(200, '{"data":[]}')):
            assert not gui.get_devices(cfg, "second", True)
            assert not gui.get_ports(cfg, "a", True)
        with patch.object(monitor, "http_request", return_value=(200, devices)):
            assert gui.get_devices(cfg, "second", True)
        with patch.object(monitor, "http_request", return_value=(200, port)):
            assert gui.get_ports(cfg, "b", True)
        # A periodic update with only a summary (no accepted ports) must not
        # erase the remaining rejection, even though both devices are listed.
        with patch.object(monitor, "collect", return_value=(True, None, sites)):
            assert not host.collect(cfg)
        assert not gui.token_ok(cfg)
        try:
            gui.set_armed(start)
            raise AssertionError("unrelated device enabled a rejected watch")
        except ValueError:
            pass
        with patch.object(monitor, "http_request", return_value=(200, port)):
            assert gui.get_ports(cfg, "a", True)
        assert gui.token_ok(cfg)
        # Denied stage-two area lists are independently revalidated.
        with patch.object(monitor, "http_request", return_value=(401, "denied")):
            try:
                gui.get_devices(cfg, "first", True)
                raise AssertionError("denied area returned devices")
            except RuntimeError:
                pass
        with patch.object(monitor, "http_request", return_value=(200, devices)):
            gui.get_devices(cfg, "second", True)
            assert not gui.token_ok(cfg)
            gui.get_devices(cfg, "first", True)
            assert gui.token_ok(cfg)
        # A background request only clears a denied port after the same port
        # endpoint was actually verified, never after an empty or unrelated poll.
        with patch.object(monitor, "collect", return_value=(True, None, [
                {"name":"ABC", "children":[{"key":"b","login_required":True}]}])):
            assert not host.collect(cfg)
        for device in ("a", "b"):
            with patch.object(monitor, "collect", return_value=(True, None, [
                    {"name":"ABC", "children":[{"key":device,"port_source":"ports"}]}])):
                assert host.collect(cfg) == (device == "b")
        assert gui.token_ok(cfg)
        assert gui.set_armed(start)["armed"]
        notify.assert_not_called()


def check_ordering():
    # Resolve successful and rejected checks in a controlled order. These tests
    # use the actual GUI, poll and power code paths with a local mock transport.
    import threading
    from concurrent.futures import ThreadPoolExecutor

    cfg, start = remote_config()
    with patch.object(gui, "on_change"):
        if not cfg.get("armed"):
            gui.set_armed(start)
            cfg = gui.load_cfg()
        gui.set_armed({"armed": False, "revision": queue_state.snapshot(cfg)["revision"]})
    cfg = gui.load_cfg()
    cfg["parse"] = {"mode": "aggregate", "list_path": "data"}
    gui.save_cfg(cfg)
    start["revision"] = queue_state.snapshot(cfg)["revision"]
    area_data = '{"data":[{"name":"ordered","id":"area-1"}]}'
    devices_data = '{"data":[{"name":"a","id":"a","total":1}]}'
    newer = '{"data":[{"port":"2","onLine":"1"}]}'


    def blocked_start():
        assert not gui.token_ok(cfg)
        try:
            gui.set_armed(start)
            raise AssertionError("out-of-order response authorized a new queue")
        except ValueError:
            pass
        assert not gui.load_cfg()["armed"]


    def reject(query):
        with patch.object(monitor, "http_request", return_value=(403, "denied")):
            try:
                query()
                raise AssertionError("unexpected success from 403")
            except RuntimeError:
                pass
        blocked_start()


    def reordered(query, response, while_pending):
        sent, finish = threading.Event(), threading.Event()

        def delayed(url, *args, **kwargs):
            if url.endswith("/area") and response == port:
                return 200, area_data
            if url.endswith("/devices") and response == port:
                return 200, devices_data
            sent.set()
            assert finish.wait(4)
            return 200, response

        with patch.object(monitor, "http_request", delayed), ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(query)
            try:
                assert sent.wait(4)
                while_pending()
            finally:
                finish.set()
            return pending.result(timeout=4)


    def ports():
        return gui.get_ports(cfg, "a", True)


    def power():
        return host.execute("power", "a")


    with patch.object(gui, "on_change"), patch.object(monitor, "notify_all") as notify, \
         patch.object(monitor, "http_request", side_effect=AssertionError("unexpected network")):
        # Repeated denials must invalidate in-flight requests even if the device
        # was already marked as signed out.
        for _ in range(2):
            assert reordered(ports, port, lambda: reject(ports)) == []
            blocked_start()
            assert "a" not in gui._port_cache
        assert "error" in reordered(power, port, lambda: reject(ports))
        blocked_start()
        assert reordered(ports, port, lambda: reject(power)) == []
        blocked_start()
        # The first check to start is rejected while a second check is in
        # flight. Since both preceded the denial, neither can reauthorize.
        stage("late-denial")
        rejected, resume = threading.Event(), threading.Event()

        def late_denial(*args, **kwargs):
            rejected.set()
            assert resume.wait(4)
            return 403, "denied"

        with patch.object(monitor, "http_request", late_denial), ThreadPoolExecutor(max_workers=1) as pool:
            refusal = pool.submit(ports)
            assert rejected.wait(4)

            def release_denial():
                resume.set()
                assert isinstance(refusal.exception(timeout=4), RuntimeError)

            assert reordered(ports, port, release_denial) == []
            blocked_start()

        # A fresh check following the denial reauthorizes. The old poll must
        # still not write stale measurements into history or the desktop cache.
        stage("revalidate")

        def reject_then_check():
            reject(ports)
            with patch.object(monitor, "http_request", return_value=(200, newer)):
                assert gui.get_ports(cfg, "a")[0]["port"] == "02"
            assert gui.token_ok(cfg)

        with patch.object(monitor, "record_history") as record:
            assert not reordered(lambda: host.collect(cfg), port, reject_then_check)
            record.assert_not_called()
        assert reordered(ports, port, reject_then_check) == []
        assert gui.get_ports(cfg, "a")[0]["port"] == "02"

        def poll_rejection():
            denied = [{"name":"ordered", "children":[{"key":"a","login_required":True}]}]
            with patch.object(monitor, "collect", return_value=(True, None, denied)):
                assert not host.collect(cfg)

        assert reordered(lambda: gui.get_devices(cfg, "ordered", True), port, poll_rejection) == []
        blocked_start()
        assert "ordered" not in gui._dev_cache and "a" not in gui._port_cache
        with patch.object(monitor, "http_request", return_value=(200, port)):
            assert power()["items"]
            assert gui.token_ok(cfg)

        for query, rows in [(lambda: gui.get_sites(cfg, True), area_data),
                            (lambda: gui.get_devices(cfg, "ordered", True), devices)]:
            assert reordered(query, rows, lambda: reject(query)) == []
            blocked_start()
            assert not gui._sites_cache["data"] and "ordered" not in gui._dev_cache
            with patch.object(monitor, "http_request", return_value=(200, rows)):
                assert query() and gui.token_ok(cfg)
        notify.assert_not_called()


def check_forecast():
    now = int(time.time())
    points = []
    for n in range(12, 0, -1):
        t = now - n * 86400
        points.extend([(t, 0), (t + 180, 0), (t + 360, 1)])
    assert wait_time.estimate(points[:9], now) is None
    assert wait_time.estimate(points, now) == {"low": 6, "high": 6, "confidence": "中", "days": 12}
    missing = [(t + (1200 if idle else 0), idle) for t, idle in points]
    assert wait_time.estimate(missing, now) is None


def check_recovery():
    host.released.set()
    # An unreadable cooldown must neither authorize a new watch nor duplicate a
    # notification. The snapshot stays available so users can still stop a watch.
    with patch.object(monitor, "STATE_FILE", str(root / "uncertain-state.json")), \
            patch.object(monitor, "collect", return_value=(True, None, sites)), \
            patch.object(monitor, "notify_all") as notify, patch.object(gui, "on_change"):
        cfg = gui.load_cfg()
        active = gui.set_armed(dict(armed=True, stations=[1], revision=queue_state.snapshot(cfg)["revision"]))
        assert host.collect(gui.load_cfg()) and notify.call_count == 1
        cooldown = monitor.load_state()
        with patch.object(monitor, "load_state", side_effect=monitor.StateError("busy")):
            reading = host.execute("snapshot", None)
            assert reading["stateUnavailable"] and reading["armed"] and not reading["loginRequired"]
            assert not host.collect(gui.load_cfg())
            off = host.execute("reserve", dict(armed=False, revision=active["revision"]))
            try:
                host.execute("reserve", dict(armed=True, stations=[1], revision=off["revision"]))
                raise AssertionError("accepted a new watch while state was unavailable")
            except ValueError:
                pass
        assert monitor.load_state() == cooldown
        host.execute("reserve", dict(armed=True, stations=[1], revision=off["revision"]))
        assert host.collect(gui.load_cfg()) and notify.call_count == 1
        gui.record_auth(gui.load_cfg(), gui.begin_auth_check(), rejected={"sites"})
        deny = monitor.load_state()
        with patch.object(monitor, "load_state", side_effect=monitor.StateError("busy")):
            gui.set_armed(dict(armed=False, revision=queue_state.snapshot(gui.load_cfg())["revision"]))
        assert monitor.load_state() == deny and not gui.token_ok(gui.load_cfg())


checks = {"queue": check_queue, "access": check_access, "ordering": check_ordering,
          "forecast": check_forecast, "recovery": check_recovery}
selected = sys.argv[1:] or list(checks)
with patch.object(os, "replace", tracked_replace):
    stage("imports-ready")
    if selected != ["forecast"]:
        prepare()
    for name in selected:
        stage(name)
        checks[name]()
    stage("done")
