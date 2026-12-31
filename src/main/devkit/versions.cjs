"use strict";
const fs = require("node:fs");
const p = require("node:path");
const {randomUUID, createHash} = require("node:crypto");
const {setTimeout:sleep} = require("node:timers/promises");
const {read} = require("../plugins.cjs");
const {localFile,releaseSeal,checkRelease,runtimeSeal,checkRuntime,fileSeal,pendingUpdate,verifyRestoredMaa}=require("../plugin-update.cjs");
const {updateData} = require("../profile.cjs");
const {verifyState:verifyQueue} = require("../maa/queue-state.cjs");
const {readReportSnapshot} = require("../maa/maa-report-store.cjs");
const {readMobile} = require("../../../packages/flyos-mobile/services/manifest.cjs");
const {copyCode, safePackage, sources} = require("./fixtures.cjs");

const slug = id => typeof id === "string" && /^[a-z][a-z0-9_-]{0,47}$/.test(id);
const keyOK = key => typeof key==="string" && /^[a-f0-9-]{36}$/.test(key);
const load = file => JSON.parse(fs.readFileSync(file,"utf8").replace(/^\uFEFF/,""));
function save(file,value){
  fs.writeFileSync(file+".tmp",JSON.stringify(value),{mode:0o600,flush:true});
  fs.renameSync(file+".tmp",file);
}
function check(value,message){ if(!value)throw Error(message); }
const queuePausedMessage="MAA 队列保存已暂停。请先在「运行与战报」核对记录并重试保存，再重新确认版本切换。";
const bundledRepair = id => ["flyos-mobile","charger-monitor","ai-quota"].includes(id);

function validate(dir, id, maaPolicy) {
  const a=read(dir,{maaPolicy});
  check(slug(id)&&a.id===id,"更新包 ID 不匹配");
  const meta=load(p.join(dir,"manifest.json"));
  const version=meta.dataVersion??1;
  check(Number.isSafeInteger(version)&&version>0,"数据版本无效");
  readMobile(a);
  return {...a,dataVersion:version};
}
function immutable(meta, plugin){
  check(meta.digest===plugin.digest&&meta.id===plugin.id&&meta.version===plugin.version&&
    meta.dataVersion===plugin.dataVersion,"版本或备份内容变化，请重新验证");
}
function describe(a,key,extra={}){
  return {key,id:a.id,version:a.version,digest:a.digest,dataVersion:a.dataVersion,
    maaPolicy:a.maaPolicy,time:Date.now(),...extra};
}
// No recursive copy of unmanaged files or reparse points. Backups of data
// never enter the release channel and never change on a manual downgrade.
function tree(dir,copy,{skip,omitCopy}={}){
  const hash=createHash("sha256");
  const buf=Buffer.allocUnsafe(64*1024);
  function visit(file,relative){
    const st=fs.lstatSync(file);
    check(!st.isSymbolicLink(),"更新目录含链接，已停止切换");
    if(st.isFile()&&st.nlink===1&&skip?.(relative))return;
    hash.update(JSON.stringify([relative,st.isDirectory()?"dir":st.size]));
    if(st.isDirectory()){
      if(copy)fs.mkdirSync(p.join(copy,relative),{recursive:true});
      for(const name of fs.readdirSync(file).sort())visit(p.join(file,name),p.join(relative,name));
    }else{
      check(st.isFile()&&st.nlink===1,"数据目录含非常规文件");
      if(copy&&!omitCopy?.(relative))fs.copyFileSync(file,p.join(copy,relative),fs.constants.COPYFILE_EXCL);
      const fd=fs.openSync(file,"r");
      try{let n;while((n=fs.readSync(fd,buf)))hash.update(buf.subarray(0,n));}
      finally{fs.closeSync(fd)}
    }
  }
  visit(dir,"");
  return hash.digest("hex");
}

// MAA's process locks are transient. Other services can use a lock file
// as durable state, so this exception is limited to managed MAA data.
const maaData=(layout,id,name)=>layout.managed&&id==="maa"&&name==="data";
const lockFile=name=>/\.lock$/i.test(name);
const reportMarker=name=>/^reports\.json\.[a-f0-9]{64}\.unconfirmed$/i.test(name);
const reportSeal=dir=>fileSeal(p.join(dir,"reports.json"),true);

