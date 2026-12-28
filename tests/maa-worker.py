"""Exercise the production daily worker and ctypes bridge with no native services."""
import contextlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess  # import before replacing msvcrt on non-Windows
import sys
import types

root = Path(__file__).resolve().parents[1]
profile = Path(sys.argv[1])
plugin = profile / "plugins/maa"
app = plugin / "app"
app.mkdir(parents=True)
shutil.copy(root / "packages/maa/worker.py", plugin / "worker.py")
os.environ.update(FLYOS_ROOT=str(profile), FLYOS_MAA_PLUGIN=str(plugin),
                  FLYOS_MAA_DATA=str(profile / "data"), FLYOS_MAA_LOGS=str(profile / "logs"),
                  ProgramFiles=str(profile))
sys.modules["msvcrt"] = types.SimpleNamespace(locking=lambda *args: None, LK_NBLCK=1)
sys.path.insert(0, str(root / "src/main/maa"))
execute = runpy.run_path(str(root / "src/main/maa/maa-daily.py"))["execute"]
env = execute.__globals__
core = env["maa_core"]
events, receipts, calls = [], [], []
remote_status = "已回执"
checked = [{"TaskType": "Fight", "StagePlan": ["1-7"]}, {"TaskType": "Fight", "StagePlan": ["Annihilation"]}]
original = json.dumps(checked)
gui = {"ConnectSettings": {"Config": "MuMuEmulator12", "Address": "127.0.0.1:16384"},
       "RuntimeSettings": {"ClientType": "Official"}}


class FakeCore:
    def __getattr__(self, name):
        def call(*args):
            if name == "AsstGetVersion":
                return b"v6.23.5"
            if name == "AsstSetUserDir":
                assert Path(args[0].decode()) == profile / "data/core"
            if name == "AsstLoadResource":
                assert Path(args[0].decode()) == app
            if name == "AsstCreateEx":
                self.callback = args[0]
            if name == "AsstAppendTask":
                tasks.append((args[1].decode(), json.loads(args[2])))
                return len(tasks)
            if name == "AsstStart":
                def emit(code, taskid, taskchain, **data):
                    self.callback(code, json.dumps(dict(taskid=taskid, taskchain=taskchain,
                                                        uuid="mock", **data)).encode(), None)
                for i, (task, params) in enumerate(tasks, 1):
                    emit(10001, i, task)
                    if task == "Fight":
                        emit(20003, i, task, what="FightTimes", details={"series": 1, "sanity_cost": 6})
                        emit(20003, i, task, what="StageDrops", details={
                            "stage": {"stageCode": params["stage"]}, "drops": [{"itemId": "30012", "quantity": 1}]})
                    emit(10002, i, task)
                emit(3, len(tasks), tasks[-1][0], finished_tasks=list(range(1, len(tasks)+1)))
            if name == "AsstRunning":
                return False
            return 1
        return call


class Log:
    def __init__(self, file):
        self.file = file

    def read(self):
        if self.file.name == "gui.log":
            return []
        return callbacks.pop(0) if callbacks else []


def request(op):
    calls.append(op)
    return {"custom": custom, "claim": True, "online": True, "confirm": True,
            "heartbeat": "无远程任务", "cancel": False, "start": "mock-receipt", "status": remote_status}[op]


core.ct.CDLL = lambda dll: FakeCore()
core.os.add_dll_directory = lambda path: contextlib.nullcontext()
env["time"].sleep = lambda seconds: None
env.update(ask=request, source=lambda: app, updating=lambda: False, config=lambda p: (None, {"Gui": gui}, checked),
           vm=lambda: {"is_process_started": warm, "is_android_started": True},
           session=lambda: (app, 42), alive=lambda pid: True, Tail=Log, control=events.append,
           cmd=lambda *args: "1", finish=lambda *args: receipts.append(args))
tasks = []
custom = {"version": "6.23.5", "steps": [
    {"type": "StartUp", "params": {"start_game_enabled": True}},
    {"type": "Fight", "params": {"stage": "UR-7", "times": 1, "medicine": 0, "stone": 0}},
    {"type": "Infrast", "params": {}},
]}
for warm in [False, True]:
    tasks.clear()
    events.clear()
    execute()
    assert receipts[-1][0] == "success", receipts
    assert [x[0] for x in tasks] == ["StartUp", "Fight", "Infrast"]
    assert tasks[1][1] == custom["steps"][1]["params"]
    assert events == ([] if warm else ["launch"])
    assert "start" not in calls
    assert json.dumps(checked) == original
    assert receipts[-1][1]["count"] == 1
    assert receipts[-1][1]["stage"] == "UR-7"
    assert not (plugin / "__pycache__").exists()

