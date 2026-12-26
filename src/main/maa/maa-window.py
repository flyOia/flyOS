"""Host only the original MAA window. Use a separate process so WPF cannot stall Electron."""
import threading,queue
import ctypes as c,ctypes.wintypes as t,sys,time,os,json,subprocess
from pathlib import Path
u=c.WinDLL('user32',use_last_error=True)
k=c.WinDLL('kernel32',use_last_error=True)
u.SetProcessDpiAwarenessContext(c.c_void_p(-4))
k.OpenProcess.restype=t.HANDLE
k.CloseHandle.argtypes=[t.HANDLE]
k.QueryFullProcessImageNameW.argtypes=[t.HANDLE,t.DWORD,t.LPWSTR,c.POINTER(t.DWORD)]
def image(h):
    pid=t.DWORD()
    u.GetWindowThreadProcessId(h,c.byref(pid))
    handle=k.OpenProcess(4096,False,pid)
    if not handle:return ''
    try:
        out=c.create_unicode_buffer(2048)
        if k.QueryFullProcessImageNameW(handle,0,out,c.byref(t.DWORD(len(out)))):return out.value
        return ''
    finally:k.CloseHandle(handle)
def find(exe):
    found=[]
    @c.WINFUNCTYPE(t.BOOL,t.HWND,t.LPARAM)
    def enum(h,_):
        buf=c.create_unicode_buffer(512)
        u.GetWindowTextW(h,buf,512)
        if 'MAA - ' in buf.value and Path(image(h))==exe:found.append(h)
        return True
    u.EnumWindows(enum,0)
    return found[0] if len(found)==1 else None
def host(parent,exe):
    h=find(exe)
    if not h:
        for _ in range(80):
            time.sleep(.25)
            h=find(exe)
            if h and u.IsWindowVisible(h):break
    if not h or not u.IsWindow(parent):raise RuntimeError('未找到原版 MAA 主窗口，请先打开原版程序')
    if not u.IsWindowEnabled(h):raise RuntimeError('请先处理 MAA 的独立弹窗，然后重试')
    mini=u.IsIconic(h)
    zoom=u.IsZoomed(h)
    if mini or zoom:u.ShowWindow(h,4 if mini else 9)
    rect=t.RECT()
    u.GetWindowRect(h,c.byref(rect))
    exstyle=u.GetWindowLongW(h,-20)
    if u.GetWindow(h,4):raise RuntimeError('MAA 已被其他窗口占用')
    events=queue.Queue()
    def reader():
        try:
            for line in sys.stdin:
                events.put(json.loads(line))
        finally:events.put(None)
    threading.Thread(target=reader,daemon=True).start()
    box=None
    hidden=False
    focused=None
    previous=None
    lost=None
    try:
        u.ShowWindow(h,0)
        # Keep the WPF-managed GWL_STYLE intact, especially the WS_POPUP high bit.
        u.SetWindowLongW(h,-20,(exstyle&~0x40000)|0x80)
        u.SetWindowLongPtrW(h,-8,parent)
        if u.GetWindow(h,4)!=parent:raise RuntimeError('无法关联 MAA，请独立打开')
        while u.IsWindow(parent) and u.IsWindow(h):
            try:
                box=events.get(timeout=.1)
                if not box:break
                changed=True
            except queue.Empty:changed=False
            if not box:continue
            fg=u.GetForegroundWindow()
            active=bool(fg in (parent,h) or (fg and u.GetAncestor(fg,3)==parent))
            if active:lost=None
            elif lost is None:
                lost=time.monotonic()
                if previous is not None:continue
            elif time.monotonic()-lost<0.5:continue
            if active!=focused:
                focused=active
                print(json.dumps({'focus':bool(active)}),flush=True)
            if (not active and lost is not None and time.monotonic()-lost>=0.5) or u.IsIconic(parent) or not u.IsWindowVisible(parent):
                if not hidden:u.ShowWindow(h,0)
                hidden=True
                continue
            if u.IsIconic(h):break
            if not hidden and not changed and not u.IsWindowVisible(h):break
            pt=t.POINT()
            u.ClientToScreen(parent,c.byref(pt))
            x,y,w,height=box
            x+=pt.x
            y+=pt.y
            target=(x,y,w,height)
            if changed or hidden or target!=previous:
                if u.IsZoomed(h):u.ShowWindow(h,9)
                initial=previous is None
                previous=target
                # Apply geometry only when the host changes, never chase WPF rounding.
                u.SetWindowPos(h,0,x,y,w,height,0x70 if initial or hidden else 0x14)
                if initial:
                    time.sleep(.16)
                    u.SetWindowPos(h,0,x,y,w,height,0x14)
                hidden=False
                if initial:
                    r=t.RECT()
                    u.GetWindowRect(h,c.byref(r))
                    ok=bool(u.IsWindowVisible(h) and u.GetWindow(h,4)==parent and r.right>r.left and r.bottom>r.top)
                    print(json.dumps({'ok':ok,'error':'MAA 窗口未显示'}),flush=True)
    finally:
        if u.IsWindow(h) and Path(image(h))==exe:
            u.ShowWindow(h,0)
            u.SetWindowLongPtrW(h,-8,0)
            u.SetWindowLongW(h,-20,exstyle)
            for _ in range(2):
                u.SetWindowPos(h,0,rect.left,rect.top,rect.right-rect.left,rect.bottom-rect.top,0x34)
                time.sleep(.05)
            # Release the window without interrupting a running task or taking focus.
            u.ShowWindow(h,7)
if __name__=='__main__':
    try:
        root=Path(os.environ['FLYOS_ROOT'])
        worker=Path(os.environ.get('FLYOS_MAA_PLUGIN') or root/'plugins/maa')/'worker.py'
        folder=subprocess.check_output([sys.executable,'-B','-X','utf8',worker,'--ensure'],timeout=25,encoding='utf8',creationflags=subprocess.CREATE_NO_WINDOW).strip()
        exe=Path(folder)/'MAA.exe'
        host(int(sys.argv[1]),exe)
    except Exception as e:print(json.dumps({'error':str(e)}),flush=True)

