"""Private flyOS adapter. Only loopback HTTP and three Mihomo mode values."""
import os, sys, json, http.client, ipaddress, time
from pathlib import Path

def run(mode):
    import psutil
    root = Path(os.environ['APPDATA']) / 'com.follow/clash'
    prefs = json.loads((root/'shared_preferences.json').read_text('utf-8'))
    cfg = json.loads(prefs['flutter.config'])['patchClashConfig']
    host, _, raw = cfg['external-controller'].rpartition(':')
    if host not in ('127.0.0.1','localhost') or not raw.isdecimal() or not cfg['secret']:
        return {'error':'请在 FlClash 常规设置中开启本机外部控制器和认证'}
    port = int(raw)
    con = http.client.HTTPConnection('127.0.0.1',port,timeout=2)
    con.connect()
    if not any(c.status=='LISTEN' and c.laddr.ip=='127.0.0.1' and c.laddr.port==port and c.pid
               and psutil.Process(c.pid).name().lower()=='flclashcore.exe'
               for c in psutil.net_connections('tcp')):
        return {'error':'未能确认本机 FlClash 内核，请检查端口'}
    def api(path,body=None):
        if not con.sock:
            raise ConnectionError()
        con.request('PATCH' if body else 'GET',path,body,{'Authorization':'Bearer '+cfg['secret'],'Content-Type':'application/json'})
        r=con.getresponse()
        data=r.read(16*1024*1024)
        if r.status==401:
            raise PermissionError()
        if r.status not in (200,204):
            raise ValueError()
        return json.loads(data) if data else {}
    modes=('direct','rule','global')
    if mode=='--exit-ip':
        mixed=api('/configs')['mixed-port']
        if not isinstance(mixed,int) or not 0<mixed<65536:
            return {'error':'混合端口未启用'}
        check=http.client.HTTPSConnection('127.0.0.1',mixed,timeout=4)
        check.set_tunnel('www.cloudflare.com',443)
        check.request('GET','/cdn-cgi/trace',headers={'Host':'www.cloudflare.com'})
        result=check.getresponse()
        if result.status!=200:
            return {'error':'暂时无法检测'}
        trace=dict(line.split('=',1) for line in result.read(8192).decode().splitlines() if '=' in line)
        return {'ip':str(ipaddress.ip_address(trace['ip'])),'region':trace.get('loc','')[:2]}
    if mode:
        if mode not in modes:
            raise ValueError()
        api('/configs',json.dumps({'mode':mode}))
    config=api('/configs')
    actual=config['mode'].lower()
    if mode:
        return {'mode':actual} if actual==mode else {'error':'内核尚未确认切换'}
    data=api('/connections')
    rows={}
    detail=[]
    meta={'mixed':config.get('mixed-port'),'tun':config.get('tun',{}).get('enable'),'lan':config.get('allow-lan')}
    try:
        groups=api('/group')['proxies']
        meta['routeNodes']=sorted((g['name'],g.get('now') or '') for g in groups)
        meta['groups']=[{'name':g['name'],'node':g.get('now') or '—'} for g in groups if not g.get('hidden') and g['name']!='GLOBAL']
    except Exception:
        pass
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,r'Software\Microsoft\Windows\CurrentVersion\Internet Settings') as k:
            active=bool(winreg.QueryValueEx(k,'ProxyEnable')[0])
            server=winreg.QueryValueEx(k,'ProxyServer')[0] if active else ''
            meta['system']='已关闭' if not active else ('已开启' if server in ('127.0.0.1:'+str(meta['mixed']),'localhost:'+str(meta['mixed'])) else '其他代理')
        for name,addresses in psutil.net_if_addrs().items():
            if name.lower()=='flclash':
                meta['local']=next((a.address for a in addresses if a.family==2),None)
        for proc in psutil.process_iter(['name']):
            name=(proc.info['name'] or '').lower()
            if name in ('flclash.exe','flclashcore.exe'):
                if name=='flclashcore.exe':
                    meta['uptime']=int(time.time()-proc.create_time())
                    meta['coreMem']=proc.memory_info().rss
                else:
                    meta['appMem']=proc.memory_info().rss
    except Exception:
        pass
    try:
        import sqlite3
        with sqlite3.connect((root/'database.sqlite').as_uri()+'?mode=ro',uri=True,timeout=.2) as db:
            label,raw=db.execute('select label,subscription_info from profiles where id=?',(json.loads(prefs['flutter.config'])['currentProfileId'],)).fetchone()
        meta['profile']=label
        meta['expire']=json.loads(raw or '{}').get('expire')
    except Exception:
        pass
    connections=data.get('connections') or []
    for c in connections:
        m=c['metadata']
        addr=m.get('destinationIP') or m.get('remoteDestination') or ''
        try:
            addr=str(ipaddress.ip_address(addr))
        except ValueError:
            addr=m.get('host') or '未解析'
        detail.append(dict(source=m.get('process') or m.get('sourceIP') or '—',addr=m.get('host') or addr,route=(c.get('chains') or ['—'])[0],up=c['upload'],down=c['download']))
        row=rows.setdefault(addr,dict(addr=addr,up=0,down=0,count=0))
        row['up']+=c['upload']
        row['down']+=c['download']
        row['count']+=1
    return dict(**meta,detail=detail,mode=actual,up=data['uploadTotal'],down=data['downloadTotal'],at=time.time(),
                count=len(connections),rows=sorted(rows.values(),key=lambda x:x['up']+x['down'],reverse=True))
try:
    result=run(sys.argv[1] if len(sys.argv)>1 else None)
except ImportError:
    result={'error':'Python 缺少 psutil，无法核实内核身份'}
except PermissionError:
    result={'error':'认证失败，请检查 FlClash 控制器密钥'}
except (ConnectionError,TimeoutError,OSError):
    result={'error':'内核未连接，请启动 FlClash 和代理服务'}
except Exception:
    result={'error':'无法读取控制器配置或接口，检查 FlClash 版本及设置'}
print(json.dumps(result,ensure_ascii=False))
