"use strict";

const fs = require("node:fs"), path = require("node:path");
const {createHash,randomUUID} = require("node:crypto");
const {parse} = require("./maa-state.cjs");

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
    fs.writeFileSync(marker(id),"",{flag:"wx",mode:0o600,flush:true});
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
    const staged = file+"."+randomUUID()+".tmp";
    let fd,created=false;
    try {
      fs.writeFileSync(staged,JSON.stringify(next),{flag:"wx",mode:0o600,flush:true});
      created=true;
      // Serialize the comparison and replacement across service instances.
      // Only the holder may remove the lock. Storage retries handle EBUSY.
      try { fd=fs.openSync(lock,"wx",0o600); }
      catch (error) {
        if (error.code==="EEXIST") throw Object.assign(Error("战报记录正在保存"),{code:"EBUSY"});
        throw error;
      }
      const latest = read();
      if (original === null ? latest !== null : !original.equals(latest))
        throw Error("战报记录已更改，请重新读取");
      fs.renameSync(staged,file);
    } catch (error) {
      if (created || error.code !== "EEXIST") {
        try { fs.unlinkSync(staged); } catch { /* Preserve the write error. */ }
      }
      throw error;
    } finally {
      if (fd!==undefined) {
        try { fs.closeSync(fd); }
        finally { fs.unlinkSync(lock); }
      }
    }
    known = true;
    return next;
  }
  return {load,save,block,blocked};
}

module.exports = {reportFile};
