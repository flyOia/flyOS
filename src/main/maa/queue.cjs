"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { catalog, sandboxCatalog, plan } = require("./maa-plan.cjs");
const { windows, simulated, stages: runnerStages } = require("./maa-runner.cjs");
const { normalizeRecruitment } = require("./maa-recruit.cjs");
const { statistics, validCombatStats } = require("./maa-records.cjs");
const storage = require("./queue-state.cjs");
const { waitLimit } = require("./maa-auth.cjs");
const {unknown,unregistered,staged,registered,reportStatus} = require("./maa-report-store.cjs");

const transientIO = new Set(["EBUSY", "EACCES", "EPERM", "EAGAIN", "EINTR", "EMFILE", "ENFILE", "ETXTBSY"]);
const retryDelays = [80, 240, 600, 1200];
const saveFailed = "MAA 队列状态写入失败，已暂停。请解除文件占用或检查磁盘后重试保存。";
const conflict = "MAA 队列文件已变化，已暂停。请备份外部改动，核对并恢复原队列文件后重试保存。";
const queueLimit = 50;
function missedSchedule(reason) {
  return Object.assign(Error("MAA 定时轮未下发 · " + reason), { code: "MAA_SCHEDULE_NOT_SENT" });
}

const states = { success: "成功", failed: "失败", unknown: "未确认", stopped: "已停止" };
const reasons = {
  workspace: "无法创建独立临时目录，请检查系统临时目录的位置和写入权限，本轮未下发",
  config: "请检查 MAA 配置与已勾选任务",
  vm: "MuMu 或 ADB 未就绪",
  remote: "MAA 远程连接未就绪",
  custom: "自选任务缺少完整回执，请检查电脑端日志",
  daily: "日常任务缺少完整回执，请检查电脑端日志",
  target: "版本、关卡或任务未通过 MaaCore 检查，已中止",
  auth: "MAA 授权已变化或校验未通过，请在插件管理中复核",
  heartbeat: "MAA 远程队列忙或心跳未确认，未下发",
  grantLost: "领取前授权已变化，未下发，请在插件管理中复核",
  reviewTimeout: "领取前复核超时，未下发",
  unclaimed: "MAA 领取超时，未下发，请检查远程连接",
  remoteFailed: "MAA 远程执行失败，请检查电脑端日志",
  noReceipt: "未收到执行回执，结果未确认，请核对原轮次",
};
function summary({ id, title, source, status, step, started, submitted, ended, detail, closed, cleanup, report }) {
  return { id, title, source, status, step, started, submitted, ended, detail, closed, cleanup, report };
}

