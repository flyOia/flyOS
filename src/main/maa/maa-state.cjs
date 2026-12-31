"use strict";
// Only the built-in MAA adapter uses this policy. Nothing in a plugin can add rules.
const fs=require("node:fs"), path=require("node:path"), crypto=require("node:crypto");
const {parse,MissingJSONInput}=require("../strict-json.cjs");
const cache=require("./maa-cache.cjs");
// Persist only the user's selection. File patterns and validators belong to
// the host. A custom selection cannot acquire newly added rules on upgrade.
const rules = [
  ["announcement", "公告", "app/cache/announcement.md · 64 KiB 以内的 UTF-8 公告及已核对的链接"],
  ["summary", "版本摘要", "app/cache/version/summary.json · 8 KiB 以内，逐渠道核对版本和官方地址"],
  ["frame", "干员识别截图", "app/debug/oper/ 下时间戳命名的原始 PNG，校验大小和图像完整性"],
  ["daily", "作战日报", "app/data/DailyReport/ 下按日期命名的日报，核对会话和计数"],
  ["stats", "统计和缓存元数据", "仓库、干员、成就、ETag 和修改时间，逐项核对结构"],
  ["config", "界面状态", "仅允许窗口、公告开关和商城访问日期等已知字段变化"],
  ["log", "运行日志", "仅限 app/debug/ 下的 asst、gui、pending-update-applier 日志及轮转文件"],
].map(([id,title,detail])=>Object.freeze({id,title,detail}));
Object.freeze(rules);
function selection(input={mode:"smart"}) {
  const invalid=()=>{throw Error("MAA 运行文件规则无效，请重新检查")};
  if(!obj(input)||!["strict","smart","custom"].includes(input.mode))invalid();
  if(Object.hasOwn(input,"resources")&&(typeof input.resources!=="boolean"||
      input.mode==="strict"&&input.resources))invalid();
  const options=input.resources?{resources:true}:{};
  const size=Object.keys(input).length-Number(Object.hasOwn(input,"resources"));
  if(input.mode!=="custom"){
    if(size!==1)invalid();
    return {mode:input.mode,...options};
  }
  const ids=input.rules;
  if(size!==2||!Array.isArray(ids)||ids.length>rules.length)invalid();
  const sorted=rules.filter(r=>ids.includes(r.id)).map(r=>r.id);
  if(sorted.length!==ids.length)invalid();
  return {mode:"custom",rules:sorted,...options};
}
// Only the host can supply the reference digests saved at approval. They
// are never taken from renderer requests, plugin manifests or MAA itself.
function publicChoice(value){
  if(!value||!Object.hasOwn(value,"pins"))return selection(value);
  const {pins,...choice}=value;
  if(!choice.resources||!obj(pins)||Object.keys(pins).length>4096||
      !Object.entries(pins).every(([name,digest])=>require("./maa-items.cjs").eligible(name)&&
        typeof digest==="string"&&/^[a-f0-9]{64}$/.test(digest)))
    throw Error("MAA 运行文件规则无效，请重新检查");
  return selection(choice);
}
function checkingResource(name,online=false){
  return Object.assign(new RuntimeWrite(name+" · 等待官方物品资源核验"),{relative:name,online});
}
function allows(choice,type) {
  return choice?.mode==="custom" ? choice.rules.includes(type) : choice?.mode!=="strict";
}
const fail=()=>{throw Error('invalid')};
function check(ok){if(!ok)fail()}
const obj=x=>x!==null && typeof x==="object" && !Array.isArray(x);
const int=(x,lo=0,hi=2147483647)=>Number.isSafeInteger(x)&&x>=lo&&x<=hi;
const text=(v,re)=>typeof v==="string"&&re.test(v)&&!v.includes('\n')&&!v.includes('\r');
const id=v=>text(v,/^[a-zA-Z0-9_-]{1,100}$/);
function shape(o,required,optional=[]){
 check(obj(o)&&required.every(k=>Object.hasOwn(o,k))&&Object.keys(o).every(k=>required.includes(k)||optional.includes(k)));
}
function day(s){
 if(!text(s,/^20\d\d-\d\d-\d\d$/))return false;
 const t=Date.parse(s+"T00:00:00Z");
 return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===s;
}
function instant(v){
 return text(v,/^20\d\d-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,7})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/)&&day(v.slice(0,10))&&Number.isFinite(Date.parse(v));
}
function project(bytes,modern){
 const {root,values}=parse(bytes);
 check(obj(root.Configurations)&&obj(root.Configurations.Default)&&typeof root.Current==="string");
 if(modern)check(Array.isArray(root.Configurations.Default.TaskQueue)&&obj(root.Gui));
 function mask(o,key,valid){
   if(obj(o)&&Object.hasOwn(o,key)){check(valid(o[key]));o[key]=undefined}
 }
 if(modern){
   const q=root.Configurations.Default.TaskQueue;
   for(const t of q){
     check(obj(t));
     if(t.$type==="MallTask"&&t.TaskType==="Mall"){
       // MAA 6.23.5 MallTask uses DateTime.MinValue before the first visit.
       // Only this field on this exact task type may be absent or initialized.
       mask(t,"VisitFriendsLastTime",v=>v==="0001/01/01 00:00:00"||
         text(v,/^20\d\d\/\d\d\/\d\d 00:00:00$/)&&day(v.slice(0,10).replaceAll('/','-')));
       t.VisitFriendsLastTime=undefined;
     }
   }
   for(const k of ["DoNotShow","DoNotShowAgain"])mask(root.AnnouncementInfo,k,v=>typeof v==="boolean");
   const w=root.Gui.WindowPlacement;
   if(obj(w)){
     for(const k of ["MinPosition","MaxPosition","NormalPosition"]){
       const fields=k==="NormalPosition"?["Left","Top","Right","Bottom"]:["X","Y"];
       for(const f of fields)mask(w[k],f,v=>int(v,-65536,65536));
     }
     mask(w,"ShowCmd",v=>int(v,0,11));
     mask(w,"Flags",v=>int(v,0,7));
   }
 }
 function canonical(v,loc){
   if(v===undefined)return ["state"];
   if(typeof v==="number")return ["number",values[JSON.stringify(loc)]];
   if(Array.isArray(v))return ["list",v.map((x,i)=>canonical(x,loc.concat(i)))];
   if(obj(v))return ["object",Object.keys(v).sort().map(k=>[k,canonical(v[k],loc.concat(k))])];
   return v;
 }
 return JSON.stringify(canonical(root,[]));
}
const counts=o=>obj(o)&&Object.entries(o).every(([k,v])=>id(k)&&int(v));
function daily(x,history=false){
 // The read-only statistics view also accepts older rows without a time
 // window or optional counters. Authorization still requires the full schema.
 shape(x,history?["sessions"]:["version","sessions"],history?["version"]:[]);
 check((x.version===1||(history&&x.version===undefined))&&Array.isArray(x.sessions));
 const keys=["times","rounds","sanity","medicinesUsed","expiringMedicinesUsed","stonesUsed"];
 for(const s of x.sessions){
   if(history)shape(s,["stage","drops","times","sanity"],
     ["startTime","endTime","rounds","medicinesUsed","expiringMedicinesUsed","stonesUsed"]);
   else shape(s,["stage","startTime","endTime","drops",...keys]);
   if(!history||s.startTime!==undefined||s.endTime!==undefined)
     check(instant(s.startTime)&&instant(s.endTime)&&Date.parse(s.endTime)>=Date.parse(s.startTime));
   check(id(s.stage)&&counts(s.drops)&&keys.every(k=>(history&&s[k]===undefined)||int(s[k])));
   if(history&&!s.times)check(!s.sanity&&!s.medicinesUsed&&!s.stonesUsed&&!s.expiringMedicinesUsed&&
     !Object.values(s.drops).some(Boolean));
 }
 return x.sessions;
}
function reportSessions(bytes){
 return daily(parse(bytes).root,true);
}
function stats(k,x){
 if(k==="app/data/DepotData.json"){
   shape(x,["done","syncTime","data"]);check(typeof x.done==="boolean"&&instant(x.syncTime)&&counts(x.data));
 }else if(k==="app/data/OperBoxData.json"){
   shape(x,["done","syncTime","source","own_opers"]);
   check(typeof x.done==="boolean"&&instant(x.syncTime)&&x.source==="local"&&Array.isArray(x.own_opers));
   for(const o of x.own_opers){
     shape(o,["id","name","elite","level","own","potential","rarity"]);
     check(id(o.id)&&text(o.name,/^[\p{L}\p{N} ·.「」'’_-]{1,80}$/u)&&typeof o.own==="boolean"&&int(o.elite,0,2)&&int(o.level,0,90)&&int(o.potential,0,6)&&int(o.rarity,1,6));
   }
 }else if(k==="app/data/Achievement.json"){
   for(const [key,t] of Object.entries(x)){
     shape(t,["Id"],["Progress","IsUnlocked","UnlockedTime","CustomData"]);
     check(id(key)&&key===t.Id);
     if("Progress" in t)check(int(t.Progress));
     if("IsUnlocked" in t)check(typeof t.IsUnlocked==="boolean");
     if("UnlockedTime" in t)check(instant(t.UnlockedTime));
     if("CustomData" in t){
       const field=({MissionStartCount:"LastStartDate",ClueObsession:"LastOpeningData",UseDaily1:"LastLaunchDate",MasterDirector:"AddedTaskTypes"})[key];
       check(typeof field==="string");shape(t.CustomData,[field]);const v=t.CustomData[field];
       check(field==="AddedTaskTypes"?Array.isArray(v)&&v.every(id):instant(v));
     }
   }
 }else{
   for(const [url,v] of Object.entries(x)){
     check(/^https:\/\/api\.maa\.plus\/MaaAssistantArknights\/api\/(?:announcements\/wpf\.md|resource\/tasks\.json|gui\/StageActivityV2\.json|version\/(?:summary|stable)\.json)$/.test(url));
     check(k==="app/cache/etag.json"?text(v,/^"[a-fA-F0-9]{1,32}-[a-fA-F0-9]{1,16}"$/):instant(v));
   }
 }
}
const data=new Set(["app/data/Achievement.json","app/data/DepotData.json","app/data/OperBoxData.json","app/cache/etag.json","app/cache/last_modified.json"]);
function kind(k){
 if(k==="app/cache/announcement.md")return "announcement";
 if(k==="app/cache/version/summary.json")return "summary";
 const frame=/^app\/debug\/oper\/(20\d\d)\.(\d\d)\.(\d\d)-(?:[01]\d|2[0-3])\.[0-5]\d\.[0-5]\d\.\d{3}_raw\.png$/.exec(k);
 if(frame&&day(frame.slice(1,4).join("-")))return "frame";
 if(/^app\/config\/gui(?:\.new)?\.json(?:\.bak)?$/.test(k))return "config";
 if(/^app\/debug\/(?:asst|gui|pending-update-applier)(?:\.bak)?\.log$/.test(k))return "log";
 if(data.has(k))return "stats";
 if(k.startsWith("app/data/DailyReport/")){
   if(!/^app\/data\/DailyReport\/\d{4}-\d{2}-\d{2}\.json$/.test(k)||!day(path.basename(k,'.json')))throw Error("日报路径或日期无效");
   return "daily";
 }
 return "";
}
class RuntimeWrite extends Error {}
const transientIO = new Set(["EBUSY","EACCES","EPERM","EAGAIN","EINTR","ENOENT"]);
const fileReads = new Set(["lstat","readFile","lstat-after"]);
const runtimeData = type => ["frame","stats","daily","log","announcement","summary"].includes(type);
// Only wrap filesystem calls. A parser failure is never evidence of a
// transient read error, even if the parser supplies its own error code.
class ScanError extends Error {
  constructor(operation, relative, code) {
    super("MAA 文件扫描失败");
    this.operation=operation;
    this.relative=relative || ".";
    this.code=typeof code==="string" && /^E[A-Z0-9]{1,15}$/.test(code) ? code : "UNKNOWN";
    // A directory must already have been listed under app. For data files
    // the loader must also check the selected rule and protected digest.
    const rule=fileReads.has(operation) ? kind(relative) : "";
    if(runtimeData(rule))this.runtimeRule=rule;
    // A transient watch probe may request a full scan. Only the narrower
    // retryable set below can keep a package review pending.
    this.transient=transientIO.has(this.code);
    this.retryable=this.transient &&
      (operation==="readdir" ? relative.startsWith("app/") : !!this.runtimeRule);
  }
}
function metadata(file, k, operation="lstat") {
  try { return fs.lstatSync(file,{bigint:true}); }
  catch (err) { throw new ScanError(operation,k,err.code); }
}

// No protected projection can be trusted until the whole configuration
// parses. Never treat this error as a validated runtime data exception.
class ConfigWrite extends Error {}
function isConfigPending(err){
 // A known configuration must still be present. Directory retries and
 // runtime-data exceptions have different rules for a missing path.
 return err instanceof ConfigWrite || (err instanceof ScanError &&
   fileReads.has(err.operation) &&
   err.code!=="ENOENT" && err.transient && kind(err.relative)==="config");
}
const pngHeader=Buffer.from("89504e470d0a1a0a0000000d49484452","hex");
function incomplete(type,raw){
 if(type==="frame"){
   if(!pngHeader.subarray(0,raw.length).equals(raw.subarray(0,pngHeader.length)))return false;
   // A complete IEND chunk, even one with a bad CRC or trailing bytes,
   // indicates a malformed file rather than a frame still being produced.
   for(let offset=8,i=0;i<2048;i++){
     if(raw.length<offset+12)return true;
     const end=offset+12+raw.readUInt32BE(offset);
     if(end>8388608)return false;
     if(end>raw.length)return true;
     if(raw.toString("latin1",offset+4,offset+8)==="IEND")return false;
     offset=end;
   }
   return false;
 }
 return false;
}
function validate(f,k,type,st){
 if(type==="log")return null;
 const runtime=runtimeData(type);
 const limit=type==="announcement"?65536:type==="summary"?8192:8388608;
 let raw,result,changed=false;
 try{
   check(st.size<=limit);
   try{raw=fs.readFileSync(f)}
   catch(err){throw new ScanError("readFile",k,err.code)}
   check(raw.length>0&&raw.length<=limit);
   if(type==="frame")require("./maa-png.cjs").validateFrame(raw);
   else if(type==="announcement")cache.announcement(raw);
   else if(type==="summary")cache.summary(raw);
   else if(type==="config")result=crypto.createHash("sha256").update(project(raw,k.includes("gui.new."))).digest();
   else {const {root}=parse(raw);if(type==="daily")daily(root);else stats(k,root)}
   const after=metadata(f,k,"lstat-after");
   check(after.isFile()&&after.nlink===1n);
   changed=after.size!==st.size||after.ino!==st.ino||after.mtimeNs!==st.mtimeNs||after.ctimeNs!==st.ctimeNs;
   check(!changed);
   return result||null;
 }catch(err){
   if(err instanceof ScanError){
     // Even when the final stat fails, an observed change is evidence
     // against the old grant. It can never be used to approve a plugin.
     if(result)err.projection=result;
     throw err;
   }
   const message=k+(type==="announcement"?" · 公告格式、大小或链接未通过校验":
     type==="summary"?" · 版本摘要结构、版本号或官方详情地址未通过校验":
     type==="frame"?" · 调试 PNG 无效、超限或写入中":" · JSON 不完整、含歧义或状态结构不符");
   if(type==="config"&&(changed||err instanceof MissingJSONInput||raw?.length===0))
     throw Object.assign(new ConfigWrite(message),{relative:k,projection:result});
   if(runtime&&(changed||err instanceof MissingJSONInput||err instanceof cache.PartialNotice||raw?.length===0||
       raw&&raw.length<=8388608&&incomplete(type,raw)))throw Object.assign(new RuntimeWrite(message),{relative:k});
   throw Error(message);
 }
}
module.exports={rules,selection,publicChoice,checkingResource,incomplete,allows,parse,reportSessions,counts,kind,validate,project,metadata,ScanError,
 isRuntimePending:err=>err instanceof RuntimeWrite || (err instanceof ScanError && err.retryable),
 isConfigPending};
