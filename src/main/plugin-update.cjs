"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {kind,parse} = require("./maa/maa-state.cjs");

// Release identity describes what the installer can replace. It is never a
// substitute for the loader's full authorization or native compatibility digest.
function localFile(id,key) {
  const rel=key.split(path.sep).join("/");
  return (id==="maa" && (rel.startsWith("app/") || rel==="MaaControl.exe")) ||
    /^(data|logs|cache)\/|(^|\/)(config\.json|credentials\.json|tokens\.json)$/.test(rel);
}

function fileSeal(file,optional=false) {
  const st=fs.lstatSync(file,{bigint:true,throwIfNoEntry:!optional});
  if(!st)return null;
  if(!st.isFile()||st.nlink!==1n)throw Error("更新文件必须是独立的普通文件");
  const matches=s=>s.dev===st.dev&&s.ino===st.ino&&s.size===st.size&&
    s.mtimeNs===st.mtimeNs&&s.ctimeNs===st.ctimeNs;
  const hash=createHash("sha256"),chunk=Buffer.allocUnsafe(65536);
  const fd=fs.openSync(file,"r");
  try{
    let n;
    while((n=fs.readSync(fd,chunk)))hash.update(chunk.subarray(0,n));
    if(!matches(fs.fstatSync(fd,{bigint:true}))||!matches(fs.lstatSync(file,{bigint:true})))
      throw Error("核对期间文件发生变化，请重试");
  }finally{fs.closeSync(fd)}
  return hash.digest("hex");
}
function seal(plugin,include) {
  const hash=createHash("sha256");
  for(const key of plugin.all.filter(include).sort()){
    const rel=key.split(path.sep).join("/");
    hash.update(JSON.stringify([rel,fileSeal(path.join(plugin.dir,key))]));
  }
  return hash.digest("hex");
}
function releaseSeal(plugin) {
  return seal(plugin,key=>!localFile(plugin.id,key));
}
function checkRelease(installed,source) {
  const release=releaseSeal(source);
  if(installed.digest===source.digest||releaseSeal(installed)===release)
    throw Error("当前已经是这一版本");
  return release;
}
function runtimeSeal(plugin) {
  // Some GUI state is masked inside an otherwise protected JSON file.
  // Read its exact bytes too, without rehashing the native application.
  const mutable=new Set(plugin.runtimeFiles);
  return seal(plugin,key=>mutable.has(key)||
    (plugin.id==="maa" && kind(key.split(path.sep).join("/"))==="config")||
    (localFile(plugin.id,key)&&!(plugin.id==="maa"&&key.startsWith("app"+path.sep))));
}
function checkRuntime(plugin,expected) {
  if(runtimeSeal(plugin)!==expected)throw Error("运行数据发生变化，已停止切换，请稍后重试");
}

function pendingUpdate(system) {
  let record;
  for(const name of ["pending-plugin-update.json","pending-maa-activation.json"]){
    const file=path.join(system,name);
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!stat)continue;
    if(!stat.isFile()||stat.nlink!==1)throw Error("更新恢复记录异常");
    const raw=fs.readFileSync(file);
    const tx=parse(raw).root;
    if(typeof tx.id!=="string"||!/^[a-z][a-z0-9_-]{0,47}$/.test(tx.id)||
        (name==="pending-maa-activation.json"&&tx.id!=="maa"))throw Error("更新恢复记录无效");
    if(!record)record={file,raw,tx};
    else{
      if(tx.id!==record.tx.id||tx.key!==record.tx.key||tx.old?.digest!==record.tx.old?.digest)
        throw Error("部署和队列恢复记录不属于同一次更新");
      record.activation={file,raw};
    }
  }
  return record;
}

// A successful directory rename is not proof the restored provider works.
// Read the grant, live plugin, queue and journal again after the asynchronous
// probe. No callback here may grant permission or dispatch a game task.
async function verifyRestoredMaa({system,queueFile,transaction,read,approved,probe,commit}) {
  const pending=pendingUpdate(system);
  const tx=pending?.tx;
  if(!tx||tx.id!=="maa"||tx.phase!=="verifying"||tx.old?.id!=="maa"||tx.active!==true||
      !/^[a-f0-9]{64}$/.test(tx.old.digest)||!/^[a-f0-9-]{36}$/.test(tx.key)||tx.key!==transaction.key||
      tx.old.digest!==transaction.old.digest||tx.queueSeal!==transaction.queueSeal)
    throw Error("MAA 待复核记录无效");
  function check(){
    const plugin=read();
    if(plugin.id!=="maa"||plugin.digest!==tx.old.digest||!approved(plugin))
      throw Error("MAA 恢复版本或授权发生变化");
    if(fileSeal(queueFile,true)!==tx.queueSeal)
      throw Error("MAA 恢复期间队列历史或请求记录发生变化");
    return plugin;
  }
  const result=await probe(check());
  if(result?.error||result?.maa?.error||!Array.isArray(result?.maa?.checked))throw Error("MAA 恢复后采样失败");
  check();
  return commit(()=>{
    // Retain the primary record if retiring the secondary one fails.
    const current=pendingUpdate(system);
    if(current?.file!==pending.file||!current.raw.equals(pending.raw)||
        !!pending.activation!==!!current.activation||
        (pending.activation&&!current.activation.raw.equals(pending.activation.raw)))
      throw Error("MAA 恢复记录发生变化");
    if(current.activation)fs.unlinkSync(current.activation.file);
    fs.unlinkSync(current.file);
  });
}
module.exports={localFile,releaseSeal,checkRelease,runtimeSeal,checkRuntime,fileSeal,pendingUpdate,verifyRestoredMaa};
