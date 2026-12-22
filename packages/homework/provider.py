import os, json, time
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

def category(status):
    if status in ('未交','未提交','未完成','待提交','打回重做','已打回','被打回','待重做','未做','待完成'):
        return '未交'
    if status in ('待批阅','已提交','已交','待批改','批阅中'):
        return '待批阅'
    if status in ('已完成','已批阅','已批改'):
        return '已完成'
    return '其他'

def sample():
    now = time.time()
    d, s = read('snapshot.json'), read('sync.json')
    message = s.get('message','') if 0 <= now-s.get('at',0) < 1100 else ''
    if not message:
        message = '快照 · 点「打开应用」同步'
    if not d or 'rows' not in d:
        return {'widgets':{'board':{'message':message},'pending':{'value':'—','note':message}}}
    rows = d['rows']
    for r in rows:
        r['group'] = category(r['status'])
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
