"""No emulator, network calls, Windows OCR or personal logs."""
import json
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"src/main/maa"))
import maa_recruit as recruit

names = {"示例甲": 3, "示例乙": 4}
assert recruit.identify([["示例甲"], ["示 例 甲"]], names) == {"name": "示例甲", "stars": 3}
assert recruit.identify([["示例乙"]], names) is None
assert recruit.identify([["示例甲"], ["示例乙"]], names) is None
assert recruit.identify([["示例甲", "★★★★"], ["示例甲"]], names) is None
assert recruit.identify([["★★★★"], ["★ ★ ★ ★"]], names) == {"stars": 4}
assert recruit.identify([["未知干员"], ["未知干员"]], names) is None


def event(kind="SubTaskExtraInfo", what="", details=None, pid=42, task=13, uuid="sample"):
    data = dict(taskid=task, taskchain="Recruit", subtask="ProcessTask",
                uuid=uuid, what=what, details=details or {})
    return f"[Px{pid}] Assistant::append_callback | {kind} "+json.dumps(data)


def slot(n):
    return f"[Px42] [Tx11] Found slot index {n-1} ."


def result(*levels, **kw):
    tags = ["资深干员", "高级资深干员", "防护", "近战位", "治疗"]
    combinations = [dict(level=n, tags=[tags[int(n == 6)]], opers=[{"name":"候选甲", "level":n}]) for n in levels]
    return event(what="RecruitResult", details=dict(tags=tags, result=combinations), **kw)


def action(step, n=1, kind="SubTaskStart"):
    return event(kind, details=dict(task=step, exec_times=n))


def send(*lines):
    for line in lines:
        tracker.observe(line, (13, "Recruit"), "sample")


with tempfile.TemporaryDirectory() as root:
    app = Path(root)
    (app/"resource").mkdir()
    (app/"resource/recruitment.json").write_text(json.dumps({"operators":[
        {"name":name,"rarity":stars} for name,stars in names.items()
    ]}), encoding="utf-8")
    tracker = recruit.Recruitment(42, app, None, lambda: False)
    tracker.begin()
    send(slot(2), result(5), result(6, pid=777), result(6, task=90), result(6, uuid="other"),
         slot(4), result(5,6), result(5), slot(1), result(6), action("RecruitConfirm"),
         slot(3), result(5), event(what="RecruitTagsRefreshed"))
    send(action("RecruitFinish"),action("RecruitFinish"),action("RecruitFinish",kind="SubTaskCompleted"))
    with patch.object(recruit, "crop", side_effect=AssertionError("no consent")) as disabled:
        tracker.poll()
        disabled.assert_not_called()
    view=tracker.result()
    assert len(view["pending"][0]["observed"])==5
    assert [dict(slot=x["slot"],stars=x["stars"],tags=x["tags"]) for x in view["pending"]] == [{"slot":2,"stars":5,"tags":["资深干员"]},
                               {"slot":4,"stars":6,"tags":["高级资深干员"]}]
    assert view["hired"] == [] and view["unread"] == 1
    assert "候选甲" not in str(view)
    tracker = recruit.Recruitment(42, app, None, lambda: True)
    tracker.begin()
    with patch.object(recruit, "crop", return_value="mock-frame"), patch.object(
            recruit, "recognize", return_value=[["示例甲"]]*4+[["示例乙"]]*2):
        for n in [1,2,3]:
            send(action("RecruitFinish",n),action("RecruitFinish",n,kind="SubTaskCompleted"))
            tracker.poll()
            tracker.poll()
        view=tracker.result()
        assert view["hired"] == [{"name":"示例甲","stars":3}]*2+[{"name":"示例乙","stars":4}]
        assert not tracker.frames and "mock-frame" not in str(view)

    ok=True
    tracker = recruit.Recruitment(42, app, None, lambda: ok)
    tracker.begin()
    with patch.object(recruit,"crop",return_value="mock-frame"):
        send(action("RecruitFinish"),action("RecruitFinish",kind="SubTaskCompleted"))
        tracker.poll()
        ok=False
        tracker.poll()
        assert not tracker.frames
        assert not tracker.result()["hired"]
    tracker = recruit.Recruitment(42, app, None, lambda: False)
    tracker.begin()
    send(result(6))
    assert tracker.result()["uncertain"] and not tracker.result()["pending"]
    assert not recruit.highest({"tags":["防护"],"result":[{"level":5,"tags":["防护"],"opers":[{"level":4}]}]})
    assert not recruit.highest({"tags":["防护"],"result":[{"level":6,"tags":["高级资深干员"]}]})

    # Revocation during recognition discards all local pixels and text.
    allowed=True
    def disable(panels):
        global allowed
        allowed=False
        return [["示例甲"] for _ in panels]
    tracker = recruit.Recruitment(42, app, None, lambda: allowed)
    tracker.begin()
    with patch.object(recruit,"crop",return_value="mock-frame"), patch.object(recruit,"recognize",disable):
        send(action("RecruitFinish"),action("RecruitFinish",kind="SubTaskCompleted"))
        tracker.poll()
        tracker.poll()
        view=tracker.result()
        assert not view["hired"] and not tracker.frames and view["uncertain"]

    # Each tag group needs its own position, unless this slot was explicitly refreshed.
    def detect(stars, detected=True):
        label = "高级资深干员" if stars == 6 else "资深干员"
        tags = [label, "治疗", "防护", "输出", "支援"]
        if detected:
            send(event(what="RecruitTagsDetected", details={"tags":tags}))
        send(event(what="RecruitResult",details={"tags":tags,"result":[
            {"level":stars,"tags":[label],"opers":[{"level":stars}]}]}))

    for mode in ("no-index", "no-header", "invalid-index", "after-confirm", "complete", "refreshed"):
        tracker = recruit.Recruitment(42, app, None, lambda: False)
        tracker.begin()
        send(slot(2))
        detect(5)
        if mode=="complete":
            send(slot(4))
        if mode=="invalid-index":
            send(slot(7))
        if mode=="refreshed":
            send(action("RecruitRefreshConfirm"),event(what="RecruitTagsRefreshed"))
        if mode=="after-confirm":
            send(action("RecruitConfirm"))
        detect(6, mode!="no-header")
        view = tracker.result()
        pairs = [(v["slot"],v["stars"]) for v in view["pending"]]
        expected={"complete":[(2,5),(4,6)],"refreshed":[(2,6)],"after-confirm":[]}
        assert pairs==expected.get(mode,[(2,5)]), (mode,pairs)
        assert view["uncertain"] == (mode not in ("complete","refreshed")), mode
        if mode=="no-index":
            send(action("RecruitConfirm"),slot(3))
            detect(6)
            assert [(v["slot"],v["stars"]) for v in tracker.result()["pending"]] == [(2,5),(3,6)]