// Requests never carry paths, shell commands, credentials or arbitrary
// MaaCore options. Daily, mobile and manual rounds all enter this FIFO.
function createQueue({ layout, remote, reports, initialState, sandbox = false, allowed, recheck = allowed, digest = () => null,
  itemReview = () => require("./maa-items.cjs").verify.pending?.(),
  runtimePending = () => false, runtimeTimedOut = () => false,
  pendingApproval = () => null, generation = () => 0,
  isCurrent = () => true, reportsRestored = () => {}, changed = () => {},
  runner = sandbox ? simulated() : windows({ layout, remote, reports }) }) {
  const dir = path.join(layout.plugins, "maa", "app");
  const home = layout.data("maa");
  const file = path.join(home, "maa-queue.json");
  let index, cached = 0, work, current, controller, closing = false, draining = false;
  let opening = false, claimed = false, problem = "", finishing;
  const waiting = [], schedules = [];
  let writeFault = "", saving = false, lastSaved, admitting, settling = false;
  const busy = () => !!(current || waiting.length || schedules.length || closing || opening || saving || admitting);
  // A failed checkpoint can leave a result to save even with no FIFO tail.
  // Automatic backoff still counts as active work until it settles.
  const writePaused = () => !!writeFault && !saving;

  let history = [], requests = new Map(), checkedFile, constructed = false;
  let dailyReceipts = new Map();
  const registering = new Map();
  function dailyReceipt(key) {
    const receipt = dailyReceipts.get(key);
    return receipt && {ok:true, id:receipt.id, source:receipt.source, at:receipt.at, existing:true};
  }
  function initialize(stored) {
    problem = "";
    lastSaved = JSON.stringify(stored);
    if (stored) {
      history = stored.history;
      requests = new Map(stored.requests);
      dailyReceipts = new Map(stored.dailyReceipts);
      let repaired = false;
      if (initialState === undefined) {
        for (const row of history) {
          reports?.restoreReceipt?.(row.id, row.report);
          // The worker finished. Never repeat a shutdown against an instance
          // that may now belong to the user or to another process.
          if (row.cleanup === "pending") {
            row.cleanup = "unknown";
            row.detail = [row.detail, "模拟器关闭结果未确认"].filter(Boolean).join(" · ");
            repaired = true;
          }
          const receipt = reportFor(row);
          if (receipt !== row.report) {
            row.report = receipt;
            delete row.reportTicket;
            repaired = true;
          }
          if (needsRegistration(row))
            reports?.restore?.({...summary(row),daily:row.daily,stats:row.stats},row.reportTicket);
        }
      }
      // Restart cannot prove what the prior process actually dispatched.
      // Mark interrupted jobs, and never reissue them silently.
      for (const row of stored.pending)
        record({ ...summary(row), ended: Date.now(), step: undefined, status: "未确认", detail: "上次退出时队列中断，未自动重发" });
      if (repaired || stored.pending.length) return checkpoint();
    }
  }
  // A replacement queue starts from the exact state verified by the update
  // transaction. It must not reconcile or persist an independent second read.
  try {
    const retry = initialize(initialState === undefined ? storage.readState(file) : structuredClone(initialState));
    if (retry) void retry.then(notify);
  } catch (error) {
    problem = storage.problem;
    if (transientIO.has(error.code)) void retryRead(error);
  }
  constructed = true;
  async function retryRead(error) {
    saving = true;
    notify();
    try {
      for (const ms of [0, ...retryDelays]) {
        if (error && !transientIO.has(error.code)) break;
        if (ms) await delay(ms);
        if (constructed && !isCurrent()) return false;
        try {
          const stored = storage.readState(file);
          // After a failed read, disappearance cannot mean a fresh install.
          if (!stored) break;
          const retry = initialize(stored);
          return retry ? await retry : !writeFault;
        } catch (next) { error = next; }
      }
      return false;
    } finally {
      saving = false;
      settleSchedules();
      notify();
      // The initial scan covers synchronous reads. Late recovery needs
      // its own handoff, including when the user explicitly retried.
      if (constructed && initialState === undefined && !problem && !writeFault && isCurrent() &&
          reports?.restore && history.some(needsRegistration))
        reportsRestored();
    }
  }
  function matchesStorage(state) {
    if (!state) return !history.length && !requests.size && !dailyReceipts.size;
    return state.pending.length === 0 &&
      JSON.stringify(state.history) === JSON.stringify(history) &&
      JSON.stringify(state.requests) === JSON.stringify([...requests]) &&
      JSON.stringify(state.dailyReceipts || []) === JSON.stringify([...dailyReceipts]);
  }
  function storageProblem(baseline) {
    if (problem || writeFault || busy()) return problem || writeFault;
    // During updates compare the exact, freshly parsed backup baseline. Do not
    // rely on cached timestamps or take a second, potentially different read.
    if (baseline !== undefined) return matchesStorage(baseline) ? "" : storage.problem;
    try {
      const st = fs.lstatSync(file, {bigint:true,throwIfNoEntry:false});
      const stamp = st ? [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].join("/") : "";
      if (stamp !== checkedFile) {
        if (!matchesStorage(storage.readState(file))) return storage.problem;
        checkedFile = stamp;
      }
      return "";
    } catch { return storage.problem; }
  }
  function checkDestination(bytes) {
    // Compare with the last committed snapshot, even when an active row has
    // made progress in memory. Every writer must observe this same barrier.
    let disk;
    try { disk = storage.comparable(file,lastSaved,bytes); }
    catch (error) {
      if (transientIO.has(error.code)) throw Object.assign(error, { queueRead: true });
      // A missing or malformed history cannot authorize a replacement.
    }
    if (disk === bytes) return true;
    if (disk === lastSaved) return false;
    writeFault = conflict;
    throw Error(conflict);
  }
  function persist(nextRequests = requests, nextJob = null, starting = null, receipts = dailyReceipts) {
    if (problem) throw Error(problem);
    const pending = waiting.map(({ row }) => summary(row));
    if (starting && pending[0]?.id === starting.id) pending[0] = summary(starting);
    if (current && current.ended === undefined) pending.unshift(summary(current));
    if (nextJob) pending.push(summary(nextJob.row));
    const temp = file + ".tmp";
    const bytes = JSON.stringify({ history, pending, requests: [...nextRequests],
      dailyReceipts: receipts.size ? [...receipts] : undefined });
    storage.validateCandidate(bytes,!!nextJob || nextRequests!==requests);
    // Admission uses the same uncached check as recovery. Preserve the IO
    // error code so a scheduled round can wait without writing or launching.
    if (checkDestination(bytes)) {
      lastSaved = bytes;
      checkedFile = undefined;
      return;
    }
    fs.writeFileSync(temp, bytes, {mode:0o600,flush:true});
    try {
      // Check again after staging so edits during the write are not lost.
      if (checkDestination(bytes)) fs.unlinkSync(temp);
      else fs.renameSync(temp, file);
    } catch (error) {
      // Only remove a temporary file that we successfully wrote ourselves.
      try { fs.unlinkSync(temp); } catch { /* Preserve the original error. */ }
      throw error;
    }
    lastSaved = bytes;
    checkedFile = undefined;
  }
  function notify() {
    try { changed(); } catch { /* A closed window must not interrupt a round. */ }
  }
  // Post-admission checkpoints retry only the write, never the executor.
  function checkpoint(starting = null, { confirmed = false } = {}) {
    // A restored file alone is not consent to continue. Keep the settled
    // result in memory until the user has reconciled the conflicting copy.
    if (writeFault === conflict && !confirmed) return Promise.resolve(false);
    try {
      persist(requests, null, starting);
      writeFault = "";
      return null;
    } catch (error) {
      return retryCheckpoint(error, starting);
    }
  }
  async function retryCheckpoint(error, starting) {
    saving = true;
    notify();
    try {
      for (const ms of retryDelays) {
        if (!transientIO.has(error.code)) break;
        await delay(ms);
        try {
          persist(requests, null, starting);
          writeFault = "";
          return true;
        } catch (next) { error = next; }
      }
      if (writeFault !== conflict) writeFault = error.code==="QUEUE_CAPACITY"?error.message:saveFailed;
      return false;
    } finally {
      // Keep the save barrier up until every timer that fired during this
      // backoff has either committed once, in order, or been refused.
      settleSchedules(starting);
      saving = false;
    }
  }
  async function recoverStorage() {
    if (!(writeFault || problem) || saving || admitting || work || closing || current || opening)
      throw Error("当前没有可恢复的队列，或正在保存");
    if (!recheck() || !allowed() || (finishing && finishing.approved !== digest()) || waiting.some(job => job.approved !== digest()))
      throw Error("MAA 授权已变化，请先核对原版插件");
    if (problem) {
      if (!await retryRead()) throw Error(problem || writeFault);
      return { ok: true };
    }
    const retry = checkpoint(null, { confirmed: true });
    if (retry && !await retry) { notify(); throw Error(writeFault); }
    notify();
    if (finishing || waiting.length) start();
    return {ok:true};
  }
  function choices(fresh = false) {
    if (sandbox) return sandboxCatalog;
    if (!index || fresh || Date.now() - cached > 15000) {
      try { index = catalog(dir); }
      catch { index = { stages: [], materials: [], problem: "无法读取 MAA 关卡数据" }; }
      cached = Date.now();
    }
    return index;
  }
  function needsRegistration(row) {
    return (row.report === unregistered || row.report === staged) && !!row.reportTicket;
  }
  function reportFor(row) {
    return reportStatus(row, reports?.receipt);
  }
  function syncReports() {
    // The queue remains the only writer of queue history. A concurrent task
    // or failed checkpoint must settle before we can update its file.
    if (busy() || draining || !reports?.receipt || !allowed() ||
        !history.some(row => reportFor(row) !== row.report) || storageProblem()) return;
    for (const row of history) {
      row.report = reportFor(row);
      if (!needsRegistration(row)) delete row.reportTicket;
    }
    const retry = checkpoint();
    if (retry) void retry.then(notify);
    else notify();
  }
  function snapshot() {
    const { stages, materials, version, problem: warning } = choices();
    const active = current && summary(current);
    if (active?.ended !== undefined) active.step = closing ? "核实模拟器关闭结果" : "核对战报";
    return { current: active || null, waiting: waiting.map(({ row }) => summary(row)),
      history: history.filter(row => row !== current).slice(0, 30).map(row => ({...summary(row), report:reportFor(row)})), stages, materials, version, sandbox, reports: !!reports,
      closing, draining, opening, saving: !!(saving || admitting), storagePaused: !!(writeFault || problem),
      readFault: !!(problem || admitting?.reading),
      problem: storageProblem() || warning || (!sandbox && !remote ? "MAA 远程服务未配置" : "") };
  }
  function widget() {
    if (saving || admitting || writeFault || problem) return { label: "明日方舟", value: saving || admitting ? "正在核对队列" : "存储异常 · 已暂停",
      note: "等待 " + waiting.length + " 轮 · 请查看电脑队列" };
    return { label: sandbox ? "明日方舟 · 模拟" : "明日方舟", value: closing ? "正在关闭" : opening ? "正在启动" :
      current?.step || history[0]?.status || "空闲", note: current ? current.title + " · 等待 " + waiting.length :
        history[0]?.detail || history[0]?.title || "暂无任务" };
  }
  function record(job) {
    if (current?.ended !== undefined && history[0] === current) history.splice(1,0,job);
    else history.unshift(job);
    if (history.length > 3000) history.length = 3000;
  }
  async function closeEmulator(row) {
    if (!claimed || waiting.length) return;
    closing = true;
    row.cleanup = "pending";
    notify();
    try { row.closed = (await runner.shutdown()) === true; }
    catch { row.closed = false; }
    row.cleanup = row.closed ? "closed" : "failed";
    closing = false;
    claimed = false;
    row.detail = [row.detail, row.closed ? "模拟器已关闭" : "模拟器关闭失败，请检查 MuMu"].filter(Boolean).join(" · ");
  }

  // A scheduled admission can be waiting on the same file as a checkpoint.
  // Finish committing that position before changing the persisted FIFO head.
  async function finishAdmissions() {
    while (admitting) await admitting.done;
  }
  // A successful local checkpoint is the barrier before each new side effect.
  // An overlapping timer may be staging its own admission at this point.
  async function saveResult() {
    const retry = checkpoint();
    if (retry && !await retry) return false;
    if (admitting) await finishAdmissions();
    return !writeFault;
  }

  async function finalize({row, approved, ticket}) {
    current = row;
    try {
      if (row.cleanup === "pending" || (row.cleanup === "reused" && !waiting.length)) {
        if (waiting.length) row.cleanup = "reused";
        else await closeEmulator(row);
        if (!await saveResult()) return;
      }
      notify();
      if (!finishing.reportDone && !sandbox && reports) {
        let authorized = false, paused = false;
        // Completing a rejected round must not restart exhausted permission
        // reads. Still register its report for a future, independent recovery.
        try {
          authorized = (digest() === approved || pendingApproval() === approved) &&
            !!recheck() && digest() === approved;
        }
        catch { /* A failed check can only defer delivery. */ }
        // A fresh grant may restore delivery of an already finished round.
        // It must never admit a job on behalf of a retired queue.
        const canResumeReport = () => {
          try { return isCurrent() && allowed() && recheck() && isCurrent() && allowed(); }
          catch { return false; }
        };
        try {
          const outcome = await reports.round({...summary(row), daily:row.daily, stats:row.stats},
            authorized, ticket, async () => {
              // reports.json now owns the send decision. A restart must use
              // its pending list or claim, never reconstruct a submitted POST.
              row.report = authorized ? registered : "等待授权后发送";
              delete row.reportTicket;
              paused = !await saveResult();
              return !paused;
            }, canResumeReport);
          if (paused) return;
          row.report = outcome;
        } catch { row.report = unknown; }
      }
      finishing.reportDone = true;
      if (row.report !== unregistered) delete row.reportTicket;
      // An immediate stop may have removed the last waiting job during POST.
      if (claimed && !waiting.length) {
        row.cleanup = "pending";
        if (!await saveResult()) return;
        await closeEmulator(row);
      }
      if (claimed) {
        row.cleanup = "reused";
        row.detail = [row.detail, "保留模拟器供下一轮使用"].filter(Boolean).join(" · ");
      }
      if (admitting) await finishAdmissions();
      finishing = null;
      await saveResult();
    } finally {
      current = null;
      notify();
    }
  }

  // Only the active FIFO round can be waiting for a file review. A host
  // notification is a wake-up, never permission to start a command.
  let wakeReview;
  function reviewSettled() { wakeReview?.(); }
  function waitForReview(ms, signal) {
    return new Promise(resolve => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        wakeReview = undefined;
        resolve();
      }
      wakeReview = done;
      if (signal.aborted) done();
      else signal.addEventListener("abort", done, { once: true });
    });
  }

  async function drain() {
    // A schedule may fire while the user is independently opening MAA.
    // Wait for that operation instead of dropping the scheduled round.
    while (opening) await new Promise(resolve => setTimeout(resolve, 100));
    if (finishing && !writeFault) await finalize(finishing);
    while (waiting.length && !writeFault) {
      if (admitting) await finishAdmissions();
      if (!waiting.length || writeFault) break;
      const job = waiting[0];
      const { payload, approved } = job;
      // Persist the start marker before removing the job or calling the
      // executor. A failed marker leaves its exact payload at the FIFO head.
      const row = {...job.row, started:Date.now(), status:"执行中", step:"核对任务"};
      const begin = checkpoint(row);
      if (begin && !await begin) break;
      if (admitting) await finishAdmissions();
      if (writeFault || waiting[0] !== job) break; // conflict or cancellation during backoff
      waiting.shift();
      current = row;
      const signal = (controller = new AbortController()).signal;
      notify();
      function progress(step) {
        if (row.step !== step) { row.step = step; notify(); }
      }
      // Only the read-only authorization check is repeatable. Keep the round
      // in its FIFO slot and never retry a worker or a remote operation.
      // A matching file digest after a disable/enable is a new grant.
      // Retain accepted IDs, but never execute work owned by the old one.
      // A wake-up can itself announce retirement. Check identity both
      // before touching disk and after a recheck that may retire the grant.
      const verified = () => !signal.aborted && !writeFault && generation() === job.generation &&
        recheck() && generation() === job.generation && digest() === approved;
      let timedOut = false, enteredRunner = false, startRegistered = false, stage;
      // Only expose our own reason labels, never a filesystem or runner error.
      let preflightProblem = reasons.auth;
      async function waitForWrite() {
        const previous = row.step;
        const deadline = performance.now() + waitLimit;
        const pending = () => generation() === job.generation && approved &&
          (pendingApproval() === approved || (digest() === approved && runtimePending()));
        // The backoff totals 3 s, shorter than the review window. Keep a
        // bounded fallback for unlocks that produce no filesystem event.
        const backoff = [100, 200, 400, 800, 1500];
        for (let attempt = 0; pending(); attempt++) {
          if (signal.aborted || writeFault) return false;
          progress(pendingApproval() ? "等待重新读取插件授权" : "等待 MAA 目录和运行文件复核");
          const remaining = deadline - performance.now();
          if (remaining <= 0) break;
          // Give the last silent retry a chance to finish before expiry.
          const pause = remaining > 50 ? remaining - 50 : remaining;
          await waitForReview(Math.min(backoff[attempt] ?? 100, pause), signal);
          if (signal.aborted || writeFault) return false;
          if (performance.now() >= deadline) break;
          if (verified()) {
            if (performance.now() >= deadline) break;
            progress(previous);
            return true;
          }
        }
        // A slow wake-up or full scan can cross the deadline even if the
        // watcher has already marked this same grant as healthy again.
        timedOut = runtimeTimedOut(approved, job.generation) ||
          (performance.now() >= deadline && generation() === job.generation &&
            (pending() || (allowed() && digest() === approved)));
        return false;
      }
      try {
        if ((!verified() && !await waitForWrite()) || signal.aborted) throw Error();
        const details = choices(true);
        // A failed catalog read also leaves the stage list empty. Diagnose
        // configuration before testing the selection against that list.
        if (!sandbox && !payload.daily && !details.version) {
          preflightProblem = details.problem || reasons.config;
          throw Error();
        }
        preflightProblem = "任务参数无效，请重新选择";
        const round = plan(payload, details, row.source === "手机");
        if (round.steps) Object.assign(round, { version: details.version, overlay: details.overlay });
        const confirm = async () => {
          if (timedOut || (!verified() && !await waitForWrite()) || signal.aborted) return false;
          if (round.daily) return true; // Immutable daily payload, no custom stage catalog.
          try {
            const now = choices(true);
            plan(payload, now, row.source === "手机");
            if (details.version === now.version && details.overlay === now.overlay) return true;
          } catch { /* Only return a classified error to the worker. */ }
          throw Object.assign(Error("自选任务参数已变化"), {reason:"target"});
        };
        enteredRunner = true;
        const result = await runner.run(round, {
          signal, progress, confirm, claim: () => { claimed = true; },
          onStartRegistered: () => { startRegistered = true; },
        });
        if (Object.hasOwn(runnerStages,result?.stage)) stage=runnerStages[result.stage];
        row.status = Object.hasOwn(states, result?.state) ? states[result.state] : states.unknown;
        if (result?.detail === "另一份 MAA 正在运行") row.detail = result.detail;
        if (Object.hasOwn(reasons, result?.reason)) row.detail = reasons[result.reason];
        if (round.daily && result?.state === "success" && result.recruitment) {
          const recruitment = normalizeRecruitment(result.recruitment);
          if (recruitment) row.recruitment = recruitment;
        }
        if (result?.state === "success" && result.stats && (round.steps || sandbox)) {
          const fight=round.steps?.find(step=>step.type==="Fight")?.params;
          if ((fight || (sandbox && round.daily)) && validCombatStats(result.stats,fight))
            row.stats = result.stats;
          else if (fight || result.stats.stage != null || result.stats.count !== 0) {
            row.status = states.unknown;
            row.detail = "作战计数或任务参数不一致，未计入统计";
          }
        }
      } catch (error) {
        if (signal.aborted && !enteredRunner) row.status = "已停止";
        else if (!enteredRunner) {
          stage = "执行前复核";
          row.status = "失败";
          if (error?.planIssue === "stage") preflightProblem = "无法确认指定关卡开放，请重新选关";
          if (error?.planIssue === "material") preflightProblem = "无法确认指定材料，请重新选择";
          row.detail = "本轮未下发 · " + preflightProblem;
        } else {
          row.status = "失败";
          row.detail = "执行器异常，请核对电脑端记录";
        }
      }
      // Optional recruit recognition can recheck permissions after LinkStart.
      // Its timeout must not supersede the task's actual remote outcome.
      if (timedOut) row.detail = startRegistered
        ? [row.detail, "公招识别复核超时，请查看授权记录"].filter(Boolean).join(" · ")
        : "MAA 文件复核超时，本轮未下发，请查看授权记录";
      row.ended = Date.now();
      if(stage&&(row.status===states.failed||row.status===states.unknown)) {
        const elapsed = Math.max(0,Math.floor((row.ended-row.started)/1000));
        row.detail = [stage+"（本轮 "+elapsed+" 秒）",row.detail||"执行器未返回完整结果"].join(" · ");
      }
      // The execution receipt and the original opt-in are one durable unit.
      // Waiting for a new admission, closing MuMu or sending Bark all come later.
      let ticket;
      try { ticket = reports?.capture?.(); }
      catch { ticket = {unverified:true}; }
      controller = null;
      delete row.step;
      row.cleanup = claimed ? "pending" : "none";
      if (sandbox) row.report = "模拟回执";
      else if (reports) {
        if (ticket?.auto === false) row.report = "未开启自动战报";
        else {
          row.report = staged;
          row.reportTicket = ticket;
        }
      }
      record(row);
      finishing = {row, approved, ticket};
      if (!await saveResult()) { current = null; break; }
      await finalize(finishing);
    }
  }
  function start() {
    if (!work) {
      work = Promise.resolve().then(drain).finally(() => {
        work = undefined;
        if (writeFault) notify();
        else if (waiting.length) start();
        else syncReports();
      });
    }
  }
  function checkRequest(source, requestId, reviewing = false) {
    if (!["手机", "电脑", "定时"].includes(source) || (source !== "定时" && !reviewing && !allowed())) throw Error("MAA 授权无效");
    if (source === "手机" || requestId !== undefined) {
      if (!storage.validRequest(requestId)) throw Error("MAA 请求编号无效");
      if (requests.has(requestId) || admitting?.requestId === requestId || schedules.some(slot => slot.requestId === requestId))
        throw Error("MAA 重复请求，未再次提交");
    }
  }
  function settleSchedules(starting) {
    // A recheck can synchronously finish a second permission read. Do not
    // allow that notification to admit another timer before this one.
    if (settling) return;
    settling = true;
    try { flushSchedules(starting); }
    finally { settling = false; }
  }
  function flushSchedules(starting) {
    while (schedules.length && (!admitting || draining)) {
      if (!draining && !writeFault && pendingApproval()) return;
      const slot = schedules.shift();
      if (draining || writeFault) {
        slot.reject(missedSchedule(draining ? "插件正在停用" : writeFault));
        continue;
      }
      // Admission either commits synchronously or holds the head position
      // until the same staged record has been durably written.
      admit({ daily: true }, "定时", slot.requestId, slot, starting, slot.due)
        .then(slot.resolve, error => slot.reject(error.code === "MAA_SCHEDULE_NOT_SENT" ? error : missedSchedule(error.message)));
    }
  }
  function approvalSettled(available) {
    if (!available) {
      for (const slot of schedules.splice(0)) slot.reject(missedSchedule("授权未能恢复"));
    } else if (!saving && !admitting) settleSchedules();
  }
  function reserveSchedule(approved, requestId, due, front = false) {
    if (waiting.length + schedules.length + Number(!!admitting) >= queueLimit) throw missedSchedule("等待队列已满");
    return new Promise((resolve, reject) => {
      const slot = { approved, generation:generation(), requestId, resolve, reject, due, waitedForApproval: !!pendingApproval() };
      if (front) schedules.unshift(slot);
      else schedules.push(slot);
    });
  }
  function submit(body, { source = "电脑", requestId, due = () => true } = {}) {
    const startAdmission = () => saving || admitting || schedules.length
      ? holdSchedule(body, source, requestId, due) : admit(body, source, requestId, null, null, due);
    const trigger = due.trigger;
    if (!trigger) return startAdmission();
    if (!["电脑","定时"].includes(source) || requestId !== undefined || body?.daily !== true ||
        trigger.kind !== (source === "定时" ? "scheduled" : "makeup") ||
        !storage.validTrigger(trigger.key) || !storage.validTime(trigger.at))
      return Promise.reject(Error("定时任务标识无效"));
    const prior = dailyReceipt(trigger.key);
    if (prior) return Promise.resolve(prior);
    if (registering.has(trigger.key)) return registering.get(trigger.key);
    const admission = startAdmission().finally(() => registering.delete(trigger.key));
    registering.set(trigger.key, admission);
    return admission;
  }
  async function holdSchedule(body, source, requestId, due) {
    checkRequest(source, requestId);
    if (source !== "定时" || body?.daily !== true) throw Error("MAA 正在重试保存队列，请稍后提交");
    plan(body, null, false);
    if (draining) throw missedSchedule("插件正在停用");
    if (writeFault === conflict) throw missedSchedule(writeFault);
    if (!due()) throw missedSchedule("定时任务已更改");
    if (pendingApproval()) return reserveSchedule(pendingApproval(), requestId, due);
    const valid = recheck() && allowed();
    if (!valid && pendingApproval()) return reserveSchedule(pendingApproval(), requestId, due);
    const approved = digest();
    if (!valid && !(approved && runtimePending())) throw missedSchedule("MAA 授权无效");
    return reserveSchedule(approved, requestId, due);
  }
  async function retryTimer(commit, job, requestId, starting, due, reading) {
    const {approved}=job;
    let release;
    admitting = { requestId, reading, done: new Promise(resolve => { release = resolve; }) };
    notify();
    try {
      for (const ms of retryDelays) {
        await delay(ms);
        if (!due()) throw missedSchedule("定时任务已更改");
        if (draining) throw missedSchedule("插件正在停用");
        if (writeFault || problem) throw missedSchedule(writeFault || problem);
        if (requestId !== undefined && requests.has(requestId)) throw missedSchedule("MAA 重复请求");
        if (waiting.length >= queueLimit) throw missedSchedule("等待队列已满");
        const valid = recheck() && allowed();
        if (generation() !== job.generation) throw missedSchedule("MAA 授权已变化");
        if (!valid && approved && pendingApproval() === approved) continue;
        if (digest() !== approved || (!valid && !(approved && runtimePending()))) throw missedSchedule("MAA 授权已变化");
        try { commit(); return; }
        catch (error) {
          if (writeFault) throw missedSchedule(writeFault);
          admitting.reading = error.queueRead;
          if (!transientIO.has(error.code)) break;
        }
      }
      throw missedSchedule(admitting.reading ? "队列文件仍无法读取，请检查占用或访问权限" : "MAA 无法保存本轮请求");
    } finally {
      admitting = undefined;
      settleSchedules(starting);
      release();
      notify();
    }
  }
  // A desktop daily can encounter a newly published official item while
  // rechecking. Keep this request at the head only for that one lookup.
  // No durable ID or job exists yet, and no notification can replay it.
  async function waitForItems(lookup,body,requestId,due,guard) {
    const payload = structuredClone(body);
    plan(payload,null,false);
    const remaining = guard.deadline-Date.now();
    if (remaining <= 0) throw Error("物品核验超时，未下发");
    let release,cancel,timer;
    const stopped = new Promise((_,reject)=>{
      cancel=()=>reject(Error("本次物品核验已取消，未下发"));
      timer=setTimeout(()=>reject(Error("物品核验超时，未下发")),remaining);
    });
    const holder = {requestId,cancel,done:new Promise(resolve=>{release=resolve})};
    admitting=holder;
    notify();
    try {
      await Promise.race([lookup.done,stopped]);
      if (draining || !isCurrent() || !due() || generation()!==guard.generation ||
          digest()!==guard.approved || Date.now()>=guard.deadline)
        throw Error("本次物品核验已失效，未下发");
      admitting=undefined;
      // Admission below rechecks disk, cancellation, capacity and identity.
      // It cannot wait on a second lookup or start a second worker.
      return admit(payload,"电脑",requestId,null,null,due,guard);
    } finally {
      clearTimeout(timer);
      if(admitting===holder)admitting=undefined;
      release();
      settleSchedules();
      notify();
    }
  }
  async function admit(body, source, requestId, slot, starting, due, guard) {
    // Startup recovery may have loaded an existing admission while this
    // trigger was waiting. Never turn an interrupted job into a fresh run.
    const prior = due.trigger && dailyReceipt(due.trigger.key);
    if (prior) return prior;
    if ((due.trigger || source === "定时") && !due()) throw missedSchedule("每日任务已更改");
    const foreground = source==="电脑" && body?.daily===true && !guard;
    const original = foreground && {generation:generation(),approved:digest()};
    // The HTTP response can arrive just before the host's next scan. Let
    // this foreground call refresh a pending snapshot; only a verified
    // grant or the one live item lookup below permits further progress.
    const refreshPending=foreground && runtimePending() && !!original.approved;
    checkRequest(source, requestId, !!guard || refreshPending);
    // storageProblem() is a read-only health summary that flattens IO errors.
    // The commit path below verifies the live file before touching the stage.
    const issue = problem || writeFault;
    if (issue) {
      if (source === "定时" && writeFault) throw missedSchedule(issue);
      throw Error(issue);
    }
    if (draining) throw Error("MAA 正在停用，暂停接收新任务");
    if (waiting.length >= queueLimit) throw Error("等待队列已满");
    const timer = source === "定时" && body?.daily === true;
    const valid = !(timer && pendingApproval()) && recheck() && allowed();
    if (refreshPending && (!isCurrent() || generation()!==original.generation || digest()!==original.approved))
      throw Error("MAA 授权已变化，未下发");
    if (guard && (!valid || !isCurrent() || !due() || generation()!==guard.generation ||
        digest()!==guard.approved || Date.now()>=guard.deadline))
      throw Error("物品核验或授权已变化，未下发");
    if (!valid && foreground && original.approved && runtimePending() && !pendingApproval() &&
        isCurrent() && generation()===original.generation && digest()===original.approved) {
      const lookup=itemReview();
      if (lookup) return waitForItems(lookup,body,requestId,due,{...original,deadline:lookup.started+waitLimit});
    }
    if (slot && generation() !== slot.generation) throw missedSchedule("MAA 授权已变化");
    if (!valid && timer && pendingApproval()) {
      // Only retain the intent and the identity of the last known version.
      // No job, request ID or launch is committed while consent is unknown.
      plan(body, null, false);
      if (slot?.waitedForApproval) throw missedSchedule("授权重读后仍无法确认");
      return reserveSchedule(slot?.approved ?? pendingApproval(), requestId, due, !!slot);
    }
    if (slot && digest() !== slot.approved) throw Error("MAA 授权已变化");
    // A timer fires only once. Reserve its slot during a classified data
    // write, with no access to the plugin and no ability to launch it yet.
    if (!valid && !(source === "定时" && body?.daily === true && digest() && runtimePending()))
      throw Error("MAA 授权无效");
    const payload = structuredClone(body);
    const selected = plan(payload, valid ? choices(true) : null, source === "手机");
    if (selected.launch && busy()) throw Error("任务执行中，请勿重复启动");
    if (!sandbox && !selected.launch && !remote) throw Error("MAA 远程服务未配置");
    const id = randomUUID();
    // Stage admission, including eviction, without modifying the live queue.
    // The file replacement is the commit point for both kinds of operation.
    const nextRequests = requestId === undefined ? requests : new Map(requests);
    if (requestId !== undefined) {
      nextRequests.set(requestId, id);
      if (nextRequests.size > 10000) nextRequests.delete(nextRequests.keys().next().value);
    }
    const nextJob = selected.launch ? null : {
      row: { id, source, submitted: Date.now(), status: "等待中", title: selected.title, daily: !!selected.daily },
      payload, approved: digest(), generation:generation(),
    };
    const receipts = due.trigger ? new Map(dailyReceipts) : dailyReceipts;
    if (due.trigger) {
      receipts.set(due.trigger.key,{id,source,at:due.trigger.at});
      if (receipts.size > 10000) receipts.delete(receipts.keys().next().value);
    }
    // A retried start marker is durable before drain() removes that head.
    // Appending a timer here must not regress the marker to "等待中".
    function commit() {
      persist(nextRequests, nextJob, starting, receipts);
      requests = nextRequests;
      dailyReceipts = receipts;
      if (nextJob) waiting.push(nextJob);
    }
    try { commit(); }
    catch (error) {
      if (writeFault) {
        notify();
        throw source === "定时" ? missedSchedule(writeFault) : Error(writeFault);
      }
      if(error.code==="QUEUE_CAPACITY")throw timer?missedSchedule(error.message):error;
      if (source !== "定时" || !selected.daily) throw Error("MAA 无法保存本轮请求");
      if (!transientIO.has(error.code)) throw missedSchedule("MAA 无法保存本轮请求");
      await retryTimer(commit, nextJob, requestId, starting, due, error.queueRead);
    }
    // A launch failure after this point may mean a lost response. Retain
    // its request ID even if the executor subsequently reports an error.
    if (selected.launch) {
      opening = true;
      notify();
      try { await runner.launch(selected.launch); }
      catch { throw Error("启动失败，请检查 MAA 安装与 MuMu 实例"); }
      finally { opening = false; notify(); }
    } else {
      notify();
      start();
    }
    return { ok: true, id };
  }
  async function stop(mode) {
    if (!["now", "drain"].includes(mode)) throw Error("停用选项无效");
    draining = true;
    admitting?.cancel?.();
    settleSchedules();
    const cancelled = mode === "now" && waiting.length > 0;
    if (mode === "now") {
      for (const { row } of waiting.splice(0)) record({ ...row, status: "已取消", ended: Date.now() });
      controller?.abort();
    }
    notify();
    while (work) await work;
    while (opening || saving || admitting) await delay(50);
    if (cancelled && !finishing) {
      if (claimed) {
        const previous = history.find(row => row.started) || {};
        previous.detail = previous.detail?.replace(/(?: · )?保留模拟器供下一轮使用$/, "");
        previous.cleanup = "pending";
        if (!await saveResult()) {
          finishing = {row:previous, approved:digest(), reportDone:true};
          return;
        }
        await closeEmulator(previous);
        delete previous.step;
      }
      const retry = checkpoint();
      if (retry) await retry;
      notify();
    }
  }
  function command(arg) {
    if (arg?.op === "cancel" && controller && arg.id === current.id && (allowed() || runtimePending())) {
      controller.abort();
      return { ok: true };
    }
    if (!allowed()) throw Error("MAA 授权无效");
    if (arg?.op === "status") return snapshot();
    if (arg?.op === "retryStorage") return recoverStorage();
    if (arg?.op === "submit") return submit(arg.payload, { source: "电脑", requestId: arg.requestId });
    if (arg?.op === "stats") return statistics(layout, history, arg.period, arg.offset, sandbox);
    throw Error("MAA 队列操作不可用");
  }
  return { snapshot, widget, submit, busy, writePaused, stop, command, storageProblem, syncReports, dailyReceipt, approvalSettled, reviewSettled, resume() {
    if (draining) { draining = false; notify(); }
  } };
}

module.exports = { createQueue };
