"""flyOS · DeepSeek Harness 余额与用量适配器（只读 / 幂等）。

数据来源
1. 账户余额：本机 Harness 已登录的 account grant（`%DSH_HOME%\\.credentials.yaml`
   中 `deepseek-account-platform/default`），只在内存里用于一次只读 GET
   `/api/v0/users/get_user_summary`，取 normal_wallets / bonus_wallets / total_costs。
   grant 不打印、不写盘、不进插件目录、不进日志；余额数字缓存在插件目录之外。
2. 用量：`<DSH_HOME>\\storages\\session_projcache\\sessions\\*.json` 的
   tokenUsage.totals / identity.createdAt / modelSelection。
3. 周额度：只有真实周额度快照才给百分比；没有就如实说明，不用余额或 token 估算冒充。

关闭余额读取：在 %LOCALAPPDATA%\\flyOS\\deepseek\\ 放一个 `no-balance` 空文件即可。
仅供诊断：环境变量 FLYOS_DEEPSEEK_OFFLINE=1 时不联网，只用缓存。
"""

import json
import os
import ssl
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime

WEEK_DAYS = 7
MAX_FILES = 400
MAX_BYTES = 2 * 1024 * 1024
SNAPSHOT_MAX_AGE_MS = 30 * 60 * 1000
BALANCE_TTL_SECONDS = 300
BALANCE_MAX_STALE_SECONDS = 6 * 3600
HTTP_TIMEOUT = 8
GRANT_SECTION = "deepseek-account-platform/default"
GRANT_DEFAULT_ISSUER = "https://platform.deepseek.com"
BALANCE_PATH = "/api/v0/users/get_user_summary"
SYMBOL = {"CNY": "¥", "USD": "$"}


# ---------------------------------------------------------------- paths / utils
def dsh_home():
    raw = os.environ.get("DSH_HOME")
    if raw and raw.strip():
        return os.path.expanduser(raw.strip())
    return os.path.join(os.path.expanduser("~"), ".dsh")


def state_dir():
    base = os.environ.get("LOCALAPPDATA") or os.path.join(
        os.path.expanduser("~"), "AppData", "Local"
    )
    return os.path.join(base, "flyOS", "deepseek")


def number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if value != value or value in (float("inf"), float("-inf")):
        return None
    return value


def local(ms):
    try:
        return datetime.fromtimestamp(ms / 1000.0).strftime("%m/%d %H:%M")
    except (OverflowError, OSError, ValueError):
        return "—"


def day_key(ms):
    try:
        return datetime.fromtimestamp(ms / 1000.0).strftime("%Y-%m-%d")
    except (OverflowError, OSError, ValueError):
        return None


def money(currency, amount):
    symbol = SYMBOL.get(currency, "")
    text = "%.2f" % amount
    return (symbol + text) if symbol else (text + " " + currency)


# ---------------------------------------------------------------- balance source
def read_grant():
    """只解析 account grant 的两个字段；值从不外传。"""
    path = os.path.join(dsh_home(), ".credentials.yaml")
    token = issuer = None
    section = None
    try:
        with open(path, "r", encoding="utf-8") as handle:
            for raw in handle:
                line = raw.rstrip("\n")
                if not line.strip() or line.lstrip().startswith("#"):
                    continue
                indent = len(line) - len(line.lstrip())
                body = line.strip()
                if indent == 2 and body.endswith(":"):
                    section = body[:-1]
                    continue
                if section != GRANT_SECTION:
                    continue
                if body.startswith("token:"):
                    token = body.split(":", 1)[1].strip().strip("'\"")
                elif body.startswith("issuer:"):
                    issuer = body.split(":", 1)[1].strip().strip("'\"")
    except OSError:
        return None
    if not token or len(token) < 16:
        return None
    issuer = (issuer or GRANT_DEFAULT_ISSUER).rstrip("/")
    if not issuer.startswith("https://"):
        issuer = GRANT_DEFAULT_ISSUER
    return {"token": token, "issuer": issuer}


