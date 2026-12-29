"use strict";

const path = require("node:path");
const exec = require("node:util").promisify(require("node:child_process").execFile);
const { homeworkTiming, compareHomework } = require("./agenda-model.mjs");
const { normalizeSample } = require("./plugins.cjs");
const { createCharger, demoStations } = require("./charger.cjs");

const text = (s, max = 90) => typeof s === "string" ? s.replace(/[\x00-\x1f]/g, " ").slice(0, max) : "";
const number = n => Number.isFinite(n) && n >= 0 ? n : null;
const array = x => Array.isArray(x) ? x : [];
const WEEKLY = { codex: "Codex", deepseek: "DeepSeek" };
const CHARGER = "charger-monitor";
// Match renamed stations only within this host session. Do not share device IDs.
const {createHmac, randomBytes} = require("node:crypto");
const stationSalt = randomBytes(32);
function stationRef(row, i) {
  const key = row.device ? ["device", String(row.device)] : ["row", i, row.label];
  return createHmac("sha256", stationSalt).update(JSON.stringify(key)).digest("hex").slice(0, 24);
}

// Projection happens on the trusted side of the mobile protocol. Only flat,
// bounded scalar columns reach projectData. No raw provider object, host,
// subscription URL, station device ID, game log or course link crosses over.
function projection(id, data) {
  if (id === "ai-quota") {
    const sources = array(data.sources);
    return {
      sources: sources.map(s => Object.hasOwn(WEEKLY, s) ? WEEKLY[s] : text(s, 32)),
      values: sources.map((_, i) => number(data.values?.[i])),
      units: sources.map((_, i) => ["¥", "$"].includes(data.units?.[i]) ? data.units[i] : "%"),
      failures: sources.map((_, i) => !!data.failures?.[i]),
    };
  }
  if (id === "dorm-ddns") {
    const summary = data.widgets?.summary || {};
    const success = ["已同步", "已新增 A 记录"].includes(summary.root_message);
    const available = !!summary.subdomains_available;
    const expired = !!summary.subdomains_expired || summary.items?.[1]?.detail?.startsWith?.("数据过期");
    return { sync: expired ? "数据过期" : success ? "已同步" : summary.root_message ? "请检查同步" : "等待检查",
      lastSuccess: number(summary.last_success),
      records: available ? number(summary.total) : null, issues: available ? number(summary.abnormal) : null };
  }
  if (id === "flclash") {
    const q = data.widgets?.quota || {};
    return { used: number(q.used), total: number(q.total), percent: number(q.value),
      connections: number(q.count), up: number(q.up), down: number(q.down),
      mode: ["direct", "rule", "global"].includes(q.mode) ? q.mode : null };
  }
  if (id === "homework") {
    const board = data.widgets?.board || {};
    const rows = array(board.rows);
    // Choose the order once, before either the 500-row or two-item limit.
    // Keep all projected columns aligned and count the entire snapshot.
    const now = new Date(), pending = [], others = [];
    for (const row of rows) {
      const target = row?.group === "未交" ? pending : others;
      target.push({ row, ...homeworkTiming(row,now) });
    }
    const assignments = pending.sort(compareHomework).concat(others.sort(compareHomework)).slice(0,500);
    return { synced: number(board.at), expired: !!board.stale,
      pending: Array.isArray(board.rows) ? pending.length : null,
      courses: assignments.map(({row}) => text(row?.course, 48)),
      titles: assignments.map(({row}) => text(row?.title, 88)),
      deadlines: assignments.map(({row,due}) => due ? row.due : null),
      deadlineHints: assignments.map(({closed,due,day}) => closed ? "已截止" : due ? "" : day || ""),
      groups: assignments.map(({row}) => ["未交", "待批阅", "已完成"].includes(row?.group) ? row.group : "其他"),
      partial: rows.length > assignments.length };
  }
  if (id === CHARGER) {
    const availability = data.widgets?.availability || data;
    const rows = array(availability.items).slice(0, 100);
    const now = number(availability.now) ?? Math.floor(Date.now() / 1000);
    // A missing bucket stays blank, avoiding synthetic zero readings during outages.
    const hourly = rows.flatMap(row => {
      const bins = Array.from({ length: 24 }, () => []);
      for (const group of array(row.trend)) for (const [at, idle] of array(group)) {
        const i = 23 - Math.floor((now - at) / 3600);
        if (bins[i] && number(idle) != null) bins[i].push(idle);
      }
      return bins.map(bin => bin.length ? Math.round(bin.reduce((a,b) => a+b, 0) / bin.length * 10) / 10 : null);
    });
    return { armed: !!availability.armed, since: number(availability.since),
      revision: text(availability.revision, 64), selected: array(availability.selected).filter(Number.isInteger),
      names: rows.map((r,i) => text(r.label) || "关注站点 " + (i+1)), stationRefs: rows.map(stationRef), now, hourly,
      idle: rows.map(r => number(r.idle)), total: rows.map(r => number(r.total)),
      measured: rows.map(r => number(r.ts)),
      waitLow: rows.map(r => number(r.forecast?.low)), waitHigh: rows.map(r => number(r.forecast?.high)),
      confidence: rows.map(r => text(r.forecast?.confidence, 4)), days: rows.map(r => number(r.forecast?.days)),
      loginRequired: !!availability.loginRequired, stateUnavailable: !!availability.stateUnavailable,
      failed: !!availability.failed,
      sandbox: !!availability.sandbox };
  }
  if (id === "maa") {
    const running = data.current;
    const waiting = array(data.waiting);
    const history = array(data.history).slice(0, 60);
    const materials = array(data.materials).slice(0, 600);
    return { current: text(running?.title), progress: text(running?.step) || text(running?.status),
      started: number(running?.started), waitingCount: waiting.length,
      waiting: waiting.slice(0, 100).map(r => text(r?.title)),
      previous: history.map(r => text(r?.title)), results: history.map(r => text(r?.status, 30)),
      origins: history.map(r => text(r?.source, 20)), ended: history.map(r => number(r?.ended)),
      closed: history.map(r => typeof r?.closed === "boolean" ? r.closed : null),
      stages: array(data.stages).slice(0, 2000).map(stage => text(stage, 28)).filter(Boolean),
      materialIds: materials.map(m => text(m?.id, 48)), materials: materials.map(m => text(m?.name, 48)),
      sandbox: !!data.sandbox, closing: !!data.closing, draining: !!data.draining, opening: !!data.opening,
      storagePaused: !!data.storagePaused, saving: !!data.saving, blocked: !!data.problem || !!data.saving };
  }
  return data;
}

