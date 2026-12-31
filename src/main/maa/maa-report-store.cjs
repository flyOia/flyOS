"use strict";

const {reportFile} = require("./maa-report-file.cjs");
const {randomBytes} = require("node:crypto");
const {setTimeout:delay} = require("node:timers/promises");
const transient = new Set(["EBUSY","EPERM","EACCES","EINTR","EAGAIN","EMFILE","ENFILE","ETXTBSY"]);
const staged = "等待登记战报";
const registered = "等待战报回执";
const conflicting = "日常日志与队列结果不一致，等待复核";
const logUnavailable = "日常日志暂时无法核对，战报未发送，等待复核";
const unknown = "战报未确认送达";
const cancelled = "未自动推送";
const unconfigured = "未配置 Bark";
const unregistered = "战报登记失败，等待重试";
const waitingImage = "Bark 已接收 · 等待取图";
const readImage = "图片已被读取";
const closedImage = "Bark 已接收 · 取图链接已关闭";
const expiredImage = "取图链接已过期 · 未检测到下载";
const finalImage = status => status === readImage || status === closedImage || status === expiredImage;

// History can lag a delivery while the queue is executing a later round.
// Never downgrade an accepted message to an ambiguous claim.
function reportStatus({id,report},receipt) {
  if (!report || ["等待授权后发送","战报准备失败，等待重试",unregistered,unknown,staged,registered,conflicting,logUnavailable].includes(report))
    return receipt?.(id) || report;
  if (report===waitingImage || report===closedImage || report===expiredImage) {
    const newer=receipt?.(id);
    if (newer===readImage || (report===waitingImage && finalImage(newer))) return newer;
  }
  return report;
}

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
  const pair = entry => Array.isArray(entry) && entry.length===2 && entry.every(v=>typeof v==="string");
  for (const [key,valid] of [
    ["roundIds", id => typeof id === "string"],
    ["pendingRounds", row => typeof row?.id === "string"],
    ["roundResults", pair], ["roundClaims", pair],
  ]) {
    if (s[key] !== undefined && (!Array.isArray(s[key]) || !s[key].every(valid))) throw Error();
  }
  return s;
}

