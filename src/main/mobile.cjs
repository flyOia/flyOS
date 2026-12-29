const path = require("node:path");
const { read } = require("./plugins.cjs");

const id = "flyos-mobile";
const source = path.join(__dirname, "../../packages", id);

// The installed copy controls opt-in and consent. Load privileged code only
// from the trusted application tree, never from an imported plugin directory.
function mobileBridge({ home, sampleFor, resample, handlers, business }) {
  let service, issue, trustedDigest, art;

  // Only a user-shared, cropped WebP from the desktop renderer. Keep it in
  // memory and authorize every read separately, without publishing a file path.
  function cover(value) {
    if (value === null) art = null;
    else {
      const prefix = "data:image/webp;base64,";
      if (typeof value !== "string" || !value.startsWith(prefix) || value.length > 550000)
        throw Error("请使用 400 KiB 以内的 WebP 插画");
      const bytes = Buffer.from(value.slice(prefix.length), "base64");
      if (bytes.length > 409600 || bytes.toString("ascii", 0, 4) !== "RIFF" ||
          bytes.toString("ascii", 8, 12) !== "WEBP" || bytes.readUInt32LE(4) + 8 !== bytes.length)
        throw Error("插画格式无效");
      art = { bytes, url: "/api/cover/" + require("node:crypto").randomUUID() + ".webp" };
    }
    service?.publish();
  }

  function close() {
    service?.close();
    service = null;
  }

  function reload(expected) {
    if (!business?.sandbox) throw Error("仅开发沙盒允许重载手机服务");
    const digest = read(source).digest;
    if (expected && expected !== digest) throw Error("手机服务已变化，请重新复核");
    close();
    // Never resolve a module name supplied by a plugin or an IPC request.
    for (const file of ["services/server.cjs", "services/http.cjs", "services/catalog.cjs",
      "services/devices.cjs", "services/manifest.cjs", "schemas/mobile.schema.json"]) {
      delete require.cache[require.resolve(path.join(source, file))];
    }
    trustedDigest = digest;
  }

  function sync(registry, enabled, suspended) {
    issue = null;
    const installed = registry[id];
    if (!enabled(installed)) {
      art = null;
      return close();
    }
    try {
      if (!service) {
        const current = read(source).digest;
        trustedDigest ??= current;
        if (current !== trustedDigest) throw Error("宿主手机服务已更新，请复核并重启");
      }
      if (installed.digest !== trustedDigest)
        throw Error("请在「开发者中心 → flyOS Mobile → 版本管理」重新安装宿主附带版");
      if (!service) {
        const { createMobile } = require("../../packages/flyos-mobile/services/server.cjs");
        service = createMobile({
          directory: path.join(home, id), cover: () => art, sandbox: !!business?.sandbox,
          sampleFor: business ? key => business.read(key, sampleFor) : sampleFor,
          handlers: business?.handlers ?? handlers,
          refresh(key, digest) {
            resample(key, digest);
            business?.refreshSources(key);
          },
        });
      }
      service.sync(Object.values(registry).filter(enabled), suspended);
    } catch (e) {
      close();
      issue = "flyOS Mobile · " + e.message;
    }
    return issue;
  }

  function command(arg) {
    if (!service) throw Error(issue || "请先启用 flyOS Mobile");
    return service.command(arg);
  }

  function summary() {
    if (!service) return { error: issue || "手机看板未启用" };
    const status = command({ op: "status" });
    return {
      label: "已配对设备", value: status.devices.length, unit: "台", serviceFailed: !!status.error,
      note: status.error || (status.running ? "手机看板运行中" : "在插件管理中配置手机配对"),
    };
  }

  return { sync, command, summary, close, cover, reload, changed: pluginId => service?.changed(pluginId) };
}

module.exports = { mobileBridge };
