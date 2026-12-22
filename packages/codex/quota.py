"""Read only rate-limit snapshots, never return raw session contents."""
from pathlib import Path
import json, datetime as dt, time
root=Path.home()/'.codex'/'sessions'
latest=('',{})
count=0
for folder in sorted(root.glob('????/??/??'),reverse=True):
    for path in sorted(folder.glob('*.jsonl'),reverse=True):
        count+=1
        if count>25: break
        try:
            with path.open('rb') as f:
                f.seek(max(0,path.stat().st_size-1024*1024))
                lines=f.read().splitlines()
            for line in reversed(lines):
                if b'"rate_limits":{' not in line: continue
                try:
                    row=json.loads(line)
                    payload=row['payload']
                    r=payload['rate_limits']
                    if payload.get('type')!='token_count' or r.get('limit_id')!='codex': continue
                    w=next(x for x in (r.get('primary'),r.get('secondary')) if x and x.get('window_minutes')==10080)
                    if row['timestamp']>latest[0]: latest=(row['timestamp'],w)
                    break
                except (ValueError,KeyError,StopIteration,TypeError): pass
        except OSError: pass
    if count>=25: break
stamp,w=latest
if not w or not w.get('resets_at') or time.time()>=w['resets_at']:
    print(json.dumps(dict(note='等待新的周额度记录')))
else:
    reset=dt.datetime.fromtimestamp(w['resets_at']).strftime('%m/%d %H:%M')
    at=dt.datetime.fromisoformat(stamp.replace('Z','+00:00')).astimezone().strftime('%m/%d %H:%M')
    print(json.dumps(dict(label='Codex 周额度剩余',value=round(100-w['used_percent'],1),note=f'{reset} 重置 · 记录于 {at}')))
