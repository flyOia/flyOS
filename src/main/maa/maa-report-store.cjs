"use strict";

const {reportFile} = require("./maa-report-file.cjs");
const {randomBytes} = require("node:crypto");
const {setTimeout:delay} = require("node:timers/promises");
const {AsyncLocalStorage}=require("node:async_hooks");
const scanBudget=new AsyncLocalStorage();
const historyLimit=3000;
const backoff=[80,240,600,1200];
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
const sameLink=(a,b)=>!!a?.claimToken && a.claimToken===b?.claimToken && !!a.linkId && a.linkId===b.linkId &&
  Number.isInteger(a.publisherPid) && a.publisherPid===b.publisherPid;
function linkOwner({claimToken,linkId,publisherPid,linkExpiresAt}) {
  return {claimToken,linkId,publisherPid,linkExpiresAt};
}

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
  const budget=scanBudget.getStore();
  for (let attempt=0;;attempt++) {
    try { return operation(); }
    catch (error) {
      if (!transient.has(error.code) || attempt === backoff.length) throw error;
      if (budget) {
        if (budget.remaining<backoff[attempt]) throw error;
        budget.remaining-=backoff[attempt];
      }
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
    ["roundResults", pair], ["roundClaims", pair], ["roundConflicts", pair],
  ]) {
    if (s[key] !== undefined && (!Array.isArray(s[key]) || !s[key].every(valid))) throw Error();
  }
  if (s.roundClaims) {
    // Keep only unique, bounded owners. Conflicting tokens for one ID
    // cannot be resolved by choosing whichever happened to be read first.
    const valid=new Set(s.roundIds?.slice(0,historyLimit)),claims=new Map();
    for (const [id,token] of s.roundClaims) {
      if (!id || !valid.has(id) || !/^[a-f0-9]{32}$/.test(token)) continue;
      if (claims.has(id) && claims.get(id)!==token) throw Error("战报认领冲突");
      claims.set(id,token);
    }
    s.roundClaims=[...claims];
  }
  if (s.roundConflicts) {
    const claims=new Map(s.roundClaims),seen=new Set();
    if (s.roundConflicts.length>historyLimit) throw Error("战报冲突记录过多");
    const conflicts=s.roundConflicts.filter(([id,token])=>{
      if (seen.has(id)||!/^[a-f0-9]{32}$/.test(token)) throw Error("战报冲突记录无效");
      seen.add(id);
      return claims.get(id)===token;
    });
    s.roundConflicts=conflicts.length?conflicts:undefined;
  }
  if (s.roundLinks!==undefined) {
    if (!Array.isArray(s.roundLinks)||s.roundLinks.length>historyLimit) throw Error("取图记录无效");
    const results=new Map(s.roundResults),seen=new Set();
    s.roundLinks=s.roundLinks.filter(pair=>{
      if (!Array.isArray(pair)||pair.length!==2) throw Error("取图记录无效");
      const [id,owner]=pair;
      if (typeof id!=="string" || seen.has(id) || !/^[a-f0-9]{32}$/.test(owner?.claimToken) ||
          !/^[a-f0-9]{32}$/.test(owner?.linkId) || !Number.isSafeInteger(owner.publisherPid) ||
          owner.publisherPid<=0 || owner.publisherPid>2147483647 || !Number.isSafeInteger(owner.linkExpiresAt))
        throw Error("取图归属无效");
      seen.add(id);
      return results.get(id)===waitingImage;
    });
    if (!s.roundLinks.length) s.roundLinks=undefined;
  }
  return s;
}

