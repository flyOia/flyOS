import os, json, time, math, re
from pathlib import Path
from datetime import datetime

ROOT = Path(__file__).resolve().parents[2] / 'data' / 'plugins' / 'homework'
HOME = os.getenv("FLYOS_HOMEWORK_URL", "https://portal.example.org/space/index?ws=1")

def save(name, data):
    ROOT.mkdir(parents=True, exist_ok=True)
    temp = ROOT / (name + '.tmp')
    temp.write_text(json.dumps(data, ensure_ascii=False), encoding='utf8')
    temp.replace(ROOT / name)

def read(name):
    try:
        return json.loads((ROOT / name).read_text(encoding='utf8'))
    except (OSError, ValueError):
        return {}

def deadline_details(text, now):
    """Keep a date without a time separate. Never anchor unknown work to today."""
    text = text if isinstance(text, str) else ""
    info = {"due": None, "dueDay": None, "overdue": bool(re.search(r"已(?:截止|过期|逾期|结束)", text))}
    dates = list(re.finditer(r"(?<!\d)(20\d\d)[年./-](\d{1,2})[月./-](\d{1,2})日?(?!\d)", text))
    if dates:
        # A start/end range alone is ambiguous. Only take its explicitly labelled end.
        match = dates[-1]
        if len(dates)>1 and not re.search(r"截止(?:时间|日期)?[：:\s]*$", text[:match.start()]):
            return info
        if re.search(r"开始|发布|提交时间",text) and not re.search(r"截止|到期",text):
            return info
        clock = re.match(r"^[\sT]*(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?(?!\d)", text[match.end():])
        try:
            parts = [int(n) for n in match.groups()]
            if clock:
                info["due"] = datetime(*parts, *(int(n) for n in clock.groups("0"))).timestamp()
            else:
                info["dueDay"] = datetime(*parts).date().isoformat()
        except (ValueError, OSError, OverflowError):
            pass
    elif "剩余" in text and not info["overdue"]:
        units = {"天":86400, "小时":3600, "分钟":60, "分":60, "秒":1}
        parts = re.findall(r"(?<!\d)(\d{1,6})\s*(天|小时|分钟|分|秒)", text.split("剩余",1)[1])
        if parts:
            due = now + sum(int(amount)*units[unit] for amount,unit in parts)
            if timestamp(due):
                info["due"] = due
    return info


def deadline(text, now):
    return deadline_details(text, now)["due"]


def category(status):
    if status in ('未交','未提交','未完成','待提交','打回重做','已打回','被打回','待重做','未做','待完成'):
        return '未交'
    if status in ('待批阅','已提交','已交','待批改','批阅中'):
        return '待批阅'
    if status in ('已完成','已批阅','已批改'):
        return '已完成'
    return '其他'

def unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("作业快照字段重复")
    return result


def timestamp(value):
    return type(value) in (int, float) and math.isfinite(value) and 0 <= value < 32503680000


def snapshot():
    try:
        raw = (ROOT / 'snapshot.json').read_text(encoding='utf-8-sig')
    except FileNotFoundError:
        return None
    data = json.loads(raw, object_pairs_hook=unique_fields)
    if not isinstance(data, dict) or not timestamp(data.get("at")) or not isinstance(data.get("rows"), list):
        raise ValueError("作业快照格式错误")
    for row in data["rows"]:
        if not isinstance(row, dict) or not all(isinstance(row.get(key), str) for key in ("status", "title")):
            raise ValueError("作业条目无效")
        if row.get("due") is not None and not timestamp(row["due"]):
            raise ValueError("作业时间无效")
    return data


def sample():
    now = time.time()
    try:
        d = snapshot()
    except (OSError, ValueError, OverflowError, RecursionError):
        return {"error": "作业快照暂不可读，请检查同步状态"}
    s = read('sync.json')
    if not isinstance(s, dict) or not timestamp(s.get("at")) or not isinstance(s.get("message"), str):
        s = {}
    message = s.get('message','') if 0 <= now-s.get('at',0) < 1100 else ''
    if not message:
        message = '快照 · 点「打开应用」同步'
    if d is None:
        return {'widgets':{'board':{'message':message,'snapshotMissing':True},'pending':{'value':'—','note':message}}}
    rows = d['rows']
    for r in rows:
        r['group'] = category(r['status'])
        if not r.get('due'):
            # Anchor old relative labels to the original snapshot, never to a later read.
            info = deadline_details(r.get('time'), d['at'])
            if info['due'] is not None:
                r['due'] = info['due']
            if info['dueDay']:
                r['dueDay'] = info['dueDay']
            if info['overdue'] and r['group'] == '未交':
                r['overdue'] = True
    rows.sort(key=lambda r:r.get('due') or 1e14)
    count = sum(r['group']=='未交' for r in rows)
    stamp = datetime.fromtimestamp(d['at']).strftime('%m/%d %H:%M')
    stale = now-d['at'] > 1800 or now < d['at']
    note = ('已过期 · ' if stale else '') + stamp + ' · ' + message
    d.update(note=note,stale=stale)
    if len(json.dumps(d,ensure_ascii=False).encode()) > 240000:
        return {'error':'清单过大，请在学习通查看'}
    return {'widgets':{'board':d,'pending':{'value':count,'unit':'项','note':note}}}

if __name__ == '__main__':
    print(json.dumps(sample(),ensure_ascii=False))
