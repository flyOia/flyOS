"""Run a flyOS daily queue via the owning Electron process's MAA remote service."""
import os, sys, json, time, re, subprocess as sp, msvcrt
from pathlib import Path
sys.path.insert(0,str(Path(os.environ["FLYOS_ROOT"])/"plugins"/"maa"))
import worker as worker
from worker import data, log, updating, source, config, labels, vm, control, manager, cmd, session, alive, Tail

def save(*args):
    for attempt in range(6):
        try:
            return worker.save(*args)
        except PermissionError:
            if attempt==5:raise
            time.sleep(.1)

def ask(op):
    print(op,flush=True)
    line=sys.stdin.readline()
    if not line:raise RuntimeError("flyOS 远程服务已退出")
    reply=json.loads(line)
    if reply.get("error"):raise RuntimeError(reply["error"])
    return reply["result"]

class DailyCallbacks:
    """Reconcile the one LinkStart batch observed since this worker attached."""
    def __init__(self, pid):
        self.marker = "[Px%d]" % pid
        self.started = []
        self.completed = []
        self.active = None
        self.uuid = None
        self.failed = self.invalid = self.final = False

    def observe(self, line):
        label = "Assistant::append_callback | "
        if self.marker not in line or label not in line:
            return
        event, _, raw = line.split(label, 1)[1].partition(" ")
        if event == "TaskChainStopped":
            raise InterruptedError("已停止")
        if event not in ("TaskChainStart", "TaskChainCompleted", "TaskChainError", "AllTasksCompleted"):
            return
        if event == "TaskChainError":
            self.failed = True
        if self.final:
            self.invalid = True
            return
        self.final = event == "AllTasksCompleted"
        try:
            meta = json.loads(raw)
            task_id, chain = meta["taskid"], meta["taskchain"]
            if type(task_id) is not int or task_id <= 0 or not isinstance(chain, str) or not chain:
                raise ValueError()
            if meta.get("uuid"):
                if self.uuid is not None and self.uuid != meta["uuid"]:
                    raise ValueError()
                self.uuid = meta["uuid"]
            task = (task_id, chain)
            if event == "TaskChainStart":
                if self.active or task_id in self.started:
                    raise ValueError()
                self.active = task
                self.started.append(task_id)
            elif self.final:
                finished = meta["finished_tasks"]
                if (self.active or not self.completed or self.completed[-1] != task or
                        not isinstance(finished, list) or not all(type(i) is int for i in finished) or
                        finished != self.started or finished != [i for i, _ in self.completed]):
                    raise ValueError()
            else:
                if self.active != task:
                    raise ValueError()
                self.completed.append(task)
                self.active = None
        except (KeyError, TypeError, ValueError):
            self.invalid = True

    def verified(self):
        return self.final and not self.invalid and not self.failed


def complete(status, failed):
    # First commit the execution receipt. A later MuMu failure cannot change it.
    result = "有报错" if failed else "已完成"
    status.update(execution=result, ended=int(time.time()*1000), closed=None)
    start = str(status["started"])
    try:
        status["reportTicket"] = ask("capture:"+start)
    except (OSError, RuntimeError, ValueError):
        status["reportTicket"] = {"unverified": True}
    save("执行结果 · "+start+" · "+result)
    try:
        if ask("stage:"+start):
            status.pop("reportTicket", None)
    except (OSError, RuntimeError, ValueError):
        pass
    try:
        control("shutdown")
        for _ in range(30):
            time.sleep(2)
            if not vm()["is_process_started"]:
                break
        else:
            raise ValueError("MuMu 未能关闭")
        status["closed"] = True
    except Exception:
        status["closed"] = False
    closing = "模拟器已关闭" if status["closed"] else "模拟器关闭失败"
    save(("队列有报错" if failed else "队列已结束")+" · "+closing, False)
    try:
        print("report:"+start, flush=True)
    except OSError:
        pass


def execute():
    data.mkdir(parents=True,exist_ok=True)
    log.mkdir(parents=True,exist_ok=True)
    lock=(data/'run.lock').open('a+b')
    try:msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
    except OSError:
        print("busy",flush=True)
        return
    print("locked",flush=True)
    worker.status=status=dict(lines=[],started=time.time(),tasks=[])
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
        save("等待 MAA 远程接口上线")
        until=time.monotonic()+120
        while not ask("online"):
            if not alive(pid):raise ValueError("MAA 已退出")
            if time.monotonic()>until:raise ValueError("MAA 远程接口未上线，未下发任务")
            time.sleep(2)
        if ask("heartbeat")!="无远程任务":raise ValueError("MAA 远程队列忙或心跳未确认")
        gui=Tail(p/'debug/gui.log')
        core=Tail(p/'debug/asst.log')
        batch=DailyCallbacks(pid)
        failed=False
        def pump():
            nonlocal failed
            for line in gui.read():
                if 'LinkStart Enter' in line and not batch.started:save('MAA 已收到启动请求')
                if '[TaskQueueViewModel]' not in line:continue
                msg=line.split('> ',1)[-1].strip()
                if '任务出错' in msg or '任务出现错误' in msg:failed=True
                if re.search('[一-龥]',msg) and len(msg)<110 and 'http' not in msg and 'GPU' not in msg:save(msg)
                if msg=='已停止':raise ValueError('已停止，未发送完成通知')
            for line in core.read():
                batch.observe(line)
            failed = failed or batch.failed
        task=ask("start")
        save("已提交远程 LinkStart · "+task[:8])
        started=time.monotonic()
        receipt=False
        finished=None
        while True:
            time.sleep(2)
            pump()
            if not alive(pid):raise ValueError("MAA 已退出，未确认完成")
            if not receipt:
                state=ask("status")
                if state=="已回执":
                    receipt=True
                    save("已收到 MAA 远程回执")
                elif state not in ("已下发","等待领取"):
                    raise ValueError("远程启动"+state+"，未重试")
            if batch.final:
                if receipt:break
                if finished is None:finished=time.monotonic()
                if time.monotonic()-finished>60:raise ValueError("日志已结束但缺少远程回执，保留模拟器")
            if not batch.started and time.monotonic()-started>180:raise ValueError("未检测到任务启动日志，请检查 MAA 弹窗")
        if batch.invalid or (not batch.verified() and not batch.failed):
            save("队列结果未确认 · 核心任务回调缺失或矛盾",False)
            return
        complete(status,failed)
    except Exception as e:
        if "execution" not in status:
            save('未完成 · '+str(e)[:160],False)
        else:
            # Retry only the failed checkpoint, never shutdown or LinkStart.
            save(status["message"],False)
    finally:lock.close()

if __name__=="__main__":execute()
