"""flyOS 任务完成提醒 · 监听 DeepSeek Harness 会话轮次结束。

只读 <DSH_HOME>/storages/session_projcache/sessions/*.json 里的轮次状态，
在轮次收尾（openTurnStartSeq 与 openStep 都为空、lastStepBoundary 为 end）时
往 %APPDATA%\\flyOS\\inbox 写一条本机通知。不读对话内容，只取标题与轮次计数。

单实例：%LOCALAPPDATA%\\flyOS\\deepseek\\watch.lock + 心跳；
状态：同目录 watch-state.json（provider 与面板都读它）；
日志：同目录 watch.log（超过 256 KiB 自动截断）。
"""

import json
import os
import subprocess
import sys
import time
import uuid
from collections import deque
from datetime import datetime

POLL_SECONDS = 3.0
FRESH_MS = 15000
MAX_FILES = 80
MAX_BYTES = 2 * 1024 * 1024
MAX_AGE_SECONDS = 3 * 24 * 3600
RATE_WINDOW = 30.0
RATE_LIMIT = 5
APP_NAME = "DeepSeek Harness"
TITLE_LIMIT = 150
BODY_LIMIT = 4000


def state_dir():
    base = os.environ.get("LOCALAPPDATA") or os.path.join(
        os.path.expanduser("~"), "AppData", "Local"
    )
    return os.path.join(base, "flyOS", "deepseek")


def dsh_home():
    raw = os.environ.get("DSH_HOME")
    if raw and raw.strip():
        return os.path.expanduser(raw.strip())
    return os.path.join(os.path.expanduser("~"), ".dsh")


def inbox_dir():
    base = os.environ.get("APPDATA") or os.path.join(
        os.path.expanduser("~"), "AppData", "Roaming"
    )
    return os.path.join(base, "flyOS", "inbox")


def now_ms():
    return int(time.time() * 1000)


def log(message):
    try:
        path = os.path.join(state_dir(), "watch.log")
        if os.path.isfile(path) and os.path.getsize(path) > 256 * 1024:
            os.replace(path, path + ".1")
        with open(path, "a", encoding="utf-8") as handle:
            handle.write("%s %s\n" % (datetime.now().strftime("%Y-%m-%d %H:%M:%S"), message))
    except OSError:
        pass


