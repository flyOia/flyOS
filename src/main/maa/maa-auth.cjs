const path=require('node:path'),fs=require('node:fs'),policy=require('./maa-state.cjs');
const rel=k=>k.split(path.sep).join('/');
const displayLimit=190;
const display=k=>String(k).replace(/[\x00-\x1f\x7f]/g,'?').slice(0,displayLimit);
function reason(a,approved,baseline,onlyVisible=false){
 if(a.invalid)return a.invalid;
 if(!approved||approved===a.digest)return "";
 if(!baseline||baseline.digest!==approved||!baseline.parts)return 'MAA · 授权策略已升级或缺少文件基线，请复核后重新启用';
 const prior=baseline.parts,now=a.parts;
 const changes=[];
 // When listing failed, report only edits the scan could actually see.
 const files=onlyVisible ? Object.keys(now) : new Set([...Object.keys(prior),...Object.keys(now)]);
 for(const k of files){
   if(prior[k]===now[k])continue;
   const type=!Object.hasOwn(now,k)?'已删除':!Object.hasOwn(prior,k)?'已新增':k.startsWith("app/config/")?'受保护配置变化':'文件内容变化';
   const resource=a.maaPolicy?.resources&&require("./maa-items.cjs").eligible(k);
   changes.push(display(k)+' · '+type+(resource?"（无法核实官方资源）":""));
   if(changes.length===4)break;
 }
 if(onlyVisible&&!changes.length)return "";
 return 'MAA · '+(changes.join('，')||'校验策略变化')+'，请复核后重新启用';
}
function describe(err){
 // Never forward raw parser messages, tokens, file contents or system command lines.
 if(err instanceof policy.ScanError){
   // Use the path built from the plugin listing, never the OS error's path.
   const name=display(err.relative.replace(/[\\·\u202a-\u202e\u2066-\u2069]/g,"?")).slice(0,110);
   const step=err.operation==="readdir"?"读取目录 readdir":
     err.operation==="readFile"?(err.runtimeRule?"读取运行文件内容 readFile":"读取配置内容 readFile"):
     err.operation==="lstat-after"?"读取后复查文件属性 lstat":"读取文件属性 lstat";
   return name+" · "+step+" ("+err.code+")";
 }
 const msg=String(err.message||'');
 const safe=msg.match(/^([^\r\n]+?) · (公告格式、大小或链接未通过校验|版本摘要结构、版本号或官方详情地址未通过校验|等待官方物品资源核验|调试 PNG 无效、超限或写入中|JSON 不完整、含歧义或状态结构不符|路径或链接错误|不允许链接文件|非普通文件或多重硬链接|读取失败或写入中|ID 或 JSON 存在歧义|非法运行例外|必须为完整应用|JSON 无效)$/);
 if(msg==="MAA 运行文件规则无效，请重新检查")return "maa-authorized-files.json · 运行文件规则无效，请核对原件后重启";
 if(safe)return display(safe[1])+' · '+safe[2];
 if(err.path)return display(path.basename(err.path))+' · 无法读取或正在写入';
 if(msg==='日报路径或日期无效')return 'app/data/DailyReport · 日期或路径无效';
 return 'manifest.json 或应用文件 · 未通过结构及完整性校验';
}
const waitLimit = 3200;
function timeoutReason(wait) {
  return "MAA · "+(wait.firstScan || wait.reason)+"，复核超时，原授权代次失效";
}
// A single-file probe can disprove a grant, never establish one.
class WatchedConfigChange extends Error {
  constructor(file,projection,failure) {
    super("受保护配置变化");
    this.change={file,projection};
    this.failure=failure;
  }
}
// A full scan may hit the same final-stat failure as the preceding watch
// probe. Only merge that edit when it is the sole visible discrepancy.
function singleConfigChange(error,grant,baseline) {
  if(error instanceof WatchedConfigChange)return error.change;
  if(!error.projection || error.readFailure || error.incompleteListing ||
     !grant || baseline?.digest!==grant || !policy.allows(baseline.maaPolicy,"config"))return;
  const file=error.relative,projection=error.projection.toString("hex"),prior=baseline.parts;
  if(!Object.hasOwn(prior||{},file) || prior[file]===projection)return;
  if(error.parts){
    if(error.parts[file]!==projection || Object.keys(prior).length!==Object.keys(error.parts).length)return;
    for(const k of Object.keys(prior))if(k!==file && prior[k]!==error.parts[k])return;
  }
  return {file,projection};
}
// A decision has no service, scheduling or notification side effects.
// Only a complete read can return an executable plugin with a digest.
function review(read, {grant, baseline, wait, busy, version, paused = false, now = Date.now}) {
  const blocked = {id:"maa", name:"MAA · 明日方舟", widgets:[]};
  function timeout(retry) {
    return {wait:{...wait,expired:true},retry,plugin:{
      ...blocked,version:"未通过校验",invalid:true,runtimeTimedOut:true,
      problem:timeoutReason(wait),
    }};
  }
  try {
    const plugin = read();
    if (plugin.id !== "maa") throw Error("MAA 目录与清单不匹配");
    // A blocked event loop can make the first successful reread arrive
    // after the deadline. Retire the old grant before allowing a fresh scan.
    if (wait && !wait.expired && wait.grant===grant && plugin.digest===grant &&
        now()-wait.at>=waitLimit) return timeout(300);
    return {plugin:{...plugin, problem:reason(plugin,grant,baseline)}, wait:null};
  } catch (error) {
    const configChange=singleConfigChange(error,grant,baseline);
    if (configChange) {
      const failure=error instanceof WatchedConfigChange ? error.failure : error;
      const detail=failure instanceof policy.ScanError ? "（"+describe(failure)+"）" : "";
      const problem="MAA · "+display(configChange.file)+" · 受保护配置变化"+detail+"，原授权代次失效";
      return {wait:null,plugin:{...blocked,version:"未通过校验",invalid:true,problem,
        configChange:{...configChange,readFailure:!!detail}}};
    }
    const data = policy.isRuntimePending(error);
    const config = policy.isConfigPending(error);
    const failure = error.readFailure || error;
    const scan = failure instanceof policy.ScanError;
    // A recognized path alone is insufficient. Require the loader's
    // comparison of the protected files, including this configuration.
    const matching = grant && error.protectedDigest === grant;
    const knownConfig = config && matching && baseline?.digest === grant &&
      policy.allows(baseline.maaPolicy,"config") && error.configFiles?.every(file=>
        Object.hasOwn(baseline.parts||{},file) && error.parts[file]===baseline.parts[file]);
    if (!paused && ((data && matching) || knownConfig)) {
      const time = now();
      if (wait?.grant !== grant) wait = {at:time, busy, grant, reason:describe(error)};
      // The first read explains a timeout. New faults and work starting
      // during the wait can change the audit without moving its deadline.
      const detail=scan ? describe(failure) : undefined;
      const active=wait.busy || busy;
      wait={...wait,busy:active,firstScan:wait.firstScan || detail,
        scan:active || !failure.runtimeRule ? detail : undefined};
      const left = waitLimit - (time - wait.at);
      if (wait.expired || left<=0) return timeout();
      return {wait, retry:Math.min(300,left), plugin:{
        ...blocked, version:version || "复核中", runtimePending:true, invalid:!!knownConfig,
        verifyingItems:!!(data&&error.online),
        keepReservation:!!knownConfig,
        ...(detail && {problem:"MAA · "+detail+"，等待复核，保留原授权代次"}),
      }};
    }
    let problem="MAA · " + describe(failure);
    const diff=(config || data || scan) && error.parts && grant && !matching && !paused &&
      reason({digest:error.protectedDigest,parts:error.parts},grant,baseline,error.incompleteListing);
    if (diff) {
      // Leave room for the actual I/O error in the bounded audit record.
      const suffix=scan ? "（"+describe(failure)+"），原授权代次失效" : "";
      const room=displayLimit-suffix.length;
      problem=(scan && diff.length>room ? diff.slice(0,room-1)+"…" : diff)+suffix;
    } else if (scan) {
      const cause=!grant ? "未通过校验" : failure.retryable&&!matching ?
        "受保护文件无法核对，原授权代次失效" : "无法完成校验，原授权代次失效";
      problem+="，"+cause;
    }
    return {wait:null, plugin:{...blocked, version:"未通过校验", invalid:true, problem}};
  }
}

