"""Estimate vacancy waits from complete historical observations at a similar hour."""
import math
import time


def estimate(points, now):
    # Use at most one full-station observation per previous local day. Missing
    # samples break a run. Do not silently turn long or censored waits into 0.
    local = time.localtime(now)
    today = (local.tm_year, local.tm_yday)
    minute = local.tm_hour * 60 + local.tm_min
    candidates = {}
    for i, (ts, idle) in enumerate(points):
        if idle != 0:
            continue
        d = time.localtime(ts)
        day = (d.tm_year, d.tm_yday)
        distance = abs(d.tm_hour * 60 + d.tm_min - minute)
        if day != today and distance <= 30 and (day not in candidates or distance < candidates[day][0]):
            candidates[day] = (distance, i)
    waits = []
    for _, i in candidates.values():
        start = previous = points[i][0]
        for j in range(i + 1, len(points)):
            ts, idle = points[j]
            if ts - previous > 420:
                break
            if idle > 0:
                waits.append(max(1, math.ceil((ts - start) / 60)))
                break
            previous = ts
    n = len(waits)
    if n < 5 or n < len(candidates) * 0.8:
        return None
    waits.sort()
    low, high = waits[int((n - 1) * .25)], waits[math.ceil((n - 1) * .75)]
    confidence = "高" if n >= 15 and high - low <= 15 else "中" if n >= 8 and high - low <= 30 else "低"
    return dict(low=low, high=high, confidence=confidence, days=n)


def forecast(con, key, now):
    latest = con.execute("SELECT ts, idle FROM samples WHERE key=? ORDER BY ts DESC, rowid DESC LIMIT 1",
                         (key,)).fetchone()
    if not latest or latest[1] != 0 or not 0 <= now - latest[0] <= 420:
        return None
    points = con.execute("SELECT ts,idle FROM samples WHERE key=? AND ts BETWEEN ? AND ? "
                         "AND total>0 AND idle BETWEEN 0 AND total ORDER BY ts,rowid",
                         (key, now - 30 * 86400, now)).fetchall()
    return estimate(points, now)
