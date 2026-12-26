"""Validate one custom MaaCore round without loading the native library."""
import json
import re
import threading

MAX_COUNTER = 2**31 - 1


def counter(value, minimum=0, maximum=MAX_COUNTER):
    # bool is an int subclass. Never coerce untrusted counts or discard a
    # bad item and publish the rest as a verified round.
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError("invalid MaaCore counter")
    return value


class CallbackLog:
    def __init__(self, steps):
        self.steps = steps
        self.ids = []
        self.completed = []
        self.active = self.uuid = None
        self.finished = self.invalid = False
        self.done = threading.Event()
        self.failed = self.stopped = False
        self.step = ""
        fight = next((s["params"] for s in steps if s["type"] == "Fight"), {})
        self.stage = fight.get("stage")
        self.limits = fight
        self.series, self.cost = 1, None
        self.drops = {}
        self.count = self.sanity = self.medicine = self.stones = 0
        self.missing_cost = False

    def __call__(self, code, raw, _):
        # MaaCore may still deliver cleanup callbacks after we request Stop.
        # A malformed sequence must not become an apparent successful stop.
        if self.done.is_set() and not self.finished:
            return
        if code in (0, 1):
            self.failed = True
            self.done.set()
            return
        try:
            event = json.loads(raw or b"{}")
            unknown_task = code == 20000 and event.get("what") == "UnknownTask"
            stone = code == 20002 and event.get("details", {}).get("task") == "StoneConfirm"
            combat = code == 20003 and event.get("what") in ("FightTimes", "StageDrops", "UseMedicine")
            if code not in (3, 10000, 10001, 10002, 10004) and not (combat or stone or unknown_task):
                return
            task_id, chain = event["taskid"], event["taskchain"]
            if self.finished or type(task_id) is not int or task_id <= 0 or len(self.ids) != len(self.steps):
                raise ValueError()
            if event.get("uuid"):
                if self.uuid is not None and event["uuid"] != self.uuid:
                    raise ValueError()
                self.uuid = event["uuid"]
            task = (task_id, chain)
            if code == 3:
                finished = event["finished_tasks"]
                if (self.active or not self.ids or task != (self.ids[-1], self.steps[-1]["type"]) or
                        not isinstance(finished, list) or not all(type(n) is int for n in finished) or
                        finished != self.ids or self.completed != self.ids):
                    raise ValueError()
                self.finished = True
                self.done.set()
            elif code == 10001:
                i = len(self.completed)
                if (self.active or i >= len(self.ids) or task_id in self.completed or
                        task != (self.ids[i], self.steps[i]["type"])):
                    raise ValueError()
                self.active = task
                self.step = chain
            elif task != self.active:
                raise ValueError()
            elif code == 10002:
                self.completed.append(task_id)
                self.active = None
            elif code in (10000, 10004) or unknown_task:
                self.stopped = code == 10004
                self.failed = not self.stopped
                self.done.set()
            else:
                if chain != "Fight":
                    raise ValueError()
                if stone:
                    self.stones = counter(self.stones + 1, 0, self.limits.get("stone", 0))
                else:
                    self.combat(event["what"], event["details"])
        except Exception:
            # Never propagate exceptions through ctypes or mark a broken
            # callback sequence as a verified result.
            self.invalid = True
            self.done.set()

    def combat(self, what, data):
        if what == "FightTimes":
            maximum = self.limits.get("series") or 10
            self.series = counter(data.get("series", 1), 1, maximum)
            self.cost = data.get("sanity_cost")
            if self.cost is not None:
                counter(self.cost)
            if "times" in data:
                counter(data["times"], 0, self.limits.get("times", MAX_COUNTER))
        elif what == "UseMedicine":
            self.medicine = counter(self.medicine + counter(data["count"]), 0, self.limits.get("medicine", 0))
        elif what == "StageDrops":
            if not self.stage or data["stage"]["stageCode"] != self.stage:
                self.failed = True
                self.done.set()
                return
            # Only an omitted cur_times permits the series fallback.
            runs = counter(data.get("cur_times", self.series), 1, self.limits.get("series") or 10)
            count = counter(self.count + runs, 1, self.limits.get("times", MAX_COUNTER))
            drops = data["drops"]
            if not isinstance(drops, list):
                raise ValueError()
            totals = self.drops.copy()
            for item in drops:
                key = item["itemId"]
                if not re.fullmatch(r"[a-zA-Z0-9_-]{1,96}", key):
                    raise ValueError()
                totals[key] = counter(totals.get(key, 0) + counter(item["quantity"]))
            if self.cost is None:
                self.missing_cost = True
            else:
                self.sanity = counter(self.sanity + self.cost)
            self.count, self.drops = count, totals

    def result(self):
        if self.stopped:
            return "stopped", None
        if self.failed:
            return "failed", None
        if self.invalid or not self.finished or (self.stage and not self.count):
            return "unknown", None
        return "success", dict(stage=self.stage, count=self.count, medicine=self.medicine, stones=self.stones,
                               sanity=None if self.missing_cost else self.sanity, drops=self.drops)
