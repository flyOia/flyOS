"""One scan in the plugin's dedicated Edge profile. No window unless login was requested."""
import os, sys, msvcrt, time, threading
from pathlib import Path
sys.path.insert(0, str(Path.cwd()))
from sync import ROOT, HOME, scan, cards, report, stop
from playwright.sync_api import sync_playwright, TimeoutError as BrowserTimeout

def watch_parent():
    try:
        os.read(sys.stdin.fileno(),1)
    finally:
        stop.set()

def main():
    with (ROOT/'sync.lock').open('a+b') as lock:
        try:
            msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
        except OSError:
            return 3
        if '--managed' in sys.argv:
            threading.Thread(target=watch_parent,daemon=True).start()
        interactive = '--login' in sys.argv
        report('请在 Edge 登录' if interactive else '正在读取学习通')
        with sync_playwright() as pw:
            ctx=pw.chromium.launch_persistent_context(str(ROOT/'edge'),channel='msedge',
                headless=not interactive,timezone_id='Asia/Shanghai',chromium_sandbox=True)
            try:
                ctx.set_default_timeout(15000)
                page=ctx.pages[0] if ctx.pages else ctx.new_page()
                page.goto(HOME,wait_until='domcontentloaded',timeout=40000)
                until=time.monotonic()+(300 if interactive else 18)
                while not stop.is_set():
                    pages=ctx.pages
                    if not pages:
                        report('需要登录')
                        return 2
                    if any(p.url.startswith(HOME.rsplit('/',1)[0]+'/') and cards(p).count() for p in pages):
                        break
                    if time.monotonic()>=until or (not interactive and any(x in page.url.lower() for x in ('login','passport','sso.example.org'))):
                        if not interactive and page.url.startswith(HOME.rsplit('/',1)[0]+'/') and not page.locator('input[type=password]').count():
                            report('课程读取失败')
                            return 1
                        report('需要登录')
                        return 2
                    page.wait_for_timeout(400)
                if stop.is_set():
                    return 4
                if interactive:
                    # Finish this scan off screen even when the site uses session-only login.
                    session=ctx.storage_state()
                    ctx.close()
                    browser=pw.chromium.launch(channel='msedge',headless=True,chromium_sandbox=True)
                    ctx=browser.new_context(storage_state=session,timezone_id='Asia/Shanghai')
                    ctx.set_default_timeout(15000)
                scan(ctx)
                return 4 if stop.is_set() else 0
            finally:
                ctx.close()

if __name__=='__main__':
    try:
        result=main()
    except ValueError:
        report('列表不完整 · 保留快照')
        result=1
    except Exception:
        report('需要登录' if '--login' in sys.argv else '同步失败 · 保留快照')
        result=2 if '--login' in sys.argv else 1
    sys.exit(result)

