"""Local charger regressions. No server, upstream requests, or actual delivery."""
import os
import sys
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "packages/charger-monitor/app"))
import gui_server as gui
import monitor
import history

SITES = [{"name": "ABC", "key": "a", "idle": 1, "total": 2, "busy": 1}]
CONFIG = {"endpoint": {"url": "https://example.invalid"},
          "stage2": {"headers": {"Authorization": "Bearer demo"}},
          "watch": [{"id": "a"}], "armed_cooldown_seconds": 3600}


class StationHistory(unittest.TestCase):
    def test_station_forecasts_follow_their_own_series(self):
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(history, "DB_PATH", str(Path(tmp) / "history.db")), \
             patch.object(history.wait_time, "forecast", side_effect=lambda db, key, now: {"a":None, "b":{"low":3}}[key]):
            self.assertEqual(history.query()["series"], [])
            self.assertEqual(history.record(SITES + [{"key":"b","name":"B","idle":0,"busy":2,"total":2}]), 2)
            self.assertEqual(history.record([dict(SITES[0], idle=2, busy=0)]), 1)
            single = history.query(keys=["a"])["series"]
            self.assertEqual([p[1] for p in single[0]["points"]], [1, 2])
            self.assertIsNone(single[0]["forecast"])
            grouped = {item["key"]:item for item in history.query()["series"]}
            self.assertEqual(grouped["a"], single[0])
            self.assertEqual(grouped["b"]["last"], 0)
            self.assertEqual(grouped["b"]["forecast"], {"low":3})
            self.assertEqual(history.query(keys=["absent"])["series"], [])


