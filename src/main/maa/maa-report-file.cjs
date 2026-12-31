"use strict";

const fs = require("node:fs"), path = require("node:path");
const {createHash,randomUUID} = require("node:crypto");
const {parse} = require("./maa-state.cjs");

// Never retry a replacement. Only cleanup and exclusive marker creation
// can outlive this call. Other services in this process share their fences.
const pendingCleanup=new Map(),pendingBlocks=new Map();
const delays=[10,25,50,100,200];
function retryLocal(operation) {
  for(let attempt=0;;attempt++){
    try { return operation(); }
    catch(error) {
      if(attempt===3 || !["EBUSY","EPERM","EACCES","EINTR","EAGAIN"].includes(error.code))throw error;
    }
  }
}
function retryPending(queue,name) {
  const job=queue.get(name);
  if (!job || job.running) return;
  job.running=true;
  try {
    retryLocal(job.operation);
    clearTimeout(job.timer);
    queue.delete(name);
  } catch {
    // Keep the event loop alive for the five bounded delays (385 ms in
    // total). After that, only a later foreground access retries the job.
    if (!job.timer && job.attempt<delays.length) {
      job.timer=setTimeout(()=>{
        job.timer=undefined;
        retryPending(queue,name);
      },delays[job.attempt++]);
    }
  } finally { job.running=false; }
}
function persist(queue,name,operation) {
  if(!queue.has(name))queue.set(name,{operation,attempt:0});
  retryPending(queue,name);
}
function matches(file,identity) {
  const current=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
  if (!current?.isFile()) return false;
  if (identity.nonce) return current.size===BigInt(identity.nonce.length) && fs.readFileSync(file,"utf8")===identity.nonce;
  return current.dev===identity.dev && current.ino===identity.ino && current.birthtimeNs===identity.birthtimeNs;
}
function cleanup(file,identity) {
  if (!identity)return;
  persist(pendingCleanup,file,()=>{if(matches(file,identity))fs.unlinkSync(file)});
}
function createExclusive(file) {
  const fd=fs.openSync(file,"wx",0o600);
  try {
    return {fd,identity:retryLocal(()=>fs.fstatSync(fd,{bigint:true}))};
  } catch (error) {
    // We own the open descriptor, not necessarily the name any more.
    // Recover its identity before closing, even after an initial EIO.
    let identity;
    try { identity=fs.fstatSync(fd,{bigint:true}); }
    catch {
      const nonce=randomUUID();
      try { fs.writeFileSync(fd,nonce);identity={nonce}; } catch { /* No proof to unlink by name. */ }
    }
    try { fs.closeSync(fd); } catch { /* Keep the original error. */ }
    cleanup(file,identity);
    throw error;
  }
}

// A delayed receipt and a user decision can touch the same file. Keep the
// exact original with each read, including the first confirmed absence.
function reportFile(home) {
  const file = path.join(home,"reports.json");
  const lock = file+".lock";
  const originals = new WeakMap();
  // If another writer restores a pre-claim snapshot, it no longer contains
  // the deduplication ID. Refuse replay across restarts without editing it.
  const marker = id => file+"."+createHash("sha256").update(id).digest("hex")+".unconfirmed";
  function block(id) {
    const name=marker(id);
    persist(pendingBlocks,name,()=>{
      try { fs.writeFileSync(name,"",{flag:"wx",mode:0o600,flush:true}); }
      catch (e) { if(e.code!=="EEXIST")throw e; }
    });
  }
  function flushBlocks() {
    for (const name of pendingBlocks.keys())if(name.startsWith(file+"."))retryPending(pendingBlocks,name);
  }
  function blocked(id) {
    const name=marker(id);
    retryPending(pendingBlocks,name);
    return pendingBlocks.has(name)||!!fs.lstatSync(name,{throwIfNoEntry:false});
  }
  let known = false;
  function read() {
    retryPending(pendingCleanup,lock);
    const st = fs.lstatSync(file,{throwIfNoEntry:false});
    if (!st && !known && !fs.lstatSync(file+".tmp",{throwIfNoEntry:false})) return null;
    if (!st?.isFile() || st.nlink !== 1) throw Error("战报记录不可用");
    known = true;
    return fs.readFileSync(file);
  }
  function load() {
    const bytes = read();
    const state = bytes === null ? {auto:true} : parse(bytes).root;
    if (typeof state.auto !== "boolean") throw Error("战报推送设置无效");
    originals.set(state,bytes);
    return state;
  }
  // Only synchronous operations run under the lock. A submission can
  // start a request here, but must wait for its response after unlocking.
  function withLock(operation) {
    retryPending(pendingCleanup,lock);
    let owner;
    try { owner=createExclusive(lock); }
    catch (error) {
      if (error.code==="EEXIST") throw Object.assign(Error("战报记录正在保存"),{code:"EBUSY",lockBusy:true});
      throw error;
    }
    try {
      return operation(()=>{
        if (!matches(lock,owner.identity)) throw Error("战报锁文件已更改");
      });
    } finally {
      try { fs.closeSync(owner.fd); } catch { /* The replacement may already be committed. */ }
      cleanup(lock,owner.identity);
    }
  }
  function verify(check,startPost) {
    return withLock(assertOwner=>{
      const result=check();
      assertOwner();
      if(!result)startPost?.();
      return result;
    });
  }
  function save(patch,current=load()) {
    retryPending(pendingCleanup,lock);
    flushBlocks();
    const original = originals.get(current);
    if (original === undefined) throw Error("缺少战报记录原件");
    const next = {...current,...patch};
    const bytes=Buffer.from(JSON.stringify(next));
    // Use the same strict reader and value limit as load(), before staging.
    parse(bytes);
    const staged = file+"."+randomUUID()+".tmp";
    let committed=false;
    const {fd:output,identity:stagedId}=createExclusive(staged);
    try {
      try {
        fs.writeFileSync(output,bytes);
        fs.fsyncSync(output);
      } catch (error) {
        try { fs.closeSync(output); } catch { /* Keep the original error. */ }
        throw error;
      }
      fs.closeSync(output);
      withLock(assertOwner=>{
        const latest = read();
        if (original === null ? latest !== null : !original.equals(latest))
          throw Error("战报记录已更改，请重新读取");
        assertOwner();
        if (!matches(staged,stagedId)) throw Error("战报暂存文件已更改");
        fs.renameSync(staged,file);
        committed=true;
      });
    } finally {
      if(!committed)cleanup(staged,stagedId);
    }
    known = true;
    return next;
  }
  return {load,save,verify,block,blocked,flushBlocks};
}

module.exports = {reportFile};
