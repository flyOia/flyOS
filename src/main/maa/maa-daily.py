"""Run a flyOS daily queue via the owning Electron process's MAA remote service."""
import os, sys, json, time, re, subprocess as sp, msvcrt
from pathlib import Path
sys.dont_write_bytecode=True
import maa_core
from maa_recruit import Recruitment
sys.path.insert(0,str(Path(os.environ["FLYOS_MAA_PLUGIN"])))
import worker as worker
from worker import data, log, updating, source, config, labels, vm, control, manager, cmd, session, alive, Tail

def save(*args):
    for attempt in range(6):
        try:
            return worker.save(*args)
        except PermissionError:
            if attempt==5:raise
            time.sleep(.1)

class RequestError(RuntimeError):
    def __init__(self, reply):
        super().__init__(reply["error"])
        self.reason = reply.get("reason", "remote")


# A registered task is not necessarily claimed. Only explicit cancellation
# should be presented as a user stop. Never resubmit an unconfirmed command.
TERMINAL = {
    "授权失效": ("failed", "grantLost", "领取前授权已变化，未下发"),
    "复核超时": ("failed", "reviewTimeout", "领取前复核超时，未下发"),
    "已过期": ("failed", "unclaimed", "MAA 领取超时，未下发"),
    "失败": ("failed", "remoteFailed", "MAA 远程执行失败"),
    "未收到回执": ("unknown", "noReceipt", "未收到执行回执，结果未确认"),
}


def ask(op):
    print("fly:"+op,flush=True)
    line=sys.stdin.readline()
    if not line:raise RequestError({"error":"flyOS 远程服务已退出"})
    reply=json.loads(line)
    if reply.get("error"):raise RequestError(reply)
    return reply["result"]

def finish(result, stats=None, reason=None, recruitment=None):
    print("fly:result:"+json.dumps({"state":result,"stats":stats,"reason":reason,
                                    "recruitment":recruitment}),flush=True)

def stage(name):
    # Progress only: unlike ask(), a stage must not consume a reply.
    print("fly:stage:"+name, flush=True)


def checkpoint():
    if ask("cancel"):raise InterruptedError("已取消")

class DailyCallbacks:
    """Reconcile the one LinkStart batch observed since this worker attached."""
    def __init__(self, pid, recruitment=None):
        self.recruitment = recruitment
        self.marker = "[Px%d]" % pid
        self.started = []
        self.completed = []
        self.active = None
        self.uuid = None
        self.failed = self.invalid = self.final = False

    def observe(self, line):
        if self.recruitment and self.active and self.active[1] == "Recruit":
            self.recruitment.observe(line, self.active, self.uuid)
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
                if chain == "Recruit" and self.recruitment:
                    self.recruitment.begin()
                if chain in worker.names:
                    print("fly:step:" + chain, flush=True)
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