def wallets_from(payload):
    """把 biz_data 投影成只含数字的钱包摘要，非法字段一律丢弃。"""
    if not isinstance(payload, dict):
        return None
    rows = []
    for key, label in (("normal_wallets", "充值余额"), ("bonus_wallets", "赠金余额")):
        for item in payload.get(key) or []:
            if not isinstance(item, dict):
                continue
            currency = item.get("currency")
            amount = item.get("balance")
            if currency not in SYMBOL or not isinstance(amount, str):
                continue
            try:
                value = float(amount)
            except ValueError:
                continue
            if value != value or value < 0:
                continue
            rows.append({"key": key, "label": label, "currency": currency, "amount": value})
    costs = []
    for item in payload.get("total_costs") or []:
        if not isinstance(item, dict):
            continue
        currency = item.get("currency")
        amount = item.get("amount")
        if currency not in SYMBOL or not isinstance(amount, str):
            continue
        try:
            value = float(amount)
        except ValueError:
            continue
        if value != value or value < 0:
            continue
        costs.append({"currency": currency, "amount": value})
    if not rows:
        return None
    return {"wallets": rows, "costs": costs}

def fetch_balance(grant):
    """一次只读 GET；返回 (摘要, 错误码)。错误码用于生成脱敏提示。"""
    headers = {
        "x-dsh-auth-token": grant["token"],
        "accept": "application/json",
        "user-agent": "deepseek-harness/flyos-deepseek",
        "x-client-bundle-id": "",
        "x-client-platform": "desktop-win",
        "x-client-locale": "zh_CN",
        "x-client-timezone-offset": str(-time.localtime().tm_gmtoff),
    }
    request = urllib.request.Request(
        grant["issuer"] + BALANCE_PATH, headers=headers, method="GET"
    )
    try:
        with urllib.request.urlopen(
            request, timeout=HTTP_TIMEOUT, context=ssl.create_default_context()
        ) as response:
            body = response.read(65536)
    except urllib.error.HTTPError as exc:
        return None, ("expired" if exc.code == 401 else "network")
    except Exception:  # noqa: BLE001 - 不把底层异常文本带出去
        return None, "network"
    try:
        doc = json.loads(body.decode("utf-8", "replace"))
    except ValueError:
        return None, "protocol"
    if not isinstance(doc, dict):
        return None, "protocol"
    if doc.get("code") == 40003:
        return None, "expired"
    data = doc.get("data")
    if not isinstance(data, dict):
        return None, "protocol"
    if data.get("biz_code") != 0:
        return None, "protocol"
    summary = wallets_from(data.get("biz_data"))
    if summary is None:
        return None, "protocol"
    return summary, None


def load_cache():
    path = os.path.join(state_dir(), "balance.json")
    try:
        with open(path, "r", encoding="utf-8") as handle:
            doc = json.load(handle)
    except (OSError, ValueError):
        return None
    if not isinstance(doc, dict) or not isinstance(doc.get("wallets"), list):
        return None
    stamp = number(doc.get("sampledAt"))
    if stamp is None:
        return None
    return doc


def save_cache(summary, stamp_ms):
    directory = state_dir()
    path = os.path.join(directory, "balance.json")
    payload = {
        "version": 1,
        "sampledAt": int(stamp_ms),
        "wallets": summary["wallets"],
        "costs": summary["costs"],
    }
    try:
        os.makedirs(directory, exist_ok=True)
        temp = path + ".tmp"
        with open(temp, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False)
        os.replace(temp, path)
    except OSError:
        pass


def balance_state():
    """返回 (摘要, 时间戳毫秒, 来源, 提示)。来源为 live / cache / none。"""
    if os.path.isfile(os.path.join(state_dir(), "no-balance")):
        return None, None, "off", "余额读取已关闭"
    now_ms = datetime.now().timestamp() * 1000
    cache = load_cache()
    offline = os.environ.get("FLYOS_DEEPSEEK_OFFLINE") == "1"

    if cache is not None:
        age = (now_ms - cache["sampledAt"]) / 1000.0
        if age < BALANCE_TTL_SECONDS and not offline:
            return cache, cache["sampledAt"], "cache", ""
        if offline:
            return cache, cache["sampledAt"], "cache", "离线 · 缓存 %s" % local(cache["sampledAt"])

    if offline:
        return None, None, "none", "离线 · 无余额缓存"

    grant = read_grant()
    if grant is None:
        if cache is not None:
            return cache, cache["sampledAt"], "cache", "未登录 · 缓存 %s" % local(cache["sampledAt"])
        return None, None, "none", "未登录 Harness 账号"

    summary, error = fetch_balance(grant)
    if summary is not None:
        save_cache(summary, now_ms)
        return summary, now_ms, "live", ""
    if cache is not None and (now_ms - cache["sampledAt"]) / 1000.0 < BALANCE_MAX_STALE_SECONDS:
        hint = "登录已过期" if error == "expired" else "读取失败"
        return cache, cache["sampledAt"], "cache", "%s · 缓存 %s" % (hint, local(cache["sampledAt"]))
    if error == "expired":
        return None, None, "none", "登录已过期 · 请在 Harness 重新登录"
    if error == "protocol":
        return None, None, "none", "平台返回异常"
    return None, None, "none", "余额读取失败（网络）"


