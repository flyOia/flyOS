const path = require("node:path");
const { read } = require("./plugins.cjs");

const id = "flyos-mobile";
const source = path.join(__dirname, "../../packages", id);

// The installed copy controls opt-in and consent. Load privileged code only
// from the trusted application tree, never from an imported plugin directory.
function mobileBridge({ home, sampleFor, resample, handlers }) {
  let service, issue, trustedDigest;

  function close() {
    service?.close();
    service = null;
  }

  function sync(registry, enabled) {
    issue = null;
    const installed = registry[id];
    if (!enabled(installed)) return close();
    try {
      if (!service) trustedDigest = read(source).digest;
      if (installed.digest !== trustedDigest)
        throw Error("请使用随当前宿主提供的 flyos-mobile 插件，重新安装后再启用");
      if (!service) {
        const { createMobile } = require("../../packages/flyos-mobile/services/server.cjs");
        service = createMobile({
          directory: path.join(home, id), sampleFor, refresh: resample, handlers,
        });
      }
      service.sync(Object.values(registry).filter(enabled));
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
      label: "已配对设备", value: status.devices.length, unit: "台",
      note: status.error || (status.running ? "手机看板运行中" : "在插件管理中配置手机配对"),
    };
  }

  return { sync, command, summary, close, changed: pluginId => service?.changed(pluginId) };
}

module.exports = { mobileBridge };