// A real report writer transfers each pending ID to a decision, including
// when turning automatic delivery off. A migration that reset the entire
// file to defaults has no such evidence and must still be rolled back.
function keepReports(dir,saved,baseline,current){
  if(current===null)return false;
  if(current===baseline)return true;
  const next=readReportSnapshot(dir);
  if(baseline===null)return true;
  const before=readReportSnapshot(saved);
  const pending=new Set(next.pendingRounds?.map(row=>row.id));
  return !!next.roundIds?.length || !!next.last || (next.autoCycle && next.autoCycle!==before.autoCycle) ||
    (before.pendingRounds||[]).every(row=>pending.has(row.id));
}

// Back up only the paths owned by this service. A null seal records an
// absent path, so a failed migration cannot leave newly created state behind.
function backupData(layout,id,dir) {
  const entries=[];
  const saved=p.join(dir,"state");
  fs.mkdirSync(saved,{mode:0o700});
  for(const [name,file] of updateData(layout,id)){
    let seal=null;
    const st=fs.lstatSync(file,{throwIfNoEntry:false});
    if(st){
      if(name==="data")check(st.isDirectory(),"插件数据目录异常");
      const dest=p.join(saved,name);
      seal=tree(file,dest,{skip:maaData(layout,id,name)?lockFile:undefined});
      check(tree(dest)===seal,"备份不完整，已停止切换");
    }
    const entry={name,seal};
    if(maaData(layout,id,name))entry.reportSeal=reportSeal(p.join(saved,name));
    entries.push(entry);
  }
  return entries;
}

function checkData(layout,id,entries) {
  const paths=updateData(layout,id);
  for(const {name,seal} of entries){
    const file=paths.get(name);
    const current=fs.lstatSync(file,{throwIfNoEntry:false})?
      tree(file,undefined,{skip:maaData(layout,id,name)?lockFile:undefined}):null;
    check(current===seal,"备份期间运行数据发生变化，已停止切换");
  }
}

