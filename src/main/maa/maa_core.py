"""One isolated MaaCore handle for exactly one custom round.

Only the trusted host assembles the task list. Never edit gui.new.json, invoke
LinkStart, or let an empty stage select whatever happens to be on screen.
"""
import ctypes as ct
import json
import os
import time

from maa_callbacks import CallbackLog


def execute(app, adb, home, plan, ask):
    steps = plan["steps"]
    log = CallbackLog(steps)
    callback_type = ct.CFUNCTYPE(None, ct.c_int32, ct.c_char_p, ct.c_void_p)
    callback = callback_type(log)
    handle, string, boolean, number = ct.c_void_p, ct.c_char_p, ct.c_uint8, ct.c_int32
    home.mkdir(parents=True, exist_ok=True)
    with os.add_dll_directory(str(app)):
        dll = ct.CDLL(str(app / "MaaCore.dll"))

        def api(name, result, *args):
            func = getattr(dll, "Asst" + name)
            func.argtypes, func.restype = args, result
            return func

        version = api("GetVersion", string)().decode("ascii").lstrip("v")
        if version.split(".")[:3] != plan["version"].lstrip("v").split(".")[:3]:
            raise ValueError("MAA 核心版本与关卡列表不匹配")
        if not api("SetUserDir", boolean, string)(str(home).encode()):
            raise ValueError("无法设置独立运行目录")
        load = api("LoadResource", boolean, string)
        if not load(str(app).encode()) or (plan.get("overlay") and not load(str(app / "cache").encode())):
            raise ValueError("MAA 资源未能加载")
        instance = api("CreateEx", handle, callback_type, handle)(callback, None)
        if not instance:
            raise ValueError("MAA 实例创建失败")
        started = False
        try:
            connect = api("AsyncConnect", number, handle, string, string, string, boolean)
            if (not connect(instance, str(adb).encode(), b"127.0.0.1:16384", b"MuMuEmulator12", 1)
                    or not api("Connected", boolean, handle)(instance)):
                raise ValueError("MAA 未连接到指定模拟器")
            append = api("AppendTask", number, handle, string, string)
            for step in steps:
                task_id = append(instance, step["type"].encode(), json.dumps(step["params"]).encode())
                if task_id <= 0 or task_id in log.ids:
                    raise ValueError("MAA 无法确认指定任务")
                log.ids.append(task_id)
            # A stage can expire while the emulator is booting or attaching.
            ask("confirm")
            if log.done.is_set() or not api("Start", boolean, handle)(instance):
                raise ValueError("MAA 无法启动指定任务")
            started = True
            deadline = time.monotonic() + 24 * 3600
            previous = ""
            while not log.done.wait(1):
                if log.step and previous != log.step:
                    previous = log.step
                    print("fly:step:" + previous, flush=True)
                if time.monotonic() > deadline:
                    return "unknown", None
                if ask("cancel"):
                    api("Stop", boolean, handle)(instance)
                    log.done.wait(10)
                    break
            return log.result()
        finally:
            if started and api("Running", boolean, handle)(instance):
                api("Stop", boolean, handle)(instance)
            api("Destroy", None, handle)(instance)