def balance_widgets(state):
    """余额卡片、钱包明细，以及给 weekly 用的短句。"""
    summary, stamp, origin, hint = state
    if summary is None:
        note = hint or "余额不可读"
        return (
            {"label": "DeepSeek 可用余额", "note": note},
            {"label": "钱包明细", "items": [{"label": "余额不可读", "detail": note}]},
            note,
        )

    totals = {}
    for row in summary["wallets"]:
        totals[row["currency"]] = totals.get(row["currency"], 0.0) + row["amount"]
    if totals:
        primary = sorted(totals.items(), key=lambda item: item[1], reverse=True)[0]
    else:
        primary = ("CNY", 0.0)
    primary_amount = primary[1]
    mixed = len(totals) > 1

    detail = " · ".join(
        "%s %s" % (row["label"], money(row["currency"], row["amount"]))
        for row in summary["wallets"]
        if row["amount"] > 0
    ) or "钱包为空"

    stamp_text = "缓存 %s" % local(stamp) if origin == "cache" else "%s 采样" % local(stamp)
    note = "%s · %s" % (detail, stamp_text)
    if hint:
        note = "%s · %s" % (hint, note)

    if mixed:
        value_text = " + ".join(
            money(currency, amount) for currency, amount in sorted(totals.items())
        )
        balance = {"label": "DeepSeek 可用余额", "value": value_text, "note": note}
    else:
        balance = {
            "label": "DeepSeek 可用余额",
            "value": round(primary_amount, 2),
            "unit": "元" if primary[0] == "CNY" else primary[0],
            "note": note,
        }

    items = []
    for row in summary["wallets"]:
        items.append(
            {
                "label": row["label"],
                "detail": money(row["currency"], row["amount"]),
            }
        )
    for row in summary["costs"]:
        items.append(
            {"label": "累计消费", "detail": money(row["currency"], row["amount"])}
        )
    items.append({"label": "刷新于", "detail": local(stamp)})
    if primary_amount <= 0:
        balance["note"] = "余额耗尽 · " + note
    short = "余额 %s" % money(primary[0], primary_amount)
    return balance, {"label": "钱包明细", "items": items}, short


# ---------------------------------------------------------------- usage source
def read_sessions():
    root = os.path.join(dsh_home(), "storages", "session_projcache", "sessions")
    if not os.path.isdir(root):
        return [], "missing"
    try:
        names = [os.path.join(root, n) for n in os.listdir(root) if n.endswith(".json")]
        names = [n for n in names if os.path.isfile(n)]
        names.sort(key=lambda p: os.path.getmtime(p), reverse=True)
    except OSError:
        return [], "missing"
    rows = []
    for path in names[:MAX_FILES]:
        try:
            if os.path.getsize(path) > MAX_BYTES:
                continue
            with open(path, "r", encoding="utf-8") as handle:
                doc = json.load(handle)
        except (OSError, ValueError):
            continue
        record = doc.get("record") if isinstance(doc, dict) else None
        if not isinstance(record, dict):
            continue
        cells = record.get("rows")
        if not isinstance(cells, dict):
            continue
        usage = cells.get("tokenUsage") or {}
        totals = (usage.get("val") or {}).get("totals") if isinstance(usage, dict) else None
        if not isinstance(totals, dict):
            continue
        created = number((record.get("identity") or {}).get("createdAt"))
        if created is None:
            continue
        buckets = {}
        for key in (
            "uncachedInputTokens",
            "outputTokens",
            "cacheReadTokens",
            "cacheWriteTokens",
        ):
            buckets[key] = max(0, number(totals.get(key)) or 0)
        total = sum(buckets.values())
        if total <= 0:
            continue
        model_row = cells.get("modelSelection") or {}
        last_used = (model_row.get("val") or {}).get("lastUsed") if isinstance(model_row, dict) else None
        model = provider = None
        if isinstance(last_used, dict):
            if isinstance(last_used.get("model"), str):
                model = last_used["model"][:40]
            if isinstance(last_used.get("provider"), str):
                provider = last_used["provider"][:40]
        rows.append(
            {
                "created": int(created),
                "day": day_key(created),
                "total": int(total),
                "input": int(buckets["uncachedInputTokens"]),
                "output": int(buckets["outputTokens"]),
                "cacheRead": int(buckets["cacheReadTokens"]),
                "cacheWrite": int(buckets["cacheWriteTokens"]),
                "model": model,
                "provider": provider,
            }
        )
    return rows, ("ok" if rows else "empty")


