"use strict";
const fs=require("node:fs"),path=require("node:path");
const {parseData}=require("./strict-json.cjs");

// The agenda has its own durable delivery key. The ordinary inbox scanner
// picks up the same JSON format as all other desktop reminders.
module.exports=function agendaInbox(home,scan) {
  const dir=path.join(home,"inbox");
  function file(key){
    if(!/^[a-f0-9]{32}$/.test(key))throw Error("提醒编号无效");
    return path.join(dir,key+".json");
  }
  function received(key,title,body){
    // The scanner ignores corrupt files. A matching filename alone is
    // insufficient evidence, even after an interrupted write.
    try{
      const name=file(key),stat=fs.lstatSync(name);
      if(!stat.isFile()||stat.nlink!==1||!stat.size||stat.size>32768)return false;
      const value=parseData(fs.readFileSync(name),32);
      return value.app==="flyOS" && value.title===title && value.body===body &&
        typeof body==="string" && Object.keys(value).length===3;
    }catch{return false}
  }
  function enqueue(key,title,body){
    const dest=file(key);
    if(received(key,title,body))return;
    // Create exclusively so a conflicting file is never overwritten. The
    // in-process scanner only runs after this synchronous write finishes.
    let fd;
    try{
      fd=fs.openSync(dest,"wx",0o600);
      fs.writeFileSync(fd,JSON.stringify({app:"flyOS",title,body}));
      fs.fsyncSync(fd);
    }catch(error){
      // A conflicting or partially written file needs explicit reconciliation.
      const notWritten=fd===undefined && error.code!=="EEXIST" && !fs.existsSync(dest);
      throw Object.assign(Error("无法确认提醒已写入收件箱"),{notWritten});
    }finally{if(fd!==undefined)fs.closeSync(fd)}
    // A popup error does not undo the committed inbox item.
    try{scan()}catch{}
  }
  return {enqueue,received};
};
