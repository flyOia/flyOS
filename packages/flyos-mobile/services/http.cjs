const fs = require("node:fs");
const path = require("node:path");
const { sessionCookie } = require("./devices.cjs");

const media = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
};
const shellPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; " +
  "frame-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const framePolicy = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' data:; " +
  "style-src 'unsafe-inline' data:; img-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";
const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);

function json(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "X-Flyos-Now": String(Date.now()) });
  res.end(JSON.stringify(data));
}

function fail(res, status, error) {
  json(res, status, { ok: false, error });
}

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > 12288) return null;
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (isObject(value)) return value;
  } catch {}
  return null;
}

function resource(res, file, bytes, policy) {
  res.writeHead(200, {
    "Content-Type": media[path.extname(file).toLowerCase()],
    "Content-Security-Policy": policy,
  });
  res.end(bytes);
}

function createRouter({ devices, catalog, refresh, handlers, events, revoke, active, cover }) {
  const shell = new Map(["index.html", "app.js", "style.css"].map(file => [
    file === "index.html" ? "/" : "/" + file,
    { file, bytes: fs.readFileSync(path.join(__dirname, "../ui", file)) },
  ]));
  const refreshed = new Map();

  async function handle(req, res) {
    const { headers, method, url } = req;
    const { origin } = devices.config;
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    // Only the local TLS proxy may reach this listener. It must preserve Host
    // and overwrite X-Forwarded-Proto. Never use forwarded values to build URLs.
    if (headers.host?.toLowerCase() !== new URL(origin).host || headers["x-forwarded-proto"] !== "https")
      return fail(res, 403, "请使用已配置的 HTTPS 地址");
    if (method === "GET" && shell.has(url)) {
      const { file, bytes } = shell.get(url);
      return resource(res, file, bytes, shellPolicy);
    }
    if (method !== "GET" && method !== "POST") return fail(res, 405, "请求方式无效");
    if ((method === "POST" || headers.origin) && headers.origin !== origin)
      return fail(res, 403, "请求来源无效");

    let arg;
    if (method === "POST") {
      if (!/^application\/json(?:\s*;|$)/i.test(headers["content-type"] || ""))
        return fail(res, 415, "需要 JSON");
      arg = await body(req);
      if (!arg) return fail(res, 400, "请求格式或大小无效");
      // Configuration, grants or the whole listener may change while a body arrives.
      if (!active() || req.destroyed && !req.complete || res.destroyed) return;
      if (url === "/api/pair") {
        const name = typeof arg.name === "string" ? arg.name.trim() : "";
        if (!name || name.length > 40 || /[\x00-\x1f\x7f]/.test(name)) return fail(res, 400, "设备名无效");
        const result = devices.pair(arg.token, name, headers.cookie);
        if (!result) return fail(res, 401, "配对码无效或已过期，请重新扫码");
        if (result.paused) return fail(res, 503, "电脑正在复核插件，请稍后用原二维码重新扫码");
        if (result.replacedId) events.disconnect(result.replacedId, "replaced");
        res.setHeader("Set-Cookie", sessionCookie(result.key));
        return json(res, 200, catalog.snapshot(result.device));
      }
    }
    const device = devices.authenticate(headers.cookie);
    if (!device) return fail(res, 401, "请在电脑端重新配对");

    if (method === "GET") {
      if (url === "/api/state") {
        const renewal = devices.renewal(headers.cookie);
        if (renewal) res.setHeader("Set-Cookie",renewal);
        return json(res, 200, catalog.snapshot(device));
      }
      if (url === "/api/events") return events.open(device, res);
      const art = cover?.();
      if (art && url === art.url)
        return resource(res, "cover.webp", art.bytes, "default-src 'none'; frame-ancestors 'none'");
      // Exact matches against a verified in-memory map only. No path from
      // the network is ever joined to the plugin directory.
      const parts = /^\/p\/([a-z][a-z0-9_-]{0,47})\/(.+)$/.exec(url);
      if (parts) {
        const entry = catalog.access(device, parts[1]);
        const bytes = entry?.mobile.files.get(parts[2]);
        if (bytes) return resource(res, parts[2], bytes, framePolicy);
      }
      return fail(res, 404, "未找到资源");
    }
    if (url === "/api/logout") {
      // A delayed logout response can arrive after another tab has paired.
      // Only pairing may write the browser's shared session cookie.
      revoke(device.id, "logout");
      return json(res, 200, { ok: true });
    }
    if (url !== "/api/refresh" && url !== "/api/action") return fail(res, 404, "请求无效");
    const { id, action, requestId, payload } = arg;
    const entry = catalog.access(device, id);
    if (!entry) return fail(res, 403, "无权访问该插件");
    if (url === "/api/refresh") {
      const now = Date.now();
      if (now - (refreshed.get(id) ?? 0) < 1500) return fail(res, 429, "请稍后刷新");
      refreshed.set(id, now);
      refresh(id, entry.digest);
      return json(res, 200, { ok: true });
    }
    if (!entry.actions.includes(action)) return fail(res, 403, "未授权此操作");
    if (typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{8,80}$/.test(requestId)
        || !isObject(payload) || Buffer.byteLength(JSON.stringify(payload)) > 8192)
      return fail(res, 400, "操作参数无效");
    if (!devices.reserve(device, requestId))
      return json(res, 409, { ok: false, requestId, error: "请求已接收，请核对当前状态" });

    const grant = catalog.watchAction(device.id, id, action);
    res.once("close",grant.release);
    let ok = false, outcome, continuous;
    try {
      const adapter = handlers.get(id + ":" + action);
      const result = await adapter({ payload, requestId, deviceId: device.id });
      ok = result?.ok === true;
      if (["queued", "applied", "launch"].includes(result?.outcome)) outcome = result.outcome;
    } catch {
      // No raw business responses, local paths or exception details leave the host.
    } finally {
      continuous = grant.valid();
      res.off("close",grant.release);
      grant.release();
    }
    if (!active() || res.destroyed) return;
    const current = devices.authenticate(headers.cookie);
    if (!current || current.id !== device.id) return fail(res, 401, "设备授权已失效");
    // A general edit revision can change for unrelated grants or expiry alone.
    // Bind the reply to this device, this version and its uninterrupted action.
    const access = catalog.access(current,id);
    if (!continuous || access?.digest !== entry.digest || !access.actions.includes(action))
      return fail(res, 403, "操作授权已变化，请在电脑核对原操作结果，不要重复提交");
    return json(res, 200, ok ? { ok, requestId, outcome } : { ok, requestId, error: "未确认成功，请核对当前状态" });
  }

  return (req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) fail(res, 500, "服务暂不可用");
      else res.destroy();
    });
  };
}

module.exports = { createRouter };