def week_window():
    now = datetime.now()
    return [
        datetime.fromordinal(now.toordinal() - offset).strftime("%Y-%m-%d")
        for offset in range(WEEK_DAYS - 1, -1, -1)
    ]


def wan(tokens):
    return round(tokens / 10000.0, 1)


# ---------------------------------------------------------------- weekly quota
def weekly_widget(suffix=""):
    """只回传真实周额度；没有可靠来源时不给 value，也不给 reset。"""
    fallback = "暂无周额度记录 · DeepSeek 按余额计费"
    if suffix:
        fallback = "无周额度 · " + suffix
    path = os.path.join(state_dir(), "weekly.json")
    if not os.path.isfile(path):
        return {"note": fallback}
    try:
        with open(path, "r", encoding="utf-8") as handle:
            doc = json.load(handle)
    except (OSError, ValueError):
        return {"note": "周额度快照无法解析"}
    if not isinstance(doc, dict):
        return {"note": "周额度快照格式不符"}
    if doc.get("product") != "deepseek" or doc.get("period") != "weekly":
        return {"note": "周额度快照不是 DeepSeek 周额度"}
    remaining = number(doc.get("remainingPercent"))
    if remaining is None or not 0 <= remaining <= 100:
        return {"note": "周额度快照缺少 0–100 的剩余百分比"}
    sampled = number(doc.get("sampledAt"))
    if sampled is None:
        return {"note": "周额度快照缺少采样时间"}
    if datetime.now().timestamp() * 1000 - sampled > SNAPSHOT_MAX_AGE_MS:
        return {"note": "周额度快照已过期（采样 %s）" % local(sampled)}
    reset = number(doc.get("resetsAt"))
    if reset is None or reset <= datetime.now().timestamp() * 1000:
        return {"note": "快照已过重置时刻 · 等待新一轮周额度"}
    history = []
    raw_history = doc.get("history")
    if isinstance(raw_history, list):
        for pair in raw_history[-2000:]:
            if not isinstance(pair, (list, tuple)) or len(pair) != 2:
                continue
            stamp = number(pair[0])
            point = number(pair[1])
            if stamp is None or point is None or not 0 <= point <= 100:
                continue
            if stamp <= reset - 7 * 24 * 3600 * 1000 or stamp > reset:
                continue
            history.append([int(stamp), round(point, 1)])
        history.sort(key=lambda item: item[0])
    label = doc.get("source") if isinstance(doc.get("source"), str) else ""
    note = "%s 重置 · 快照 %s" % (local(reset), local(sampled))
    if label:
        note += " · " + label[:24]
    body = {
        "label": "DeepSeek 周额度剩余",
        "value": round(remaining, 1),
        "reset": int(reset),
        "note": note,
    }
    if len(history) >= 2:
        body["history"] = history
    return body


# ---------------------------------------------------------------- watcher state
def watch_info():
    """读常驻监听器的心跳，判断任务提醒是否在运行。"""
    path = os.path.join(state_dir(), "watch-state.json")
    doc = None
    try:
        with open(path, "r", encoding="utf-8") as handle:
            doc = json.load(handle)
    except (OSError, ValueError):
        doc = None
    if not isinstance(doc, dict):
        return {"running": False, "notified": 0, "lastNotifyAt": None}
    beat = number(doc.get("beatAt"))
    running = beat is not None and datetime.now().timestamp() * 1000 - beat < 20000
    return {
        "running": bool(running),
        "pid": doc.get("pid") if isinstance(doc.get("pid"), int) else None,
        "notified": doc.get("notified") if isinstance(doc.get("notified"), int) else 0,
        "lastNotifyAt": number(doc.get("lastNotifyAt")),
        "since": number(doc.get("startedAt")),
        "lastTurn": doc.get("lastTurn") if isinstance(doc.get("lastTurn"), int) else None,
    }


