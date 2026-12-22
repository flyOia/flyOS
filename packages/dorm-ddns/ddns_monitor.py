"""Read-only DDNS subdomain monitor.

The only Aliyun OpenAPI action used here is DescribeDomainRecords.  Public DNS
is measured through Aliyun's public DoH endpoint, pinned to its resolver IP so
that a local Fake-IP/TUN proxy cannot answer on its behalf.
"""
from __future__ import annotations

import concurrent.futures as cf
import importlib
import ipaddress
import json
import os
import subprocess
import sys
import threading
import time
from collections import Counter
from datetime import datetime
from pathlib import Path
from urllib.parse import quote


DOMAIN = os.getenv("FLYOS_DDNS_DOMAIN", "example.com")
PLUGIN_DIR = Path(__file__).resolve().parent
DEFAULT_DATA_DIR = PLUGIN_DIR.parents[1] / "data" / "plugins" / "dorm-ddns"
MONITORED_TYPES = ("A", "AAAA", "CNAME")
QTYPE = {"A": 1, "AAAA": 28, "CNAME": 5}
PAGE_SIZE = 500
MAX_PAGES = 1000
MAX_WORKERS = 4
DOH_ATTEMPT_TIMEOUT = 3.0
DOH_BUDGET = 24.0
DOH_ENDPOINTS = (("dns.alidns.com", "223.5.5.5"), ("dns.alidns.com", "223.6.6.6"))
EXPIRE_AFTER = 900
STALE_AFTER = 420
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

LABELS = {
    "normal": "正常",
    "paused": "暂停",
    "unresolved": "未解析",
    "propagating": "传播中",
    "suspected_mismatch": "疑似不一致",
    "query_failed": "查询失败",
    "cache_expired": "缓存过期",
    "pending": "待确认",
}
ABNORMAL = {"unresolved", "suspected_mismatch", "query_failed"}
RANK = {
    "paused": 0,
    "normal": 1,
    "pending": 2,
    "propagating": 3,
    "query_failed": 4,
    "unresolved": 5,
    "suspected_mismatch": 6,
    "cache_expired": 7,
}


def data_dir():
    override = os.environ.get("DDNS_DATA_DIR")
    return Path(override).resolve() if override else DEFAULT_DATA_DIR


def now_text(ts):
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(float(ts)))


def read_json(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError, TypeError):
        return default


def atomic_write_json(path, obj):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(".%s.%d.%d.tmp" % (path.name, os.getpid(), threading.get_ident()))
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass


