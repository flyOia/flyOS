"""Show the dashboard on Ctrl + Win + Alt."""
import ctypes
import threading
import sys
import time

def home_shortcut(stop):
    pressed=ctypes.WinDLL("user32").GetAsyncKeyState
    def down(vk):
        return bool(pressed(vk)&0x8000)
    held=False
    last=None
    while not stop.wait(.012):
        chord=down(0x11) and down(0x12) and (down(0x5b) or down(0x5c))
        if chord and not held:
            now=time.monotonic()
            double=last is not None and now-last<=.6
            print("hide" if double else "home",flush=True)
            last=None if double else now
        held=chord


if __name__=="__main__":
    stop=threading.Event()
    threading.Thread(target=home_shortcut,args=(stop,),daemon=True).start()
    sys.stdin.read()
    stop.set()
