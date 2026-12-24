"use strict";

const fs = require("node:fs"), path = require("node:path");
const {randomBytes} = require("node:crypto");
const {setTimeout:delay} = require("node:timers/promises");
const {parse} = require("./maa-state.cjs");
const transient = new Set(["EBUSY","EPERM","EACCES","EINTR","EAGAIN","EMFILE","ENFILE","ETXTBSY"]);
const unknown = "战报未确认送达";
const cancelled = "未自动推送";
const unregistered = "战报登记失败，等待重试";

// Retry only a local read-modify-write. The callback must never deliver a
// message, run a task or call an external service.
async function retryStorage(operation) {
  const backoff=[80,240,600,1200];
  for (let attempt=0;;attempt++) {
    try { return operation(); }
    catch (error) {
      if (!transient.has(error.code) || attempt === backoff.length) throw error;
      await delay(backoff[attempt]);
    }
  }
}

function validate(s) {
  if (typeof s.auto !== "boolean" || (s.autoCycle !== undefined && typeof s.autoCycle !== "string")) throw Error();
  for (const [key,valid] of [
    ["roundIds", id => typeof id === "string"],
    ["pendingRounds", row => typeof row?.id === "string"],
    ["roundResults", pair => Array.isArray(pair) && pair.length === 2 && pair.every(v => typeof v === "string")],
  ]) {
    if (s[key] !== undefined && (!Array.isArray(s[key]) || !s[key].every(valid))) throw Error();
  }
  return s;
}

function createReportStore(home) {
  const file = path.join(home,"reports.json");
  let known = false, policy, results = new Map();
  const registering = new Map(), sending = new Set(), completed = new Map();

  function remember(state) {
    policy = {auto:state.auto, cycle:state.autoCycle};
    results = new Map(state.roundResults || []);
    return state;
  }
  function load() {
    for (let attempt=0;;attempt++) {
      try {
        const st = fs.lstatSync(file,{throwIfNoEntry:false});
        if (!st && !known) return remember({auto:true});
        if (!st?.isFile() || st.nlink !== 1) throw Error();
        known = true;
        return remember(validate(parse(fs.readFileSync(file)).root));
      } catch (error) {
        if (!attempt && transient.has(error.code)) continue;
        throw Object.assign(Error("MAA 战报记录暂不可读，已保留原文件，请检查后重试"),{code:error.code});
      }
    }
  }
  function save(patch,current=load()) {
    const next = {...current,...patch};
    fs.writeFileSync(file+".tmp",JSON.stringify(next),{mode:0o600,flush:true});
    fs.renameSync(file+".tmp",file);
    known = true;
    remember(next);
  }
  // The policy is a comparison value only. A fresh successful read is
  // required to register or claim anything. It cannot grant permission.
  function capture() {
    try { load(); } catch {}
    // A later matching absence of a cycle ID cannot establish consent.
    return policy ?? {unverified:true};
  }
  capture();
  function eligible(state, ticket, row) {
    return ticket?.auto === true && state.auto && state.autoCycle === ticket.cycle &&
      Number.isFinite(row.ended) && row.ended <= Date.now() && Date.now()-row.ended < 86400000;
  }
  function outcomes(s,id,status) {
    return [[id,status],...(s.roundResults||[]).filter(pair=>pair[0]!==id)].slice(0,3000);
  }
  function setAutomatic(auto) {
    const s = load(), next = {auto};
    // Legacy disabled profiles have no ID. Their first opt-in must also
    // establish a fresh cycle without affecting an unchanged enabled state.
    if (s.auto !== auto) next.autoCycle = randomBytes(16).toString("hex");
    if (!auto) {
      // Retire both queued reports and end-of-round tickets that have not
      // reached registration yet. Publish the switch and decisions together.
      const ids = new Set((s.pendingRounds||[]).map(row=>row.id));
      if (ids.size) {
        next.roundIds = [...new Set([...ids,...(s.roundIds||[])])].slice(0,3000);
        next.roundResults = [...Array.from(ids,id=>[id,cancelled]),
          ...(s.roundResults||[]).filter(([id])=>!ids.has(id))].slice(0,3000);
        next.pendingRounds = [];
      }
      if (s.pending) next.pending = null;
    }
    save(next,s);
  }
  function close(s,id,status) {
    save({roundIds:[id,...(s.roundIds||[])].slice(0,3000),
      pendingRounds:(s.pendingRounds||[]).filter(row=>row.id!==id),
      roundResults:outcomes(s,id,status)},s);
    return status;
  }
  function receipt(id) {
    // A crash after the durable claim is ambiguous. While this process is
    // still awaiting the actual response, do not publish that fallback.
    if (sending.has(id)) return "等待战报回执";
    return completed.get(id) ?? results.get(id);
  }
  // A separate success record may repair an existing claim, never authorize a send.
  function restoreReceipt(id,status) {
    if (!sending.has(id) && results.get(id) === unknown &&
        typeof status === "string" && /^(Bark 已接收|已发纯文字|图片已被读取)/.test(status))
      completed.set(id,status);
  }
  function restore(row,ticket) {
    // A worker checkpoint can outlive a failed registration. Restore only the
    // unsent intent. Decisions and writes still go through register().
    if (!registering.has(row.id) && (ticket?.auto === true || ticket?.unverified === true) &&
        (ticket.cycle === undefined || typeof ticket.cycle === "string") && Number.isFinite(row.ended))
      registering.set(row.id,{row,ticket});
  }
  function register(row,ticket) {
    const entry = registering.get(row.id) ?? {row,ticket};
    if (entry.work) return entry.work;
    registering.set(row.id,entry);
    entry.work = retryStorage(()=>{
      const s = load();
      if (s.roundIds?.includes(row.id)) return receipt(row.id) || "此轮已处理";
      if (!eligible(s,entry.ticket,entry.row)) return close(s,row.id,cancelled);
      const pending = s.pendingRounds || [];
      if (!pending.some(r=>r.id===row.id)) {
        if (pending.length >= 100) throw Error("待发列表已满");
        save({pendingRounds:[...pending,entry.row]},s);
      }
      return null;
    }).then(value=>{
      registering.delete(row.id);
      return value;
    },()=>{
      // Retain the unsent intent for a later resume in this process.
      entry.work = null;
      return unregistered;
    });
    return entry.work;
  }
  async function flush() {
    for (const entry of [...registering.values()]) await register(entry.row,entry.ticket);
    for (const [id,status] of completed) await finish(id,status);
  }
  function claim(s,id) {
    close(s,id,unknown);
    sending.add(id);
  }
  async function finish(id,status) {
    sending.delete(id);
    completed.set(id,status);
    try {
      await retryStorage(()=>{
        const s=load();
        if (!s.roundIds?.includes(id)) throw Error("战报去重记录已变化");
        save({roundResults:outcomes(s,id,status)},s);
      });
      completed.delete(id);
    } catch { /* Keep the final receipt in memory. Never call POST again. */ }
    return status;
  }
  return {load,save,capture,eligible,setAutomatic,register,restore,restoreReceipt,flush,close,claim,finish,receipt};
}

module.exports={createReportStore,unknown,cancelled,unregistered};