def ts_seconds(value):
    if value is None or value == "":
        return None
    try:
        n = float(value)
        return n / 1000.0 if n > 1e11 else n
    except (TypeError, ValueError):
        pass
    try:
        return datetime.fromisoformat(str(value).strip().replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def norm_name(value):
    return str(value).strip().rstrip(".").lower()


def norm_ip(value):
    return str(ipaddress.ip_address(str(value).strip()))


def norm_value(qtype, value):
    if qtype in ("A", "AAAA"):
        try:
            return norm_ip(value)
        except ValueError:
            return str(value).strip().lower()
    return norm_name(value)


# ---------------------------------------------------------------------------
# Aliyun DescribeDomainRecords pagination
# ---------------------------------------------------------------------------

class IncompleteRecords(RuntimeError):
    pass


def fetch_all_records(fetch_page, domain=DOMAIN, page_size=PAGE_SIZE, max_pages=MAX_PAGES):
    """Read every page. fetch_page(page_number, page_size) -> decoded JSON."""
    rows = []
    total = None
    pages = 0
    while True:
        if pages >= max_pages:
            raise IncompleteRecords("分页超过安全上限 %d 页" % max_pages)
        pages += 1
        response = fetch_page(pages, page_size)
        if not isinstance(response, dict):
            raise IncompleteRecords("阿里云返回格式异常")
        block = response.get("DomainRecords") or {}
        page_rows = block.get("Record") or []
        if not isinstance(page_rows, list):
            raise IncompleteRecords("阿里云 Record 字段格式异常")
        raw_total = response.get("TotalCount", block.get("TotalCount"))
        try:
            page_total = int(raw_total)
        except (TypeError, ValueError):
            raise IncompleteRecords("阿里云返回缺少 TotalCount")
        if total is None:
            total = page_total
        elif page_total != total:
            raise IncompleteRecords("分页期间记录总数发生变化")
        rows.extend(page_rows)
        if len(rows) > total:
            raise IncompleteRecords("分页返回记录数超过 TotalCount")
        if len(rows) == total:
            break
        if not page_rows:
            raise IncompleteRecords("分页提前为空：已取 %d / %d" % (len(rows), total))
    return rows, {"page_size": page_size, "pages": pages, "fetched": len(rows), "total": total}


def _aliyun_fetch_page(client, domain):
    def fetch(page, page_size):
        name = "DescribeDomainRecordsRequest"
        module = importlib.import_module("aliyunsdkalidns.request.v20150109." + name)
        req = getattr(module, name)()
        req.set_protocol_type("https")
        req.set_accept_format("json")
        req.set_method("POST")
        req.set_DomainName(domain)
        req.set_PageNumber(page)
        req.set_PageSize(page_size)
        return json.loads(client.do_action_with_exception(req))
    return fetch


def safe_aliyun_error(exc):
    code = None
    if hasattr(exc, "get_error_code"):
        try:
            code = exc.get_error_code()
        except Exception:
            code = None
    if code:
        return "阿里云请求失败（%s）" % str(code)[:80]
    text = str(exc)
    if any(word in text for word in ("AccessKey", "Signature", "secret", "SecurityToken")):
        return "阿里云请求失败（%s）" % type(exc).__name__
    return "阿里云请求失败（%s）" % (text[:120] or type(exc).__name__)


# ---------------------------------------------------------------------------
# Public DNS over HTTPS
# ---------------------------------------------------------------------------

def query_public_dns(fqdn, qtype, timeout=DOH_ATTEMPT_TIMEOUT):
    """Return a normalized transport result; never raises for network errors."""
    last = "timeout"
    url = "https://dns.alidns.com/resolve?name=%s&type=%s" % (quote(fqdn), quote(qtype))
    for hostname, ip in DOH_ENDPOINTS:
        args = [
            "curl.exe", "-q", "--silent", "--show-error", "--max-time", str(timeout),
            "--noproxy", "*", "--resolve", "%s:443:%s" % (hostname, ip), url,
        ]
        try:
            cp = subprocess.run(
                args, capture_output=True, timeout=timeout + 1.0,
                creationflags=CREATE_NO_WINDOW,
            )
        except subprocess.TimeoutExpired:
            last = "timeout"
            continue
        except OSError:
            last = "无法启动 curl"
            continue
        if cp.returncode != 0:
            last = "curl退出码%d" % cp.returncode
            continue
        try:
            payload = json.loads(cp.stdout.decode("utf-8-sig"))
            status = int(payload.get("Status"))
        except (ValueError, TypeError, UnicodeDecodeError):
            last = "响应格式异常"
            continue
        if status not in (0, 3):
            last = "DoH状态%d" % status
            continue
        answers = []
        for item in payload.get("Answer") or []:
            try:
                answers.append({"type": int(item.get("type")), "ttl": int(item.get("TTL") or 0),
                                "data": str(item.get("data", ""))})
            except (TypeError, ValueError):
                continue
        return {"ok": True, "rcode": "NXDOMAIN" if status == 3 else "NOERROR",
                "answers": answers, "error": None}
    return {"ok": False, "rcode": None, "answers": [], "error": last}


def _run_doh(query_fn, fqdn, qtype, deadline):
    if time.time() >= deadline:
        return {"ok": False, "rcode": None, "answers": [], "error": "timeout"}
    try:
        result = query_fn(fqdn, qtype)
    except subprocess.TimeoutExpired:
        result = {"ok": False, "rcode": None, "answers": [], "error": "timeout"}
    except Exception as exc:
        result = {"ok": False, "rcode": None, "answers": [], "error": type(exc).__name__}
    if not isinstance(result, dict) or "ok" not in result:
        return {"ok": False, "rcode": None, "answers": [], "error": "响应格式异常"}
    return result


def measure_public_dns(targets, query_fn=None, max_workers=MAX_WORKERS, budget=DOH_BUDGET):
    """Query each unique (hostname, qtype) once with a bounded worker pool."""
    query_fn = query_fn or query_public_dns
    unique = sorted(set(targets))
    results = {}
    if not unique:
        return results
    deadline = time.time() + budget
    workers = max(1, min(int(max_workers), len(unique)))
    with cf.ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(_run_doh, query_fn, host, typ, deadline): (host, typ)
                   for host, typ in unique}
        for future in cf.as_completed(futures):
            results[futures[future]] = future.result()
    return results


