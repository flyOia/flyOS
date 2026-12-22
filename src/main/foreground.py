"""Locate a specific desktop window on user launch, without persistent topmost flags."""
import ctypes as c
from ctypes import wintypes as w
import os
import subprocess
import sys
import time

user = c.WinDLL("user32")
kernel = c.WinDLL("kernel32")
user.GetForegroundWindow.restype = w.HWND
kernel.OpenProcess.restype = w.HANDLE
kernel.CloseHandle.argtypes = [w.HANDLE]
kernel.QueryFullProcessImageNameW.argtypes = [w.HANDLE, w.DWORD, w.LPWSTR, c.POINTER(w.DWORD)]
kernel.GetApplicationUserModelId.argtypes = [w.HANDLE, c.POINTER(w.UINT), w.LPWSTR]
callback = c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)


def app_window(mode, target):
    found = []
    checked = {}

    @callback
    def visit(hwnd, _):
        if not user.IsWindowVisible(hwnd) or not user.GetWindowTextLengthW(hwnd):
            return True
        if user.GetWindowLongW(hwnd, -20) & 0x80:  # tool window
            return True
        cloaked = w.DWORD()
        c.windll.dwmapi.DwmGetWindowAttribute(hwnd, 14, c.byref(cloaked), 4)
        if cloaked.value:
            return True
        pid = w.DWORD()
        user.GetWindowThreadProcessId(hwnd, c.byref(pid))
        if pid.value not in checked:
            checked[pid.value] = False
            handle = kernel.OpenProcess(0x1000, False, pid.value)
            if handle:
                try:
                    buf = c.create_unicode_buffer(32768)
                    size = w.DWORD(len(buf))
                    if mode == "app":
                        ok = kernel.GetApplicationUserModelId(handle, c.byref(size), buf) == 0
                    else:
                        ok = kernel.QueryFullProcessImageNameW(handle, 0, buf, c.byref(size))
                    checked[pid.value] = ok and buf.value.casefold() == target.casefold()
                finally:
                    kernel.CloseHandle(handle)
        if checked[pid.value]:
            found.append(hwnd)
            return False
        return True

    user.EnumWindows(visit, 0)
    return found[0] if found else None


def explorer_window(target):
    # Match the actual directory, not a possibly duplicated window caption.
    command = r"""
    $path=$env:FLY_FOLDER.TrimEnd('\')
    foreach($item in (New-Object -ComObject Shell.Application).Windows()){
        try {
            if ($item.Document.Folder.Self.Path.TrimEnd('\') -eq $path) {
                $item.HWND
                break
            }
        } catch {}
    }
    """
    result = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command],
                            env={**os.environ, "FLY_FOLDER": target}, capture_output=True,
                            timeout=3, creationflags=subprocess.CREATE_NO_WINDOW)
    value = result.stdout.strip()
    return int(value) if value.isdigit() else None


def focus(hwnd):
    if user.IsIconic(hwnd):
        user.ShowWindowAsync(hwnd, 9)
        for _ in range(12):
            if not user.IsIconic(hwnd):
                break
            time.sleep(.01)
    if user.GetForegroundWindow() != hwnd:
        if user.SetForegroundWindow(hwnd):
            for _ in range(12):
                if user.GetForegroundWindow() == hwnd:
                    break
                time.sleep(.01)
    return user.GetForegroundWindow() == hwnd


def main(mode, target):
    find = (lambda: explorer_window(target)) if mode == "folder" else (lambda: app_window(mode, target))
    hwnd = find()
    if hwnd and focus(hwnd):
        print("focused", flush=True)
        return
    print("launch", flush=True)
    if sys.stdin.readline().strip() != "started":
        return
    before = user.GetForegroundWindow()
    end = time.monotonic() + 6
    while time.monotonic() < end:
        time.sleep(.15)
        hwnd = find()
        current = user.GetForegroundWindow()
        if hwnd and current == hwnd:
            return
        if current and current != before:
            return
        if hwnd:
            focus(hwnd)
            return


if __name__ == "__main__":
    main(*sys.argv[1:])
