"use strict";

const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
const { createInterface } = require("node:readline");
const { randomUUID } = require("node:crypto");

const id = "charger-monitor";
const url = "http://127.0.0.1:8777/index.html";
const unavailable = () => Error("充电站服务未就绪，请检查配置、Python 和本机端口 8777");
const refused = () => Object.assign(Error("充电站监控未放行"), {code:"CHARGER_RELEASE_REFUSED"});
const uncertain = () => Object.assign(Error("无法确认充电站是否已放行，请重启宿主核对监控状态"),
  {code:"CHARGER_RELEASE_UNKNOWN"});

function validateReservation(value) {
  if (!value || typeof value.armed !== "boolean" || typeof value.revision !== "string" ||
      !/^[a-zA-Z0-9-]{12,64}$/.test(value.revision) ||
      Object.keys(value).some(k => !["armed", "stations", "revision"].includes(k)))
    throw Error("请刷新排队状态");
  const stations = value.stations;
  if (value.armed ? !Array.isArray(stations) || !stations.length || stations.length > 100 ||
      stations.some(i => !Number.isInteger(i) || i < 0 || i >= 100) ||
      new Set(stations).size !== stations.length : stations !== undefined)
    throw Error("请选择有效的关注站点");
}

function demoStations(state = {}) {
  const now = Math.floor(Date.now() / 1000);
  const items = ["北门车棚", "图书馆西", "运动场"].map((label, i) => {
    const idle = [0, 3, null][i], total = 10;
    const points = Array.from({ length: 145 }, (_, j) =>
      [now - (144 - j) * 600, j === 144 ? idle : Math.round(3 + 3 * Math.sin(j / 4 + i))]);
    return { label, idle, total, ts: idle == null ? null : now,
      detail: idle == null ? "等待采样" : idle + " / " + total + " 空闲",
      trend: idle == null ? [] : [points],
      forecast: i === 0 ? { low: 8, high: 18, confidence: "中", days: 9 } : null };
  });
  return { sandbox: true, items, now, armed: !!state.armed, since: state.since || null,
    selected: state.selected ?? [], revision: state.revision || "preview-only",
    label: state.armed ? "模拟排队中" : "模拟未排队", note: "沙盒仅模拟空位提醒" };
}

