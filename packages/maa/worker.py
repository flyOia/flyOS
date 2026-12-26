from pathlib import Path
import sys,time,subprocess as sp,json,msvcrt,re
import os
plugin=Path(__file__).resolve().parent
root=Path(os.environ.get('FLYOS_ROOT') or plugin.parents[1]).resolve()
if Path(os.environ.get('FLYOS_MAA_PLUGIN') or root/'plugins/maa').resolve()!=plugin:
    raise RuntimeError('无法验证 flyOS 插件根目录')
data=Path(os.environ.get('FLYOS_MAA_DATA') or root/'data/plugins/maa')
log=Path(os.environ.get('FLYOS_MAA_LOGS') or root/'logs')/'maa'
manager=Path(os.environ['ProgramFiles'])/'YXArkNights-12.0/shell/MuMuManager.exe'
def cmd(*args,timeout=15):
    return sp.check_output(args,timeout=timeout,creationflags=sp.CREATE_NO_WINDOW,stderr=sp.STDOUT).decode('utf8','replace').strip()
def vm():
    v=json.loads(cmd(manager,'info','-v','0'))
    if v.get('name')!='明日方舟-MuMu模拟器12' or str(v['index'])!='0' or v['error_code']:raise ValueError('模拟器实例不匹配')
    return v
def control(action):
    vm()
    cmd(manager,'control','-v','0',action,timeout=60)
def source():
    app=plugin/'app'
    for name in ('MAA.exe','MaaCore.dll','config/gui.new.json','resource/config.json'):
        if not (app/name).is_file():raise ValueError('MAA 安装缺少 '+name+'，请检查插件 app 目录或等待更新完成')
    return app
def config(p):
    c=json.loads((p/'config/gui.new.json').read_text('utf-8-sig'))
    a=c['Configurations'][c['Current']]
    tasks=[t for t in a['TaskQueue'] if t['IsEnable']]
    return c,a,tasks
def updating():
    return b'MAA.Updater.exe' in sp.check_output(['tasklist.exe','/FI','IMAGENAME eq MAA.Updater.exe','/NH'],creationflags=sp.CREATE_NO_WINDOW,timeout=10)
def session(show=False):
    data.mkdir(parents=True,exist_ok=True)
    with (data/'launch.lock').open('a+b') as gate:
        msvcrt.locking(gate.fileno(),msvcrt.LK_LOCK,1)
        p=source()
        result=cmd('powershell.exe','-NoProfile','-Command',"[Console]::OutputEncoding=[Text.Encoding]::UTF8; @(Get-Process -Name MAA -ErrorAction SilentlyContinue) | ForEach-Object {Write-Output ($_.Id.ToString()+'|'+$_.Path)};exit 0")
        if result:
            rows=result.lstrip('\ufeff').splitlines()
            if len(rows)!=1:raise ValueError('发现多个 MAA，已阻止重复启动')
            pid,path=rows[0].split('|',1)
            if Path(path)!=p/'MAA.exe':raise ValueError('已有其他目录的 MAA，已阻止重复启动')
            pid=int(pid)
            if show:driver(pid,'open')
        else:
            if updating():raise ValueError('MAA 更新中')
            proc=sp.Popen([p/'MAA.exe','--skip-startup-auto-run'],cwd=p,stdin=sp.DEVNULL,stdout=sp.DEVNULL,stderr=sp.DEVNULL)
            pid=proc.pid
        return p,pid
def driver(pid,action):
    return sp.run([Path(__file__).with_name('MaaControl.exe'),str(pid),action],creationflags=sp.CREATE_NO_WINDOW,timeout=18,stdout=sp.DEVNULL).returncode
def alive(pid):
    import ctypes
    k=ctypes.WinDLL('kernel32')
    k.OpenProcess.restype=ctypes.c_void_p
    h=k.OpenProcess(0x100000,False,pid)
    if not h:return False
    try:return k.WaitForSingleObject(ctypes.c_void_p(h),0)==258
    finally:k.CloseHandle(ctypes.c_void_p(h))
class Tail:
    def __init__(self,path):
        self.path=path
        self.pos=path.stat().st_size if path.exists() else 0
    def read(self):
        if not self.path.exists():return []
        with self.path.open('rb') as stream:
            if self.path.stat().st_size<self.pos:self.pos=0
            stream.seek(self.pos)
            block=stream.read()
            end=block.rfind(b'\n')+1
            self.pos+=end
            return block[:end].decode('utf8','replace').splitlines()
names=dict(StartUp='开始唤醒',Fight='刷理智',Recruit='公开招募',Infrast='基建换班',Mall='信用购物',Award='领取奖励',Roguelike='肉鸽',UserDataUpdate='更新数据')
state=data/'state.json'
def save(message,active=True):
    status.update(message=message,active=active,time=time.strftime('%m-%d %H:%M:%S'))
    status['lines']=(status['lines']+[time.strftime('%H:%M:%S ')+message])[-60:]
    tmp=data/'state.tmp'
    with tmp.open('w',encoding='utf8') as stream:
        json.dump(status,stream,ensure_ascii=False)
        if "execution" in status:
            stream.flush()
            os.fsync(stream.fileno())
    tmp.replace(state)
    with (log/'daily.log').open('a',encoding='utf8') as f:print(status['time'],message,file=f)
