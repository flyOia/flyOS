from status import data, state
import json,time
import ddns_monitor as monitor
import subprocess as sp,sys,re,ipaddress,importlib,concurrent.futures as cf
sys.path.insert(0,str(data/'lib'))
from aliyunsdkcore.client import AcsClient
import os
domain=monitor.DOMAIN
def run(*args):
    return sp.check_output(args,timeout=10,stderr=sp.DEVNULL,creationflags=sp.CREATE_NO_WINDOW)
def probe(host):
    def curl(*a):
        return run('curl.exe','-q','--max-time','5','-fsS','--noproxy','*',*a)
    answers=json.loads(curl('https://dns.alidns.com/resolve?name='+host+'&type=A'))['Answer']
    for a in answers:
        if a['type']!=1 or not ipaddress.IPv4Address(a['data']).is_global:continue
        try:
            raw=curl('--interface',local,'--resolve',host+':443:'+a['data'],'https://'+host+'/')
            ip=ipaddress.IPv4Address(re.search(rb'\d+\.\d+\.\d+\.\d+',raw).group().decode())
            if ip.is_global:return str(ip)
        except Exception:continue
    raise ValueError()
def request(name,**params):
    klass=name+'Request'
    req=getattr(importlib.import_module('aliyunsdkalidns.request.v20150109.'+klass),klass)()
    req.set_protocol_type('https')
    req.set_accept_format('json')
    req.set_method('POST')
    for k,v in params.items():getattr(req,'set_'+k)(v)
    return json.loads(client.do_action_with_exception(req))
def sync(ip):
    r=request('DescribeDomainRecords',DomainName=domain,PageSize=500)
    rows=r['DomainRecords']['Record']
    if len(rows)!=r['TotalCount']:return '记录过多，暂停'
    root=[x for x in rows if x['RR']=='@' and x['Type'] in ('A','CNAME')]
    args=dict(RR='@',Type='A',Value=ip)
    if not root:
        rec=request('AddDomainRecord',DomainName=domain,**args)['RecordId']
        (data/'record').write_text(str(rec))
        return '已新增 A 记录'
    x=root[0]
    if len(root)!=1 or x['Type']!='A' or x['Line']!='default' or x['Status']!='ENABLE':return '根记录冲突，暂停'
    owner=data/'record'
    if not owner.exists() or owner.read_text()!=str(x['RecordId']):return '已有未接管记录，暂停'
    if x['Value']!=ip:request('UpdateDomainRecord',RecordId=x['RecordId'],**args)
    return '已同步'
if __name__=='__main__':
    ip=None
    msg='未确认本地网关'
    try:
        arp=run('arp.exe','-a')
        if domain=="example.com": raise ValueError()
        gateway=str(ipaddress.IPv4Address(os.environ["FLYOS_GATEWAY"]))
        mac=os.environ["FLYOS_GATEWAY_MAC"].lower().replace(":","-")
        if not re.fullmatch(r"(?:[0-9a-f]{2}-){5}[0-9a-f]{2}",mac):raise ValueError()
        local=next(m.group().decode() for m in re.finditer(rb"\d+\.\d+\.\d+\.\d+(?= ---)",arp) if re.search(rb"\s"+re.escape(gateway.encode())+rb"\s+"+mac.encode()+rb"\s",arp[m.end()+4:].split(b" ---")[0].lower()))
        msg='出口校验失败'
        with cf.ThreadPoolExecutor(2) as pool:
            a,b=pool.map(probe,['myip.ipip.net','ip.3322.net'])
        if a!=b:raise ValueError()
        ip=a
        msg='待配置 RAM 密钥'
        if (data/'ram.xml').exists():
            msg='凭据读取失败'
            key,secret=run('powershell.exe','-NoProfile','-Command',"$c=Import-Clixml -LiteralPath '"+str(data/'ram.xml').replace("'","''")+"';$c.UserName;$c.GetNetworkCredential().Password").decode().splitlines()
            client=AcsClient(key,secret,'cn-hangzhou')
            msg='阿里云请求失败'
            msg=sync(ip)
    except Exception as e:
        if hasattr(e,'get_error_code'):msg=str(e.get_error_code())
    now_ts=int(time.time()); now_text=time.strftime('%F %T')
    prev=json.loads(state.read_text()) if state.exists() else {}
    ok=msg in ('已同步','已新增 A 记录')
    last_success,last_success_checked=(now_ts,now_text) if ok else (prev.get('last_success'),prev.get('last_success_checked'))
    s=dict(domain=domain,ip=ip,message=msg,timestamp=now_ts,checked=now_text,success=ok,last_success=last_success,last_success_checked=last_success_checked)
    tmp=state.with_suffix('.tmp')
    tmp.write_text(json.dumps(s))
    tmp.replace(state)
    print(json.dumps(s,ensure_ascii=False))
    # Subdomain monitoring is strictly read-only and isolated: any failure is
    # recorded by the monitor and can never undo or block the root sync above.
    try:
        monitor.run_update(trigger='scheduled')
    except Exception:
        pass