// A single trusted process owns both the desktop GUI and the monitor. Its stdin
// is a private command channel. Never send authenticated mobile requests to an
// arbitrary existing HTTP listener or execute an imported service module.
function createCharger({ root, inbox, sandbox, trusted, refresh }) {
  const data = path.resolve(root, "../data/plugins", id);
  const fixture = path.join(data, "sandbox-queue.json");
  const config = path.join(data, "config.json");
  let state, connection, stopping, probing = false, releaseUnknown = false;
  const active = () => trusted(id) && !stopping;

  function simulated() {
    if (!state) state = fs.existsSync(fixture) ? JSON.parse(fs.readFileSync(fixture, "utf8"))
      : { revision: randomUUID(), armed: false, selected: [] };
    return demoStations(state);
  }

  function start() {
    if (!active()) throw unavailable();
    if (connection) return connection;
    if (!fs.existsSync(config)) throw Error("请先配置充电站插件的 config.json");
    if (!inbox || !path.isAbsolute(inbox)) throw Error("充电站通知目录未配置");
    const script = path.resolve(__dirname, "../../packages/charger-monitor/app/host.py");
    const child = childProcess.spawn("python", ["-B", "-u", "-X", "utf8", script], {
      cwd: path.dirname(script), env: { ...process.env, FLYOS_ROOT: path.resolve(root, ".."),
        FLYOS_CHARGER_DATA: data, FLYOS_CHARGER_INBOX: inbox },
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    const pending = new Map();
    const client = { child, pending };
    connection = client;
    child.stdin.on("error", () => {});
    child.on("error", () => {});
    child.once("close", () => {
      if (connection === client) connection = undefined;
      for (const job of pending.values()) job.reject(unavailable());
      pending.clear();
    });
    createInterface({ input: child.stdout }).on("line", line => {
      if (connection !== client) return;
      let result;
      try { result = JSON.parse(line); } catch { return; }
      if (result.changed && active() && !probing) return refresh(id);
      const job = pending.get(result.id);
      if (!job) return;
      pending.delete(result.id);
      if (result.ok && active()) job.resolve(result.data);
      else if (result.ok === false && job.op === "release") job.reject(refused());
      else job.reject(Error("操作未确认，请刷新后重试"));
    });
    return client;
  }

  function request(client, op, payload) {
    if (sandbox || !active() || client !== connection ||
        (probing && !["ready", "activate", "release", "lifecycle"].includes(op))) throw unavailable();
    const { child, pending } = client;
    if (pending.size >= 8 || !child.stdin.writable) throw unavailable();
    const token = randomUUID();
    const timeout = setTimeout(() => {
      const job = pending.get(token);
      pending.delete(token);
      job?.reject(Object.assign(unavailable(), {code:"ETIMEDOUT"}));
    }, 14000);
    return new Promise((resolve, reject) => {
      pending.set(token, { resolve, reject, op });
      child.stdin.write(JSON.stringify({ id: token, op, payload }) + "\n");
    }).finally(() => clearTimeout(timeout));
  }

  async function pause() {
    if (stopping) return stopping;
    if (!connection) return;
    const { child } = connection;
    connection = undefined;
    stopping = new Promise(resolve => {
      const timer = setTimeout(() => child.kill(), 30000);
      child.once("close", () => { clearTimeout(timer); resolve(); });
      child.stdin.end();
    }).finally(() => { stopping = undefined; });
    return stopping;
  }

  // An explicit negative reply is final. A lost reply may mean the worker
  // already performed the transition, so query that same process once.
  async function transition(client, op) {
    try {
      const result = await request(client, op);
      if (op === "release" && result === false) throw refused();
      if (result !== true) throw unavailable();
    } catch (error) {
      if (error.code === "CHARGER_RELEASE_REFUSED") throw error;
      if (op !== "release" && error.code !== "ETIMEDOUT") throw error;
      // An error after dispatch does not by itself mean that polling never
      // began. Never replace the worker or repeat release to find out.
      let status;
      if (client === connection) {
        try { status = await request(client, "lifecycle"); } catch { /* no reliable receipt */ }
      }
      if (status?.running === true && status.released === (op === "release")) return;
      if (op !== "release") throw unavailable();
      if (status?.released === false) throw refused();
      releaseUnknown = true;
      throw uncertain();
    }
  }

  async function sync({ probe = false } = {}) {
    if (releaseUnknown) throw uncertain();
    // Start and verify both threads before the updater deletes its journal.
    // The worker cannot poll, notify or serve HTTP until the release command.
    if (probe) {
      probing = true;
      if (connection?.release) await pause();
    }
    if (!trusted(id)) return pause();
    if (stopping) await stopping;
    if (!sandbox && trusted(id) && fs.existsSync(config)) {
      const client = start();
      try {
        if (await (client.ready ??= request(client, "ready")) !== true) throw unavailable();
        await (client.activation ??= transition(client, "activate"));
        if (client !== connection) throw unavailable();
        if (!probing && !probe)
          await (client.release ??= transition(client, "release"));
      } catch (error) {
        if (connection === client) await pause();
        throw error;
      }
    }
  }

  async function activate() {
    if (!probing) return;
    if (releaseUnknown) throw uncertain();
    // Only release the process that passed the probe. Remain in probe mode
    // until its acknowledgement, including during concurrent registry scans.
    if (trusted(id) && !sandbox && fs.existsSync(config)) {
      const client = connection;
      if (!client?.activation || !active() || !client.child.stdin.writable) throw refused();
      try {
        await (client.release ??= transition(client, "release"));
      } catch (error) {
        await pause();
        throw error;
      }
    }
    probing = false;
  }

  async function command(op, payload) {
    if (probing || !active()) throw unavailable();
    await sync();
    if (probing || !connection?.release) throw unavailable();
    return request(connection, op, payload);
  }

  async function reserve(payload) {
    validateReservation(payload);
    if (!active() || probing) throw unavailable();
    if (sandbox) {
      const current = simulated();
      if (current.revision !== payload.revision || current.armed === payload.armed ||
          payload.stations?.some(i => !current.items[i])) throw Error("状态已变更，请刷新");
      const next = { ...state, revision: randomUUID(), armed: payload.armed,
        since: payload.armed ? current.now : null, selected: payload.stations || [] };
      fs.mkdirSync(data, { recursive: true });
      fs.writeFileSync(fixture + ".tmp", JSON.stringify(next));
      fs.renameSync(fixture + ".tmp", fixture);
      state = next;
    } else {
      const result = await command("reserve", payload);
      if (result?.armed !== payload.armed) throw unavailable();
    }
    refresh(id);
    return { ok: true, outcome: "applied" };
  }

  return {
    sync, pause, reserve, activate,
    snapshot() {
      if (!active()) throw unavailable();
      if (!sandbox && !fs.existsSync(config)) throw Error("请先配置充电站插件的 config.json");
      return sandbox ? simulated() : command("snapshot");
    },
    async open() {
      if (sandbox) throw Error("沙盒请在充电站卡片中模拟排队");
      await command("ready");
      return url;
    },
    power(device) {
      if (sandbox || typeof device !== "string" || !device || device.length > 128) throw unavailable();
      return command("power", device);
    },
  };
}

module.exports = { createCharger, demoStations, validateReservation };
