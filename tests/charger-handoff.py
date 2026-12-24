"""A poll started before a queue edit cannot reserve the new queue's cooldown."""
import json
import os
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch

app = Path(__file__).resolve().parents[1] / "packages/charger-monitor/app"
sys.path.insert(0, str(app))

with tempfile.TemporaryDirectory() as tmp:
    os.environ["FLYOS_ROOT"] = tmp
    os.environ["FLYOS_CHARGER_DATA"] = tmp
    config = Path(tmp, "config.json")
    state = Path(tmp, "state.json")
    import monitor
    monitor.STATE_FILE = str(state)
    monitor.CFG_PATH = str(config)
    sites = [{"name":"ABC","key":"a","idle":1,"total":2,"busy":1}]
    cfg = {"armed":True,"armed_since":123,"queue_revision":1,"watch":[{"id":"a"}],
           "stage2":{"headers":{"Authorization":"Bearer demo"}},"armed_cooldown_seconds":3600}

    def save():
        config.write_text(json.dumps(cfg),encoding="utf8")

    def collect(snapshot):
        if snapshot["queue_revision"] == 1:
            # Stopped and restarted in the same second, same selection.
            cfg["queue_revision"] += 2
            save()
        return True, None, sites

    with patch.object(monitor,"collect",collect), patch.object(monitor,"record_history"), \
         patch.object(monitor,"notify_all") as send, patch.object(monitor,"log"), \
         patch.object(monitor,"http_request",side_effect=AssertionError("unexpected network")), \
         patch.object(sys,"argv",["monitor.py","--once","-c",str(config)]):
        save()
        def check(run):
            run()
            assert not send.called and "ABC" not in monitor.load_state(), "stale poll reserved cooldown"
            run()
            run()
            assert send.call_count == 1 and "ABC" in monitor.load_state()
        check(monitor.main)
        if (app / "host.py").is_file():
            import host
            send.reset_mock()
            cfg["queue_revision"] = 1
            save()
            monitor.save_state({})
            check(lambda: host.collect(host.gui.load_cfg()))
