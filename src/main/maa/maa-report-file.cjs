"use strict";

const fs = require("node:fs"), path = require("node:path");
const {createHash,randomUUID} = require("node:crypto");
const {parse} = require("./maa-state.cjs");

// These synchronous operations must finish before the next submission.
// Never retry a replacement, only cleanup or exclusive marker creation.
function retryLocal(operation) {
  for(let attempt=0;;attempt++){
    try { return operation(); }
    catch(error) {
      if(attempt===3 || !["EBUSY","EPERM","EACCES","EINTR","EAGAIN"].includes(error.code))throw error;
    }
  }
}
function matches(file,identity) {
  const current=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
  return current?.isFile() && current.dev===identity.dev && current.ino===identity.ino;
}
function cleanup(file,identity) {
  if (!identity)return;
  try { retryLocal(()=>{if(matches(file,identity))fs.unlinkSync(file)}); }
  catch { /* Preserve the commit result or the original write error. */ }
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
    retryLocal(()=>fs.writeFileSync(marker(id),"",{flag:"wx",mode:0o600,flush:true}));
  }
  function blocked(id) {
    return !!fs.lstatSync(marker(id),{throwIfNoEntry:false});
  }
  let known = false;
  function read() {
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
  function save(patch,current=load()) {
    const original = originals.get(current);
    if (original === undefined) throw Error("缺少战报记录原件");
    const next = {...current,...patch};
    const bytes=Buffer.from(JSON.stringify(next));
    // Use the same strict reader and value limit as load(), before staging.
    parse(bytes);
    const staged = file+"."+randomUUID()+".tmp";
    let fd,lockId,stagedId,committed=false;
    try {
      const output=fs.openSync(staged,"wx",0o600);
      try {
        stagedId=retryLocal(()=>fs.fstatSync(output,{bigint:true}));
        fs.writeFileSync(output,bytes);
        fs.fsyncSync(output);
      } catch (error) {
        try { fs.closeSync(output); } catch { /* Keep the original error. */ }
        throw error;
      }
      fs.closeSync(output);
      // Serialize the comparison and replacement across service instances.
      // Only the holder may remove the lock. Storage retries handle EBUSY.
      try { fd=fs.openSync(lock,"wx",0o600); }
      catch (error) {
        if (error.code==="EEXIST") throw Object.assign(Error("战报记录正在保存"),{code:"EBUSY"});
        throw error;
      }
      lockId=retryLocal(()=>fs.fstatSync(fd,{bigint:true}));
      const latest = read();
      if (original === null ? latest !== null : !original.equals(latest))
        throw Error("战报记录已更改，请重新读取");
      if (!matches(lock,lockId) || !matches(staged,stagedId))throw Error("战报暂存或锁文件已更改");
      fs.renameSync(staged,file);
      committed=true;
    } finally {
      if (fd!==undefined) {
        try { fs.closeSync(fd); } catch { /* The replacement may already be committed. */ }
        cleanup(lock,lockId);
      }
      if(!committed)cleanup(staged,stagedId);
    }
    known = true;
    return next;
  }
  return {load,save,block,blocked};
}

module.exports = {reportFile};
