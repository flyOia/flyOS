"use strict";
const fs = require("node:fs");
const path = require("node:path");

// Codex's notify hook leaves an empty signal file. No transcript, endpoint,
// personal identifier or message content ever enters a flyOS notification.
module.exports = function codexNotice({ home, notify, sandbox }) {
  const prefs = path.join(home, "codex-notice.json");
  const directory = path.join(home, "codex-notices");
  const listening = path.join(directory, "listening");
  function read(file) {
    try { return JSON.parse(fs.readFileSync(file, "utf8")) || {}; }
    catch { return {}; }
  }
  const previous = read(path.join(home, "actions.json"));
  let enabled = [read(prefs).enabled, previous.pluginServices?.codex,
    previous.codexNotice, previous.codexNotify].find(v => typeof v === "boolean") ?? false;
  let active = false, timer, error = "";

  function scan(deliver) {
    try {
      for (const name of fs.readdirSync(directory)) {
        if (!/^[a-f0-9]{32}\.ready$/.test(name)) continue;
        const signal = path.join(directory, name);
        const s = fs.lstatSync(signal);
        if (!s.isFile() || s.size || s.nlink !== 1) continue;
        fs.unlinkSync(signal);
        if (deliver) notify("Codex 对话已完成", "打开电脑上的 Codex 查看这一轮回复。");
      }
      error = "";
    } catch { error = "无法读取本机通知目录，请检查写入权限。"; }
  }
  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = undefined;
    try { fs.unlinkSync(listening); } catch { /* Already closed. */ }
  }
  function sync(value) {
    active = !!value;
    if (!active || !enabled || sandbox) return stop();
    if (timer) return;
    try {
      fs.mkdirSync(directory, { recursive: true });
      scan(false);
      fs.writeFileSync(listening, "");
      timer = setInterval(() => scan(true), 1500);
      timer.unref();
    } catch { error = "无法开启本机通知，请检查写入权限。"; }
  }
  function command(arg) {
    if (arg?.op === "set") {
      if (!active || typeof arg.enabled !== "boolean") throw Error("Codex 插件未启用或通知设置无效");
      fs.writeFileSync(prefs + ".tmp", JSON.stringify({ enabled: arg.enabled }));
      fs.renameSync(prefs + ".tmp", prefs);
      enabled = arg.enabled;
      sync(active);
    } else if (arg?.op !== "status") throw Error("无效的通知操作");
    const script = path.join(__dirname, "codex-complete.py");
    const config = "notify = " + JSON.stringify([process.platform === "win32" ? "python" : "python3", "-I", "-B", script, directory]);
    return { enabled, listening: !!timer, sandbox, error, config: sandbox ? "" : config };
  }
  return { command, sync, close: stop };
};
