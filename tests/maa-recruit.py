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


# Different scales of a single screenshot must not count as separate frames.
def read_with_retry(first, extra):
    frames = [str(i) for i in range(len(first))]
    with patch.object(recruit, "smaller_panels", side_effect=lambda frame: [frame+"a", frame+"b", frame+"c"]), \
         patch.object(recruit, "recognize", side_effect=[first, extra]) as ocr:
        rows = recruit.read_panels(frames, names, lambda: True)
        assert len(rows) == len(frames)
        assert 0 < ocr.call_args.kwargs["timeout"] <= recruit.OCR_TIMEOUT
        return rows, ocr.call_args.args[0]


# A coarse Windows clock can return the same timestamp on every read.
# (4.036 + 12) - 4.036 rounds above the allowed 12 seconds.
with patch.object(recruit.time, "monotonic", return_value=4.036):
    read_with_retry([[]], [["示例甲"], [], []])

rows, retry = read_with_retry([[], ["示例乙"], ["噪声"]], [
    ["示例甲"], ["示 例 甲"], [], [], ["示例甲"], []
])
assert retry == ["0a", "0b", "0c", "2a", "2b", "2c"]
assert recruit.identify(rows[:1], names) is None
assert recruit.identify([rows[0], rows[2]], names) == {"name": "示例甲", "stars": 3}
assert rows[1] == ["示例乙"]
for original, alternatives in [
    (["★★★★"], [["示例甲"], [], []]),
    ([], [["示例甲"], ["示例乙"], []]),
    ([], [["候选甲"], ["高级资深干员"], []]),
]:
    rows, _ = read_with_retry([original, ["示例甲"]], alternatives)
    assert recruit.identify(rows, names) is None