function restoreData(layout,transaction,dir) {
  const {id,hadData,dataSeal}=transaction;
  const owned=updateData(layout,id);
  // An interrupted update from the earlier format had only a data/ backup.
  const legacy=!transaction.data;
  const entries=transaction.data??[{name:"data",seal:hadData?dataSeal:null}];
  check(Array.isArray(entries)&&entries.length===(legacy?1:owned.size)&&
    new Set(entries.map(e=>e.name)).size===entries.length,"待恢复数据清单异常");
  const changes=[],checks=[];
  for(const {name,seal,reportSeal:baseline} of entries){
    const file=owned.get(name);
    check(file&&(seal===null||/^[0-9a-f]{64}$/.test(seal)),"待恢复数据路径无效");
    const saved=legacy?p.join(dir,"data"):p.join(dir,"state",name);
    const exists=!!fs.lstatSync(file,{throwIfNoEntry:false});
    const item={name,file,seal,saved,exists,expected:seal};
    const skip=maaData(layout,id,name)?key=>lockFile(key)||(item.keepReport&&key==="reports.json")||
      (reportMarker(key)&&(!seal||!fs.existsSync(p.join(saved,key)))):undefined;
    const matches=()=>{
      const st=fs.lstatSync(file,{throwIfNoEntry:false});
      if(!st)return item.expected===null;
      if(skip)check(st.isDirectory(),"插件数据目录异常");
      if(item.keepReport)check(reportSeal(file)===item.liveReport,"恢复期间战报已变化");
      const current=tree(file,undefined,{skip});
      return item.expected===null?skip&&fs.readdirSync(file).every(skip):current===item.expected;
    };
    checks.push(matches);
    // Recovery is restartable even if interrupted between two owned files.
    if(matches())continue;
    if(seal!==null){
      check(tree(saved)===seal,"数据备份校验失败，已停止恢复");
    }
    if(skip){
      const original=seal===null?null:reportSeal(saved);
      check(baseline===undefined||baseline===original,"战报备份校验失败，已停止恢复");
      item.liveReport=reportSeal(file);
      item.keepReport=keepReports(file,saved,original,item.liveReport);
      if(seal!==null)item.expected=tree(saved,undefined,{skip});
      if(matches())continue;
    }
    changes.push({...item,skip});
  }
  for(const {name,file,seal,saved,exists,skip,expected,liveReport} of changes){
    // The Electron user-data folder and the plugin installation may reside
    // on different drives. Stage alongside the target before renaming it.
    const parent=p.dirname(file);
    fs.mkdirSync(parent,{recursive:true});
    const work=fs.mkdtempSync(p.join(parent,".flyos-restore-"));
    const staged=p.join(work,"restored"),failed=p.join(work,"failed");
    // The source must still match its full seal, including any legacy lock.
    if(seal!==null)check(tree(saved,staged,{omitCopy:skip})===seal&&tree(staged)===expected,"数据恢复副本不完整");
    if(skip){
      // Never move live barriers out of the data directory, even briefly.
      // This also keeps a second recovery safe if the first is interrupted.
      if(exists){
        fs.mkdirSync(failed);
        for(const key of fs.readdirSync(file)){
          if(skip(key)||reportMarker(key))continue;
          if(key==="reports.json")check(reportSeal(file)===liveReport,"恢复期间战报已变化");
          fs.renameSync(p.join(file,key),p.join(failed,key));
        }
      }
      if(seal!==null){
        fs.mkdirSync(file,{recursive:true});
        for(const key of fs.readdirSync(staged)){
          const src=p.join(staged,key),dest=p.join(file,key);
          if(reportMarker(key)&&fs.existsSync(dest))fs.unlinkSync(src);
          else if(key==="reports.json"){
            fs.copyFileSync(src,dest,fs.constants.COPYFILE_EXCL);
            fs.unlinkSync(src);
          }else fs.renameSync(src,dest);
        }
        fs.rmdirSync(staged);
      }else if(!fs.readdirSync(file).length)fs.rmdirSync(file);
    }else{
      if(exists)fs.renameSync(file,failed);
      if(seal!==null)fs.renameSync(staged,file);
    }
    if(exists){
      const old=p.join(dir,"failed-state",name);
      fs.mkdirSync(p.dirname(old),{recursive:true,mode:0o700});
      try{fs.renameSync(failed,old)}
      catch(e){if(e.code!=="EXDEV")throw e;continue;}
    }
    fs.rmdirSync(work);
  }
  for(const matches of checks)check(matches(),"恢复后的数据检查失败");
}