function unchanged(plugin,event,onFailure){
 if(!plugin||!plugin.parts||plugin.invalid||!event)return false;
 let k,sig,failure;
 try{
   k=rel(event);
   const type=policy.kind(k);
   if(!type||!policy.allows(plugin.maaPolicy,type))return false;
   // The first frame or daily report is necessarily absent at approval.
   // Always re-scan unknown configuration files and deleted paths.
   if(type==="config"&&!Object.hasOwn(plugin.parts,k))return false;
   let f=plugin.dir,relative="",st;
   for(const segment of k.split('/')){
     if(!segment||segment==='.'||segment==='..')return false;
     f=path.join(f,segment);
     relative=relative?relative+"/"+segment:segment;
     st=policy.metadata(f,relative);
     if(st.isSymbolicLink())return false;
   }
   if(!st.isFile()||st.nlink!==1n)return false;
   sig=policy.validate(f,k,type,st);
 }catch(error){
   failure=error;
   sig=error.projection;
 }
 // A later successful scan of a restored file cannot undo an observed edit.
 const projection=sig?.toString("hex");
 if(projection && projection!==plugin.parts[k]){
   onFailure?.(new WatchedConfigChange(k,projection,failure));
   return false;
 }
 if(failure instanceof policy.ScanError && !failure.transient)onFailure?.(failure);
 return !failure;
}
// enabled.json is the only grant authority. The adjacent undo copy is
// diagnostic data, never a source of permission to run a plugin.
function discard(file){
 try{fs.unlinkSync(file)}catch{ /* Stale staging files are harmless. */ }
}
function restorePrevious(file,previous){
 if(previous===null){
   if(fs.existsSync(file))fs.unlinkSync(file);
   discard(file+".previous");
 }else fs.renameSync(file+".previous",file);
}
// Only a confirmed missing file is an empty pre-authorization baseline.
// An unreadable baseline must never be serialized as a deletion undo.
function readBaseline(file){
 try{
   const st=fs.lstatSync(file,{throwIfNoEntry:false});
   if(!st)return null;
   if(!st.isFile()||st.nlink!==1)return undefined;
   const value=JSON.parse(fs.readFileSync(file,"utf8"));
   if(typeof value?.digest==="string"&&value.parts&&typeof value.parts==="object"&&!Array.isArray(value.parts))return value;
 }catch{}
 return undefined;
}
function recoverBaseline(file,grant,current){
 if(current===undefined)current=readBaseline(file)??undefined;
 const undo=file+".previous";
 if(!fs.existsSync(undo))return current;
 try{
   const st=fs.lstatSync(undo);
   if(!st.isFile()||st.nlink!==1)return current;
   let disk;
   try{disk=JSON.parse(fs.readFileSync(file,"utf8"))}catch{ /* The matching undo may still be readable. */ }
   if(grant&&disk?.digest===grant){
     // Either the first rename never happened or the grant was committed.
     discard(undo);
     return disk;
   }
   const previous=JSON.parse(fs.readFileSync(undo,"utf8"));
   if(previous!==null&&(!previous?.parts||typeof previous.digest!=="string"))return current;
   if(grant&&previous?.digest!==grant)return current;
   // A locked destination can be repaired on a later scan. In the meantime
   // use the old, matching baseline for diagnostics.
   try{restorePrevious(file,previous)}catch{}
   return previous;
 }catch{return current}
}

