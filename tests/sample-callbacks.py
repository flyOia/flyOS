"""Synthetic callbacks only. No DLL or simulator."""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/main/maa"))
from maa_callbacks import CallbackLog


def run(series=2, cost=12, times=2, quantity=3, medicine=1, repeat=False, stone=False, key="30012"):
    steps = [{"type":"Fight","params":{"stage":"1-7","series":2,"times":3,"medicine":1,"stone":0}}]
    log = CallbackLog(steps)
    log.ids = [11]

    def emit(code, **kw):
        log(code, json.dumps(dict(taskid=11, taskchain="Fight", **kw)), None)

    emit(10001)
    for _ in range(2 if repeat else 1):
        emit(20003, what="FightTimes", details={"series":series,"sanity_cost":cost})
        emit(20003, what="UseMedicine", details={"count":medicine})
        if stone:
            emit(20002, details={"task":"StoneConfirm"})
        emit(20003, what="StageDrops", details={"stage":{"stageCode":"1-7"},"cur_times":times,
             "drops":[{"itemId":key,"quantity":quantity}]})
    emit(10002)
    emit(3, finished_tasks=[11])
    return log.result()


assert run() == ("success", {"stage":"1-7","count":2,"sanity":12,"medicine":1,"stones":0,"drops":{"30012":3}})
assert run(cost=None)[1]["sanity"] is None
for key in ("cost", "quantity", "medicine", "times", "series"):
    for invalid in (-1, True, 1.5, "1", 2**31):
        assert run(**{key:invalid}) == ("unknown", None), (key,invalid)
for change in (dict(times=0),dict(series=0),dict(series=3),dict(times=4),dict(medicine=2),
               dict(key="bad/item"),dict(repeat=True),dict(stone=True)):
    assert run(**change) == ("unknown", None), change
