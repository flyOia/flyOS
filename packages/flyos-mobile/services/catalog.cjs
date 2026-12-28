const { readMobile, projectData } = require("./manifest.cjs");

// Only the host can register concrete, trusted business adapters. A manifest
// cannot turn a URL, a Python file or an Electron IPC method into an action.
function createCatalog(sampleFor, handlers, cover) {
  let entries = new Map();
  let issues = [];
  // Only in-flight requests need continuity across saves. Neither credentials
  // nor payloads are retained. Once interrupted, the old grant cannot revive.
  const inFlight = new Set();

  function watchAction(deviceId, id, action) {
    const entry = entries.get(id);
    const handler = handlers.get(id + ":" + action);
    const watch = {deviceId, entry, action, handler};
    inFlight.add(watch);
    return {
      valid: () => inFlight.has(watch) && entries.get(id) === entry &&
        handlers.get(id + ":" + action) === handler,
      release: () => inFlight.delete(watch),
    };
  }

  function reviewDevice(device) {
    for (const watch of inFlight) {
      if (watch.deviceId !== device.id) continue;
      const grant = device.grants.find(g => g.id === watch.entry.id);
      if (grant?.digest !== watch.entry.digest || !grant.actions.includes(watch.action))
        inFlight.delete(watch);
    }
  }

  function actionsFor({ id, mobile }) {
    return mobile.actions.filter(action => {
      const handler = handlers.get(id + ":" + action);
      return typeof handler === "function" && (!handler.available || handler.available());
    });
  }

  function sync(enabledPlugins) {
    const next = new Map();
    issues = [];
    for (const plugin of enabledPlugins) {
      const { id, name, digest } = plugin;
      if (!plugin.mobileHashes?.size) continue;
      if (entries.get(id)?.digest === digest) {
        next.set(id, entries.get(id));
        continue;
      }
      try {
        const mobile = readMobile(plugin);
        if (!mobile) continue;
        next.set(id, { id, name, digest, mobile });
      } catch (error) {
        issues.push(id + " · " + error.message);
      }
    }
    entries = next;
    for (const watch of inFlight) {
      const {entry, action, handler} = watch;
      if (entries.get(entry.id) !== entry || handlers.get(entry.id + ":" + action) !== handler ||
          !actionsFor(entry).includes(action)) inFlight.delete(watch);
    }
    for (const id of entries.keys()) update(id);
  }

  function authorize(grants) {
    if (!Array.isArray(grants) || !grants.length || grants.length > entries.size)
      throw Error("请至少选择一个已启用的移动插件");
    const ids = new Set();
    return grants.map(({ id, digest, actions }) => {
      const entry = entries.get(id);
      if (!entry || entry.digest !== digest || ids.has(id) || !Array.isArray(actions)
          || !actions.every(action => actionsFor(entry).includes(action)))
        throw Error("授权范围无效，请重新选择插件和操作");
      ids.add(id);
      return { id, digest: entry.digest, actions: [...new Set(actions)] };
    });
  }

  function access(device, id) {
    const entry = entries.get(id);
    const grant = device.grants.find(g => g.id === id);
    if (!entry || entry.digest !== grant?.digest) return null;
    return { ...entry, actions: actionsFor(entry).filter(a => grant.actions.includes(a)) };
  }

  function reading({ id, digest, mobile, reading: previous }) {
    const sample = sampleFor(id);
    if (!sample || sample.digest !== digest)
      return { data: null, updatedAt: null, status: "waiting" };
    const history = { data: previous?.data ?? null, updatedAt: previous?.updatedAt ?? null };
    // A desktop read can succeed without containing any usable mobile fields.
    const missing=sample.missingSnapshot===true;
    let failed = !!(missing || sample.refreshFailed || sample.data?.error);
    // The phone may have missed the latest desktop update. Only advance
    // history to a newer, valid projection from this authorization.
    const prior = sample.lastSuccess;
    const newer = Number.isFinite(prior?.time) && !prior.refreshFailed &&
      (!history.data || prior.time > history.updatedAt);
    const source = failed ? (newer ? prior : null) : sample;
    if (source?.digest === digest && source.data && !source.data.error) {
      const data = projectData(mobile.fields, source.data);
      if ((mobile.fields.length && !Object.keys(data).length) ||
          Buffer.byteLength(JSON.stringify(data)) > 262144) failed = true;
      else {
        history.data = data;
        history.updatedAt = source.time;
      }
    }
    if (sample.refreshing) return { ...history, status: "refreshing" };
    if (missing && !history.data && !sample.refreshFailed)
      return {data:null,updatedAt:null,status:"waiting",error:"等待电脑同步"};
    if (failed) return history.data
      ? { ...history, status: "stale", error: "刷新失败，当前为历史数据" }
      : { ...history, status: "error", error: "数据暂不可用" };
    return { ...history, status: history.data ? "ready" : "waiting" };
  }

  function update(id) {
    const entry = entries.get(id);
    if (!entry) return false;
    entry.reading = reading(entry);
    return true;
  }

  function snapshot(device) {
    const plugins = [];
    for (const grant of device.grants) {
      const entry = access(device, grant.id);
      if (!entry) continue;
      const { id, name, digest, mobile, actions } = entry;
      const url = file => file ? "/p/" + id + "/" + file : null;
      plugins.push({
        id, name, digest, actions, page: url(mobile.page), widget: url(mobile.widget),
        ...entry.reading,
      });
    }
    const art = cover?.();
    const unavailable = device.grants.length - plugins.length;
    return { device: { id: device.id, name: device.name, expiresAt:device.expiresAt, revision:device.revision || 0 }, plugins,
      ...(art ? { cover: art.url } : {}), ...(unavailable ? { unavailable } : {}) };
  }

  return {
    sync, update, access, snapshot, authorize, watchAction, reviewDevice,
    status: () => ({
      issues,
      plugins: Array.from(entries.values(), entry => ({
        id: entry.id, name: entry.name, digest: entry.digest, actions: actionsFor(entry),
      })),
    }),
  };
}

module.exports = { createCatalog };