# ---------------------------------------------------------------------------
# Classification
# ---------------------------------------------------------------------------

def _item(rec, now):
    return {
        "line": str(rec.get("Line") or "default"),
        "type": str(rec.get("Type") or "").upper(),
        "configured": str(rec.get("Value") if rec.get("Value") is not None else ""),
        "ttl": int(rec.get("TTL") or 600),
        "aliyun_status": str(rec.get("Status") or "ENABLE").upper(),
        "updated_at": ts_seconds(rec.get("UpdateTimestamp") or rec.get("CreateTimestamp")),
        "observed": [],
        "observed_ttl": None,
        "query_status": "skipped",
        "checked_at": now_text(now),
        "checked_ts": int(now),
        "status": "paused",
        "label": LABELS["paused"],
        "reason": "",
        "abnormal": False,
    }


def _mark(item, status, reason, query_status=None):
    item["status"] = status
    item["label"] = LABELS[status]
    item["reason"] = reason
    item["abnormal"] = status in ABNORMAL
    if query_status is not None:
        item["query_status"] = query_status


def _recent(items, now):
    for item in items:
        updated = item.get("updated_at")
        if updated is None:
            continue
        window = max(60, int(item.get("ttl") or 0))
        if now - updated <= window:
            return True, updated + window
    return False, None


