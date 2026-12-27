const fs = require("node:fs");
const path = require("node:path");
const { randomBytes, randomUUID, createHash } = require("node:crypto");

const PAIR_MS = 2 * 60_000;
const SESSION_SECONDS = 30 * 86400;
const valid = d => (d.expiresAt === null && d.permanent === true) ||
  (Number.isSafeInteger(d.expiresAt) && d.expiresAt > Date.now());
const COOKIE = "__Host-flyos-mobile";
const secret = () => randomBytes(32).toString("base64url");
const hash = value => createHash("sha256").update(value).digest("hex");

function configuration(origin, port, sandbox) {
  let url;
  try {
    url = new URL(origin);
  } catch {}
  if (typeof origin !== "string" || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(origin)
      || !url || url.origin.length > 256 || url.origin === "null" || url.port === "0")
    throw Error("请填写不含路径的 HTTPS 根地址");
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw Error("本地端口应为 1024 到 65535 的整数");
  if (sandbox && (port < 27880 || port > 27979))
    throw Error("沙盒端口应为 27880 到 27979 的整数");
  return { origin: url.origin, port };
}

function createDevices(directory, sandbox = false, canRedeem = () => true) {
  const file = path.join(directory, "devices.json");
  let config = { origin: "", port: sandbox ? 27880 : 17880 };
  let devices = [];
  let pending = null;

  if (fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    config = configuration(saved.origin, saved.port, sandbox);
    devices = saved.devices.filter(valid);
  }

  // Commit the next device list atomically before accepting a new cookie.
  function save(next, settings = config) {
    next = next.filter(valid);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ ...settings, devices: next }), { mode: 0o600 });
    fs.renameSync(tmp, file);
    config = settings;
    devices = next;
  }

  function configure(origin, port) {
    const next = configuration(origin, port, sandbox);
    save(next.origin === config.origin ? devices : [], next);
    pending = null;
  }

  function issue(grants) {
    pending = { token: secret(), expiresAt: Date.now() + PAIR_MS, grants };
  }

  function reviewPairing() {
    if (!pending || pending.expiresAt <= Date.now()) {
      pending = null;
      return null;
    }
    try {
      // A temporary suspension retains the original token and deadline.
      return canRedeem(pending.grants) ? "ready" : "paused";
    } catch {
      pending = null;
      return null;
    }
  }

  function pairing() {
    if (!reviewPairing()) return null;
    const { token, expiresAt, grants } = pending;
    return { url: config.origin + "/#pair=" + token, expiresAt, grants };
  }

  function pair(token, name, cookie) {
    const state = reviewPairing();
    if (!state || token !== pending.token) return null;
    if (state === "paused") return { paused: true };
    const { grants } = pending;
    // Identify the browser by its authenticated cookie, never by the editable
    // device name. Persist replacement and removal together before closing tabs.
    const previous = authenticate(cookie);
    const key = secret();
    const createdAt = Date.now();
    const device = {
      id: randomUUID(), name, createdAt, expiresAt: createdAt + SESSION_SECONDS * 1000,
      grants, hash: hash(key), recent: previous?.recent ?? [],
    };
    save([...devices.filter(d => d !== previous), device]);
    pending = null;
    return { device, key, replacedId: previous?.id };
  }

  function credential(cookie = "") {
    for (const item of cookie.split(/;\s*/)) {
      const split = item.indexOf("=");
      const name = item.slice(0,split), key = item.slice(split+1);
      if (!(name === COOKIE || name.startsWith(COOKIE+"-")) || !/^[A-Za-z0-9_-]{43}$/.test(key || "")) continue;
      const digest = hash(key);
      const device = devices.find(d => d.hash === digest && valid(d));
      if (device && (name === COOKIE || name === COOKIE+"-"+device.id)) return {device,key};
    }
  }

  const authenticate = cookie => credential(cookie)?.device || null;

  // The original cookie may expire in 30 days. Never let a late renewal
  // overwrite the shared cookie of a later pairing in another tab.
  function renewal(cookie) {
    const current = credential(cookie);
    if (!current) return;
    const {device,key} = current;
    if (device.expiresAt !== null && device.expiresAt <= device.createdAt + SESSION_SECONDS * 1000) return;
    const ttl = device.expiresAt === null ? 365*86400 :
      Math.min(365*86400, Math.ceil((device.expiresAt-Date.now())/1000));
    return sessionCookie(key, COOKIE+"-"+device.id, ttl);
  }

  function update(id, grants, expiresAt, revision) {
    const current = devices.find(d => d.id === id && valid(d));
    if (!current) throw Error("该设备已失效，请重新配对");
    if (revision !== undefined && revision !== (current.revision || 0))
      throw Error("设备权限已有变化，请重新编辑");
    if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
        !Number.isFinite(new Date(expiresAt).getTime()))) throw Error("请选择将来的到期时间");
    const updated = {...current, grants, expiresAt, permanent: expiresAt === null,
      revision:(current.revision || 0) + 1};
    save(devices.map(d => d === current ? updated : d));
    return updated;
  }

  // Reserve before dispatch. Keep IDs for the life of the authorization so a
  // later request cannot evict a still-replayable ID. Never store payloads.
  function reserve(device, requestId) {
    if (!devices.includes(device) || !valid(device) || device.recent.includes(requestId)) return false;
    const updated = { ...device, recent: [...device.recent, requestId] };
    save(devices.map(d => d.id === updated.id ? updated : d));
    return true;
  }

  return {
    get config() { return config; },
    list: () => devices.filter(valid).map(({ id, name, createdAt, expiresAt, grants, revision=0 }) =>
      ({ id, name, createdAt, expiresAt, grants, revision })),
    configure, issue, pairing, reviewPairing, pair, authenticate, reserve, update, renewal,
    cancel() { pending = null; },
    revoke(id) { save(devices.filter(d => d.id !== id)); },
  };
}

function sessionCookie(key, name=COOKIE, ttl=SESSION_SECONDS) {
  return name + "=" + key + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" + ttl;
}

module.exports = { createDevices, sessionCookie };