function createVersions({layout, root, busy, pause, resume, activate, enabled, confirm, getMaaPolicy,
  queueProblem=()=>"", queueWritePaused=()=>false, prepareQueue=()=>undefined, retainApproval=()=>true,
  notify=()=>{}, delay=500, verify, committed=async()=>{}, settled=()=>{}}) {
  const releases=p.join(layout.lab,"releases");
  const backups=p.join(root,".versions");
  const journal=p.join(layout.system,"pending-plugin-update.json");
  // Keep a recoverable handoff until the prepared queue and the on-disk
  // history still agree after the deployment journal has been retired.
  const activation=p.join(layout.system,"pending-maa-activation.json");
  const queueFile=p.join(layout.managed?p.join(layout.dataDir,"maa"):layout.system,"maa-queue.json");
  const status=new Map();
  // A sandbox release has no authority over the user's local rules. A
  // backup is verified with its original policy before copying its code.
  const installedAt=(dir,id)=>validate(dir,id,id==="maa"?getMaaPolicy?.():undefined);
  let updating=false, closed=false, pendingApproval=null;
  // An approval belongs to one uninterrupted authorization of one plugin.
  // Wake the waiter immediately, even if its dependency stays busy indefinitely.
  function authorizationChanged(id){
    if(pendingApproval?.id===id)pendingApproval.controller.abort();
  }
  function queueBaseline(expected){
    const snapshot=verifyQueue(queueFile,expected);
    const problem=queueProblem(snapshot);
    if(problem)throw Error(problem);
    return snapshot;
  }
  const state=(id,phase,message)=>{
    status.set(id,{phase,message,at:Date.now()});
    notify(id);
  };
  const folder=(parent,id,key)=>{
    check(slug(id)&&keyOK(key),"版本编号无效");
    return p.join(parent,id,key);
  };
  function history(parent,id) {
    const dir=p.join(parent,id);
    if(!fs.existsSync(dir))return [];
    return fs.readdirSync(dir).filter(keyOK).flatMap(key=>{
      try{
        const meta=load(p.join(dir,key,"meta.json"));
        if(meta.id!==id||meta.key!==key||!/^[a-f0-9]{64}$/.test(meta.digest)||
          typeof meta.version!=="string"||typeof meta.note!=="string"||
          (meta.checks&&(!Array.isArray(meta.checks)||meta.checks.some(v=>typeof v!=="string"))))return [];
        return [meta];
      }catch{return []}
    }).sort((a,b)=>b.time-a.time);
  }
  function list(id) {
    check(slug(id),"插件编号无效");
    const result={reports:history(releases,id).slice(0,8),backups:history(backups,id),
      status:status.get(id)||null,updating};
    if(result.reports.length||result.backups.length){
      try{
        const installed=installedAt(p.join(root,id),id),seal=releaseSeal(installed);
        for(const [items,rollback] of [[result.reports,false],[result.backups,true]]){
          for(const r of items){
            try{
              const value=r.release??releaseSeal(candidate(id,r.key,rollback,r.digest).a);
              r.installed=value===seal;
            }catch{ /* A damaged history item cannot establish identity. */ }
          }
        }
      }catch{ /* Keep the recovery list visible when the live tree is unreadable. */ }
    }
    if(bundledRepair(id)){
      try{
        const host=validate(sources(id),id);
        result.host={id,key:"host",version:host.version,digest:host.digest,dataVersion:host.dataVersion,
          note:id==="flyos-mobile"?"使用当前宿主自带的手机服务，保留已配对设备和设置。":"使用当前宿主自带的版本，保留本机数据与停用偏好。"};
      }catch{result.host=null}
    }
    return result;
  }
  function publish(id,source,expected,checks,note){
    check(layout.sandbox,"只有沙盒可以生成验证版本");
    const a=validate(source,id);
    check(a.digest===expected,"源码在预览后已变化，请重新检查");
    check(!a.runtimeFiles.length,"请从不含运行时数据的插件源码发布");
    safePackage(a);
    const key=randomUUID(), dir=folder(releases,id,key);
    fs.mkdirSync(dir,{recursive:true});
    const dest=p.join(dir,"code");
    copyCode(a,dest);
    const copy=validate(dest,id);
    const meta=describe(a,key,{checks,release:releaseSeal(copy),note:String(note||"").trim().slice(0,280),seal:tree(dest)});
    immutable(meta,copy);
    save(p.join(dir,"meta.json"),meta);
    state(id,"ready","已保存验证版本，日常版可查看。");
    return meta;
  }
  function candidate(id,key,rollback,digest){
    // Repair a mismatched installation using the fixed, trusted host tree.
    // This path never interprets a user-supplied path or loads backup code.
    if(bundledRepair(id)&&key==="host"&&!rollback){
      const a=validate(sources(id),id);
      check(a.digest===digest,"宿主版本已变化，请重新复核");
      safePackage(a);
      return {a,meta:describe(a,key,{seal:tree(a.dir)})};
    }
    const dir=folder(rollback?backups:releases,id,key);
    const meta=load(p.join(dir,"meta.json"));
    check(meta.key===key&&meta.digest===digest,"确认的版本发生变化");
    const a=validate(p.join(dir,"code"),id,rollback?meta.maaPolicy:undefined);
    immutable(meta,a);
    if(!rollback){
      safePackage(a);
      check(!a.runtimeFiles.length&&meta.seal===tree(a.dir),"发布内容变化，请重新验证");
    }
    return {a,meta};
  }

  function clearRecovery(){
    for(const file of [journal,activation])if(fs.existsSync(file))fs.unlinkSync(file);
  }
  function restore(transaction) {
    const {id,key,active,old}=transaction;
    const folderPath=folder(backups,id,key);
    const live=p.join(root,id), code=p.join(folderPath,"code");
    if(fs.existsSync(code)){
      const previous=validate(code,id,old.maaPolicy);
      immutable(old,previous);
      // Before the first activation no migration has run. Never overwrite
      // independent writes that made the backup stale in the meantime.
      if(transaction.phase!=="prepared")restoreData(layout,transaction,folderPath);
      if(fs.existsSync(live))fs.renameSync(live,p.join(folderPath,"failed"));
      fs.renameSync(code,live);
    }
    if(fs.existsSync(p.join(folderPath,"meta.json")))fs.unlinkSync(p.join(folderPath,"meta.json"));
    const a=installedAt(live,id);
    immutable(old,a);
    if(id==="maa")verifyQueue(queueFile);
    // A rollback restores files, not permission to undo a later revocation.
    // This also applies when a prior host left a journal at shutdown.
    const restoreActive=active&&retainApproval(id,old.digest,transaction.nextDigest);
    activate(id,a,restoreActive);
    if(id==="maa"&&restoreActive){
      if(!Object.hasOwn(transaction,"queueSeal"))transaction.queueSeal=fileSeal(queueFile,true);
      transaction.phase="verifying";
      transaction.active=true;
      save(pendingUpdate(layout.system).file,transaction);
    }
    return restoreActive;
  }
  // Restored files remain quarantined until a private business sample and
  // the original queue have both passed, including after a process restart.
  async function finishRestore(tx,active,priorQueue){
    const {id}=tx;
    const read=()=>installedAt(p.join(root,id),id);
    const probe=async plugin=>{
      await resume(id,{probe:true});
      if(id==="maa"&&active)check(verify,"缺少 MAA 恢复复核");
      return verify?.(id,plugin,active,{restoring:true});
    };
    if(id==="maa"&&active){
      return verifyRestoredMaa({system:layout.system,queueFile,transaction:tx,read,
        approved:a=>!closed&&enabled(a)&&retainApproval(id,a.digest),
        probe,commit:async retire=>{
          const ready=prepareQueue(queueBaseline(priorQueue));
          retire();
          await committed(id,ready);
        }});
    }
    const result=await probe(read());
    const ready=id==="maa"?prepareQueue(queueBaseline(priorQueue)):undefined;
    await committed(id,ready);
    clearRecovery();
    return result;
  }
  let recovery;
  function resumeRecovery(tx){
    updating=true;
    const {id}=tx;
    const run=async()=>{
      try{
        await pause(id);
        await finishRestore(tx,true);
        state(id,"rolledBack","原版本、业务采样和队列复核通过，已恢复。");
      }catch{
        state(id,"failed","恢复复核失败，已保留记录并暂停任务，请检查配置后重启。");
      }finally{
        updating=false;
        recovery=undefined;
        settled(id);
      }
    };
    recovery=run();
    return recovery;
  }
  function recover(){
    if(recovery)return recovery;
    const record=pendingUpdate(layout.system);
    if(!record)return;
    const {tx}=record;
    if(tx.phase==="verifying"&&tx.id==="maa")return resumeRecovery(tx);
    if(tx.phase==="releasing"&&tx.id==="charger-monitor"){
      // A crash may follow an accepted release but precede its reply. The
      // last verified installation and live cooldowns are authoritative.
      const live=validate(p.join(root,tx.id),tx.id);
      immutable(tx.next,live);
      const dir=folder(backups,tx.id,tx.key);
      immutable(tx.old,validate(p.join(dir,"code"),tx.id));
      fs.unlinkSync(journal);
      state(tx.id,"unconfirmed","上次放行结果未确认，保留已验证版本和通知冷却，按当前配置重新检查监控。");
      return;
    }
    const active=restore(tx);
    if(tx.id==="maa"&&active)return resumeRecovery(tx);
    clearRecovery();
    state(tx.id,"rolledBack","上次切换未完成，已恢复原版本及数据。");
  }

  async function change({id,key,digest,rollback=false}){
    check(!updating&&!pendingUpdate(layout.system),"已有更新正在处理或需要恢复");
    check(slug(id)&&typeof rollback==="boolean","无效更新请求");
    updating=true;
    let paused=false,transaction,deployed=false,priorQueue,releaseUnknown=false;
    try{
      const live=p.join(root,id);
      const target=candidate(id,key,rollback,digest);
      const original=installedAt(live,id);
      const active=enabled(original);
      const controller=new AbortController();
      pendingApproval={id,controller};
      function checkPendingChange(){
        check(!closed,"应用正在退出");
        if(controller.signal.aborted||enabled(original)!==active)
          throw Object.assign(Error("等待期间插件授权已改变，已取消切换"),{code:"APPROVAL_CHANGED"});
        // A paused queue needs operator recovery. Check independently of
        // busy(): a final round may have stopped before shutdown or reporting.
        if(queueWritePaused(id))
          throw Object.assign(Error(queuePausedMessage),{code:"MAA_QUEUE_PAUSED"});
      }
      check(original.dataVersion===target.a.dataVersion,"配置与数据版本不兼容，请先迁移并验证");
      const release=checkRelease(original,target.a);
      check(!original.runtimeFiles.length||id==="maa","此完整应用需先将可写文件迁移至数据目录");
      const detail={id,from:original.version,to:target.a.version,digest,rollback,active,
        nativeDigest:target.a.nativeDigest,priorNativeDigest:original.nativeDigest,priorDigest:original.digest,
        entry:target.a.provider?.type||"static",launch:!!target.a.launch};
      if(!await confirm(detail))return {cancelled:true};
      checkPendingChange();
      if(busy(id))state(id,"waiting","等待受影响的任务及队列结束，确认仅对当前版本有效。");
      while(busy(id)){
        // A manual retry retains the previous error until its write commits.
        // Check the full MAA history only after the queue is idle below.
        try{await sleep(delay,undefined,{signal:controller.signal})}
        catch(error){if(!controller.signal.aborted)throw error}
        checkPendingChange();
      }
      checkPendingChange();
      // An intact file is not enough: it may have been replaced by a valid
      // empty queue while the running instance still has committed requests.
      if(id==="maa")priorQueue=queueBaseline();
      state(id,"installing","正在停止服务并检查备份");
      paused=true;
      await pause(id);
      checkPendingChange();
      pendingApproval=null;
      check(!busy(id)&&!closed,"有新任务进入，已停止切换");
      const before=installedAt(live,id);
      if(id==="maa")queueBaseline(priorQueue);
      check(before.digest===original.digest&&enabled(before)===active,"已安装版本或授权状态改变");
      const {a}=candidate(id,key,rollback,digest);
      const nextKey=randomUUID(),dir=folder(backups,id,nextKey);
      fs.mkdirSync(dir,{recursive:true});
      const work=p.join(dir,"next");
      fs.mkdirSync(work);
      // Keep the user's native app and local configuration, not their copies
      // from the sandbox or an old backup. Unknown collisions abort the switch.
      const local=k=>localFile(id,k);
      const runtime=runtimeSeal(before);
      for(const plugin of [a,before]){
        for(const k of plugin.all) {
          if(local(k)!==(plugin===before)) continue;
          const file=p.join(work,k);
          fs.mkdirSync(p.dirname(file),{recursive:true});
          fs.copyFileSync(p.join(plugin.dir,k),file,fs.constants.COPYFILE_EXCL);
        }
      }
      const next=installedAt(work,id);
      check(next.dataVersion===before.dataVersion,"数据版本不匹配");
      check(releaseSeal(next)===release,"部署文件与已确认的发布版本不同");
      checkRuntime(next,runtime);
      if(!rollback)check(tree(a.dir)===target.meta.seal,"更新包已变更");
      if(rollback)immutable(target.meta,validate(a.dir,id,target.meta.maaPolicy));
      // Verify every deployed byte against the exact reviewed source (or
      // the live local subtree), even for files outside a layered digest.
      for(const k of next.all){
        const from=local(k)?before:a;
        const file=p.join(from.dir,k);
        check(tree(p.join(work,k))===tree(file),"文件复制校验失败");
      }
      if(id==="maa")queueBaseline(priorQueue);
      const data=backupData(layout,id,dir);
      if(id==="maa")verifyQueue(queueFile,priorQueue);
      const old=describe(before,nextKey,{release:releaseSeal(before),note:rollback?"回退前的版本":"更新前的版本"});
      function checkPrevious(dir){
        const previous=installedAt(dir,id);
        immutable(old,previous);
        checkRuntime(previous,runtime);
      }
      checkPrevious(live);
      const tx={id,key:nextKey,active,old,data,nextDigest:next.digest};
      if(id==="maa"){
        // A later read of the live path could bless a valid but empty
        // replacement. Bind recovery to the independently verified backup.
        const saved=p.join(dir,"state",layout.managed?"data":"","maa-queue.json");
        verifyQueue(saved,priorQueue);
        tx.queueSeal=fileSeal(saved,true);
      }
      save(journal,{...tx,phase:"prepared"});
      transaction={...tx,phase:"prepared"};
      const previous=p.join(dir,"code");
      fs.renameSync(live,previous);
      checkPrevious(previous);
      fs.renameSync(work,live);
      const installed=installedAt(live,id);
      check(installed.digest===next.digest,"安装后校验失败");
      checkRuntime(installed,runtime);
      checkData(layout,id,data);
      save(journal,tx);
      transaction=tx;
      activate(id,installed,active);
      await resume(id,{probe:true});
      await verify?.(id,installed,active);
      const ready=id==="maa"?prepareQueue(queueBaseline(priorQueue)):undefined;
      check(installedAt(live,id).digest===installed.digest,"服务重启后校验失败");
      // A writer can keep an open handle to the renamed installation.
      checkPrevious(previous);
      save(p.join(dir,"meta.json"),old);
      if(id==="charger-monitor"&&active){
        // Keep recovery information until the *same* probed worker accepts
        // release. Only a confirmed refusal permits reverting its data.
        save(journal,{...transaction,phase:"releasing",next:describe(installed,key)});
        try{
          await committed(id);
        }catch(error){
          if(error.code==="CHARGER_RELEASE_REFUSED"){
            save(journal,transaction);
          }else{
            releaseUnknown=true;
            transaction=null;
            paused=false;
          }
          throw error;
        }
        // Once polling is possible even a journal cleanup error must not
        // restore stale cooldowns. Recovery recognizes the release marker.
        transaction=null;
        paused=false;
        deployed=true;
      }
      if(id==="maa")save(activation,transaction);
      fs.unlinkSync(journal);
      if(id==="maa"){
        queueBaseline(priorQueue);
        checkPrevious(previous);
        fs.unlinkSync(activation);
      }
      if(!deployed){
        transaction=null;
        paused=false;
        deployed=true;
        await committed(id,ready);
      }
      state(id,"success",rollback?"已恢复所选版本，保留当前用户数据。":"部署完成，服务和文件检查通过。");
      return {ok:true};
    }catch(error){
      if(transaction){
        try{
          await pause(id);
          const restoreActive=restore(transaction);
          const restored=await finishRestore(transaction,restoreActive,priorQueue);
          paused=false;
          state(id,"rolledBack",restored?.message||"更新检查失败，已恢复原版本与数据。");
        }catch{
          state(id,"failed","自动恢复未通过检查，请保留备份并检查服务。");
          throw Error("恢复未通过检查，已保留备份");
        }
      }else if(error.code==="APPROVAL_CHANGED"){
        state(id,"cancelled",error.message);
      }else if(error.code==="MAA_QUEUE_PAUSED"){
        state(id,"failed",queuePausedMessage);
      }else if(releaseUnknown){
        state(id,"unconfirmed","未能确认监控放行结果。已保留恢复记录和通知冷却，请重启宿主核对。");
      }else state(id,"failed",deployed?"版本已切换，收尾检查失败，请检查服务状态。":"未切换版本，请检查授权、文件和数据兼容性。");
      throw error;
    }finally{
      pendingApproval=null;
      try{if(paused&&!fs.existsSync(journal)&&!fs.existsSync(activation))await resume(id);}
      finally{updating=false;settled(id);}
    }
  }
  return {publish,list,change,recover,authorizationChanged,
    close(){closed=true;pendingApproval?.controller.abort()},get updating(){return updating}};
}
module.exports={createVersions,validate,slug};
