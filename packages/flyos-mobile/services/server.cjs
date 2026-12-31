const http = require("node:http");
const { createDevices } = require("./devices.cjs");
const { createCatalog } = require("./catalog.cjs");
const { createRouter } = require("./http.cjs");

function createEvents(catalog) {
  const clients = new Map();
  const frame = (type, data) => "event: " + type + "\ndata: " + JSON.stringify(data) + "\n\n";

  function forget(res) {
    const client = clients.get(res);
    if (client?.drain) res.off("drain", client.drain);
    clients.delete(res);
  }

  function send(res, type) {
    const client = clients.get(res);
    if (!client) return;
    if (res.destroyed || res.writableEnded) return forget(res);
    const { device } = client;
    if (device.expiresAt !== null && device.expiresAt <= Date.now()) return disconnect(device.id, "expired");
    if (client.drain) return;
    if (res.writableNeedDrain) {
      // One callback per slow connection, no queued snapshots. Re-read the
      // latest state and grants when writable. Heartbeats need no backlog.
      if (type === "ping") return;
      client.drain = () => {
        client.drain = null;
        send(res, "state");
      };
      res.once("drain", client.drain);
      return;
    }
    res.write(frame(type, type === "state" ? catalog.snapshot(device) : { now: Date.now() }));
  }

  function disconnect(id, reason) {
    for (const [res, { device }] of clients) {
      if (id && device.id !== id) continue;
      forget(res);
      if (!res.destroyed && !res.writableEnded)
        res.end(reason ? frame("revoked", { reason }) : undefined);
    }
  }

  function publish(id, ping = false) {
    for (const [res, { device }] of clients) {
      if (!id || catalog.access(device, id)) send(res, ping ? "ping" : "state");
    }
  }

  function open(device, res) {
    if (clients.size >= 48) {
      res.writeHead(503);
      return res.end();
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no",
    });
    clients.set(res, { device, drain: null });
    res.once("close", () => forget(res));
    send(res, "state");
  }

  function update(device) {
    for (const [res, client] of clients) {
      if (client.device.id !== device.id) continue;
      client.device = device;
      send(res,"state");
    }
  }
  return { open, publish, disconnect, update };
}

function createMobile({ directory, sampleFor, refresh, handlers = new Map(), cover, sandbox = false }) {
  const catalog = createCatalog(sampleFor, handlers, cover);
  let suspended = new Map();
  const devices = createDevices(directory, sandbox, grants => {
    // Only an existing grant for the exact approved version may wait. Recheck
    // every other grant now, and the entire set again before issuing a cookie.
    const available = grants.filter(({ id, digest }) => !suspended.has(id) || suspended.get(id) !== digest);
    if (available.length) catalog.authorize(available);
    return available.length === grants.length;
  });
  const events = createEvents(catalog);
  let server, heartbeat, error;

  function revoke(id, reason = "revoked") {
    if (!id || typeof id !== "string") throw Error("请选择要撤销的设备");
    devices.revoke(id);
    events.disconnect(id, reason);
  }

  function close() {
    devices.cancel();
    events.disconnect();
    clearInterval(heartbeat);
    const old = server;
    server = null;
    old?.close();
    old?.closeAllConnections();
  }

  function start() {
    if (!devices.config.origin) return;
    error = undefined;
    const listener = http.createServer({
      headersTimeout: 10_000, requestTimeout: 15_000, maxHeaderSize: 16384,
    }, createRouter({
      devices, catalog, refresh, handlers, events, revoke, cover,
      active: () => server === listener,
    }));
    server = listener;
    listener.maxConnections = 96;
    listener.on("error", e => {
      if (server !== listener) return;
      error = e.code === "EADDRINUSE" ? "本机端口已被占用，请更换端口" : "无法启动手机看板，请检查配置";
      close();
    });
    listener.listen(devices.config.port, "127.0.0.1", () => {
      if (server !== listener) return listener.close();
      heartbeat = setInterval(() => events.publish(null, true), 10_000);
    });
  }

  function status() {
    return {
      ...devices.config, running: !!server?.listening, error, ...catalog.status(),
      devices: devices.list(), pairing: devices.pairing(),
    };
  }

  function command(arg) {
    switch (arg.op) {
      case "status": break;
      case "configure": {
        const previous = devices.config;
        devices.configure(arg.origin, arg.port);
        if (previous.origin !== devices.config.origin) events.disconnect(null, "revoked");
        if (previous.port !== arg.port || !server || previous.origin !== devices.config.origin) {
          close();
          start();
        }
        break;
      }
      case "pair":
        if (!server?.listening) throw Error("请先启动手机看板服务");
        devices.issue(catalog.authorize(arg.grants));
        break;
      case "updateDevice": {
        const grants = Array.isArray(arg.grants) && !arg.grants.length ? [] : catalog.authorize(arg.grants);
        const updated = devices.update(arg.id, grants, arg.expiresAt, arg.revision);
        catalog.reviewDevice(updated);
        events.update(updated);
        break;
      }
      case "cancel": devices.cancel(); break;
      case "revoke": revoke(arg.id); break;
      default: throw Error("未知的手机看板操作");
    }
    return status();
  }

  function sync(plugins, pendingChecks) {
    suspended = new Map(pendingChecks);
    // A suspended plugin has no readable resources, action grants or samples.
    catalog.sync(plugins.filter(({id,digest}) => {
      if (!suspended.has(id)) return true;
      // A conflicting live version also disqualifies the old code from waiting.
      if (digest && digest !== suspended.get(id)) suspended.delete(id);
      return false;
    }));
    devices.reviewPairing();
    events.publish();
  }

  function changed(id) {
    // Cache successful projections even when no phone is listening.
    if (catalog.update(id)) events.publish(id);
  }

  start();
  return { command, sync, changed, close, publish: () => events.publish() };
}

module.exports = { createMobile, createEvents };
