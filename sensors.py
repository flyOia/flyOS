"""Read local counters on demand without running an external GPU tool each tick."""
import ctypes as ct
import json
import sys
import time

try:
    import psutil
except ImportError:
    psutil = None

class Usage(ct.Structure):
    _fields_ = [('gpu',ct.c_uint),('memory',ct.c_uint)]

try:
    nv = ct.WinDLL('nvml.dll')
    handle = ct.c_void_p()
    if nv.nvmlInit_v2() or nv.nvmlDeviceGetHandleByIndex_v2(0,ct.byref(handle)):
        nv = None
except (AttributeError,OSError):
    nv = None

def gpu():
    if nv:
        u = Usage()
        if not nv.nvmlDeviceGetUtilizationRates(handle,ct.byref(u)):
            return u.gpu

previous = {}
def network():
    global previous
    now = time.monotonic()
    before, previous = previous, {}
    counters = psutil.net_io_counters(pernic=True)
    down = up = load = 0
    ready = False
    for name, info in psutil.net_if_stats().items():
        if not info.isup or name not in counters or name.lower().startswith(('loopback','vethernet','flclash','vmware','virtualbox','tailscale','tun')):
            continue
        item = counters[name]
        previous[name] = (now,item.bytes_recv,item.bytes_sent)
        if name not in before:
            continue
        t,rx,tx = before[name]
        if not 0 < now-t < 20:
            continue
        ready = True
        r = max(0,item.bytes_recv-rx)/(now-t)
        w = max(0,item.bytes_sent-tx)/(now-t)
        down += r
        up += w
        if info.speed>0:
            load = max(load,800*max(r,w)/(info.speed*1e6))
    if ready:
        return dict(down=down,up=up,load=min(100,load))

for line in sys.stdin:
    data = {}
    for key,read in (('gpu',gpu),('net',network)):
        try:
            data[key] = read()
        except Exception:
            data[key] = None
    print(json.dumps(data),flush=True)

