"""Shared watch-list revisions for the desktop and paired mobile devices."""
import hashlib
import json
import time


def watch_key(rule):
    return str(rule.get("id") or rule.get("match") or "")


def snapshot(cfg):
    watch = cfg.get("watch", [])
    scope = cfg.get("armed_stations")
    active = bool(cfg.get("armed"))
    since = int(cfg.get("armed_since") or 0) if active else 0
    selected = [i for i, w in enumerate(watch) if active and (scope is None or watch_key(w) in scope)]
    revision = json.dumps([watch, active, scope, since, cfg.get("queue_revision", 0)],
                          sort_keys=True, separators=(",", ":")).encode()
    return dict(armed=active, since=since, selected=selected,
                revision=hashlib.sha256(revision).hexdigest())


def update(cfg, request):
    """Compare and set. A late start or stop can never change a newer queue."""
    previous = snapshot(cfg)
    want = request.get("armed")
    if type(want) is not bool or previous["revision"] != request.get("revision"):
        raise ValueError("状态已更改，请刷新")
    if want == previous["armed"]:
        raise ValueError("排队状态已变更")
    watch = cfg.get("watch", [])
    indices = request.get("stations")
    if want:
        if not isinstance(indices, list) or not 1 <= len(indices) <= 100 or not all(
                type(i) is int and 0 <= i < len(watch) for i in indices) or len(set(indices)) != len(indices):
            raise ValueError("请选择关注站点")
        keys = [watch_key(w) for w in watch]
        if not all(keys[i] and keys.count(keys[i]) == 1 for i in indices):
            raise ValueError("站点标识无效")
        cfg["armed_stations"] = [keys[i] for i in indices]
    else:
        cfg.pop("armed_stations", None)
    cfg["armed"] = want
    cfg["armed_since"] = int(time.time()) if want else 0
    cfg["queue_revision"] = int(cfg.get("queue_revision", 0)) + 1
    return snapshot(cfg)


def set_watch(cfg, watch):
    """Retain the current selection by identity when desktop reorders stations."""
    cfg["watch"] = watch
    cfg["queue_revision"] = int(cfg.get("queue_revision", 0)) + 1
    if not cfg.get("armed"):
        return
    selected = snapshot(cfg)["selected"]
    if not selected:
        cfg.update(armed=False, armed_since=0)
        cfg.pop("armed_stations", None)
    elif "armed_stations" in cfg:
        cfg["armed_stations"] = [watch_key(watch[i]) for i in selected]