def read_json(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return default


def write_json(path, payload):
    try:
        directory = os.path.dirname(path)
        os.makedirs(directory, exist_ok=True)
        temp = path + ".tmp"
        with open(temp, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False)
        os.replace(temp, path)
        return True
    except OSError:
        return False


def acquire_lock():
    """单实例：用 O_EXCL 抢锁，锁文件存在但心跳过期则视为残留。"""
    lock = os.path.join(state_dir(), "watch.lock")
    os.makedirs(state_dir(), exist_ok=True)
    for _ in range(2):
        try:
            handle = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(handle, str(os.getpid()).encode("ascii"))
            os.close(handle)
            return lock
        except FileExistsError:
            state = read_json(os.path.join(state_dir(), "watch-state.json"), {}) or {}
            beat = state.get("beatAt") if isinstance(state.get("beatAt"), (int, float)) else 0
            if now_ms() - beat < FRESH_MS:
                return None
            try:
                os.remove(lock)
            except OSError:
                return None
        except OSError:
            return None
    return None


def release_lock(lock):
    try:
        if lock:
            os.remove(lock)
    except OSError:
        pass


def notify(title, body):
    """把消息原子地写进 flyOS 通知目录。返回是否成功。"""
    title = (title or "").strip()[:TITLE_LIMIT]
    body = (body or "").strip()[:BODY_LIMIT]
    if not title:
        return False
    payload = {"app": APP_NAME, "title": title}
    if body:
        payload["body"] = body
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    if len(data) > 32 * 1024:
        return False
    directory = inbox_dir()
    try:
        os.makedirs(directory, exist_ok=True)
        name = uuid.uuid4().hex
        temp = os.path.join(directory, name + ".tmp")
        with open(temp, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, os.path.join(directory, name + ".json"))
        return True
    except OSError as exc:
        log("notify failed: %r" % (exc,))
        return False


def turn_state(path):
    """读一个会话的轮次状态；不完整或空白会话返回 None。"""
    try:
        if os.path.getsize(path) > MAX_BYTES:
            return None
        if time.time() - os.path.getmtime(path) > MAX_AGE_SECONDS:
            return None
        with open(path, "r", encoding="utf-8") as handle:
            doc = json.load(handle)
    except (OSError, ValueError):
        return None
    record = doc.get("record") if isinstance(doc, dict) else None
    rows = record.get("rows") if isinstance(record, dict) else None
    if not isinstance(rows, dict):
        return None
    boundary = (rows.get("turnBoundary") or {}).get("val") or {}
    stats = (rows.get("sessionStats") or {}).get("val") or {}
    meta = (rows.get("sessionListMetadata") or {}).get("val") or {}
    title = (rows.get("title") or {}).get("val")
    if not isinstance(boundary, dict) or not isinstance(stats, dict):
        return None
    if meta.get("blank"):
        return None
    turn = boundary.get("lastTurn")
    if not isinstance(turn, int) or turn <= 0:
        return None
    closed = boundary.get("openTurnStartSeq") is None and stats.get("openStep") is None
    step_boundary = boundary.get("lastStepBoundary") or {}
    ended = isinstance(step_boundary, dict) and step_boundary.get("kind") == "end"
    return {
        "id": os.path.basename(path)[:-5],
        "turn": turn,
        "steps": stats.get("steps") if isinstance(stats.get("steps"), int) else 0,
        "closed": closed and ended,
        "title": title if isinstance(title, str) else "",
        "mtime": int(os.path.getmtime(path) * 1000),
    }


def scan(state, notify_log, startup=False):
    root = os.path.join(dsh_home(), "storages", "session_projcache", "sessions")
    try:
        names = [os.path.join(root, name) for name in os.listdir(root) if name.endswith(".json")]
    except OSError:
        return 0
    names = [name for name in names if os.path.isfile(name)]
    names.sort(key=lambda item: os.path.getmtime(item), reverse=True)
    seen = state.get("sessions") if isinstance(state.get("sessions"), dict) else {}
    trimmed = {}
    sent = 0
    for path in names[:MAX_FILES]:
        info = turn_state(path)
        if info is None:
            continue
        key = info["id"]
        # done = 已收尾的轮次数；正在跑的那一轮不算完成
        done = info["turn"] if info["closed"] else max(0, info["turn"] - 1)
        previous = seen.get(key)
        fresh = {"done": done, "turn": info["turn"], "at": now_ms()}
        if not isinstance(previous, dict):
            trimmed[key] = fresh  # 首次见到：只做基线，不补发历史
            continue
        before = previous.get("done")
        if not isinstance(before, int):
            before = previous.get("turn")
        if not isinstance(before, int):
            trimmed[key] = fresh
            continue
        if done <= before:
            trimmed[key] = fresh
            continue
        if startup and info["mtime"] < now_ms() - 300 * 1000:
            trimmed[key] = fresh  # 启动时静默推进基线，避免补发旧提醒
            continue
        cutoff = now_ms() - RATE_WINDOW * 1000
        while notify_log and notify_log[0] < cutoff:
            notify_log.popleft()
        if len(notify_log) >= RATE_LIMIT:
            trimmed[key] = previous  # 抑制但保留基线，下个窗口重试
            log("rate limited: session=%s turn=%d" % (key[:16], done))
            continue
        title_text = info["title"].strip() or "未命名会话"
        short = title_text if len(title_text) <= 40 else title_text[:39] + "…"
        body = "%s · 第 %d 轮完成 · %d 步 · %s" % (
            short, done, info["steps"], datetime.now().strftime("%H:%M"),
        )
        if not notify("DeepSeek 任务完成", body):
            trimmed[key] = previous
            continue
        notify_log.append(now_ms())
        state["lastNotifyAt"] = now_ms()
        state["notified"] = int(state.get("notified") or 0) + 1
        state["lastSession"] = key
        state["lastTurn"] = done
        trimmed[key] = fresh
        sent += 1
        log("notified session=%s turn=%d" % (key[:16], done))
    state["sessions"] = dict(list(trimmed.items())[:MAX_FILES])
    return sent


def stop():
    """--stop：按状态文件里的 pid 结束常驻进程，并让锁立刻可复用。"""
    state = read_json(os.path.join(state_dir(), "watch-state.json"), {}) or {}
    pid = state.get("pid") if isinstance(state, dict) else None
    if isinstance(pid, int) and pid > 0 and pid != os.getpid():
        try:
            subprocess.run(["taskkill", "/PID", str(pid), "/F"],
                           capture_output=True, timeout=10)
        except (OSError, subprocess.SubprocessError):
            pass
        log("stop requested pid=%d" % pid)
    if isinstance(state, dict):
        state["beatAt"] = 0
        state["stoppedAt"] = now_ms()
        write_json(os.path.join(state_dir(), "watch-state.json"), state)
    try:
        os.remove(os.path.join(state_dir(), "watch.lock"))
    except OSError:
        pass
    return 0


def main():
    if "--stop" in sys.argv:
        return stop()
    lock = acquire_lock()
    if lock is None:
        return 0
    log("watch started pid=%d" % os.getpid())
    notify_log = deque()
    started = now_ms()
    first = True
    try:
        while True:
            state = read_json(os.path.join(state_dir(), "watch-state.json"), {}) or {}
            if not isinstance(state, dict):
                state = {}
            state["version"] = 1
            state["pid"] = os.getpid()
            state["startedAt"] = int(state.get("startedAt") or started)
            state["beatAt"] = now_ms()
            try:
                scan(state, notify_log, startup=first)
            except Exception as exc:  # noqa: BLE001 - 常驻进程不能因为一次扫描退出
                log("scan failed: %r" % (exc,))
            first = False
            write_json(os.path.join(state_dir(), "watch-state.json"), state)
            time.sleep(POLL_SECONDS)
    except KeyboardInterrupt:
        return 0
    finally:
        release_lock(lock)
        log("watch stopped pid=%d" % os.getpid())


if __name__ == "__main__":
    sys.exit(main())