def evaluate_group(rr, raw_records, domain, dorm_ip, now, results):
    rr_text = str(rr)
    is_root = rr_text == "@"
    is_wildcard = "*" in rr_text
    hostname = domain if is_root else rr_text + "." + domain
    items = sorted((_item(rec, now) for rec in raw_records),
                   key=lambda x: (x["line"], x["type"], x["configured"]))
    enabled = [x for x in items if x["aliyun_status"] == "ENABLE"]
    for item in items:
        if item["aliyun_status"] != "ENABLE":
            _mark(item, "paused", "阿里云记录已暂停（Status=%s），未参与解析" % item["aliyun_status"])

    if enabled and is_wildcard:
        for item in enabled:
            _mark(item, "pending", "通配符记录单列，不枚举或猜测主机；未进行公共 DNS 实测")
    elif enabled:
        lines = sorted({x["line"] for x in items})
        routing_lines = {x["line"] for x in enabled}
        # Paused lines do not answer queries; only enabled routing lines matter.
        multi_line = len(routing_lines) > 1 or any(line.lower() not in ("default", "") for line in routing_lines)
        for qtype in sorted({x["type"] for x in enabled}):
            subset = [x for x in enabled if x["type"] == qtype]
            result = results.get((hostname, qtype), {"ok": False, "error": "未查询"})
            if not result.get("ok"):
                for item in subset:
                    _mark(item, "query_failed", "公共 DoH 查询失败（%s）" % (result.get("error") or "未知错误"), "failed")
                continue
            raw_answers = [a for a in result.get("answers", []) if int(a.get("type", -1)) == QTYPE[qtype]]
            observed = sorted({norm_value(qtype, a.get("data", "")) for a in raw_answers})
            observed_ttl = min((int(a.get("ttl") or 0) for a in raw_answers), default=None)
            rcode = result.get("rcode") or "NOERROR"
            for item in subset:
                item["observed"] = observed
                item["observed_ttl"] = observed_ttl

            if multi_line:
                for item in subset:
                    _mark(item, "pending",
                          "多线路配置（%s），公共 DoH 仅反映单一线路，证据不足待确认" % "、".join(lines),
                          "ok" if observed else rcode.lower())
                continue

            expected = sorted({norm_value(qtype, x["configured"]) for x in subset})
            recent, until = _recent(subset, now)
            if not observed:
                status = "propagating" if recent else "unresolved"
                if status == "propagating":
                    reason = "记录更新后仍在 TTL 传播窗口内，公共 DNS 暂无 %s 应答" % qtype
                else:
                    reason = "公共 DNS 无 %s 应答（%s），阿里云配置为 %s" % (qtype, rcode, ", ".join(expected))
                for item in subset:
                    _mark(item, status, reason, rcode.lower())
                continue
            if observed != expected:
                status = "propagating" if recent else "suspected_mismatch"
                if status == "propagating":
                    reason = "公共 DNS 返回 [%s] 与最新配置 [%s] 不一致，仍在 TTL 传播窗口内" % (
                        ", ".join(observed), ", ".join(expected))
                else:
                    reason = "配置 %s=[%s]，公共 DNS 实测=[%s]，集合不一致" % (
                        qtype, ", ".join(expected), ", ".join(observed))
                for item in subset:
                    _mark(item, status, reason, "ok")
                continue

            # The DNS answer matches the configuration. Decide whether the
            # configured target itself is evidence-backed as the dorm service.
            dorm_norm = None
            if dorm_ip:
                try:
                    dorm_norm = norm_ip(dorm_ip)
                except ValueError:
                    dorm_norm = None
            for item in subset:
                target = norm_value(qtype, item["configured"])
                if qtype == "A":
                    if dorm_norm and target == dorm_norm:
                        _mark(item, "normal", "A 记录与本地公网 IPv4 一致，公共 DNS 已返回配置值", "ok")
                    elif not dorm_norm:
                        _mark(item, "pending", "本地公网 IPv4 未确认，无法判定 A 目标 %s 是否为本地出口" % item["configured"], "ok")
                    else:
                        _mark(item, "pending", "公共 DNS 与配置一致，但目标 %s 不是当前本地出口 %s，用途待确认" % (
                            item["configured"], dorm_ip), "ok")
                elif qtype == "AAAA":
                    _mark(item, "pending", "AAAA 配置与公共 DNS 一致；本地仅有 IPv4 出口信息，IPv6 目标待确认", "ok")
                else:
                    if target == norm_name(domain):
                        _mark(item, "normal", "CNAME 别名目标指向根域名 %s，公共 DNS 与配置一致" % domain, "ok")
                    elif target.endswith("." + norm_name(domain)):
                        _mark(item, "pending", "CNAME 别名目标 %s 为同域其他主机，未推断其最终指向，待确认" % item["configured"], "ok")
                    else:
                        _mark(item, "pending", "CNAME 别名目标 %s 为第三方/外部地址，配置与公共 DNS 一致但后端用途待确认" % item["configured"], "ok")

    if items and all(x["status"] == "paused" for x in items):
        status = "paused"
    elif items:
        status = max((x["status"] for x in items), key=lambda s: RANK.get(s, -1))
    else:
        status = "unresolved"
    lead = next((x for x in items if x["status"] == status), items[0] if items else None)
    if status == "normal":
        reason = "启用的 %s 记录均与配置和公共 DNS 实测一致" % "/".join(sorted({x["type"] for x in enabled}))
    elif status == "paused":
        reason = "该主机名的全部阿里云记录均已暂停"
    else:
        reason = lead["reason"] if lead else ""
    observed_union = sorted({v for x in items for v in x["observed"]})
    checked_values = [x["checked_ts"] for x in items if x.get("checked_ts")]
    return {
        "rr": rr_text,
        "hostname": hostname,
        "is_root": is_root,
        "is_wildcard": is_wildcard,
        "status": status,
        "label": LABELS[status],
        "reason": reason,
        "abnormal": status in ABNORMAL,
        "pending": status == "pending",
        "lines": sorted({x["line"] for x in items}),
        "types": sorted({x["type"] for x in items}),
        "ttl": min((x["ttl"] for x in items), default=None),
        "observed": observed_union,
        "checked_at": now_text(max(checked_values)) if checked_values else now_text(now),
        "checked_ts": max(checked_values) if checked_values else int(now),
        "records": items,
    }