function createReportStore(home) {
  const file = reportFile(home);
  let policy, results = new Map(), links = new Map();
  const registering = new Map(), sending = new Map(), completed = new Map(), held = new Map();
  const uncertain = new Set();
  function block(id) {
    uncertain.add(id);
    file.block(id);
  }
  function blocked(id) {
    if (file.blocked(id)) uncertain.add(id);
    return uncertain.has(id);
  }

  function remember(state) {
    policy = {auto:state.auto, cycle:state.autoCycle};
    results = new Map(state.roundResults || []);
    links = new Map(state.roundLinks);
    const last=state.last,owner=links.get(last?.roundId);
    // A different receipt with the same round ID cannot inherit a live GET.
    if (owner && !sameLink(owner,last)) links.set(last.roundId,null);
    else if (!owner && last?.roundId && last.publisherPid && last.status===waitingImage)
      links.set(last.roundId,linkOwner(last));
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
    return remember(file.save(validate({...current,...patch}),current));
  }
  // POSTs are serialized, but a manual link can finish during this write
  // or after a newer POST of the same image in the same millisecond.
  let latest;
  function saveLast(entry) {
    const id=entry.roundId,token=sending.get(id);
    if (token) entry.claimToken=token;
    let original;
    return retryStorage(()=>{
      const s=load(), prior=JSON.stringify(s.last ?? null);
      if (id && !owns(s,id,token)) {
        if (!s.roundIds?.includes(id)) block(id);
        return;
      }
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
    return [[id,status],...(s.roundResults||[]).filter(pair=>pair[0]!==id)].slice(0,historyLimit);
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
        next.roundIds = [...new Set([...ids,...(s.roundIds||[])])].slice(0,historyLimit);
        next.roundResults = [...Array.from(ids,id=>[id,cancelled]),
          ...(s.roundResults||[]).filter(([id])=>!ids.has(id))].slice(0,historyLimit);
        next.pendingRounds = [];
      }
      if (s.pending) next.pending = null;
    }
    save(next,s);
  }
  // A marker fences off an externally restored row immediately. Compact
  // blocked rows on admission or when full, without rewriting a replaced
  // snapshot just because it was inspected.
  function retireInactive(state=load(),admitting=false) {
    const now=Date.now(),pending=state.pendingRounds||[],retired=new Map();
    for (const row of pending) {
      const expired=Number.isFinite(row.ended)&&now-row.ended>=86400000;
      if (!expired && !admitting && pending.length<100) continue;
      if (blocked(row.id)) retired.set(row.id,unknown);
      else if (expired) retired.set(row.id,cancelled);
    }
    if (!retired.size) return;
    const results=new Map(state.roundResults||[]);
    for (const [id,status] of retired)
      if (!results.has(id) || status===unknown) results.set(id,status);
    const patch={pendingRounds:pending.filter(row=>!retired.has(row.id)),
      roundIds:[...new Set([...retired.keys(),...(state.roundIds||[])])].slice(0,historyLimit),
      roundResults:[...[...results].filter(([id])=>retired.has(id)),
        ...[...results].filter(([id])=>!retired.has(id))].slice(0,historyLimit)};
    if (admitting) return patch;
    save(patch,state);
  }
  function writeDecision(s,id,status,depotWindow) {
    const patch={roundIds:[id,...(s.roundIds||[])].slice(0,historyLimit),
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
    try { if (blocked(id)) return unknown; } catch { return unknown; }
    if (sending.has(id)) return undefined;
    return completed.get(id)?.status ?? results.get(id) ?? (held.has(id)?conflicting:undefined);
  }
  // Only repair an existing claim. A queue receipt cannot authorize a send.
  function restoreReceipt(id,status,token) {
    // Queue recovery can supply the same result before the token-bearing
    // last receipt is read. Only the latter can repair an outstanding claim.
    const prior=token&&!sending.has(id)?results.get(id):receipt(id);
    if (prior===unknown && typeof status==="string" && (/^(Bark 已接收|已发纯文字)/.test(status)||finalImage(status)))
      completed.set(id,{status,token});
    else if (prior===waitingImage && finalImage(status)) {
      const owner=links.get(id);
      if (owner===null || (owner && owner.claimToken!==token && owner.publisherPid!==process.pid)) return;
      completed.set(id,{status,link:owner});
    }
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
      const retired=retireInactive(s,true);
      const pending = retired?.pendingRounds ?? s.pendingRounds ?? [];
      if (!pending.some(r=>r.id===row.id)) {
        if (pending.length >= 100) throw Error("待发列表已满");
        save({...retired,pendingRounds:[...pending,entry.row]},s);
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
    for (const [id,{status,token,link}] of [...completed]) await finish(id,status,token,link);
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
  function noteConflict(id,ticket) {
    if (!held.has(id)) held.set(id,ticket);
    const entry=registering.get(id);
    if (entry) entry.row={...entry.row,requireVerifiedRun:true};
  }
  // One transaction before any unrelated recovery I/O. On failure the
  // next pass retries the whole batch, even after the log has rotated.
  function holdConflicts(ids,single) {
    for (const id of ids) noteConflict(id,single?.ticket);
    if (!held.size) return;
    const batch=single?new Map([[single.id,single.ticket]]):new Map(held);
    return retryStorage(()=>{
      const s=load(),done=new Set(s.roundIds);
      const flags=new Map(s.roundConflicts),outcomes=new Map(s.roundResults);
      let changed=false;
      // A second service may see the contradiction after the pending row
      // has moved to a claim. Bind the evidence to that exact attempt.
      for (const [id,token] of s.roundClaims||[]) {
        if (batch.has(id) && done.has(id) && outcomes.get(id)===unknown && s.last?.roundId!==id &&
            !flags.has(id) && !blocked(id)) {
          flags.set(id,token);
          changed=true;
        }
      }
      if (single && !done.has(single.id)) {
        const {id,ticket}=single,row=s.pendingRounds?.find(item=>item.id===id);
        if (!row) return unregistered;
        if (blocked(id)) return unknown;
        if (!eligible(s,ticket??policy,row)) return close(s,id,cancelled);
      }
      const pendingRounds=(s.pendingRounds||[]).map(row=>{
        if (!batch.has(row.id) || row.requireVerifiedRun || done.has(row.id) ||
            !eligible(s,batch.get(row.id)??policy,row) || blocked(row.id)) return row;
        changed=true;
        return {...row,requireVerifiedRun:true};
      });
      if (changed) save({pendingRounds,roundConflicts:flags.size?[...flags]:undefined},s);
      for (const id of batch.keys()) held.delete(id);
      if (single) return done.has(single.id)?receipt(single.id)||unknown:conflicting;
    });
  }
  async function holdConflict(id,ticket) {
    try {
      const status=await holdConflicts([id],{id,ticket});
      held.delete(id);
      return status;
    } catch { return conflicting; }
  }
  function withoutClaim(s,id) {
    const remaining=s.roundClaims?.filter(([key])=>key!==id);
    return remaining?.length?remaining:undefined;
  }
  function owns(current,id,token,afterPost=false) {
    const sole=pairs=>{
      const matches=pairs?.filter(([key])=>key===id);
      return matches?.length===1?matches[0][1]:undefined;
    };
    return !!token && current?.roundIds?.filter(key=>key===id).length===1 &&
      sole(current.roundClaims)===token && sole(current.roundResults)===unknown &&
      !current.pendingRounds?.some(row=>row.id===id) && current.pending?.id!==id &&
      (current.last?.roundId!==id || (afterPost && current.last.claimToken===token)) && !blocked(id);
  }
  function claim(s,id,depotWindow) {
    const claimed=writeDecision(s,id,unknown,depotWindow);
    const heldTicket=held.get(id);
    held.delete(id);
    const token=claimed.roundClaims[0][1];
    sending.set(id,token);
    const conflict=current=>held.has(id)||current.roundConflicts?.some(([key,value])=>key===id&&value===token);
    function verify(check,startPost) {
      let current,reason;
      try {
        reason=file.verify(()=>{
          current=load();
          if (!owns(current,id,token)) return unknown;
          const decision=check(current,conflict(current));
          return decision || (conflict(current)?conflicting:undefined);
        },startPost);
      } catch (error) {
        // A live writer can finish first. Only the original owner can
        // restore this unsent row. An unreadable snapshot stays fenced.
        if (error.lockBusy) return stop("战报准备失败，等待重试",true);
        reason=unknown;
      }
      if (reason===unknown) {
        sending.delete(id);
        if (!current?.roundIds?.includes(id)) block(id);
        return unknown;
      }
      if (reason) return stop(reason,reason!==cancelled&&reason!==unconfigured);
    }
    // Only the caller that has not yet entered POST may cancel or
    // release this claim. Recheck ownership on every local write attempt.
    async function stop(reason,restorePending) {
      try {
        await retryStorage(()=>{
          const current=load();
          if (!owns(current,id,token)) throw Error("战报认领记录已变化");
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
          const expected=validate({...claimed,last:current.last,roundResults:settled(claimed.roundResults),
            roundConflicts:current.roundConflicts});
          if (JSON.stringify(current)!==JSON.stringify(expected)) throw Error("战报认领记录已变化");
          // Restore the bounded histories, including any displaced last item.
          const pendingRounds=conflict(current)?s.pendingRounds.map(row=>
            row.id===id?{...row,requireVerifiedRun:true}:row):s.pendingRounds;
          save({pendingRounds,roundIds:s.roundIds,roundResults:settled(s.roundResults),
            roundClaims:s.roundClaims,roundLinks:s.roundLinks,depotWindows:s.depotWindows},current);
        });
        if (restorePending && heldTicket) held.set(id,heldTicket);
        return reason;
      } catch {
        // A different or unreadable file cannot prove the claim is ours.
        block(id);
        return unknown;
      } finally { sending.delete(id); }
    }
    return {verify};
  }
  async function finish(id,status,token=sending.get(id)??completed.get(id)?.token,link=completed.get(id)?.link) {
    sending.delete(id);
    const entry={status,token,link};
    completed.set(id,entry);
    try {
      await retryStorage(()=>{
        // A late image receipt can supersede a POST receipt during backoff.
        if (completed.get(id)!==entry) return;
        const s=load();
        if (!s.roundIds?.includes(id)) {
          if (token) block(id);
          return;
        }
        // Repair and GET callbacks have no authority over a different POST.
        if (token ? !owns(s,id,token,true) : s.roundClaims?.some(([key])=>key===id)||blocked(id)) return;
        // A delayed download updates an existing round in place. It must
        // not displace the newest POST or reorder the bounded history.
        const prior=results.get(id);
        if (!token && finalImage(status) && (link || links.has(id))) {
          if (prior!==waitingImage || !sameLink(links.get(id),link)) return;
          if (s.last?.roundId===id && (s.last.status!==waitingImage || !sameLink(s.last,link))) return;
        }
        if (finalImage(prior) && prior!==status) return;
        const patch={roundResults:finalImage(status)&&prior===waitingImage
          ? s.roundResults.map(pair=>pair[0]===id?[id,status]:pair)
          : outcomes(s,id,status)};
        if (s.roundClaims) patch.roundClaims=withoutClaim(s,id);
        if (token && status===waitingImage) {
          const source=link??s.last;
          if (source?.linkId && source.claimToken===token) {
            const earlier=(s.roundLinks||[]).filter(([key])=>key!==id);
            patch.roundLinks=[[id,linkOwner(source)],...earlier].slice(0,historyLimit);
          }
        }
        if (finalImage(status) && s.last?.roundId===id && s.last.status===waitingImage)
          patch.last={...s.last,status};
        save(patch,s);
      });
      if (completed.get(id)===entry) completed.delete(id);
    } catch {
      // The original can be replaced between the receipt read and save.
      // Keep a retryable local receipt only while our claim is intact.
      if (token) {
        let current,owned=false;
        try {
          current=load();
          owned=owns(current,id,token,true);
        } catch { /* The claim is unverified. */ }
        if (!current?.roundIds?.includes(id)) block(id);
        if (!owned && completed.get(id)===entry) completed.delete(id);
      }
    }
    return receipt(id) ?? status;
  }
  async function scan(run) {
    file.flushBlocks();
    const budget={remaining:backoff.reduce((sum,ms)=>sum+ms,0)};
    try { return await scanBudget.run(budget,run); }
    finally { budget.remaining=Infinity; } // Later image reads have their own retries.
  }
  return {load,save,saveLast,settleLast,capture,eligible,retireInactive,setAutomatic,register,restore,restoreReceipt,
    scan,flush,close,waitForLog,holdConflict,holdConflicts,claim,finish,receipt,blocked,
    verifyAndStart:file.verify,imageOwner:id=>links.get(id)};
}

// A rollback may retain a newer delivery decision, never a reset that
// revives processed IDs, loses pending work or opts the user back in.
function reportStateAdvanced(before,next) {
  if (!before.auto && next.auto) return false;
  const prior=before.roundIds||[],ids=next.roundIds||[];
  const old=new Set(prior),done=new Set(ids);
  if (done.size!==ids.length || ids.length>historyLimit) return false;
  // Claims prepend IDs. Only the oldest suffix can fall out of a full list.
  const added=ids.reduce((count,id)=>count+Number(!old.has(id)),0);
  const retained=prior.slice(0,historyLimit-added);
  if (ids.length!==added+retained.length || retained.some((id,i)=>ids[added+i]!==id)) return false;

  const pending=new Map((next.pendingRounds||[]).map(row=>[row.id,row]));
  const priorResults=before.roundResults||[],nextResults=next.roundResults||[];
  const previous=new Map(priorResults),results=new Map(nextResults);
  if (pending.size!==(next.pendingRounds?.length??0) || results.size!==nextResults.length || nextResults.length>historyLimit) return false;
  const advanced=(from,to)=>from===waitingImage && finalImage(to) ||
    from===unknown && (finalImage(to) || /^(Bark 已接收|已发纯文字)/.test(to) ||
      to===cancelled || to===unconfigured);
  for (const id of pending.keys()) {
    if (old.has(id) || previous.has(id) || done.has(id) || results.has(id)) return false;
  }
  const addedResults=nextResults.reduce((count,[id])=>count+Number(!previous.has(id)),0);
  const retainedResults=new Set(priorResults.slice(0,historyLimit-addedResults).map(([id])=>id));
  for (const [id,from] of previous) {
    if (!retainedResults.has(id) && !done.has(id)) continue;
    const to=results.get(id);
    if (!to || (to!==from && !advanced(from,to))) return false;
  }
  let conflictAdded=false;
  for (const row of before.pendingRounds||[]) {
    const current=pending.get(row.id);
    if (!current && !done.has(row.id) && !results.has(row.id)) return false;
    if (current && row.requireVerifiedRun && !current.requireVerifiedRun) return false;
    if (current && !row.requireVerifiedRun && current.requireVerifiedRun) conflictAdded=true;
  }
  const nextClaims=new Map(next.roundClaims);
  const priorConflicts=new Map(before.roundConflicts),nextConflicts=new Map(next.roundConflicts);
  for (const [id,token] of priorConflicts) {
    if (nextClaims.get(id)===token && nextConflicts.get(id)!==token) return false;
  }
  for (const [id,token] of nextConflicts) {
    if (nextClaims.get(id)!==token) return false;
    if (priorConflicts.get(id)!==token) conflictAdded=true;
  }
  const last=next.last,priorLast=before.last;
  if (priorLast && (!last || last.at<priorLast.at)) return false;
  const sameReceipt=priorLast && last && last.roundId===priorLast.roundId && last.id===priorLast.id &&
    (!!last.roundId || (last.at===priorLast.at && (!last.linkId || !priorLast.linkId || last.linkId===priorLast.linkId)));
  if (sameReceipt && last.status!==priorLast.status && !advanced(priorLast.status,last.status)) return false;

  if (added || conflictAdded || (before.auto && !next.auto)) return true;
  for (const [id,status] of results) {
    if (id && status && (!previous.has(id) || advanced(previous.get(id),status))) return true;
  }
  if (!last?.status || (!last.roundId && !last.id)) return false;
  if (!priorLast) return true;
  return !sameReceipt || advanced(priorLast.status,last.status);
}

// Rollback must apply the same structural checks as a running report service.
function readReportSnapshot(home) {
  return validate(reportFile(home).load());
}

module.exports={createReportStore,readReportSnapshot,reportStateAdvanced,unknown,cancelled,unconfigured,unregistered,staged,registered,conflicting,logUnavailable,
  waitingImage,readImage,closedImage,expiredImage,reportStatus};
