"""Collect a single verified LinkStart round. Tag calculations are never hires."""
import base64
import io
import json
import os
from pathlib import Path
import re
import subprocess
import time


SLOT = re.compile(r"\bFound slot index\s+([0-3])\s*\.")
LABEL = "Assistant::append_callback | "
NAME = re.compile(r"[\w ·.「」'’\-]{1,32}")
TAG = re.compile(r"[\w ·\-]{1,24}")


def valid_tags(tags):
    return (isinstance(tags, list) and 1 <= len(tags) <= 5 and
            all(isinstance(tag, str) and tag.strip() and TAG.fullmatch(tag) for tag in tags))


def better_offer(level, tags, previous):
    return (not previous or level > previous["stars"] or
            (level == previous["stars"] and len(tags) < len(previous["tags"])))


def highest(details):
    """A combination's level is its guarantee, not the rarest possible pick."""
    tags = details.get("tags")
    combinations = details.get("result")
    if not valid_tags(tags) or not isinstance(combinations, list):
        return None
    best = None
    for row in combinations[:64]:
        if not isinstance(row, dict):
            continue
        level, chosen = row.get("level"), row.get("tags")
        if type(level) is not int or level not in (5, 6):
            continue
        if (not isinstance(chosen, list) or not 1 <= len(chosen) <= 3 or
                not all(v in tags for v in chosen) or len(set(chosen)) != len(chosen)):
            continue
        opers = row.get("opers")
        if opers is not None:
            if not isinstance(opers, list) or not opers or not all(
                isinstance(v, dict) and type(v.get("level")) is int and level <= v["level"] <= 6 for v in opers
            ) or min(v["level"] for v in opers) != level:
                continue
        if better_offer(level, chosen, best):
            best = {"stars": level, "tags": chosen, "observed": list(dict.fromkeys(tags))}
    return best


def roster(app):
    file = app / "resource" / "recruitment.json"
    if file.stat().st_size > 2048 * 1024:
        return {}
    result = {}
    for op in json.loads(file.read_text("utf-8-sig"))["operators"]:
        name, stars = op["name"], op["rarity"]
        if type(stars) is int and 1 <= stars <= 6 and NAME.fullmatch(name):
            result[name] = stars
    return result


def evidence(lines, names):
    labels = {"".join(line.split()) for line in lines if isinstance(line, str)}
    found = [name for name in names if "".join(name.split()) in labels]
    stars = {len(v) for v in labels if re.fullmatch("★{1,6}", v)}
    return found, stars


def identify(readings, names):
    # Require two independent reads of the same settlement panel. Reject
    # ambiguous names, other interface text and contradictory star counts.
    candidates = []
    for lines in readings:
        found, stars = evidence(lines, names)
        if len(found) > 1 or len(stars) > 1:
            return None
        if found:
            name = found[0]
            if stars and names[name] not in stars:
                return None
            candidates.append((names[name], name))
        elif stars:
            candidates.append((next(iter(stars)), None))
    if len(candidates) < 2 or len({s for s, _ in candidates}) != 1:
        return None
    seen = [n for _, n in candidates if n]
    if len(set(seen)) > 1:
        return None
    return {"stars": candidates[0][0], **({"name": seen[0]} if len(seen) >= 2 else {})}