# A real daily round is the only path that may ask for LinkStart.
custom = None
ticks = 0

def advance(seconds):
    global ticks
    ticks += seconds


def event(kind, task_id=11, chain="Fight", pid=42, **extra):
    payload = dict(taskid=task_id, taskchain=chain, **extra)
    return f"[Px{pid}] Assistant::append_callback | {kind} " + json.dumps(payload)


def verify(expected, *chunks, status="已回执"):
    global callbacks, remote_status
    remote_status = status
    callbacks = list(chunks)
    count = calls.count("start")
    execute()
    assert receipts[-1][0] == expected, (expected, receipts[-1], chunks)
    assert calls.count("start") == count + 1


env["time"].monotonic = lambda: ticks
env["time"].sleep = advance
first = event("TaskChainStart")
done = event("TaskChainCompleted")
final = event("AllTasksCompleted", finished_tasks=[11])
for warm in [False, True]:
    for _ in range(2):
        events.clear()
        verify("success", [first, done, final])
        assert events == ([] if warm else ["launch"])
    for condition, reason in [("授权失效","grantLost"),("复核超时","reviewTimeout"),
                               ("已过期","unclaimed"),("失败","remoteFailed")]:
        verify("failed",status=condition)
        assert receipts[-1][2] == reason, receipts[-1]
    verify("stopped",status="已取消")
    verify("unknown",status="未收到回执")
    assert receipts[-1][2]=="noReceipt"
for operation, reason in [("confirm", "auth"), ("heartbeat", "heartbeat"), ("start", "vm"),
                          ("confirm", "target"), ("online", "remote"), ("status", "remote")]:
    def reject(op):
        if op == operation:
            raise env["RequestError"]({"error": reason, "reason": reason})
        return request(op)
    env["ask"] = reject
    count = calls.count("start")
    callbacks = []
    execute()
    assert receipts[-1][:3] == ("unknown" if operation=="status" else "failed", None, "noReceipt" if operation=="status" else reason)
    assert calls.count("start") == count + int(operation=="status")
env["ask"] = request
verify("success", [first, done, event("TaskChainStart", 22, "Infrast")],
       [event("TaskChainError", pid=12), event("TaskChainCompleted", 22, "Infrast"),
        event("AllTasksCompleted", 22, "Infrast", finished_tasks=[11, 22])])
verify("unknown", [first, done, event("AllTasksCompleted", finished_tasks=[45])])
verify("unknown", [first, done, event("AllTasksCompleted", finished_tasks=[])])
verify("unknown", [first, done, event("AllTasksCompleted", 45, finished_tasks=[11])])
verify("unknown", [first, done, event("AllTasksCompleted", finished_tasks=[11, 11])])
verify("unknown", [first, done, event("AllTasksCompleted", chain="Award", finished_tasks=[11])])
verify("unknown", [first, event("TaskChainCompleted", chain="Award"), final])
verify("unknown", [first, event("TaskChainCompleted", 45), final])
verify("unknown", [first, done, final[:-3]])
verify("unknown", [first, done])
verify("unknown", [first, final])
verify("unknown", [first, done, final], status="已下发")
verify("failed", [first, event("TaskChainError"), final])
verify("stopped", [first, event("TaskChainStopped")])
assert json.dumps(checked) == original
assert not (plugin / "__pycache__").exists()

# Daily LinkStart with tagged opportunities only. Neither hiring candidates
# nor an automatic confirmation are actual acquired operators.
prior_request=env["ask"]
env["ask"]=lambda op:False if op=="recruitScan" else prior_request(op)
recruit_start=event("TaskChainStart",chain="Recruit")
recruit_done=event("TaskChainCompleted",chain="Recruit")
recruit_final=event("AllTasksCompleted",chain="Recruit",finished_tasks=[11])
recruit_result=event("SubTaskExtraInfo",chain="Recruit",what="RecruitResult",details={
    "tags":["资深干员","治疗","防护","重装干员","高级资深干员"],
    "result":[{"level":5,"tags":["资深干员"],"opers":[{"name":"候选","level":5}]}]})
slot="[Px42] [Tx11] Found slot index 1 ."
verify("success",[recruit_start,slot,recruit_result,recruit_done,recruit_final])
assert receipts[-1][3]["hired"]==[]
assert receipts[-1][3]["pending"]==[{"slot":2,"stars":5,"tags":["资深干员"],
                                     "observed":["资深干员","治疗","防护","重装干员","高级资深干员"]}]
verify("unknown",[recruit_start,slot,recruit_result,recruit_done,recruit_final],status="已下发")
assert len(receipts[-1])==3
