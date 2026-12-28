"use strict";
const fs=require("node:fs"),path=require("node:path"),{randomUUID}=require("node:crypto");

// The agenda has its own durable delivery key. The ordinary inbox scanner
// picks up the same JSON format as all other desktop reminders.
module.exports=function agendaInbox(home,scan) {
  const dir=path.join(home,"inbox");
  function file(key){
    if(!/^[a-f0-9]{32}$/.test(key))throw Error("提醒编号无效");
    return path.join(dir,key+".json");
  }
  function received(key){
    const stat=fs.lstatSync(file(key),{throwIfNoEntry:false});
    return !!stat?.isFile()&&stat.nlink===1;
  }
  function enqueue(key,title,body){
    const dest=file(key);
    if(received(key))return;
    const temp=path.join(dir,randomUUID()+".tmp");
    let publishing=false;
    try{
      fs.writeFileSync(temp,JSON.stringify({app:"flyOS",title,body}),{flag:"wx",mode:0o600,flush:true});
      publishing=true;
      fs.renameSync(temp,dest);
    }catch{
      // If the rename may already have happened, never infer non-delivery
      // from a missing destination. The user might have acknowledged it.
      const notWritten=!publishing||fs.existsSync(temp);
      try{fs.unlinkSync(temp)}catch{}
      throw Object.assign(Error("无法确认提醒已写入收件箱"),{notWritten});
    }
    // A popup error does not undo the committed inbox item.
    try{scan()}catch{}
  }
  return {enqueue,received};
};