def encode_panel(panel):
    buf = io.BytesIO()
    panel.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def crop(adb):
    from PIL import Image
    raw = subprocess.check_output([str(adb), "-s", "127.0.0.1:16384", "exec-out", "screencap", "-p"],
                                  timeout=1.5, creationflags=subprocess.CREATE_NO_WINDOW,
                                  stderr=subprocess.DEVNULL)
    if len(raw) > 12 * 1024 * 1024:
        return None
    with Image.open(io.BytesIO(raw)) as frame:
        w, h = frame.size
        if frame.format != "PNG" or w <= h or w*h > 9000000:
            return None
        # The result text is on the left. Never write a screenshot to disk.
        panel = frame.crop((0, h*3//8, w*3//5, h*19//20)).convert("L")
        panel.thumbnail((960, 680))
        return encode_panel(panel)


OCR_TIMEOUT = 12


def recognize(panels, timeout=OCR_TIMEOUT):
    # Windows OCR works entirely on local, in-memory images. The command
    # contains only host code; input is sent separately via standard input.
    script = Path(__file__).with_name("maa-recruit-ocr.ps1").read_text(encoding="utf8")
    exe = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    result = subprocess.run([str(exe), "-NoProfile", "-NonInteractive", "-Command", script],
                            input=("\n".join(panels)+"\n").encode("ascii"),
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            check=True, timeout=timeout, creationflags=subprocess.CREATE_NO_WINDOW)
    rows = [json.loads(line) for line in result.stdout.decode("utf-8-sig").splitlines()]
    if len(rows) != len(panels) or not all(isinstance(row, list) for row in rows):
        raise ValueError("OCR results incomplete")
    return rows


def smaller_panels(packet):
    # Windows OCR can miss a short name at the original glyph size.
    from PIL import Image
    with Image.open(io.BytesIO(base64.b64decode(packet))) as panel:
        for percent in (80, 50, 33):
            size = tuple(max(1, dim * percent // 100) for dim in panel.size)
            yield encode_panel(panel.resize(size, Image.Resampling.LANCZOS))


def read_panels(panels, names, allowed):
    started = time.monotonic()
    rows = recognize(panels)
    missing = [i for i, lines in enumerate(rows) if not evidence(lines, names)[0]]
    if not missing or not names:
        return rows
    if not allowed():
        raise PermissionError("招募识别已关闭")
    # Each scale is evidence from the same frame, never a second vote.
    # Keep the original lines so conflicting names or stars still reject a hire.
    try:
        retries = []
        for i in missing:
            if time.monotonic() - started >= OCR_TIMEOUT:
                return rows
            retries.extend((i, image) for image in smaller_panels(panels[i]))
    except (OSError, ValueError):
        return rows
    if not allowed():
        raise PermissionError("招募识别已关闭")
    try:
        remaining = OCR_TIMEOUT - (time.monotonic() - started)
        if remaining <= 0:
            return rows
        extra = recognize([image for _, image in retries], timeout=remaining)
    except (OSError, ValueError, subprocess.SubprocessError):
        # A failed retry must not discard unrelated, already readable slots.
        return rows
    for (i, _), lines in zip(retries, extra):
        rows[i] = rows[i] + lines
    return rows


class Recruitment:
    def __init__(self, pid, app, adb, allowed):
        self.marker = "[Px%d]" % pid
        self.app, self.adb, self.allowed = app, adb, allowed
        self.pending = {}
        self.seen = self.uncertain = False
        self.slot = self.current = self.slot_tags = None
        self.groups = {}
        self.frames = []
        self.completed = set()
        self.enabled = False

    def _discard_frames(self):
        # Keep each collection in the unread count, but invalidate its indices
        # before another Recruit chain can reuse the same frame positions.
        self.frames.clear()
        for indices in self.groups.values():
            indices.clear()

    def begin(self):
        self.seen = True
        self.slot = self.current = self.slot_tags = None
        self.enabled = self.allowed()
        if not self.enabled:
            self._discard_frames()

    def observe(self, line, task, uuid):
        if self.marker not in line:
            return
        if LABEL not in line:
            hit = SLOT.search(line)
            if hit:
                self.slot = int(hit[1])+1
                self.current = self.slot_tags = None
            elif "Found slot index" in line:
                self.current = self.slot = self.slot_tags = None
                self.uncertain = True
            return
        event, _, raw = line.split(LABEL, 1)[1].partition(" ")
        if event not in ("SubTaskStart", "SubTaskCompleted", "SubTaskExtraInfo", "SubTaskError"):
            return
        try:
            msg = json.loads(raw)
            if not isinstance(msg, dict) or (msg.get("taskid"), msg.get("taskchain")) != task:
                return
            if type(msg.get("taskid")) is not int or (uuid and msg.get("uuid") and msg["uuid"] != uuid):
                return
            what, info = msg.get("what"), msg.get("details")
            action = event in ("SubTaskStart", "SubTaskCompleted")
            step = info.get("task") if isinstance(info, dict) else None
            # The refresh notification itself is sufficient, even when it
            # carries no details. A new screen can never finish an old capture.
            if what == "RecruitTagsRefreshed" or (action and step == "RecruitRefreshConfirm"):
                self.current = self.slot_tags = None
                if self.slot is None:
                    self.uncertain = True
                else:
                    self.pending.pop(self.slot, None)
                return
            # A tag callback still marks a visit if its payload was lost.
            # Handle it like empty tags after checking the task and device.
            if not isinstance(info, dict):
                if event != "SubTaskExtraInfo" or what not in ("RecruitTagsDetected", "RecruitResult", "RecruitError"):
                    return
                info = {}
            if step == "RecruitFinish" and msg.get("subtask") == "ProcessTask":
                # A settled operator separates completed tag groups. Retain
                # the old offer, not its position for a subsequent refresh.
                if self.slot_tags is not None:
                    self.slot = self.slot_tags = None
                number = info.get("exec_times")
                if event == "SubTaskError" or type(number) is not int or not 1 <= number <= 100:
                    self.current = None
                    self.uncertain = True
                    return
                key = (task[0], number)
                if event == "SubTaskStart" and key not in self.groups:
                    self.groups[key] = []
                    self.current = key
                    self.until = time.monotonic()+3.5
                elif key not in self.groups or (self.current is not None and key != self.current):
                    # Never extend an older capture across a missed start or
                    # an out-of-order callback. A lone completion counts once
                    # as unread and a late start cannot reopen that group.
                    self.current = None
                    self.uncertain = True
                    if event == "SubTaskCompleted":
                        self.groups.setdefault(key, [])
                elif event == "SubTaskCompleted":
                    self.completed.add(key)
                return
            if what == "RecruitError" or (action and step == "RecruitConfirm"):
                self.current = None
                self.pending.pop(self.slot, None)
                self.slot = self.slot_tags = None
                return
            if event != "SubTaskExtraInfo" or what not in ("RecruitTagsDetected", "RecruitResult"):
                return
            self.current = None
            # A new slot marker can be followed directly by RecruitResult.
            # Discard the previous visit once, before comparing this group's offers.
            if self.slot is not None and self.slot_tags is None:
                self.pending.pop(self.slot, None)
            tags = info.get("tags")
            if self.slot is None or not valid_tags(tags):
                self.slot = self.slot_tags = None
                self.uncertain = True
                return
            signature = tuple(sorted(tags))
            if self.slot_tags is not None and (what == "RecruitTagsDetected" or self.slot_tags != signature):
                # A missing location must never erase or upgrade the last verified
                # slot. Wait for a fresh index before accepting any more results.
                self.slot = self.slot_tags = None
                self.uncertain = True
                return
            self.slot_tags = signature
            if what == "RecruitTagsDetected":
                return
            if not isinstance(info.get("result"), list):
                self.uncertain = True
                return
            best = highest(info)
            if best and better_offer(best["stars"], best["tags"], self.pending.get(self.slot)):
                self.pending[self.slot] = best
        except (ValueError, TypeError, AttributeError, RecursionError):
            # A truncated callback may hide a screen or position change.
            # Keep verified offers but require a new marker for the next one.
            self.current = self.slot = self.slot_tags = None
            self.uncertain = True

    def poll(self):
        if not self.enabled or not self.current or time.monotonic() > self.until:
            return
        group = self.groups[self.current]
        if len(group) >= 6 or len(self.frames) >= 24:
            return
        try:
            if not self.allowed():
                self.enabled = False
                self._discard_frames()
                return
            packet = crop(self.adb)
            if packet:
                group.append(len(self.frames))
                self.frames.append(packet)
        except Exception:
            self.enabled = False

    def result(self):
        if not self.seen:
            return None
        hired = []
        try:
            if self.frames and self.allowed():
                names = roster(self.app)
                readings = read_panels(self.frames, names, self.allowed)
                if not self.allowed():
                    raise PermissionError("招募识别已关闭")
                for key, indices in self.groups.items():
                    if key in self.completed:
                        op = identify([readings[i] for i in indices], names)
                        if op:
                            hired.append(op)
        except Exception:
            self.uncertain = True
        finally:
            self._discard_frames()
        return {"hired": hired, "unread": len(self.groups)-len(hired),
                "uncertain": self.uncertain,
                "pending": [dict(slot=i, **row) for i, row in sorted(self.pending.items())]}
