"""Register only configured Alt+number combinations with Windows repeat suppression."""
import ctypes as c
from ctypes import wintypes as wt
import sys
import json
import os
import threading
import queue
import time
from foreground import app_window, focus
updates = queue.SimpleQueue()
parent = os.getppid()

user = c.WinDLL("user32")
msg = wt.MSG()
thread_id = c.windll.kernel32.GetCurrentThreadId()
user.PeekMessageW(c.byref(msg), None, 0, 0, 0)
UPDATE = 0x8001

def commands():
    for line in sys.stdin:
        updates.put(line.strip())
        user.PostThreadMessageW(thread_id, UPDATE, 0, 0)
    user.PostThreadMessageW(thread_id, 0x12, 0, 0)

threading.Thread(target=commands, daemon=True).start()
active = set()
targets = []
armed = None
deadline = 0
def disarm():
    global armed
    if armed is not None:
        user.KillTimer(None, timer)
        user.UnregisterHotKey(None, 10)
        user.UnregisterHotKey(None, 11)
        armed = None

while user.GetMessageW(c.byref(msg), None, 0, 0) > 0:
    if msg.message == UPDATE:
        line = updates.get()
        disarm()
        config = json.loads(line)
        targets = config["targets"]
        wanted = {i for i in range(1, 10) if config["mask"] & (1 << i)}
        for i in active - wanted:
            user.UnregisterHotKey(None, i)
            active.remove(i)
        failed = []
        for i in sorted(wanted - active):
            if user.RegisterHotKey(None, i, 0x4001, 48+i):  # MOD_NOREPEAT | MOD_ALT
                active.add(i)
            else:
                failed.append(str(i))
        if failed:
            print("!" + "".join(failed), flush=True)
    elif (msg.message == 0x113 and armed and msg.wParam == timer) or (msg.message == 0x312 and msg.wParam in (10,11)):
        disarm()
        print("cancel", flush=True)
    elif msg.message == 0x312 and msg.wParam in active:
        n = msg.wParam
        now = time.monotonic()
        if armed == n and now < deadline:
            disarm()
            print("switch", flush=True)
            target = targets[n - 1]
            hwnd = app_window(*target) if target else None
            if hwnd and focus(hwnd):
                print("focused", flush=True)
                continue
            user.AllowSetForegroundWindow(parent)
            print("open:", n, sep="", flush=True)
        else:
            disarm()
            armed = n
            deadline = now + 1
            timer = user.SetTimer(None, 0, 1000, None)
            user.RegisterHotKey(None, 10, 0x4000, 27)
            user.RegisterHotKey(None, 11, 0x4001, 27)
            print(n, flush=True)