def labels(tasks):return [t.get('Name') or names.get(t['TaskType'],t['TaskType']) for t in tasks]
def execute():
    global status
    data.mkdir(parents=True,exist_ok=True)
    log.mkdir(parents=True,exist_ok=True)
    lock=(data/'run.lock').open('a+b')
    try:msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
    except OSError:return
    status=dict(lines=[],started=time.time(),tasks=[])
    try:
        for _ in range(30):
            if not updating():break
            if not status['lines']:save('等待 MAA 更新安装结束')
            time.sleep(10)
        else:raise ValueError('MAA 更新仍在进行')
        p=source()

        _,a,t=config(p)
        if not t:raise ValueError('当前没有勾选任务')
        g=a['Gui']
        if g['ConnectSettings']['Config']!='MuMuEmulator12' or g['ConnectSettings']['Address']!='127.0.0.1:16384' or g['RuntimeSettings']['ClientType']!='Official':
            raise ValueError('请在原版 MAA 选择方舟官服 MuMu 0 号实例')
        status['tasks']=labels(t)
        save('已读取勾选 · '+'、'.join(status['tasks']))
        if vm()['is_process_started']:
            save('接入已打开的方舟 MuMu · 实例 0')
        else:
            save('正在启动方舟 MuMu · 实例 0')
            control('launch')
        save('等待 Android 和 ADB 就绪')
        adb=manager.with_name('adb.exe')
        addr='127.0.0.1:16384'
        wait_start=time.time()
        until=wait_start+240
        noted=wait_start+30
        while time.time()<until:
            time.sleep(2)
            if not vm()['is_android_started']:
                if time.time()>=noted:save('等待 MuMu Android 启动 · 已等待 %d 秒'%int(time.time()-wait_start));noted=time.time()+30
                continue
            try:
                cmd(adb,'connect',addr)
                if cmd(adb,'-s',addr,'shell','getprop','sys.boot_completed')=='1':break
            except sp.SubprocessError:pass
            if time.time()>=noted:save('等待 ADB 就绪 · 已等待 %d 秒'%int(time.time()-wait_start));noted=time.time()+30
        else:raise ValueError('模拟器未就绪，请检查 MuMu 更新提示或 ADB')
        p,pid=session()
        save('已连接原版 MAA · PID '+str(pid))
        for attempt in range(12):
            if not alive(pid):raise ValueError('MAA 已退出')
            if driver(pid,'ready') in (0,6):break
            time.sleep(2)
        gui=Tail(p/'debug/gui.log')
        core=Tail(p/'debug/asst.log')
        linked=failed=done=False
        def pump():
            nonlocal linked,failed,done
            for line in gui.read():
                if 'LinkStart Enter' in line:linked=True
                if '[TaskQueueViewModel]' not in line:continue
                msg=line.split('> ',1)[-1].strip()
                if '任务出错' in msg or '任务出现错误' in msg:failed=True
                if re.search('[一-龥]',msg) and len(msg)<110 and 'http' not in msg and 'GPU' not in msg:save(msg)
                if msg=='已停止':raise ValueError('已停止，未发送完成通知')
            for line in core.read():
                if '[Px%d]'%pid not in line or 'Assistant::append_callback | ' not in line:continue
                event=line.split('Assistant::append_callback | ',1)[1].split(' ',1)[0]
                if event=='TaskChainStart':linked=True
                if event=='TaskChainError':failed=True
                if event=='TaskChainStopped':raise ValueError('手动停止，未发送完成通知')
                if event=='AllTasksCompleted' and linked:done=True
        rc=driver(pid,'start')
        started=time.monotonic()
        if rc!=0:
            # UIA 点击后按钮/面板切换可能让控件失效；以 MAA 日志为准确认是否真的开始。
            give_up=time.monotonic()+15
            while time.monotonic()<give_up and not linked:
                time.sleep(1)
                pump()
                if not alive(pid):raise ValueError('原版 MAA 已退出，未确认完成')
            if not linked:raise ValueError('无法启动，请检查原版 MAA 弹窗或是否正在运行')
        while True:
            time.sleep(2)
            pump()
            if done:break
            if not alive(pid):raise ValueError('原版 MAA 已退出，未确认完成')
            if not linked and time.monotonic()-started>180:raise ValueError('MAA 未能开始，请检查弹窗')


        save('队列结束，正在关闭模拟器')
        control('shutdown')
        for i in range(30):
            time.sleep(2)
            if not vm()['is_process_started']:break
        else:raise ValueError('MuMu 未能关闭')
        save(('队列有报错' if failed else '队列已结束')+' · 模拟器已关闭',False)
    except Exception as e:
        save('未完成 · '+str(e)[:160],False)
    finally:lock.close()
def report():
    s=json.loads(state.read_text('utf8')) if state.exists() else dict(lines=[],message='等待运行',active=False)
    if s.get('active'):
        try:
            with (data/'run.lock').open('r+b') as lock:
                msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
                if s.get("execution") in ("已完成", "有报错"):
                    s.update(active=False,message=s["execution"]+" · 模拟器关闭结果未确认")
                else:
                    s.update(active=False,message='上次执行中断，请检查 MAA')
        except OSError:pass
    try:
        p=source()
        c,a,t=config(p)
        s.update(profile=c['Current'],checked=labels(t),version=json.loads((p/'MAA.deps.json').read_text('utf-8-sig'))['runtimeTarget']['name'])
        s['version']=next((k.split('/')[1] for k in json.loads((p/'MAA.deps.json').read_text('utf-8-sig'))['libraries'] if k.startswith('MAA/')),'')
        s.pop('error', None)
    except Exception as e:s['error']=str(e) or 'MAA 配置读取失败'
    s.pop('reportTicket', None)
    result = dict(maa=s,widgets={'open':{'title':'MAA'}})
    if s.get('error'):
        result['error'] = s['error']
    print(json.dumps(result))
if __name__=='__main__':
    if sys.argv[1:]==['--ensure']:print(session()[0])
    else:report()