function saveApproval(file,permissions,previous,candidate,grants){
 if(previous===undefined){
   previous=readBaseline(file);
   if(!previous)throw Error("MAA 授权基线暂不可读，请检查原文件后重试");
 }
 const undo=file+".previous",staged=[];
 if(!candidate?.digest||candidate.digest!==grants.maa||!candidate.parts)
   throw Error("MAA 授权摘要与文件基线不一致");
 const stage=(target,value)=>{
   const tmp=target+".tmp";
   const st=fs.lstatSync(tmp,{throwIfNoEntry:false});
   if(st&&(!st.isFile()||st.nlink!==1))throw Error("MAA 授权临时文件不可用");
   staged.push(tmp);
   fs.writeFileSync(tmp,JSON.stringify(value),{mode:0o600,flush:true});
 };
 // An update can roll back to an already intact grant after a failed
 // pre-write. Do not depend on the same unavailable staging file twice.
 if(previous?.digest===candidate.digest&&fs.existsSync(file)&&fs.existsSync(permissions)&&
    JSON.parse(fs.readFileSync(permissions,"utf8")).maa===candidate.digest&&
    JSON.stringify(JSON.parse(fs.readFileSync(file,"utf8")))===JSON.stringify(candidate))return;
 let prepared=false;
 try{
   stage(file,candidate);
   stage(permissions,grants);
   stage(undo,previous);
   fs.renameSync(undo+".tmp",undo);
   prepared=true;
   fs.renameSync(file+".tmp",file);
   fs.renameSync(permissions+".tmp",permissions);
 }catch(error){
   if(prepared){
     if(fs.existsSync(file+".tmp")){
       // A previous attempt might still be waiting to restore a locked
       // baseline. Keep its matching undo until recovery verifies the pair.
       recoverBaseline(file,previous?.digest,previous);
     }else if(fs.existsSync(permissions+".tmp")){
       try{restorePrevious(file,previous)}catch{ /* Keep undo for recovery. */ }
     }else if(fs.readFileSync(permissions,"utf8")===JSON.stringify(grants)&&
             fs.readFileSync(file,"utf8")===JSON.stringify(candidate)){
       // A lost reply after the replace must not undo a committed pair.
       discard(undo);
       return;
     }
   }
   throw error;
 }finally{
   for(const tmp of staged)discard(tmp);
 }
 discard(undo);
}
module.exports={waitLimit,timeoutReason,review,reason,describe,unchanged,isRuntimePending:policy.isRuntimePending,
 isConfigPending:policy.isConfigPending,readBaseline,recoverBaseline,saveApproval};