def _counts(groups):
    c = Counter(g["status"] for g in groups)
    return {
        "total": len(groups),
        "normal": c.get("normal", 0),
        "paused": c.get("paused", 0),
        "unresolved": c.get("unresolved", 0),
        "propagating": c.get("propagating", 0),
        "suspected_mismatch": c.get("suspected_mismatch", 0),
        "query_failed": c.get("query_failed", 0),
        "pending": c.get("pending", 0),
        "abnormal": sum(1 for g in groups if g.get("abnormal")),
    }


def build_snapshot(records, domain=DOMAIN, dorm_ip=None, now=None, query_fn=None,
                   max_workers=MAX_WORKERS, duration_ms=None, root_message=None):
    if now is None:
        now = time.time()
    relevant = [r for r in records if str(r.get("Type") or "").upper() in MONITORED_TYPES]
    ignored = Counter(str(r.get("Type") or "").upper() for r in records
                      if str(r.get("Type") or "").upper() not in MONITORED_TYPES)
    grouped = {}
    for rec in relevant:
        rr = str(rec.get("RR") if rec.get("RR") is not None else "")
        grouped.setdefault(rr.lower(), []).append(rec)
    targets = []
    for rr_key, recs in grouped.items():
        if "*" in rr_key:
            continue
        host = domain if rr_key == "@" else rr_key + "." + domain
        for rec in recs:
            if str(rec.get("Status") or "ENABLE").upper() == "ENABLE":
                targets.append((host, str(rec.get("Type") or "").upper()))
    results = measure_public_dns(targets, query_fn=query_fn, max_workers=max_workers)
    groups = [evaluate_group(recs[0].get("RR"), recs, domain, dorm_ip, now, results)
              for _, recs in sorted(grouped.items())]
    root = next((g for g in groups if g["is_root"]), None)
    wildcards = sorted((g for g in groups if g["is_wildcard"] and not g["is_root"]), key=lambda g: g["hostname"])
    named = sorted((g for g in groups if not g["is_root"] and not g["is_wildcard"]), key=lambda g: g["hostname"])
    subs = named + wildcards
    return {
        "schema": 1,
        "domain": domain,
        "generated_at": int(now),
        "generated_at_text": now_text(now),
        "duration_ms": int(duration_ms) if duration_ms is not None else None,
        "source": "阿里云 DescribeDomainRecords（只读）+ 阿里公共 DoH",
        "read_only": True,
        "reference": {"dorm_ip": dorm_ip, "root_sync_message": root_message},
        "pagination": None,
        "record_count_total": len(records),
        "monitored_record_count": len(relevant),
        "ignored_types": dict(ignored),
        "counts": _counts(subs),
        "root": root,
        "subdomains": named,
        "wildcards": wildcards,
    }


