"use strict";

const fs = require("node:fs");
const {parseData} = require("../strict-json.cjs");
const {isDeepStrictEqual} = require("node:util");

const problem = "无法读取 MAA 队列历史或请求记录，请检查本地数据";
const validId = value => typeof value === "string" && value.trim().length > 0;
const validRequest = value => typeof value === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(value);
// Local task/day keys cannot be supplied as Mobile request IDs.
const validTrigger = key => typeof key === "string" && /^\d{4}-\d\d-\d\d:[a-f0-9]{64}$/.test(key);
const validTime = value => typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);

// 3000 detailed rounds plus the two 10000-entry receipt tables can exceed
// the generic document limit. Leave space for already admitted jobs to end.
const maxValues=1000000, reserve=100000;
function parseQueue(bytes,admission=false){
  return parseData(bytes,admission?maxValues-reserve:maxValues);
}
function decode(bytes,admission=false) {
  const {history,pending,requests,dailyReceipts}=parseQueue(bytes,admission);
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
}

// Check the exact serialization, including escaped keys, before allowing
// the caller to write a temp file or publish any request ID in memory.
function validateCandidate(bytes,admission=false) {
  try { decode(Buffer.from(bytes),admission); }
  catch (error) {
    if(error.code==="JSON_LIMIT")throw Object.assign(
      Error("MAA 队列容量不足，已保留历史和请求记录，未写入本次变更"),{code:"QUEUE_CAPACITY"});
    throw Error(problem);
  }
}

function readBytes(file){
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat)return null;
  if(!stat.isFile() || stat.nlink!==1)throw Error(problem);
  return fs.readFileSync(file);
}
function readState(file) {
  try {
    const raw=readBytes(file);
    // Normalize null-prototype records for comparison across a handoff.
    return raw===null?null:structuredClone(decode(raw));
  } catch (error) {
    throw Object.assign(Error(problem),{code:error.code});
  }
}

// Always re-read the bytes. An exact match to a validated snapshot avoids
// parsing a large unchanged history twice per checkpoint. Legacy formatting
// still goes through the same full validator.
function comparable(file,previous,candidate){
  const raw=readBytes(file);
  if(raw===null)return "null";
  if(raw.equals(Buffer.from(candidate)))return candidate;
  if(previous && previous!=="null" && raw.equals(Buffer.from(previous)))return previous;
  return JSON.stringify(decode(raw));
}

// During a switch the only writer is paused. A syntactically valid empty
// queue must not erase previously accepted IDs or historical results.
function verifyState(file,expected) {
  const current=readState(file);
  if(expected!==undefined&&!isDeepStrictEqual(current,expected))
    throw Error("MAA 队列历史或请求记录在切换期间发生变化");
  return current;
}

module.exports={readState,verifyState,validateCandidate,comparable,parseQueue,validRequest,validTrigger,validTime,problem};