function createReportStore(home) {
  const file = reportFile(home);
  let policy, results = new Map();
  const registering = new Map(), sending = new Set(), completed = new Map(), held = new Map();
  const uncertain = new Set();
  function block(id) {
    uncertain.add(id);
    try { file.block(id); } catch { /* Retain the in-process block even on a read-only volume. */ }
  }
  function blocked(id) {
    if (!uncertain.has(id) && file.blocked(id)) uncertain.add(id);
    return uncertain.has(id);
  }

  function remember(state) {
    policy = {auto:state.auto, cycle:state.autoCycle};
    results = new Map(state.roundResults || []);
    for (const row of state.pendingRounds || []) {
      if (results.has(row.id)) continue;
      if (row.requireVerifiedRun || held.has(row.id)) results.set(row.id,conflicting);
      else if (row.report===logUnavailable) results.set(row.id,logUnavailable);
    }
    return state;
  }
  function load() {
    for (let attempt=0;;attempt++) {
      try {
        return remember(validate(file.load()));
      } catch (error) {
        if (!attempt && transient.has(error.code)) continue;
        throw Object.assign(Error("MAA 战报记录暂不可读，已保留原文件，请检查后重试"),{code:error.code});
      }
    }
  }
  function save(patch,current=load()) {
    return remember(file.save(patch,current));
  }
  // POSTs are serialized, but a manual link can finish during this write
  // or after a newer POST of the same image in the same millisecond.
  let latest;
  function saveLast(entry) {
    let original;
    return retryStorage(()=>{
      const s=load(), prior=JSON.stringify(s.last ?? null);
      original ??= prior;
      // The previous link can have settled locally during backoff. Only
      // that live entry may replace the original observed on the first try.
      if (prior!==original && prior!==JSON.stringify(latest)) throw Error("最近一次推送记录已更改");
      // Read the live status on each attempt, including a GET during backoff.
      save({last:entry},s);
      latest=entry;
    });
  }
  function settleLast(entry) {
    return retryStorage(()=>{
      if (latest!==entry) return;
      const s=load();
      // The same source ID and timestamp alone cannot identify an
      // externally replaced record. Only advance our exact waiting entry.
      if (JSON.stringify(s.last)===JSON.stringify({...entry,status:waitingImage}))
        save({last:entry},s);
    });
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
    const now=Date.now();
    return ticket?.auto === true && state.auto && state.autoCycle === ticket.cycle &&
      Number.isFinite(row.ended) && row.ended<=now && now-row.ended < 86400000;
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
  // Legacy logs may already be rotated. Retire expired intents without
  // needing a matching log, and before a full list can block registration.
  function retireExpiredDaily() {
    const state=load();
    const now=Date.now();
    const expired=new Set((state.pendingRounds||[]).filter(row=>row.id.startsWith("daily:")&&
      Number.isFinite(row.ended)&&now-row.ended>=86400000).map(row=>row.id));
    if(!expired.size)return;
    const ids=new Set(state.roundIds||[]);
    const results=new Map(state.roundResults||[]);
    for(const id of expired){
      if(!ids.has(id)&&!results.has(id))results.set(id,cancelled);
      ids.add(id);
    }
    save({pendingRounds:state.pendingRounds.filter(row=>!expired.has(row.id)),
      roundIds:[...new Set([...expired,...ids])].slice(0,3000),
      roundResults:[...[...results].filter(([id])=>expired.has(id)),
        ...[...results].filter(([id])=>!expired.has(id))].slice(0,3000)},state);
  }
  function writeDecision(s,id,status,depotWindow) {
    const patch={roundIds:[id,...(s.roundIds||[])].slice(0,3000),
      pendingRounds:(s.pendingRounds||[]).filter(row=>row.id!==id),
      roundResults:outcomes(s,id,status)};
    if (status===unknown) {
      // A round ID alone cannot distinguish a competing claim for the same row.
      const kept=new Set(patch.roundIds);
      patch.roundClaims=[[id,randomBytes(16).toString("hex")],
        ...(s.roundClaims||[]).filter(([key])=>key!==id && kept.has(key))];
    }
    if (depotWindow) {
      // Keep the 30 most recent scan windows with the claim that removes
      // the pending row. Older reports may be delivered out of order.
      const prior=Array.isArray(s.depotWindows)?s.depotWindows:[];
      patch.depotWindows=[depotWindow,...prior.filter(row=>row?.logId!==depotWindow.logId &&
        typeof row?.logId==="string" && Number.isFinite(row.started) && Number.isFinite(row.ended))]
        .sort((a,b)=>b.ended-a.ended).slice(0,30);
    }
    return save(patch,s);
  }
  function close(s,id,status) {
    writeDecision(s,id,status);
    return status;
  }
  function receipt(id) {
    // A crash after the durable claim is ambiguous. While this process is
    // still awaiting the actual response, do not publish that fallback.
    if (sending.has(id)) return undefined;
    return completed.get(id) ?? results.get(id) ?? (uncertain.has(id)?unknown:held.has(id)?conflicting:undefined);
  }
  // Only repair an existing claim. A queue receipt cannot authorize a send.
  function restoreReceipt(id,status) {
    const prior=receipt(id);
    if ((prior===unknown && typeof status==="string" && (/^(Bark 已接收|已发纯文字)/.test(status)||finalImage(status))) ||
        (prior===waitingImage && finalImage(status))) completed.set(id,status);
  }
  function restore(row,ticket) {
    // A queue receipt can outlive a failed registration. Restore only the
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
      if (blocked(row.id)) return unknown;
      if (!eligible(s,entry.ticket,entry.row)) return close(s,row.id,cancelled);
      if (entry.ticket.noKey===true) return close(s,row.id,unconfigured);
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
    for (const [id,ticket] of [...held]) await holdConflict(id,ticket);
    for (const entry of [...registering.values()]) await register(entry.row,entry.ticket);
    for (const [id,status] of completed) await finish(id,status);
  }
  // A read failure is a pending status, never a claim or a delivery receipt.
  function waitForLog(s,id) {
    const prior=receipt(id);
    if (prior) return prior;
    const row=s.pendingRounds?.find(item=>item.id===id);
    if (!row) return unregistered;
    save({pendingRounds:s.pendingRounds.map(item=>item===row?{...row,report:logUnavailable}:item)},s);
    return logUnavailable;
  }
  async function holdConflict(id,ticket) {
    held.set(id,ticket);
    try {
      const status=await retryStorage(()=>{
        const s=load(),row=s.pendingRounds?.find(item=>item.id===id);
        if (!row || s.roundIds?.includes(id)) return receipt(id)===conflicting?unregistered:receipt(id);
        if (blocked(id)) return unknown;
        if (!eligible(s,ticket??policy,row)) return close(s,id,cancelled);
        if (!row.requireVerifiedRun)
          save({pendingRounds:s.pendingRounds.map(item=>item===row?{...row,requireVerifiedRun:true}:item)},s);
        return conflicting;
      });
      held.delete(id);
      return status;
    } catch { return conflicting; }
  }
  function withoutClaim(s,id) {
    const remaining=s.roundClaims?.filter(([key])=>key!==id);
    return remaining?.length?remaining:undefined;
  }
  function claim(s,id,depotWindow) {
    const claimed=writeDecision(s,id,unknown,depotWindow);
    const heldTicket=held.get(id);
    held.delete(id);
    sending.add(id);
    const token=claimed.roundClaims[0][1];
    function owns(current) {
      const sole=pairs=>{
        const matches=pairs?.filter(([key])=>key===id);
        return matches?.length===1?matches[0][1]:undefined;
      };
      return current?.roundIds?.filter(key=>key===id).length===1 &&
        sole(current.roundClaims)===token && sole(current.roundResults)===unknown &&
        !current.pendingRounds?.some(row=>row.id===id) && current.pending?.id!==id && current.last?.roundId!==id;
    }
    function verify() {
      let current;
      try { current=load(); } catch { /* Never send on an unverified claim. */ }
      if (owns(current)) return current;
      sending.delete(id);
      if (!current?.roundIds?.includes(id)) block(id);
    }
    // Only the caller that has not yet entered POST may cancel or
    // release this claim. Recheck ownership on every local write attempt.
    async function stop(reason,restorePending) {
      try {
        await retryStorage(()=>{
          const current=load();
          if (!owns(current)) throw Error("战报认领记录已变化");
          if (!restorePending) {
            save({roundResults:outcomes(current,id,reason),roundClaims:withoutClaim(current,id)},current);
            return;
          }
          // Revoking the grant can also settle earlier image links. Keep
          // those receipts, but never roll back a replaced claim or policy.
          const settled=pairs=>pairs?.map(([key,status])=>{
            const now=results.get(key);
            return [key,status===waitingImage && finalImage(now)?now:status];
          });
          const expected={...claimed,last:current.last,roundResults:settled(claimed.roundResults)};
          if (JSON.stringify(current)!==JSON.stringify(expected)) throw Error("战报认领记录已变化");
          // Restore the bounded histories, including any displaced last item.
          save({pendingRounds:s.pendingRounds,roundIds:s.roundIds,
            roundResults:settled(s.roundResults),roundClaims:s.roundClaims,depotWindows:s.depotWindows},current);
        });
        if (restorePending && heldTicket) held.set(id,heldTicket);
        return reason;
      } catch {
        // A different or unreadable file cannot prove the claim is ours.
        block(id);
        return unknown;
      } finally { sending.delete(id); }
    }
    return {verify,release:reason=>stop(reason,true),cancel:reason=>stop(reason,false)};
  }
  async function finish(id,status) {
    sending.delete(id);
    completed.set(id,status);
    try {
      await retryStorage(()=>{
        // A late image receipt can supersede a POST receipt during backoff.
        if (completed.get(id)!==status) return;
        const s=load();
        if (!s.roundIds?.includes(id)) throw Error("战报去重记录已变化");
        // A delayed download updates an existing round in place. It must
        // not displace the newest POST or reorder the bounded history.
        const prior=results.get(id);
        if (finalImage(prior) && prior!==status) return;
        const patch={roundResults:finalImage(status)&&prior===waitingImage
          ? s.roundResults.map(pair=>pair[0]===id?[id,status]:pair)
          : outcomes(s,id,status)};
        if (s.roundClaims) patch.roundClaims=withoutClaim(s,id);
        if (finalImage(status) && s.last?.roundId===id && s.last.status===waitingImage)
          patch.last={...s.last,status};
        save(patch,s);
      });
      if (completed.get(id)===status) completed.delete(id);
    } catch { /* Keep the final receipt in memory. Never call POST again. */ }
    return receipt(id) ?? status;
  }
  return {load,save,saveLast,settleLast,capture,eligible,retireExpiredDaily,setAutomatic,register,restore,restoreReceipt,
    flush,close,waitForLog,holdConflict,claim,finish,receipt,blocked};
}

module.exports={createReportStore,unknown,cancelled,unconfigured,unregistered,staged,registered,conflicting,logUnavailable,
  waitingImage,readImage,closedImage,expiredImage,reportStatus};
