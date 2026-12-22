const {spawn}=require("child_process");
const path=require("path");
const digest=process.env.FLYOS_HOMEWORK_DIGEST;
module.exports=function createHomeSync(changed, runner=spawn, clock=Date.now){
  let child=null, next=0, state="", current=null;
  function stop(){
    current=null; next=0; state="";
    if(child) child.stdin.end();
  }
  function update(plugin,manual=false){
    if(!plugin || plugin.id!=="homework" || plugin.digest!==digest){
      if(current)stop();
      return false;
    }
    current=plugin;
    if(child || (!manual && clock()<next))return true;
    const login=manual && state==="需要登录";
    const args=["-B","-X","utf8",path.join(__dirname,"homework.py"),"--managed"];
    if(login)args.push("--login");
    const proc=child=runner("python",args,{cwd:plugin.dir,windowsHide:true,stdio:["pipe","ignore","ignore"]});
    state=login?"等待登录":"同步中";
    proc.stdin.on("error",()=>{});
    const timer=setTimeout(()=>proc.kill(),login?540000:240000);
    function finish(code){
      if(proc!==child)return;
      clearTimeout(timer);
      child=null;
      if(!current)return;
      state=code===0?"自动同步":code===2?"需要登录":code===3?"已有同步窗口":"同步失败";
      next=clock()+(code===3?60000:900000);
      changed();
    }
    proc.once("error",()=>finish(1));
    proc.once("close",finish);
    changed();
    return true;
  }
  return {update,stop,status:()=>state};
};