// Keep evidence separate from the approval baseline. Re-approving a plugin
// replaces that baseline, but must not erase the reason for the last failure.
function audit(home) {
  const file=path.join(home,"maa-authorization-history.json");
  let entries,seenFile=false;
  function refresh(){
    try{
      const st=fs.lstatSync(file,{throwIfNoEntry:false});
      if(!st&&!seenFile)return entries=[];
      if(!st?.isFile()||st.nlink!==1)return;
      seenFile=true;
      const old=JSON.parse(fs.readFileSync(file,"utf8"));
      if(Array.isArray(old))return entries=old.slice(0,80);
    }catch{}
  }
  refresh();
  let last;
  function observe(a,approved,baseline,busy,at=Date.now()) {
    if(!approved||!a?.problem){last=undefined;return}
    const diff=[];
    if(!a.invalid&&baseline?.digest===approved&&baseline.parts&&a.parts){
      for(const k of new Set([...Object.keys(baseline.parts),...Object.keys(a.parts)])){
        if(baseline.parts[k]===a.parts[k])continue;
        const change=!Object.hasOwn(a.parts,k)?"删除":!Object.hasOwn(baseline.parts,k)?"新增":"修改";
        diff.push({file:display(k),change,rule:k.startsWith("app/config/")?"受保护配置":"受保护文件"});
        if(diff.length===32)break;
      }
    }
    if(a.configChange)diff.push({file:a.configChange.file,change:"修改",rule:"受保护配置"});
    // Coalesce a watched edit and a full scan of the same projection. A
    // different edit or a second changed file must still produce a record.
    const config=diff.length===1 && diff[0].rule==="受保护配置" && diff[0].change==="修改";
    const reason=display(a.problem),signature=JSON.stringify(config
      ? [approved,diff[0].file,a.configChange?.projection ?? a.parts[diff[0].file]]
      : [reason,diff,!!(a.runtimePending && busy)]);
    const duplicate=last?.signature===signature;
    const readFailure=!!a.configChange?.readFailure;
    if(duplicate && (!readFailure || last.readFailure))return;
    if(!diff.length){
      const parts=reason.replace(/^MAA · /,"").split(" · ");
      diff.push({file:parts.length>1?parts[0]:"MAA",change:a.runtimePending?"等待复核":"校验失败",rule:parts.at(-1)});
    }
    const prior=refresh();
    if(!prior)return;
    try{
      // The full scan can be the first to encounter a failed post-read
      // stat. Enrich only the exact row we saved, even if another writer
      // has since added a newer entry. Preserve its time and task state.
      const index=duplicate ? prior.findIndex(row=>JSON.stringify(row)===last.record) : -1;
      const entry=index<0 ? {at,busy:!!busy,reason,diff} : {...prior[index],reason};
      const next=prior.slice();
      if(index<0)next.unshift(entry);
      else next[index]=entry;
      if(next.length>80)next.length=80;
      fs.writeFileSync(file+".tmp",JSON.stringify(next),{mode:0o600});
      fs.renameSync(file+".tmp",file);
      seenFile=true;entries=next;last={signature,readFailure,record:JSON.stringify(entry)};
    }catch{ /* Recording a failure cannot change an authorization decision. */ }
  }
  function history(){
    // A damaged historical entry must not break either settings or diagnosis.
    // Keep the original array on disk, expose only the expected display fields.
    return (entries??refresh()??[]).filter(e=>Number.isFinite(e?.at)&&typeof e.reason==="string"&&
      Array.isArray(e.diff)&&e.diff.every(d=>typeof d?.file==="string"&&
        typeof d.change==="string"&&typeof d.rule==="string"))
      .map(e=>({at:e.at,busy:!!e.busy,reason:display(e.reason),diff:e.diff.slice(0,32).map(d=>({
        file:display(d.file),change:display(d.change),rule:display(d.rule)
      }))}));
  }
  return {observe,history};
}
module.exports.audit=audit;
