import json, os, sqlite3
from pathlib import Path
from datetime import datetime

def read():
    root = Path(os.environ['APPDATA']) / 'com.follow/clash'
    prefs = json.loads((root/'shared_preferences.json').read_text('utf-8'))
    key = json.loads(prefs['flutter.config'])['currentProfileId']
    with sqlite3.connect((root/'database.sqlite').as_uri()+'?mode=ro', uri=True, timeout=1) as db:
        raw, updated = db.execute('select subscription_info,last_update_date from profiles where id=?',(key,)).fetchone()
    q = json.loads(raw or '{}')
    total = int(q.get('total') or 0)
    if total <= 0:
        return {'note':'当前配置未提供额度'}
    used = int(q['upload']) + int(q['download'])
    stamp = datetime.fromtimestamp(updated/(1000 if updated>1e11 else 1)).strftime('%m/%d %H:%M') if updated else ''
    return dict(value=min(100,round(100*used/total,1)),used=used,total=total,stamp=stamp,
                note=f'{used/2**30:.2f} / {total/2**30:g} GiB · 订阅快照')
try:
    quota = read()
except Exception:
    quota = {'note':'暂时无法读取订阅信息'}
print(json.dumps({'widgets':{'quota':quota}}))
