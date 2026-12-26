"use strict";
// Only the built-in MAA adapter uses this policy. Nothing in a plugin can add rules.
const fs=require("node:fs"), path=require("node:path"), crypto=require("node:crypto");
const {TextDecoder}=require("node:util");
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
// Strict lexical pass, including escaped duplicate keys. Keep numeric lexemes in the
// protected projection so that lossy JS number conversion cannot hide edits.
function parse(bytes){
 const s=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
 const token=/[ \r\n\t]*("(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[\[\]{}:,])/y;
 let i=0,count=0;
 function take(){
   token.lastIndex=i;const m=token.exec(s);if(!m)fail();i=token.lastIndex;return m[1];
 }
 function string(t){check(t.startsWith('"'));const v=JSON.parse(t);check(!/[\uD800-\uDFFF]/u.test(v));return v}
 const values=Object.create(null);
 function value(t,depth,loc){
   check(depth<=64&&++count<=250000);
   if(t==="{"){
     const seen=new Set(),o=Object.create(null);
     let k=take();if(k==="}")return o;
     for(;;){
       const key=string(k), fold=key.normalize("NFC").toLowerCase();
       check(key.length<=1024&&!seen.has(fold)&&!key.includes("\0")&&take()===":");
       seen.add(fold);o[key]=value(take(),depth+1,loc.concat(key));
       const end=take();if(end==="}")return o;check(end===",");k=take();
     }
   }
   if(t==="["){
     const a=[];let item=take();if(item==="]")return a;
     for(;;){a.push(value(item,depth+1,loc.concat(a.length)));const end=take();if(end==="]")return a;check(end===",");item=take()}
   }
   if(t[0]==='"')return string(t);
   const v=JSON.parse(t);
   if(typeof v==="number"){
     check(Number.isFinite(v)&&(!Number.isInteger(v)||Number.isSafeInteger(v)));
     values[JSON.stringify(loc)]=t;
   }
   return v;
 }
 const root=value(take(),0,[]);check(/^[ \r\n\t]*$/.test(s.slice(i))&&obj(root));
 return {root,values};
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
       mask(t,"VisitFriendsLastTime",v=>text(v,/^20\d\d\/\d\d\/\d\d 00:00:00$/)&&day(v.slice(0,10).replaceAll('/','-')));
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
// Only recognized runtime data can wait for a transient metadata failure.
// The loader still verifies every protected file before permitting a wait.
class RuntimeWrite extends Error {}
const transientIO = new Set(["EBUSY","EACCES","EPERM","EAGAIN","EINTR","ENOENT"]);
const runtimeData = type => ["frame","stats","daily","log"].includes(type);
function metadata(file, k) {
  try { return fs.lstatSync(file,{bigint:true}); }
  catch (err) {
    if (!transientIO.has(err.code) || !runtimeData(kind(k))) throw err;
    throw Object.assign(new RuntimeWrite(k+" · 运行文件属性暂不可读"), {relative:k, code:err.code});
  }
}

// No protected projection can be trusted until the whole configuration
// parses. Never treat this error as a validated runtime data exception.
class ConfigWrite extends Error {}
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
 let raw,changed=false;
 try{
   check(st.size<=8388608);
   raw=fs.readFileSync(f);
   check(raw.length>0&&raw.length<=8388608);
   let result;
   if(type==="frame")require("./maa-png.cjs").validateFrame(raw);
   else if(type==="config")result=crypto.createHash("sha256").update(project(raw,k.includes("gui.new."))).digest();
   else {const {root}=parse(raw);if(type==="daily")daily(root);else stats(k,root)}
   const after=metadata(f,k);
   check(after.isFile()&&after.nlink===1n);
   changed=after.size!==st.size||after.ino!==st.ino||after.mtimeNs!==st.mtimeNs||after.ctimeNs!==st.ctimeNs;
   check(!changed);
   return result||null;
 }catch(err){
   if(err instanceof RuntimeWrite)throw err;
   const message=k+(type==="frame"?" · 调试 PNG 无效、超限或写入中":" · JSON 不完整、含歧义或状态结构不符");
   if(type==="config"&&(changed||raw?.length===0||err.code==="EBUSY"))
     throw Object.assign(new ConfigWrite(message),{relative:k});
   if(runtime&&(changed||raw?.length===0||transientIO.has(err.code)||
       raw&&raw.length<=8388608&&incomplete(type,raw)))throw Object.assign(new RuntimeWrite(message),{relative:k});
   throw Error(message);
 }
}
module.exports={parse,reportSessions,kind,validate,project,metadata,isRuntimePending:err=>err instanceof RuntimeWrite,
 isConfigPending:err=>err instanceof ConfigWrite};
