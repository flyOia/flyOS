"use strict";

const fs = require("node:fs");
const {parse} = require("../strict-json.cjs");
const {isDeepStrictEqual} = require("node:util");

const problem = "无法读取 MAA 队列历史或请求记录，请检查本地数据";
const validId = value => typeof value === "string" && value.trim().length > 0;
const validRequest = value => typeof value === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(value);
// Local task/day keys cannot be supplied as Mobile request IDs.
const validTrigger = key => typeof key === "string" && /^\d{4}-\d\d-\d\d:[a-f0-9]{64}$/.test(key);
const validTime = value => typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);

// The probe shares the actual queue parser. It never starts a worker, writes
// back interrupted rounds, or creates missing directories during an update.
function readState(file) {
  try {
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!stat)return null;
    if(!stat.isFile() || stat.nlink!==1)throw Error();
    // Reject duplicate keys (including escaped aliases) before a later
    // occurrence can replace an admission or a request map.
    // The queue also compares this snapshot with ordinary structured clones
    // at handoff. Normalize the strict parser's null-prototype objects.
    const {history,pending,requests,dailyReceipts}=structuredClone(parse(fs.readFileSync(file)).root);
    if(!Array.isArray(history)||!Array.isArray(pending)||!Array.isArray(requests))throw Error();
    const ids=new Set(),keys=new Set();
    for(const row of [...history,...pending]){
      if(!validId(row?.id)||!validId(row.title)||ids.has(row.id))throw Error();
      ids.add(row.id);
    }
    // Older records have no independent cleanup phase. Never infer an
    // unfinished shutdown from an inconsistent or malformed new record.
    for(const row of history){
      if(row.cleanup===undefined)continue;
      if(!["pending","unknown","none","reused","closed","failed"].includes(row.cleanup)||
         !Number.isFinite(row.ended)||!validId(row.status)||
         (["closed","failed"].includes(row.cleanup)?row.closed!==(row.cleanup==="closed"):row.closed!==undefined))
        throw Error();
    }
    for(const pair of requests){
      if(!Array.isArray(pair)||pair.length!==2||!validRequest(pair[0])||
          !validId(pair[1])||keys.has(pair[0]))throw Error();
      // Request IDs outlive the shorter history and can cover standalone launches.
      keys.add(pair[0]);
    }
    if(dailyReceipts===undefined)return {history,pending,requests};
    if(!Array.isArray(dailyReceipts))throw Error();
    const rounds=new Set();
    for(const pair of dailyReceipts){
      if(!Array.isArray(pair)||pair.length!==2)throw Error();
      const [key,receipt]=pair;
      if(!validTrigger(key)||keys.has(key)||!validId(receipt?.id)||rounds.has(receipt.id)||
         !validTime(receipt.at)||!["定时","电脑"].includes(receipt.source))throw Error();
      keys.add(key);
      rounds.add(receipt.id);
    }
    return {history,pending,requests,dailyReceipts};
  } catch (error) {
    throw Object.assign(Error(problem),{code:error.code});
  }
}

// During a switch the only writer is paused. A syntactically valid empty
// queue must not erase previously accepted IDs or historical results.
function verifyState(file,expected) {
  const current=readState(file);
  if(expected!==undefined&&!isDeepStrictEqual(current,expected))
    throw Error("MAA 队列历史或请求记录在切换期间发生变化");
  return current;
}

module.exports={readState,verifyState,validRequest,validTrigger,validTime,problem};