class ChargerState(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.file = Path(tmp.name, "state.json")
        for mock in (patch.object(monitor, "STATE_FILE", str(self.file)),
                     patch.object(gui, "CFG_PATH", str(self.file.with_name("config.json"))),
                     patch.object(monitor, "http_request", side_effect=AssertionError("network")),
                     patch.object(monitor, "record_history"), patch.object(monitor, "log")):
            mock.start()
            self.addCleanup(mock.stop)
        notices = patch.object(monitor, "notify_all")
        self.notify = notices.start()
        self.addCleanup(notices.stop)
        gui.save_cfg(CONFIG)

    def arm(self, want):
        cfg = gui.load_cfg()
        request = {"armed": want}
        request["revision"] = gui.queue_state.snapshot(cfg)["revision"]
        if want:
            request["stations"] = [0]
        gui.set_armed(request)

    def poll(self, response=(True, None, SITES)):
        with patch.object(monitor, "collect", return_value=response):
            monitor.run_round(gui.load_cfg(), monitor.load_state())

    def test_file_replacement_backoff_and_exhaustion(self):
        # Keep the Windows contention cases deterministic, including their
        # cumulative waiting time, without slowing down the normal suite.
        replace = os.replace
        for name, save, target, value in [
            ("queue", gui.save_cfg, Path(gui.CFG_PATH), CONFIG),
            ("cooldown", monitor.save_state, self.file, {"ABC": 13}),
        ]:
            for blocked in (11, 12):
                with self.subTest(name=name, blocked=blocked):
                    target.write_bytes(b"{}")
                    attempts = 0

                    def busy(source, dest):
                        nonlocal attempts
                        attempts += 1
                        if attempts <= blocked:
                            raise PermissionError("mock holder")
                        return replace(source, dest)

                    with patch.object(os, "replace", busy), patch("time.sleep") as sleep:
                        if blocked == 12:
                            with self.assertRaises(PermissionError):
                                save(value)
                            self.assertEqual(target.read_bytes(), b"{}")
                        else:
                            save(value)
                            self.assertEqual(gui.load_cfg() if name == "queue" else monitor.load_state(), value)
                    self.assertEqual(attempts, 12)
                    self.assertEqual([c.args[0] for c in sleep.call_args_list], [0.04*i for i in range(1,12)])
                    self.assertFalse(list(target.parent.glob("*.tmp")))

    def test_denial_survives_read_error_and_stop(self):
        self.arm(True)
        self.file.write_text('{"_login_required":["sites"],"ABC":13}', encoding="utf8")
        before = self.file.read_bytes()
        with patch("builtins.open", self.block_state_read):
            self.arm(False)
            with self.assertRaises(ValueError):
                self.arm(True)
        self.assertFalse(gui.load_cfg()["armed"])
        self.assertFalse(gui.token_ok(CONFIG))
        self.assertEqual(before, self.file.read_bytes())

    def block_state_read(self, file, mode="r", **kwargs):
        if str(file) == str(self.file) and "r" in mode:
            raise PermissionError("busy")
        return self.open(file, mode, **kwargs)

    open = staticmethod(open)

    def test_invalid_state_blocks_queue_and_delivery(self):
        for data in ['{', '[]', '{"ABC":null}', '{"ABC":NaN}', '{"_login_required":""}',
                     '{"_login_required":true,"_login_required":false}']:
            with self.subTest(data=data):
                self.file.write_text(data, encoding="utf8")
                self.assertFalse(gui.token_ok(CONFIG))
                with self.assertRaises(ValueError):
                    self.arm(True)
                self.assertEqual(data, self.file.read_text(encoding="utf8"))
        self.notify.assert_not_called()

    def test_cooldown_survives_read_failure_stop_and_expiry(self):
        self.arm(True)
        self.poll()
        self.notify.assert_called_once()
        before = self.file.read_bytes()
        with patch("builtins.open", self.block_state_read):
            with self.assertRaises(monitor.StateError):
                self.poll()
        self.assertEqual(before, self.file.read_bytes())
        self.arm(False)
        self.arm(True)
        self.poll()
        self.notify.assert_called_once()
        with patch("time.time", return_value=monitor.load_state()["ABC"]+3601):
            self.poll()
        self.assertEqual(self.notify.call_count, 2)

    def test_failed_commit_does_not_send(self):
        self.arm(True)
        with patch.object(os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(monitor.StateError):
                self.poll()
        self.notify.assert_not_called()
        self.poll()
        self.notify.assert_called_once()

    def test_rejected_request_needs_fresh_matching_response(self):
        cfg = gui.load_cfg()
        old = monitor.begin_auth_check()
        self.poll((False, "HTTP 403", []))
        self.assertFalse(gui.token_ok(cfg))
        self.poll((False, "timeout", []))
        self.poll((True, None, []))
        self.assertFalse(gui.token_ok(cfg))
        self.assertFalse(gui.record_auth(cfg, old, accepted={"sites"}))
        self.assertFalse(gui.token_ok(cfg))
        self.poll()
        self.assertTrue(gui.token_ok(cfg))


    def test_other_scopes_and_stale_results_cannot_restore_access(self):
        cfg = gui.load_cfg()
        scope = monitor.auth_scope("ports", "mock-a")
        old = monitor.begin_auth_check()
        gui.record_auth(cfg, old, rejected={scope})
        gui.record_auth(cfg, monitor.begin_auth_check(), accepted={monitor.auth_scope("ports", "mock-b")})
        self.assertFalse(gui.record_auth(cfg, old, accepted={scope}))
        self.assertFalse(gui.token_ok(cfg))
        gui.record_auth(cfg, monitor.begin_auth_check(), accepted={scope})
        self.assertTrue(gui.token_ok(cfg))
        self.assertNotIn("mock-a", self.file.read_text(encoding="utf8"))

    def test_failed_denial_write_remains_blocked_until_revalidation(self):
        cfg = gui.load_cfg()
        old = monitor.begin_auth_check()
        with patch.object(os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(monitor.StateError):
                gui.record_auth(cfg, old, rejected={"sites"})
        self.assertFalse(gui.token_ok(cfg))
        with self.assertRaises(ValueError):
            self.arm(True)
        gui.record_auth(cfg, old, accepted={"sites"})
        self.assertFalse(gui.token_ok(cfg))
        self.poll()
        self.assertTrue(gui.token_ok(cfg))

    def test_restart_keeps_cooldown_and_denial(self):
        self.arm(True)
        self.poll()
        probe = """import monitor, sys
monitor.STATE_FILE=sys.argv[1]
status=monitor.access_status()
if not any(status.values()):
    assert not monitor.reserve_notifications({"armed":True,"armed_cooldown_seconds":3600}, {"ABC":[{"idle":1}]})
print(status)"""
        def restart():
            return subprocess.check_output(
                [sys.executable, "-B", "-c", probe, str(self.file)],
                cwd=Path(monitor.__file__).parent, text=True, timeout=10)
        self.assertIn("'loginRequired': False", restart())
        gui.record_auth(gui.load_cfg(), monitor.begin_auth_check(), rejected={"sites"})
        self.assertIn("'loginRequired': True", restart())
        self.file.unlink()
        self.assertIn("'stateUnavailable': True", restart())

    def test_stop_during_poll_does_not_charge_cooldown(self):
        self.arm(True)
        def collect(cfg):
            self.arm(False)
            return True, None, SITES
        with patch.object(monitor, "collect", collect):
            monitor.run_round(gui.load_cfg(), monitor.load_state(), refresh=gui.load_cfg)
        self.notify.assert_not_called()
        self.assertNotIn("ABC", monitor.load_state())


    def test_empty_and_unrelated_ports_do_not_clear_denial(self):
        cfg = gui.load_cfg()
        with patch.object(monitor, "fetch_ports", side_effect=RuntimeError("HTTP 403")):
            with self.assertRaises(RuntimeError):
                gui.get_ports(cfg, "unit-a", True)
        with patch.object(monitor, "fetch_ports", return_value=[]):
            gui.get_ports(cfg, "unit-a", True)
        with patch.object(monitor, "fetch_ports", return_value=[{"port": "01"}]):
            gui.get_ports(cfg, "unit-b", True)
            self.assertFalse(gui.token_ok(cfg))
            gui.get_ports(cfg, "unit-a", True)
        self.assertTrue(gui.token_ok(cfg))

    def test_interrupted_rejection_survives_restart(self):
        self.file.write_text('{"ABC":123}', encoding="utf8")
        with patch.object(os, "replace", side_effect=OSError("busy")):
            with self.assertRaises(monitor.StateError):
                gui.record_auth(CONFIG, monitor.begin_auth_check(), rejected={"sites"})
        probe = """import monitor, sys
monitor.STATE_FILE=sys.argv[1]
assert monitor.access_status()["loginRequired"]
start=monitor.begin_auth_check()
assert monitor.load_state()["_login_required"]==["sites"]
monitor.record_auth(start, accepted={"sites"})
assert not monitor.access_status()["loginRequired"]
assert monitor.load_state()["ABC"]==123"""
        subprocess.run([sys.executable, "-B", "-c", probe, str(self.file)],
                       cwd=Path(monitor.__file__).parent, check=True, timeout=10)


if __name__ == "__main__":
    unittest.main()