# ---------------------------------------------------------------- assembly
def build():
    summary, stamp, origin, hint = balance_state()
    balance, wallet, balance_short = balance_widgets((summary, stamp, origin, hint))

    rows, state = read_sessions()
    window = week_window()
    by_day = dict((day, 0) for day in window)
    for row in rows:
        if row["day"] in by_day:
            by_day[row["day"]] += row["input"] + row["output"]

    inside = [row for row in rows if row["day"] in by_day]
    input_tokens = sum(row["input"] for row in inside)
    output_tokens = sum(row["output"] for row in inside)
    cache_tokens = sum(row["cacheRead"] for row in inside) + sum(
        row["cacheWrite"] for row in inside
    )
    stamp_text = datetime.now().strftime("%m/%d %H:%M")

    if state == "missing":
        usage = {"label": "本周 DeepSeek 用量", "note": "未找到 Harness 会话缓存"}
        chart = {
            "label": "近 7 天用量（万 tokens）",
            "values": [0] * WEEK_DAYS,
            "note": "未找到 Harness 会话缓存",
        }
        models = {"label": "本周按模型", "items": [{"label": "暂无记录", "detail": "—"}]}
        return {
            "error": "未找到 DeepSeek Harness 会话缓存",
            "widgets": {
                "weekly": weekly_widget(balance_short),
                "balance": balance,
                "wallet": wallet,
                "usage": usage,
                "week": chart,
                "models": models,
                "watch": watch_info(),
            },
        }

    if not rows:
        usage = {"label": "本周 DeepSeek 用量", "note": "暂无会话用量记录"}
        chart = {
            "label": "近 7 天用量（万 tokens）",
            "values": [0] * WEEK_DAYS,
            "note": "等待 Harness 产生用量",
        }
        models = {"label": "本周按模型", "items": [{"label": "暂无记录", "detail": stamp_text}]}
    else:
        total_tokens = input_tokens + output_tokens
        usage = {
            "label": "本周 DeepSeek 用量",
            "value": wan(total_tokens),
            "unit": "万 tokens",
            "note": "输入 %s 万 · 输出 %s 万 · %d 个会话 · %s"
            % (wan(input_tokens), wan(output_tokens), len(inside), stamp_text),
        }
        chart = {
            "label": "近 7 天用量（万 tokens）",
            "values": [wan(by_day[day]) for day in window],
            "note": "%s–%s · 输入+输出 · 缓存读 %s 万"
            % (
                window[0][5:].replace("-", "/"),
                window[-1][5:].replace("-", "/"),
                wan(cache_tokens),
            ),
        }
        per_model = {}
        for row in inside:
            key = row["model"] or row["provider"] or "未知模型"
            slot = per_model.setdefault(key, {"tokens": 0, "sessions": 0})
            slot["tokens"] += row["input"] + row["output"]
            slot["sessions"] += 1
        ordered = sorted(per_model.items(), key=lambda item: item[1]["tokens"], reverse=True)
        models = {
            "label": "本周按模型",
            "items": [
                {
                    "label": name[:24],
                    "detail": "%s 万 tokens · %d 个会话" % (wan(slot["tokens"]), slot["sessions"]),
                }
                for name, slot in ordered[:6]
            ],
        }

    if summary is not None:
        weekly_note = balance_short
    elif rows:
        weekly_note = "本周 %s 万 tokens" % wan(input_tokens + output_tokens)
    else:
        weekly_note = ""

    return {
        "widgets": {
            "weekly": weekly_widget(weekly_note),
            "balance": balance,
            "wallet": wallet,
            "usage": usage,
            "week": chart,
            "models": models,
            "watch": watch_info(),
        }
    }


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):
        pass
    try:
        payload = build()
    except Exception as exc:  # noqa: BLE001 - 只对外暴露脱敏摘要
        sys.stderr.write("deepseek provider: %r\n" % (exc,))
        payload = {"error": "读取本机额度数据失败"}
    sys.stdout.write(json.dumps(payload, ensure_ascii=False))
    sys.stdout.flush()


if __name__ == "__main__":
    main()
