const {spawn}=require("node:child_process");
const path=require("node:path");
const readline=require("node:readline");
module.exports=function desktopEvents(showHome,hide){
  let child,closed=false,retry;
  function start(){
    const p=child=spawn("python",["-B","-u",path.join(__dirname,"desktop_events.py")],
      {cwd:__dirname,windowsHide:true,stdio:["pipe","pipe","ignore"]});
    p.stdin.on("error",()=>{});
    const lines=readline.createInterface({input:p.stdout});
    lines.on("line",line=>{
      if(closed||child!==p)return;
      if(line==="home")showHome();
      if(line==="hide")hide();

    });
    p.on("error",()=>{});
    p.once("close",()=>{
      lines.close();
      if(!closed&&child===p){
        child=null;
        retry=setTimeout(start,15000);
      }
    });

  }
  start();
  return {

    close(){closed=true;clearTimeout(retry);child?.stdin.end()}
  };
};

