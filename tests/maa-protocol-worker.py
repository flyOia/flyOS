"""Run the shipped daily protocol over real pipes, with no native services."""
import json
import os
from pathlib import Path
import runpy
import subprocess  # Import before providing the non-Windows lock stub.
import sys
import types

script, mode = sys.argv[1:]
app = Path(os.environ["FLYOS_MAA_PLUGIN"]) / "app"
os.environ["ProgramFiles"] = str(app)
sys.path.insert(0, str(Path(script).parent))
if sys.platform != "win32":
    sys.modules["msvcrt"] = types.SimpleNamespace(locking=lambda *args: None, LK_NBLCK=1)
execute = runpy.run_path(script)["execute"]
config = {
    "ConnectSettings": {"Config":"MuMuEmulator12", "Address":"127.0.0.1:16384"},
    "RuntimeSettings": {"ClientType":"Official"},
}
elapsed = 0

def advance(seconds):
    global elapsed
    elapsed += seconds

def signal(kind, **fields):
    data = dict(taskid=7, taskchain="Fight", uuid="mock", **fields)
    return "[Px19] Assistant::append_callback | "+kind+" "+json.dumps(data)

class Tail:
    def __init__(self, file):
        self.lines = [] if file.name == "gui.log" or mode in ("unclaimed", "lost", "interrupted") else [
            signal("TaskChainStart"), signal("TaskChainCompleted"),
            signal("AllTasksCompleted", finished_tasks=[7])]

    def read(self):
        lines, self.lines = self.lines, []
        return lines

data = Path(os.environ["FLYOS_MAA_DATA"])
warm = mode in ("warm", "adb-relative")

def tool():
    # Exercise worker.cmd with an ordinary child using a relative scratch file.
    # Never run an installed emulator or ADB.
    if sys.platform != "win32":
        subprocess.CREATE_NO_WINDOW = 0
    target = str(app.parent / "tool.tmp") if mode == "plugin-change" else "tool.tmp"
    execute.__globals__["worker"].cmd(
        sys.executable, "-I", "-B", "-c",
        "from pathlib import Path; import sys; Path(sys.argv[1]).write_text('test')", target)
    (data / "tool.marker").touch()

def control(action):
    assert action == "launch"
    (data / "launch.marker").touch()
    if mode in ("manager-relative", "plugin-change"):
        tool()

def adb(*args):
    if mode == "adb-relative" and args[1] == "connect":
        tool()
    return "1"

# These scenarios ask the host for optional OCR permission immediately
# after registration. They do not start OCR or require a recruit screen.
tasks = [{"TaskType":"Fight"}]
if mode.startswith("scan-"):
    tasks.append({"TaskType":"Recruit"})
execute.__globals__.update(
    source=lambda: app, updating=lambda: False, control=control, Tail=Tail,
    config=lambda p: (None, {"Gui":config}, tasks),
    vm=lambda: {"is_process_started":warm, "is_android_started":elapsed >= 30},
    session=lambda: (app,19), alive=lambda pid: True, cmd=adb,
    time=types.SimpleNamespace(time=lambda:elapsed, monotonic=lambda:elapsed, sleep=advance),
)
if mode=="interrupted":
    ask=execute.__globals__["ask"]
    def interrupt(op):
        if op=="status":
            print("fly:stage:test-private-id",flush=True)
            print("fly:result:{",flush=True)
            raise SystemExit(1)
        return ask(op)
    execute.__globals__["ask"]=interrupt
execute()
