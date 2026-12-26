"""Exercise quota.py against temporary preferences and a temporary SQLite database."""
import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import sqlite3

root = Path(os.environ["APPDATA"]) / "com.follow/clash"
root.mkdir(parents=True)
script = Path(__file__).resolve().parents[1] / "packages/flclash/quota.py"
prefs = root / "shared_preferences.json"
db = sqlite3.connect(root / "database.sqlite")
db.execute("create table profiles(id integer, subscription_info text, last_update_date integer)")


def sample():
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        runpy.run_path(str(script))
    return json.loads(out.getvalue())


prefs.write_text("broken", encoding="utf8")
assert sample().get("error")
prefs.write_text(json.dumps({"flutter.config": json.dumps({"currentProfileId": None})}), encoding="utf8")
assert sample()["widgets"]["quota"]["status"] == "unconfigured"
prefs.write_text(json.dumps({"flutter.config": json.dumps({"currentProfileId": 3})}), encoding="utf8")
assert sample().get("error")
for value,status in [({}, "unconfigured"), ({"total": 0}, "unconfigured"),
                     ({"total": 10, "upload": 0, "download": 0}, "ready"),
                     ({"total": "10", "upload": "2", "download": 1}, "ready"),
                     ({"total": 10, "upload": -1, "download": 1}, "error"),
                     ({"total": 10, "upload": True, "download": 0}, "error"),
                     ({"total": 10, "upload": 1.5, "download": 0}, "error"),
                     ({"total": -1}, "error"), ({"total": 10}, "error")]:
    db.execute("delete from profiles")
    db.execute("insert into profiles values (3,?,0)", (json.dumps(value),))
    db.commit()
    result = sample()
    quota = result["widgets"]["quota"]
    assert quota["status"] == status and bool(result.get("error")) == (status == "error"), result
    if status == "ready":
        assert quota["used"] == int(value["upload"]) + value["download"]
    else:
        assert "used" not in quota and "total" not in quota
db.close()