def execute():
    data.mkdir(parents=True,exist_ok=True)
    log.mkdir(parents=True,exist_ok=True)
    lock=(data/'run.lock').open('a+b')
    try:msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
    except OSError:
        print("fly:busy",flush=True)
        return
    print("fly:locked",flush=True)
    worker.status=status=dict(lines=[],started=time.time(),tasks=[])
    failed=False
    phase="config"
    dispatched=False
    try:
        custom=ask("custom")
        for _ in range(30):
            checkpoint()
            if not updating():break
            if not status['lines']:save('等待 MAA 更新安装结束')
            time.sleep(10)
        else:raise ValueError('MAA 更新仍在进行')
        p=source()

        _,a,t=config(p)
        if not custom and not t:raise ValueError('当前没有勾选任务')
        g=a['Gui']
        if g['ConnectSettings']['Config']!='MuMuEmulator12' or g['ConnectSettings']['Address']!='127.0.0.1:16384' or g['RuntimeSettings']['ClientType']!='Official':
            raise ValueError('请在原版 MAA 选择方舟官服 MuMu 0 号实例')
        if custom:
            status['tasks']=[worker.names[s["type"]] for s in custom["steps"]]
            save('本轮自选 · '+'、'.join(status['tasks']))
        else:
            status['tasks']=labels(t)
            save('已读取勾选 · '+'、'.join(status['tasks']))
        checkpoint()
        stage("claim")
        ask("claim")
        phase="vm"
        stage("emulator")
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
            checkpoint()
            if not vm()['is_android_started']:
                if time.time()>=noted:save('等待 MuMu Android 启动 · 已等待 %d 秒'%int(time.time()-wait_start));noted=time.time()+30
                continue
            try:
                cmd(adb,'connect',addr)
                if cmd(adb,'-s',addr,'shell','getprop','sys.boot_completed')=='1':break
            except sp.SubprocessError:pass
            if time.time()>=noted:save('等待 ADB 就绪 · 已等待 %d 秒'%int(time.time()-wait_start));noted=time.time()+30
        else:raise ValueError('模拟器未就绪，请检查 MuMu 更新提示或 ADB')
        checkpoint()
        stage("adbReady")
        save("Android 和 ADB 已就绪 · 等待 %d 秒，复核本轮授权" % int(time.time()-wait_start))
        ask("confirm")
        phase="remote"
        stage("online")
        p,pid=session()
        save('已连接原版 MAA · PID '+str(pid))
        save("等待 MAA 远程接口上线")
        until=time.monotonic()+120
        while not ask("online"):
            checkpoint()
            if not alive(pid):raise ValueError("MAA 已退出")
            if time.monotonic()>until:raise ValueError("MAA 远程接口未上线，未下发任务")
            time.sleep(2)
        stage("heartbeat")
        save("远程接口已上线 · 等待心跳")
        if ask("heartbeat")!="无远程任务":
            raise RequestError({"reason":"heartbeat", "error":"MAA 远程队列忙或心跳未确认"})
        checkpoint()
        stage("beforeStart")
        save("心跳已确认 · 下发前复核")
        ask("confirm")
        if custom:
            phase="custom"
            stage("custom")
            save("执行本轮自选任务")
            result,stats=maa_core.execute(p,adb,data/'core',custom,ask)
            msg={"success":"已完成","failed":"执行失败","unknown":"未确认完成","stopped":"已停止"}[result]
            save("本轮自选 · "+msg,False)
            finish(result,stats)
            return
        gui=Tail(p/'debug/gui.log')
        core=Tail(p/'debug/asst.log')
        def scan_allowed():
            try:
                return ask("recruitScan") is True
            except (OSError, RuntimeError, ValueError):
                return False
        recruitment=Recruitment(pid,p,adb,scan_allowed)
        batch=DailyCallbacks(pid,recruitment)
        def pump():
            nonlocal failed
            for line in gui.read():
                if 'LinkStart Enter' in line and not batch.started:save('MAA 已收到启动请求')
                if '[TaskQueueViewModel]' not in line:continue
                msg=line.split('> ',1)[-1].strip()
                if '任务出错' in msg or '任务出现错误' in msg:failed=True
                if re.search('[一-龥]',msg) and len(msg)<110 and 'http' not in msg and 'GPU' not in msg:save(msg)
                if msg=='已停止':raise InterruptedError('已停止')
            for line in core.read():
                batch.observe(line)
                failed = failed or batch.failed
        checkpoint()
        phase="daily"
        stage("register")
        ask("start")
        dispatched=True
        stage("waiting")
        save("已登记远程 LinkStart · 等待领取")
        claimed=False
        started=time.monotonic()
        receipt=False
        receipt_at=None
        finished=None
        cancelled=False
        # The first settlement may disappear inside the normal two-second
        # heartbeat. Only read logs faster until entering an opted-in chain.
        watch_recruit=any(task.get("TaskType")=="Recruit" for task in t) and scan_allowed()
        while True:
            if (watch_recruit and not recruitment.seen) or (recruitment.enabled and batch.active and batch.active[1]=="Recruit"):
                deadline=time.monotonic()+2
                for _ in range(10):
                    time.sleep(.18)
                    pump()
                    if batch.final or time.monotonic()>=deadline:
                        break
                    if batch.active and batch.active[1]=="Recruit":
                        recruitment.poll()
                    elif recruitment.seen:
                        break
            else:
                time.sleep(2)
            if not cancelled and ask("cancel"):
                cancelled=True
                ask("stop")
            pump()
            if time.monotonic()-started>86400:raise ValueError("已超时，执行结果未确认")
            if not alive(pid):raise ValueError("MAA 已退出，未确认完成")
            if not receipt:
                state=ask("status")
                if state=="已回执":
                    if not claimed:stage("execution")
                    receipt=True
                    receipt_at=time.monotonic()
                    save("已收到 MAA 远程回执")
                elif state=="已下发":
                    if not claimed:
                        stage("execution")
                        save("MAA 已领取 LinkStart · 等待 %d 秒" % int(time.monotonic()-started))
                        claimed=True
                elif state in TERMINAL:
                    outcome, reason, note=TERMINAL[state]
                    save("未完成 · "+note,False)
                    finish(outcome,None,reason)
                    return
                elif state=="已取消":
                    raise InterruptedError("已取消")
                elif state!="等待领取":
                    raise ValueError("远程状态未确认，未重试")
            if receipt and (batch.final or failed):break
            # A remote SUCCESS may precede the final log flush, or the
            # process may rotate/truncate its log. Do not wait a whole day.
            if receipt and time.monotonic()-receipt_at>30:break
            if batch.final:
                if finished is None:finished=time.monotonic()
                if time.monotonic()-finished>60:raise ValueError("日志已结束但缺少远程回执")
            if not batch.started and time.monotonic()-started>180:raise ValueError("未检测到任务启动日志，请检查 MAA 弹窗")
        if not failed and not batch.verified():
            save("队列结果未确认 · 核心任务回调缺失或矛盾",False)
            finish("unknown",None,"daily")
            return
        save("队列有报错" if failed else "队列已结束",False)
        finish("failed" if failed else "success",None,None,
               recruitment.result() if not failed and batch.verified() else None)
    except InterruptedError:
        save("未完成 · 已停止",False)
        finish("stopped")
    except RequestError as e:
        note = TERMINAL["未收到回执"][2] if dispatched else str(e)
        save("未完成 · "+note,False)
        # A lost status response after acceptance cannot establish failure.
        finish("unknown" if dispatched else "failed", None, "noReceipt" if dispatched else e.reason)
    except Exception as e:
        save("未完成 · "+str(e)[:160],False)
        if isinstance(e,ValueError) and phase=="custom":phase="target"
        finish("failed" if failed or phase not in ("daily","custom") else "unknown",None,phase)
    finally:lock.close()

if __name__=="__main__":execute()
