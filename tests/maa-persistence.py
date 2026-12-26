"""Read a standalone daily worker checkpoint after upgrading to the queue."""
from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import importlib
import shutil
import subprocess  # import before stubbing msvcrt on non-Windows hosts
import sys
import tempfile
import types

root = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix="flyos-outcome-") as tmp:
    home = Path(tmp)
    plugin = home / "plugins/maa"
    plugin.mkdir(parents=True)
    (home/"flyos.layout.json").write_text("{}", encoding="utf8")
    shutil.copy(root/"packages/maa/worker.py", plugin/"worker.py")
    os.environ.update(FLYOS_ROOT=tmp, ProgramFiles=tmp)
    sys.modules["msvcrt"] = types.SimpleNamespace(locking=lambda *a: None, LK_NBLCK=1, LK_UNLCK=2)
    sys.path.insert(0, str(plugin))
    worker = importlib.import_module("worker")
    worker.data.mkdir(parents=True)
    (worker.data / "run.lock").touch()
    for result in ("已完成", "有报错", None):
        status = {"active": True, "reportTicket": {"cycle": "private-mock"}}
        if result:
            status["execution"] = result
        original = json.dumps(status)
        worker.state.write_text(original, encoding="utf8")
        text = StringIO()
        with redirect_stdout(text):
            worker.report()
        view = json.loads(text.getvalue())["maa"]
        assert not view["active"] and "reportTicket" not in view
        assert "private-mock" not in text.getvalue()
        if result:
            assert view["execution"] == result and "关闭结果未确认" in view["message"]
        else:
            assert "执行中断" in view["message"]
        assert worker.state.read_text(encoding="utf8") == original
