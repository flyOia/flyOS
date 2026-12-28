"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {parseArray} = require("./strict-json.cjs");

const validTime = value => typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
const validDay = value => typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
const transient = new Set(["EBUSY","EACCES","EPERM","EAGAIN","EINTR","EMFILE","ENFILE","ETXTBSY"]);

function decode(bytes) {
  const rows = parseArray(bytes), ids = new Set();
  for (const row of rows) {
    if (typeof row?.id !== "string" || !row.id.trim() || ids.has(row.id) ||
        typeof row.target !== "string" || !row.target || row.target.includes("\0") ||
        !validTime(row.at) || typeof row.enabled !== "boolean" ||
        (row.last != null && !validDay(row.last)) || (row.missed != null && !validDay(row.missed)) ||
        (row.changed != null && typeof row.changed !== "string") ||
        (row.revision != null && typeof row.revision !== "string") ||
        (row.status != null && typeof row.status !== "string")) throw Error("invalid daily task");
    if(row.occurrences!==undefined){
      if(!Array.isArray(row.occurrences)||row.occurrences.length>90)throw Error("invalid daily history");
      const days=new Set();
      for(const r of row.occurrences){
        if(!validDay(r?.day)||days.has(r.day)||(r.at!==""&&!validTime(r.at))||typeof r.status!=="string")
          throw Error("invalid daily receipt");
        days.add(r.day);
      }
    }
    ids.add(row.id);
  }
  return rows;
}

function createDailyStore(home, io = fs) {
  return createListStore(home,"daily.json",decode,io);
}

// One writer per list. Verify the original bytes again before committing.
function createListStore(home, name, decode, io = fs) {
  const file = path.join(home, name), temp = file + ".tmp";
  let original, first = true;
  function read() {
    const stat = io.lstatSync(file, {throwIfNoEntry:false});
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1) throw Error("invalid daily file");
    return io.readFileSync(file);
  }
  function load() {
    const initial = first;
    first = false;
    const bytes = read();
    if (bytes === null) {
      // An earlier read failure or an unfinished save isn't a new profile.
      if ((!initial && original !== null) || io.lstatSync(temp,{throwIfNoEntry:false}))
        throw Error("missing daily file");
      original = null;
      return [];
    }
    const rows = decode(bytes);
    original = bytes;
    return rows;
  }
  function verify() {
    const current = read();
    if (current === null ? original !== null : !original || !current.equals(original))
      throw Error("daily file changed");
  }
  function save(rows) {
    const bytes = Buffer.from(JSON.stringify(rows));
    decode(bytes);
    verify();
    if (original === null) {
      io.writeFileSync(file,bytes,{flag:"wx",mode:0o600,flush:true});
    } else {
      const existing = io.lstatSync(temp,{throwIfNoEntry:false});
      if (existing && (!existing.isFile() || existing.nlink !== 1)) throw Error("invalid staging file");
      io.writeFileSync(temp,bytes,{mode:0o600,flush:true});
      try {
        verify();
        io.renameSync(temp,file);
      } catch (error) {
        try { io.unlinkSync(temp); } catch {}
        throw error;
      }
    }
    original = bytes;
  }
  return {load,save,verify};
}

module.exports = {createDailyStore,createListStore,validTime,temporary:error=>transient.has(error?.code)};