// An older homework provider returns only a desktop message when there is
// no snapshot. An explicit rows: [] is a successful, empty synchronization.
function missingSnapshot(id,data) {
  const board=id==="homework" && data?.widgets?.board;
  return !!board && !Object.hasOwn(board,"rows") &&
    (board.snapshotMissing===true || typeof board.message==="string");
}

function createBusiness({ root, inbox, sandbox = false, enabled, trusted, queue, changed, refresh, refreshWallet, wallet: walletSnapshot }) {
  const charger = createCharger({ root, inbox, sandbox, trusted, refresh });
  let selected;

  function quota(rows) {
    if (!Array.isArray(rows) || rows.length > 100) throw Error("额度来源无效");
    const now = Date.now();
    const lastManual = selected?.find(row => row.manual);
    selected = rows.map(row => {
      if (typeof row?.id !== "string" || !/^[a-z][a-z0-9_-]{0,47}$/.test(row.id))
        throw Error("额度来源无效");
      const manual = row.id === "deepseek" && row.manual === true;
      const unit = row.id === "deepseek" && !manual && ["¥","$"].includes(row.unit) ? row.unit : "%";
      if (unit !== "%") return {id:row.id, wallet:true, unit};
      const value = number(row.value);
      const at = manual && value != null ? (lastManual?.value === value ? lastManual.at : now) : null;
      return { id: row.id, manual, at, unit, value, failed: row.failed === true };
    });
    changed("ai-quota");
  }

  async function sample(plugin, fallback, signal) {
    if (plugin.id === CHARGER && trusted(CHARGER))
      return { widgets: { availability: await charger.snapshot() } };
    if (plugin.id === "maa" && sandbox) {
      return {
        maa: { active: !!queue()?.snapshot()?.current, checked: ["开始唤醒", "刷理智", "基建换班"],
          version: "模拟", profile: "开发沙盒" }, widgets: { open: { title: "MAA 模拟器" } },
      };
    }
    const data = normalizeSample(plugin.id,await fallback());
    if(data?.error)return data;
    if (plugin.id === "flclash" && trusted("flclash") && !sandbox && data?.widgets?.quota) {
      try {
        signal?.throwIfAborted();
        const script = path.resolve(__dirname, "../../packages/flclash/services/flclash.py");
        const result = await exec("python", ["-B", "-X", "utf8", script], {
          windowsHide: true, signal, timeout: 6000, maxBuffer: 4 * 1024 * 1024,
        });
        const { mode, count, up, down } = JSON.parse(result.stdout);
        Object.assign(data.widgets.quota, { mode, count, up, down });
      } catch { signal?.throwIfAborted(); /* Standalone subscription data remains usable. */ }
    }
    return data;
  }

  function read(id, sampleFor) {
    const source = sampleFor(id);
    if (!source?.digest) return source;
    if (id === "maa") {
      const q = enabled(id) && queue();
      if (!q) return { digest: source.digest, data: { error: true } };
      return { digest: source.digest, data: projection(id, q.snapshot()), time: Date.now() };
    }
    if (id === "ai-quota" && trusted(id)) {
      // Wait for the renderer to apply the user's source visibility preferences.
      if (!selected) return { digest: source.digest };
      const rows = selected.filter(row => row.manual || enabled(row.id)).map(row => {
        // Never trust a delayed renderer echo from an earlier authorization.
        if (!row.wallet) return row;
        const current = walletSnapshot?.();
        return { ...row, value:current?.value ?? null, at:current?.at, unit:current?.unit || row.unit, failed:!!current?.failed };
      });
      // Harness balance is sampled independently of the weekly DeepSeek provider.
      const samples = rows.map(row => row.manual || row.wallet ? null : sampleFor(row.id));
      const failed = rows.map((row,i) => row.failed || !!samples[i]?.refreshFailed || !!samples[i]?.data?.error);
      const times = rows.map((row,i) => {
        if (row.manual || row.wallet) return row.at;
        return failed[i] ? samples[i]?.lastSuccess?.time : samples[i]?.time;
      });
      return { digest: source.digest, time: Math.max(0, ...times.filter(Number.isFinite)) || null,
        refreshing: source.refreshing || samples.some(s => s?.refreshing),
        data: projection(id, { sources: rows.map(row => row.id), values: rows.map(row => row.value),
          units: rows.map(row => row.unit), failures: failed }) };
    }
    function project(entry) {
      if (!entry?.data) return entry;
      if(normalizeSample(id,entry.data)?.error)return {...entry,data:{error:true}};
      if(missingSnapshot(id,entry.data))return {...entry,data:null,missingSnapshot:true};
      try { return { ...entry, data: projection(id,entry.data) }; }
      catch { return { ...entry, data: { error:true } }; }
    }
    return { ...project(source), lastSuccess: project(source.lastSuccess) };
  }

  function handler(allowed, run) {
    const adapter = context => {
      if (!allowed()) throw Error("操作不可用");
      return run(context);
    };
    adapter.available = allowed;
    return adapter;
  }
  function maaAction(launch) {
    return handler(() => enabled("maa") && !!queue(), async ({ payload, deviceId, requestId }) => {
      // Keep application launch and task execution as independent grants.
      if (launch ? !["maa", "vm"].includes(payload?.launch) || Object.keys(payload).length !== 1
        : !Array.isArray(payload?.tasks) || Object.hasOwn(payload, "launch")) throw Error("操作参数无效");
      const result = await queue().submit(payload, { source: "手机", deviceId, requestId });
      changed("maa");
      return { ok: result?.ok === true, outcome: launch ? "launch" : "queued" };
    });
  }
  const handlers = new Map([
    ["maa:setStage", maaAction(false)], ["maa:launch", maaAction(true)],
    ["charger-monitor:reserve", handler(() => trusted(CHARGER), ({ payload }) => charger.reserve(payload))],
  ]);

  return {
    sandbox, handlers, read, sample, missingSnapshot, quota, sync: charger.sync, activateCharger: charger.activate, close: charger.pause,
    pause: async id => { if (id === CHARGER) await charger.pause(); },
    openCharger: charger.open, reserve: charger.reserve, power: charger.power,
    refreshSources(id) {
      if (id === "ai-quota" && trusted(id)) for (const row of selected || []) {
        if (row.manual || !enabled(row.id)) continue;
        if (row.wallet) refreshWallet?.();
        else refresh(row.id, true);
      }
    },
    preview(id, data) {
      if (id === CHARGER && !data?.widgets?.availability && !data?.items) data = demoStations();
      if (id === "maa" && !data?.stages) data = { sandbox: true, stages: ["1-7"], waiting: [],
        current: { title: "1-7 × 6", step: "作战 2 / 6" } };
      return data ? projection(id, data) : data;
    },
  };
}

module.exports = { createBusiness, projection };
