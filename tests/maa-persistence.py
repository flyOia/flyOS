"""Run the actual daily script with only the external application, IPC and clock mocked."""
import json
import os
from pathlib import Path
import runpy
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
    sys.modules["msvcrt"] = types.SimpleNamespace(locking=lambda *a: None, LK_NBLCK=1)
    execute = runpy.run_path(str(root/"src/main/maa/maa-daily.py"))["execute"]
    env = execute.__globals__
    worker = env["worker"]
    read = lambda: json.loads(worker.state.read_text("utf8"))
    gui = {"ConnectSettings":{"Config":"MuMuEmulator12","Address":"127.0.0.1:16384"},
           "RuntimeSettings":{"ClientType":"Official"}}
    events = []

    def remote(op):
        if op.startswith("capture:"):
            return {"auto": True, "cycle": "mock"}
        if op.startswith("stage:"):
            assert read()["closed"] is None and read()["execution"] == expected
            assert read()["reportTicket"]["cycle"]=="mock"
            events.append("saved")
            return True
        return {"online":True, "heartbeat":"无远程任务", "start":"mock", "status":"已回执"}[op]

    class MockTail:
        def __init__(self, path):
            self.core = path.name == "asst.log"

        def read(self):
            if not self.core:
                return []
            def event(name, **data):
                return "[Px42] Assistant::append_callback | " + name + " " + json.dumps(
                    dict(taskid=11, taskchain="Fight", **data))
            return [event("TaskChainStart"),event("TaskChainError" if failed else "TaskChainCompleted"),
                    event("AllTasksCompleted", finished_tasks=[99 if invalid else 11])]

    def control(op):
        assert read()["execution"] == expected and read()["closed"] is None
        events.append(op)
        if not closes:
            raise OSError("mock shutdown failure")

    env.update(ask=remote, updating=lambda:False, source=lambda:plugin,
               config=lambda p:(None,{"Gui":gui},[{"TaskType":"Fight"}]),
               session=lambda:(plugin,42), alive=lambda pid:True, Tail=MockTail, control=control,
               vm=lambda:dict(is_process_started="shutdown" not in events,is_android_started=True),
               cmd=lambda *args:"1")
    env["time"].sleep=lambda _:None
    original = Path.replace
    def replace(path, target):
        if target == worker.state and worker.status.get("execution") and blocked:
            blocked.pop()
            raise OSError("mock checkpoint failure")
        return original(path, target)

    Path.replace = replace
    for failed, closes, invalid, fault in [(False,True,False,False),(False,False,False,False),
                                          (True,True,False,False),(False,True,True,False),
                                          (False,False,False,True)]:
        blocked = [True] if fault else []
        expected="有报错" if failed else "已完成"
        events.clear()
        execute()
        if invalid:
            assert events == [] and "execution" not in read()
        elif fault:
            assert not blocked and not events
            assert read()["execution"]==expected and read()["closed"] is None
        else:
            assert events==["saved","shutdown"]
            assert read()["execution"]==expected and read()["closed"]==closes
            assert not read()["active"]
