import sys, re, time, threading, queue, msvcrt, webbrowser
import tkinter as tk
from tkinter import messagebox
from provider import ROOT, HOME, save, read

ROOT.mkdir(parents=True, exist_ok=True)
sys.path.insert(0,str(ROOT/'lib'))
stop = threading.Event()
wake = threading.Event()
events = queue.Queue()

def report(msg):
    save('sync.json',dict(at=time.time(),message=msg))
    events.put(msg)

def deadline(text, now):
    if '剩余' not in text:
        return None
    parts = re.findall(r'(\d+)\s*(天|小时|分钟|分|秒)',text)
    units = {'天':86400,'小时':3600,'分钟':60,'分':60,'秒':1}
    return now+sum(int(n)*units[u] for n,u in parts) if parts else None

CARDS = 'a[href*="opencoursenewfy"]:visible'
def cards(page):
    return page.frame_locator('#frame_content').locator(CARDS)

def listing(page):
    frame = page.frame_locator('#frame_content-zy')
    frame.get_by_text('未完成',exact=True).wait_for(state='visible')
    frame.locator('li .status:visible').or_(frame.get_by_text('暂无作业',exact=True)).first.wait_for(state='visible')
    data = frame.locator('body').evaluate("""el=>({
      summary:el.innerText.split('未完成').pop().trim().split('\\n')[0],
      rows:[...el.querySelectorAll('li')].filter(e=>e.offsetWidth&&e.querySelector('.status'))
        .map(e=>[e.querySelector('p').innerText.trim(),e.querySelector('.status').innerText.trim(),
                 e.querySelector('.time')?.innerText.trim()||''])
    })""")
    m = re.fullmatch(r'\s*(\d+)\s*/\s*(\d+)\s*',data['summary'])
    if not m or int(m[2])!=len(data['rows']) or any(not a or not b for a,b,_ in data['rows']):
        raise ValueError('作业数量不符')
    return data['rows']

def scan(ctx):
    home = ctx.new_page()
    home.goto(HOME,wait_until='domcontentloaded',timeout=30000)
    links = cards(home)
    links.first.wait_for(state='visible',timeout=20000)
    frame = home.frame_locator('#frame_content')
    term = frame.locator('p:visible').filter(has_text='学期').first.inner_text(timeout=4000).strip()
    names = links.evaluate_all("es=>es.map(e=>e.closest('li').querySelector('dt').innerText.trim())")
    result=[]
    for i,name in enumerate(names):
        if stop.is_set():
            return
        report(f'正在读取 {i+1}/{len(names)}')
        with home.expect_popup() as popup:
            links.nth(i).click()
        course = popup.value
        try:
            course.get_by_role('link', name='作业', exact=True).click()
            for title,status,left in listing(course):
                result.append(dict(title=title,course=name,status=status,time=left,due=deadline(left,time.time())))
        finally:
            course.close()
    if links.count()!=len(names):
        raise ValueError('课程数量变化')
    save('snapshot.json',dict(at=time.time(),term=term,courses=len(names),rows=result))
    report('已同步 · 每 15 分钟')

def run():
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        report('缺少 Playwright，请查看说明')
        return
    try:
        with sync_playwright() as pw:
            report('请在专用 Edge 窗口登录')
            login = pw.chromium.launch_persistent_context(str(ROOT/'edge'),channel='msedge',headless=False)
            try:
                page = login.pages[0] if login.pages else login.new_page()
                page.goto(HOME,wait_until='domcontentloaded',timeout=45000)
                while not stop.is_set():
                    if not login.pages:
                        report('登录取消 · 请重开同步')
                        return
                    ready = next((p for p in login.pages if p.url.startswith(HOME.rsplit('/',1)[0]+'/') and cards(p).count()),None)
                    if ready:
                        # Only this dedicated browser's in-memory state is passed to the reader.
                        state = login.storage_state()
                        break
                    stop.wait(1)
                else:
                    return
            finally:
                login.close()
            browser = pw.chromium.launch(channel='msedge',headless=True)
            try:
                while not stop.is_set():
                    ctx = browser.new_context(storage_state=state,timezone_id='Asia/Shanghai')
                    ctx.set_default_timeout(15000)
                    try:
                        scan(ctx)
                        state = ctx.storage_state()
                    except ValueError:
                        report('列表不完整 · 保留快照')
                    except Exception:
                        report('同步失败 · 检查网络或重开登录')
                    finally:
                        ctx.close()
                    wake.wait(900)
                    wake.clear()
            finally:
                browser.close()
    except Exception:
        report('登录中断 · 请关闭专用窗口后重试')

def main():
    window = tk.Tk()
    window.title('学习通作业 · flyOS')
    lock = (ROOT/'sync.lock').open('a+b')
    try:
        msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
    except OSError:
        window.withdraw()
        messagebox.showinfo('学习通','同步窗口已打开，请从任务栏切换。')
        return
    window.configure(bg='#fffefa')
    def label(text,size,color):
        w=tk.Label(window,text=text,font=('Microsoft YaHei UI',size),fg=color,bg='#fffefa')
        w.pack(padx=26,pady=5)
        return w
    label('学校  /  学习通',11,'#52634f')
    status=label('正在打开登录窗口…',14,'#323330')
    label('登录完成后专用浏览器会自动关闭。\n最小化此窗口继续同步，关闭即停止。',10,'#78796f')
    bar=tk.Frame(window,bg='#fffefa')
    bar.pack(pady=16)
    for title,action in [('立即同步',wake.set),('打开学习通',lambda:webbrowser.open(HOME))]:
        tk.Button(bar,text=title,command=action,relief='flat',font=('Microsoft YaHei UI',10),
                  bg='#52634f',fg='white',padx=14,pady=5).pack(side='left',padx=6)
    worker=threading.Thread(target=run,daemon=True)
    def update():
        while not events.empty():
            status.configure(text=events.get())
        if stop.is_set() and not worker.is_alive():
            report('同步已停止 · 本机快照')
            window.destroy()
            return
        window.after(300,update)
    def close():
        stop.set()
        wake.set()
        window.withdraw()
    window.protocol('WM_DELETE_WINDOW',close)
    worker.start()
    update()
    window.mainloop()

if __name__=='__main__':
    main()
