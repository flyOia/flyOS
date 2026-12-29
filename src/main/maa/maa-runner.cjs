"use strict";

const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");
const { names } = require("./maa-plan.cjs");
const vm = require("./maa-remote.cjs");

const stages = Object.freeze({
  workspace:"准备执行环境", config:"读取任务配置", claim:"启动前复核", emulator:"等待 MuMu 12 和 ADB",
  adbReady:"ADB 就绪后复核", online:"连接 MAA", heartbeat:"等待远程心跳",
  beforeStart:"下发前复核", custom:"执行自选任务", register:"登记 LinkStart",
  waiting:"等待领取", execution:"核对执行回执",
});
const failures = {
  auth: "MAA 授权已变化或校验未通过，请在插件管理中复核",
  target: "关卡、版本或任务参数已变化，请重新选择",
  vm: "MuMu 或 ADB 未就绪，未下发",
  remote: "MAA 远程连接不可用，请检查远程服务和连接状态",
  heartbeat: "MAA 远程队列忙或心跳未确认，未下发",
  reviewTimeout: "领取前复核超时，未下发",
};
// MuMu and ADB inherit their caller's working directory. Relative scratch
// files must not be created inside the plugin covered by authorization.
function roundDirectory(plugins) {
  const parent = fs.realpathSync(os.tmpdir());
  const rel = path.relative(fs.realpathSync(plugins), parent);
  if (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep))
    throw Error("临时目录与插件目录重叠");
  return fs.mkdtempSync(path.join(parent, "flyos-maa-"));
}