rows, _ = read_with_retry([["示例乙"], [], ["示例乙"]], recruit.subprocess.TimeoutExpired("mock", 1))
assert recruit.identify(rows, names) == {"name": "示例乙", "stars": 4}
with patch.object(recruit, "recognize", return_value=[[]]) as ocr, \
     patch.object(recruit, "smaller_panels", return_value=["retry"]), \
     patch.object(recruit.time, "monotonic", side_effect=[0, 1, 13]):
    assert recruit.read_panels(["frame"], names, lambda: True) == [[]]
    assert ocr.call_count == 1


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

    # Another Recruit chain can start in the same LinkStart round. A cleared
    # frame index must never resolve to a different operator after re-enabling.
    for revoked_at, old_count in [("poll", 2), ("poll", 3), ("begin", 2), ("never", 2)]:
        ok = True
        tracker = recruit.Recruitment(42, app, None, lambda: ok)
        tracker.begin()
        send(slot(2), result(5))
        send(action("RecruitFinish"), action("RecruitFinish", kind="SubTaskCompleted"))
        with patch.object(recruit, "crop", return_value="first"):
            for _ in range(old_count):
                tracker.poll()
        if revoked_at != "never":
            ok = False
            if revoked_at == "poll":
                tracker.poll()
            else:
                tracker.begin()
            ok = True
        tracker.begin()
        for kind in ("SubTaskStart", "SubTaskCompleted"):
            line = event(kind, task=14, details={"task":"RecruitFinish", "exec_times":1})
            tracker.observe(line, (14, "Recruit"), "sample")
        with patch.object(recruit, "crop", return_value="second"):
            tracker.poll()
            tracker.poll()
        recognized = []

        def read(panels):
            recognized.extend(panels)
            return [["示例甲" if p == "first" else "示例乙"] for p in panels]

        with patch.object(recruit, "recognize", side_effect=read):
            view = tracker.result()
        retained = revoked_at == "never"
        expected = ([{"stars":3, "name":"示例甲"}] if retained else []) + [{"stars":4, "name":"示例乙"}]
        assert view["hired"] == expected, (revoked_at, old_count, view)
        assert view["unread"] == (0 if retained else 1) and not view["uncertain"]
        assert [row["slot"] for row in view["pending"]] == [2]
        assert recognized == (["first"] * old_count if retained else []) + ["second"] * 2
        assert not tracker.frames and not any(tracker.groups.values())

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

    # Revoking while resizing also prevents the second OCR call.
    ok = True
    tracker = recruit.Recruitment(42, app, None, lambda: ok)
    tracker.begin()
    send(action("RecruitFinish"), action("RecruitFinish",kind="SubTaskCompleted"))
    def revoke_on_resize(frame):
        global ok
        ok = False
        return ["retry"]
    with patch.object(recruit, "crop", return_value="mock-frame"), patch.object(
            recruit, "recognize", return_value=[[], []]) as ocr, patch.object(
            recruit, "smaller_panels", side_effect=revoke_on_resize):
        tracker.poll()
        tracker.poll()
        view = tracker.result()
        assert ocr.call_count == 1 and not tracker.frames
        assert view["uncertain"] and view["unread"] == 1 and not view["hired"]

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

    # A later visit may have a location and result but no detection header.
    # Preserve other slots and never carry the old six-star offer into it.
    for mode in ("lower", "ordinary", "empty", "bad-tags", "bad-result", "same-group"):
        tracker = recruit.Recruitment(42, app, None, lambda: False)
        tracker.begin()
        send(slot(2))
        detect(6)
        send(slot(4))
        detect(5)
        send(slot(2))
        if mode == "lower":
            detect(5, detected=False)
        elif mode == "same-group":
            send(result(5), result(6), result(5))
        else:
            tags = ["治疗", "防护", "输出", "支援", "近战位"]
            rows = [{"level":3, "tags":["治疗"], "opers":[{"level":3}]}]
            if mode == "empty":
                rows = []
            if mode == "bad-result":
                rows = None
            if mode == "bad-tags":
                tags[-1] = " "
            send(event(what="RecruitResult", details={"tags":tags, "result":rows}))
        view = tracker.result()
        expected = {"lower":[(2,5)], "same-group":[(2,6)]}.get(mode, []) + [(4,5)]
        assert [(r["slot"], r["stars"]) for r in view["pending"]] == expected, (mode, view)
        assert view["uncertain"] == mode.startswith("bad-"), mode
        if mode == "lower":
            assert "高级资深干员" not in view["pending"][0]["observed"]

    # A later, longer guarantee for the same slot must not replace the
    # simpler choice in an earlier callback for the same tag group.
    tracker = recruit.Recruitment(42, app, None, lambda: False)
    tracker.begin()
    tags = ["资深干员", "治疗", "支援"]
    def offer(chosen):
        return event(what="RecruitResult", details={"tags":tags,
            "result":[{"level":5,"tags":chosen,"opers":[{"level":5}]}]})
    send(slot(1), offer(tags[:1]), offer(tags), offer(tags[:2]))
    assert tracker.result()["pending"][0]["tags"] == tags[:1]
    send(slot(1), offer(tags[:2]))
    assert tracker.result()["pending"][0]["tags"] == tags[:2]

    # An invalid location must end the capture window for the previous
    # settlement just like a valid move. A later panel cannot supply frame 2.
    tracker = recruit.Recruitment(42, app, None, lambda: True)
    tracker.begin()
    send(action("RecruitFinish"), action("RecruitFinish", kind="SubTaskCompleted"))
    with patch.object(recruit, "crop", return_value="one") as capture, patch.object(
            recruit, "recognize", side_effect=lambda frames: [["示例甲"] for _ in frames]):
        tracker.poll()
        send(slot(7))
        tracker.poll()
        view = tracker.result()
        assert capture.call_count == 1
        assert not view["hired"] and view["unread"] == 1 and view["uncertain"]

    # A malformed combination must not invalidate the entire report in the host.
    chosen = recruit.highest({"tags":["防护", "近战位"], "result":[
        {"level":6, "tags":["防护", "防护"]}, {"level":5, "tags":["近战位"]}]})
    assert chosen["stars"] == 5 and chosen["tags"] == ["近战位"]
    assert not recruit.highest({"tags":[" ", "防护"], "result":[{"level":5, "tags":["防护"]}]})

    # Only a fresh location lets an incomplete result invalidate an offer.
    def incomplete(what, details, **source):
        prefix, raw = event(what=what, **source).split("SubTaskExtraInfo ", 1)
        msg = json.loads(raw)
        if details == "absent":
            del msg["details"]
        else:
            msg["details"] = details
        return prefix + "SubTaskExtraInfo " + json.dumps(msg)

    for callback in ("RecruitResult", "RecruitTagsDetected"):
        for details in ("absent", None, [], 0, "invalid", {}):
            tracker = recruit.Recruitment(42, app, None, lambda: False)
            tracker.begin()
            send(slot(2), result(5), slot(4), result(6), slot(2))
            for source in ({"pid":11}, {"task":22}, {"uuid":"other"}):
                send(incomplete(callback, details, **source))
            view = tracker.result()
            assert not view["uncertain"] and [row["slot"] for row in view["pending"]] == [2, 4]
            send(incomplete(callback, details))
            view = tracker.result()
            assert view["uncertain"] and [row["slot"] for row in view["pending"]] == [4], (callback, details, view)
            send(result(5))
            assert [row["slot"] for row in tracker.result()["pending"]] == [4]
            send(slot(2), result(5), incomplete(callback, details))
            assert [row["slot"] for row in tracker.result()["pending"]] == [2, 4]

    # A new settlement can have a missing start, a malformed sequence or
    # only an error. Neither screen is sufficient to identify a hire alone.
    def across_callbacks(*between):
        capture_tracker = recruit.Recruitment(42, app, None, lambda: True)
        capture_tracker.begin()

        def callbacks(*lines):
            for line in lines:
                capture_tracker.observe(line, (13, "Recruit"), "sample")

        callbacks(action("RecruitFinish"), action("RecruitFinish", kind="SubTaskCompleted"))
        with patch.object(recruit, "crop", return_value="frame") as capture, patch.object(
                recruit, "recognize", side_effect=lambda frames: [["示例甲"] for _ in frames]):
            capture_tracker.poll()
            callbacks(*between)
            capture_tracker.poll()
            return capture_tracker.result(), capture.call_count

    orphan = action("RecruitFinish", 2, "SubTaskCompleted")
    for boundary in (orphan, event("SubTaskStart", details={"task":"RecruitFinish"}),
                     action("RecruitFinish", 2, "SubTaskError"),
                     *(action("RecruitFinish", n, kind) for n in (None, True, 0, "2", 101)
                       for kind in ("SubTaskStart", "SubTaskCompleted"))):
        view, count = across_callbacks(boundary)
        assert count == 1 and not view["hired"] and view["uncertain"], (boundary, count, view)

    # Repeated callbacks, foreign results and a legitimate second group.
    view, count = across_callbacks(action("RecruitFinish"), action("RecruitFinish", 1, "SubTaskCompleted"),
                                   event("SubTaskCompleted", task=14, details={"task":"RecruitFinish", "exec_times":2}))
    assert count == 2 and view["hired"] == [{"name":"示例甲", "stars":3}] and not view["uncertain"]
    view, count = across_callbacks(action("RecruitFinish", 2), orphan)
    assert count == 2 and view["unread"] == 2 and not view["hired"] and not view["uncertain"]
    view, count = across_callbacks(orphan, orphan, action("RecruitFinish", 2), orphan)
    assert count == 1 and view["unread"] == 2 and not view["hired"] and view["uncertain"]

    view, count = across_callbacks(action("RecruitFinish", 2), orphan, action("RecruitFinish", 1, "SubTaskCompleted"))
    assert count == 1 and not view["hired"] and view["uncertain"]
    view, count = across_callbacks(incomplete("RecruitResult", None))
    assert count == 1 and not view["hired"] and view["uncertain"]

    # Pass both failure paths to the actual report renderer.
    tracker = recruit.Recruitment(42, app, None, lambda: True)
    tracker.begin()
    send(slot(2), result(5), slot(4), result(6), slot(2), incomplete("RecruitResult", None),
         action("RecruitFinish"), action("RecruitFinish", kind="SubTaskCompleted"))
    with patch.object(recruit, "crop", return_value="frame"), patch.object(
            recruit, "recognize", side_effect=lambda frames: [["示例甲"] for _ in frames]):
        tracker.poll()
        send(orphan)
        tracker.poll()
        incomplete_view = tracker.result()

    # Refresh is a new boundary even without the next slot or a usable payload.
    refresh_name = "RecruitTagsRefreshed"
    for boundary in (action("RecruitRefreshConfirm"), action("RecruitRefreshConfirm", kind="SubTaskCompleted"),
                     incomplete(refresh_name, {}), incomplete(refresh_name, None), incomplete(refresh_name, "absent"),
                     "[Px42] Assistant::append_callback | SubTaskCompleted {\"details\":"):
        view, count = across_callbacks(boundary)
        assert count == 1 and view["unread"] == 1 and not view["hired"] and view["uncertain"], (boundary, count, view)

    # Foreign refreshes cannot interrupt two valid frames from our chain.
    for source in ({"pid":11}, {"task":22}, {"uuid":"other"}):
        view, count = across_callbacks(incomplete(refresh_name, None, **source))
        assert count == 2 and len(view["hired"]) == 1 and not view["uncertain"]

    # Only invalidate an unambiguous position. Repeated refresh indications
    # still allow the next result without a new detection header.
    for details in ("absent", None, [], {}, 0):
        tracker = recruit.Recruitment(42, app, None, lambda: False)
        tracker.begin()
        send(slot(4), result(6), slot(2), result(5))
        for source in ({"pid":11}, {"task":22}, {"uuid":"other"}):
            send(incomplete(refresh_name, details, **source))
        assert [r["slot"] for r in tracker.result()["pending"]] == [2,4]
        send(incomplete(refresh_name, details), incomplete(refresh_name, details))
        view = tracker.result()
        assert [r["slot"] for r in view["pending"]] == [4], (details, view)
        send(result(6))
        assert [(r["slot"], r["stars"]) for r in tracker.result()["pending"]] == [(2,6),(4,6)]

    # A previous slot's tags must not make a later, unlocated refresh
    # authoritative. A new location is required after a corrupt callback.
    for interrupted in (action("RecruitFinish"), "[Px42] Assistant::append_callback | SubTaskExtraInfo {"):
        tracker = recruit.Recruitment(42, app, None, lambda: False)
        tracker.begin()
        send(slot(4), result(6), interrupted, event(what=refresh_name), result(5))
        view = tracker.result()
        assert view["uncertain"] and [(r["slot"], r["stars"]) for r in view["pending"]] == [(4,6)], view
        send(slot(2), result(5))
        assert [r["slot"] for r in tracker.result()["pending"]] == [2,4]

    # No trustworthy new position. Keep the verified offers, end capture
    # and let the host and Bark renderer flag the unconfirmed settlement.
    tracker = recruit.Recruitment(42, app, None, lambda: True)
    tracker.begin()
    send(slot(4), result(6), slot(2), result(5), incomplete(refresh_name, None))
    tracker.begin()
    send(action("RecruitFinish"), action("RecruitFinish", kind="SubTaskCompleted"))
    with patch.object(recruit, "crop", return_value="panel") as capture, patch.object(
            recruit, "recognize", side_effect=lambda frames: [["示例甲"] for _ in frames]):
        tracker.poll()
        send(event(what=refresh_name), result(5))
        tracker.poll()
        refresh_view = tracker.result()
        assert capture.call_count == 1 and refresh_view["uncertain"] and not refresh_view["hired"]
        assert [row["slot"] for row in refresh_view["pending"]] == [4]
    print(json.dumps({"incomplete":incomplete_view, "refresh":refresh_view}))