def freshness_view(snapshot, monitor_state=None, now=None, expire_after=EXPIRE_AFTER, stale_after=STALE_AFTER):
    """Read-only projection of the last successful snapshot with cache state."""
    now = time.time() if now is None else now
    state = monitor_state or {}
    if not isinstance(snapshot, dict) or not snapshot.get("generated_at"):
        return {
            "available": False, "empty": False, "expired": False, "stale": False,
            "status": "no_data", "label": "暂无检查数据", "domain": DOMAIN,
            "generated_at": None, "generated_at_text": None,
            "last_attempt": state.get("last_attempt"), "last_attempt_text": state.get("last_attempt_text"),
            "last_error": state.get("last_error"), "source": "阿里云 DescribeDomainRecords（只读）+ 阿里公共 DoH",
            "read_only": True, "reference": {"dorm_ip": None, "root_sync_message": None},
            "pagination": None, "duration_ms": None, "ignored_types": {},
            "counts": _counts([]), "root": None, "subdomains": [], "wildcards": [],
        }
    age = max(0, int(now - snapshot["generated_at"]))
    expired = age > expire_after
    view = json.loads(json.dumps(snapshot, ensure_ascii=False))
    view["age_seconds"] = age
    view["expired"] = expired
    view["stale"] = age > stale_after
    view["expire_after"] = expire_after
    view["last_attempt"] = state.get("last_attempt")
    view["last_attempt_text"] = state.get("last_attempt_text")
    view["last_error"] = state.get("last_error")
    view["consecutive_failures"] = state.get("consecutive_failures", 0)
    view["available"] = True
    all_groups = ([view["root"]] if view.get("root") else []) + view.get("subdomains", []) + view.get("wildcards", [])
    if expired:
        view["status"] = "cache_expired"
        view["label"] = LABELS["cache_expired"]
        for g in all_groups:
            g["last_status"] = g.get("status")
            g["last_label"] = g.get("label")
            g["last_reason"] = g.get("reason")
            g["status"] = "cache_expired"
            g["label"] = LABELS["cache_expired"]
            g["reason"] = "上次成功检查于 %s，已 %d 秒未更新（上限 %d 秒）；以下为上次结果" % (
                snapshot.get("generated_at_text") or now_text(snapshot["generated_at"]), age, expire_after)
            g["abnormal"] = False
            g["pending"] = False
            for r in g.get("records", []):
                r["last_status"] = r.get("status")
                r["last_label"] = r.get("label")
                r["status"] = "cache_expired"
                r["label"] = LABELS["cache_expired"]
                r["abnormal"] = False
    else:
        view["status"] = "ok"
        view["label"] = "正常" if not view.get("counts", {}).get("abnormal") else "存在异常"
    view["empty"] = bool(view.get("available") and view.get("counts", {}).get("total", 0) == 0)
    return view


def subdomain_summary(view):
    counts = view.get("counts") or _counts([])
    return {
        "available": bool(view.get("available")),
        "empty": bool(view.get("empty")),
        "expired": bool(view.get("expired")),
        "stale": bool(view.get("stale")),
        "status": view.get("status"),
        "label": view.get("label"),
        "total": counts.get("total", 0),
        "normal": counts.get("normal", 0),
        "paused": counts.get("paused", 0),
        "unresolved": counts.get("unresolved", 0),
        "propagating": counts.get("propagating", 0),
        "suspected_mismatch": counts.get("suspected_mismatch", 0),
        "query_failed": counts.get("query_failed", 0),
        "pending": counts.get("pending", 0),
        "abnormal": counts.get("abnormal", 0),
        "wildcards": len(view.get("wildcards") or []),
        "generated_at": view.get("generated_at"),
        "generated_at_text": view.get("generated_at_text"),
        "age_seconds": view.get("age_seconds"),
        "last_error": view.get("last_error"),
        "source": view.get("source"),
        "read_only": True,
    }


# ---------------------------------------------------------------------------
# Synchronous refresh used by update.py and by the manual refresh action
# ---------------------------------------------------------------------------

class CredentialsError(RuntimeError):
    pass


def _load_client(data):
    if not (data / "ram.xml").exists():
        raise CredentialsError("待配置 RAM 密钥")
    sys.path.insert(0, str(data / "lib"))
    try:
        proc = subprocess.run(
            ["powershell.exe", "-NoProfile", "-Command",
             "$c=Import-Clixml '%s';$c.UserName;$c.GetNetworkCredential().Password" % str(data / "ram.xml")],
            capture_output=True, timeout=10, creationflags=CREATE_NO_WINDOW,
        )
        lines = proc.stdout.decode("utf-8").splitlines()
        if proc.returncode != 0 or len(lines) < 2 or not lines[0] or not lines[1]:
            raise CredentialsError("凭据读取失败")
        from aliyunsdkcore.client import AcsClient
        return AcsClient(lines[0], lines[1], "cn-hangzhou", auto_retry=True, max_retry_time=2,
                         connect_timeout=4, timeout=8)
    except CredentialsError:
        raise
    except Exception:
        raise CredentialsError("凭据读取失败")


