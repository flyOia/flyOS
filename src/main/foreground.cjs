const {spawn}=require("node:child_process");
const path=require("node:path");
const fs=require("node:fs");
let pending;

// Only interactive launches reuse and activate windows. Scheduled tasks keep their normal behavior.
module.exports=function foreground(target,appId,open){
  pending?.kill();
  pending=null;
  if(process.platform!=="win32")return open();
  let mode=appId?"app":null;
  if(!mode && path.isAbsolute(target)){
    const stat=fs.statSync(target,{throwIfNoEntry:false});
    if(stat?.isDirectory())mode="folder";
    else if(stat?.isFile() && /\.exe$/i.test(target))mode="exe";
  }
  if(!mode)return open();
  return new Promise((resolve,reject)=>{
    const child=pending=spawn("python",["-B",path.join(__dirname,"foreground.py"),mode,appId||path.normalize(target)],
      {windowsHide:true,stdio:["pipe","pipe","ignore"]});
    let handled=false;
    const timer=setTimeout(()=>child.kill(),10000);
    function result(line){
      if(handled)return;
      handled=true;
      if(pending!==child || line==="focused"){resolve();return;}
      Promise.resolve().then(open).then(()=>{
        if(child.stdin.writable)child.stdin.end("started\n");
        resolve();
      },error=>{child.kill();reject(error)});
    }
    child.stdin.on("error",()=>{});
    require("node:readline").createInterface({input:child.stdout}).once("line",result);
    child.once("error",()=>result());
    child.once("close",()=>{
      clearTimeout(timer);
      result();
      if(pending===child)pending=null;
    });
  });
};