function windows({ layout, remote, reports }) {
  const plugin = path.join(layout.plugins, "maa");
  function options() {
    if (process.platform !== "win32") throw Error("MAA 实机运行需要 Windows");
    return {
      windowsHide: true,
      env: { ...process.env, FLYOS_ROOT: layout.base, FLYOS_MAA_PLUGIN: plugin,
        FLYOS_MAA_DATA: layout.data("maa"), FLYOS_MAA_LOGS: layout.logs },
    };
  }

  async function launch(target) {
    if (target === "vm") return vm.launch();
    if (target !== "maa") throw Error("未知启动目标");
    await promisify(execFile)("python", ["-B", "-X", "utf8", path.join(plugin, "open.py")],
      { ...options(), cwd:plugin, timeout: 45000 });
  }
  async function run(round, { progress, claim, confirm, signal, onStartRegistered }) {
    if (!remote) return {state:"failed", reason:"remote"};
    let lease, work;
    try { lease = remote.reserve(); }
    catch (error) { return {state:"failed", reason:error?.reason === "auth" ? "auth" : "remote"}; }
    try {
      const opts = options();
      try { work = roundDirectory(layout.plugins); }
      catch { return {state:"failed", reason:"workspace", stage:"workspace"}; }
      const proc = spawn("python", ["-B", "-X", "utf8", path.join(__dirname, "maa-daily.py")],
        { ...opts, cwd:work, stdio: ["pipe", "pipe", "ignore"] });
      const exit = new Promise(resolve => {
        proc.on("error", () => resolve(null));
        proc.on("close", resolve);
      });
      proc.stdin.on("error", () => {});
      let timer, result, cancelledAtCheck = false, stage = "config", receivedStep = false, invalid = false;
      // Give the worker time to call AsstStop / request StopTask. A killed
      // worker without an explicit receipt is always recorded as unconfirmed.
      const abort = () => { timer = setTimeout(() => proc.kill(), 35000); };
      // Running workers poll for cancellation, even during long fights.
      // A stalled native call must not leave the FIFO occupied forever.
      const watchdog = setTimeout(() => proc.kill(), 600000);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      async function verified() {
        try {
          if (!signal.aborted && await confirm() && !signal.aborted) return true;
        } catch (error) {
          if (error?.reason === "target") throw error;
          throw Object.assign(Error(), {reason:"auth"});
        }
        if (signal.aborted) cancelledAtCheck = true;
        return false;
      }
      async function request(op) {
        if (op === "cancel") return signal.aborted;
        if (op === "custom") return round.daily ? null : round;
        if (op === "recruitScan")
          return !!(round.daily && reports?.canScanRecruitment?.() && await verified() && reports.canScanRecruitment());
        if (op === "claim") {
          if (!await verified()) throw Object.assign(Error(), {reason:"auth"});
          claim();
          return true;
        }
        if (op === "confirm" || op === "start" || op === "heartbeat") {
          if (!await verified()) throw Object.assign(Error(), {reason:"auth"});
          if (op === "confirm") return true;
        }
        if (round.daily && op === "start") {
          const id = await lease.request(op, verified);
          // Registration is the boundary for preflight diagnostics. Only
          // getTask and the eventual receipt can confirm delivery and result.
          onStartRegistered?.();
          return id;
        }
        if (["online", "heartbeat"].includes(op) || (round.daily && ["status", "stop"].includes(op)))
          return lease.request(op);
        throw Error("未知操作");
      }
      try {
        for await (const line of createInterface({ input: proc.stdout })) {
          // DLL diagnostics must not add an unsolicited reply to stdin.
          if (!line.startsWith("fly:")) continue;
          watchdog.refresh();
          const op = line.slice(4);
          if (op === "locked") continue;
          if (op === "busy") return { state: "failed", detail: "另一份 MAA 正在运行" };
          if (op.startsWith("result:")) {
            if (result) invalid = true;
            try { result = JSON.parse(op.slice(7)); }
            catch { invalid = true; }
            continue;
          }
          if (op.startsWith("stage:")) {
            const next = op.slice(6);
            if (Object.hasOwn(stages,next)) {
              stage = next;
              if (!receivedStep) progress(stages[next]);
            }
            continue;
          }
          if (op.startsWith("step:")) {
            const task = op.slice(5);
            const i = round.steps?.findIndex(s => s.type === task);
            if (Object.hasOwn(names, task)) {
              receivedStep = true;
              if (round.daily) stage = "execution";
              progress(names[task] + (i >= 0 ? " · " + (i + 1) + " / " + round.steps.length : ""));
            }
            continue;
          }
          let reply;
          try { reply = { result: await request(op) }; }
          catch (error) {
            const reason = Object.hasOwn(failures,error?.reason) ? error.reason :
              op === "heartbeat" ? "heartbeat" : "remote";
            reply = { reason, error: failures[reason] };
          }
          if (proc.stdin.writable) proc.stdin.write(JSON.stringify(reply) + "\n");
        }
        if ((await exit) !== 0 || invalid || !result) return { state: "unknown", stage };
        if (cancelledAtCheck && result.reason === "auth") return { state: "stopped" };
        return { ...result, stage };
      } finally {
        clearTimeout(watchdog);
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        proc.stdin.end();
        if (proc.exitCode === null && !proc.signalCode) proc.kill();
        await exit;
      }
    } finally {
      // Never remove tool-owned files, reuse a previous directory or alter a receipt on cleanup failure.
      if (work) try { fs.rmdirSync(work); } catch { /* Non-empty or still held by a child. */ }
      lease.release();
    }
  }
  return { run, launch, shutdown: vm.shutdown };
}

// This adapter owns no real handles or credentials. Both preview surfaces
// exercise the same validation, FIFO, closure and receipt paths.
function simulated() {
  let running = false;
  return {
    async launch(target) { if (target === "vm") running = true; },
    async shutdown() { running = false; return true; },
    async run(round, { progress, claim, signal, confirm }) {
      claim();
      progress(running ? "复用模拟器" : "启动模拟器");
      running = true;
      const steps = round.steps || [{ type: "StartUp" }, { type: "Fight" }, { type: "Infrast" }];
      let stats;
      for (const [i,step] of steps.entries()) {
        if (signal.aborted) return { state: "stopped" };
        if (!await confirm() || signal.aborted) return { state: signal.aborted ? "stopped" : "failed" };
        progress(names[step.type] + " · " + (i + 1) + " / " + steps.length);
        try { await delay(1300, undefined, { signal }); }
        catch { return { state: "stopped" }; }
        if (step.type === "Fight") {
          const count = step.params?.times || 1;
          stats = { stage: step.params?.stage || "1-7", count, drops: { "30012": count }, medicine: 0, stones: 0, sanity: 6 * count };
        }
      }
      return { state: "success", stats };
    },
  };
}

module.exports = { windows, simulated, stages };