def _lock_path(data):
    return data / "monitor.lock"


def acquire_lock(data, stale_after=150):
    data.mkdir(parents=True, exist_ok=True)
    lock = _lock_path(data)
    for _ in range(2):
        try:
            fd = os.open(str(lock), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, ("%d %d" % (os.getpid(), int(time.time()))).encode("ascii"))
            os.close(fd)
            return lock
        except FileExistsError:
            try:
                if time.time() - lock.stat().st_mtime > stale_after:
                    lock.unlink()
                    continue
            except OSError:
                continue
            return None
    return None


def _write_attempt(data, now, ok, error=None, snapshot=None):
    state_path = data / "monitor-state.json"
    previous = read_json(state_path, {}) or {}
    if ok:
        state = {
            "last_attempt": int(now), "last_attempt_text": now_text(now),
            "last_success": int(now), "last_success_text": now_text(now),
            "last_result": "ok", "last_error": None, "consecutive_failures": 0,
        }
    else:
        state = {
            "last_attempt": int(now), "last_attempt_text": now_text(now),
            "last_success": previous.get("last_success"), "last_success_text": previous.get("last_success_text"),
            "last_result": "error", "last_error": str(error or "检查失败")[:200],
            "consecutive_failures": int(previous.get("consecutive_failures") or 0) + 1,
        }
    atomic_write_json(state_path, state)
    return state


def run_update(trigger="scheduled", data=None, now=None, query_fn=None):
    """Fetch records read-only and atomically replace the successful snapshot."""
    data = Path(data) if data is not None else data_dir()
    lock = acquire_lock(data)
    if lock is None:
        return {"ok": False, "busy": True, "error": "只读检查正在进行中，请稍后重试"}
    start = time.time()
    now = start if now is None else float(now)
    try:
        try:
            root_state = read_json(data / "status.json", {}) or {}
            try:
                client = _load_client(data)
            except CredentialsError as exc:
                _write_attempt(data, now, False, str(exc))
                return {"ok": False, "error": str(exc)}
            try:
                fetch = _aliyun_fetch_page(client, DOMAIN)
                records, meta = fetch_all_records(fetch, DOMAIN)
            except Exception as exc:
                msg = safe_aliyun_error(exc) if not isinstance(exc, IncompleteRecords) else str(exc)
                _write_attempt(data, now, False, msg)
                return {"ok": False, "error": msg}
            snapshot = build_snapshot(
                records, DOMAIN, root_state.get("ip"), now=now if query_fn is not None else time.time(),
                query_fn=query_fn, duration_ms=(time.time() - start) * 1000,
                root_message=root_state.get("message"),
            )
            snapshot["pagination"] = meta
            snapshot["trigger"] = trigger
            atomic_write_json(data / "subdomains.json", snapshot)
            state = _write_attempt(data, snapshot["generated_at"], True)
            return {"ok": True, "trigger": trigger, "checked_at": snapshot["generated_at_text"],
                    "total": snapshot["counts"]["total"], "abnormal": snapshot["counts"]["abnormal"],
                    "pending": snapshot["counts"]["pending"], "pages": meta["pages"],
                    "last_success": state["last_success"]}
        except Exception as exc:
            # Never surface credentials, request signatures, or raw SDK objects.
            msg = "检查失败（%s）" % type(exc).__name__
            try:
                _write_attempt(data, now, False, msg)
            except Exception:
                pass
            return {"ok": False, "error": msg}
    finally:
        try:
            lock.unlink()
        except OSError:
            pass


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="只读检查 example.com 子域名")
    parser.add_argument("--trigger", default="manual")
    args = parser.parse_args()
    result = run_update(trigger=args.trigger)
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    raise SystemExit(0 if result.get("ok") else 1)
