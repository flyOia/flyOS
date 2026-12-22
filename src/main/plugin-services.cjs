// Only packaged integrations can declare a background service. Never load host code from an imported plugin.
const fs=require("node:fs"), path=require("node:path"), {spawn}=require("node:child_process");
const {read}=require("./plugins.cjs");
const builtins=new Map();
const examples=path.join(__dirname,"../../examples");
for(const name of fs.readdirSync(examples)){
  const dir=path.join(examples,name);
  const file=path.join(dir,"manifest.json");
  if(!fs.existsSync(file))continue;
  const m=JSON.parse(fs.readFileSync(file,"utf8").replace(/^\uFEFF/,""));
  if(!m.bundled)continue;
  const a=read(dir);
  builtins.set(a.id,{...a,meta:m.bundled});
}
function packaged(a){
  const b=builtins.get(a.id);
  return b && (b.digest===a.digest || b.meta.compatible?.includes(a.digest))?b:null;
}
function attach(a){
  const b=packaged(a);
  if(!b)return a;
  // The installed files and their exact approval digest still control activation.
  return {...a,name:b.name,version:b.version,widgets:b.widgets,icon:b.icon,meta:b.meta};
}
function setup(root){
  for(const a of builtins.values()){
    const target=path.join(root,a.id);
    if(!fs.existsSync(target))fs.cpSync(a.dir,target,{recursive:true});
  }
}
function launcher(target){
  return [...builtins.values()].find(a=>a.meta.launcher&&target==="@"+a.id)?.meta.launcher;
}
function manager(home,prefs,save,warn){
  const running=new Map();
  const options=prefs.pluginServices??={};
  for(const a of builtins.values()){
    const old=a.meta.service?.previousSetting;
    if(old&&typeof prefs[old]==="boolean"){
      options[a.id]??=prefs[old];
      delete prefs[old];
      save();
    }
  }
  function state(a){
    const config=a.meta?.service;
    if(!config)return;
    return {label:config.label,active:options[a.id]??true};
  }
  function set(a,value){
    if(!state(a))throw Error("插件无此设置");
    options[a.id]=!!value;
    save();
  }
  function stop(id,disable){
    const p=running.get(id);
    if(!p)return;
    running.delete(id);
    p.stdin.end(disable?"disable\n":"");
    const timer=setTimeout(()=>{if(p.exitCode===null)p.kill()},3000);
    timer.unref();
    p.once("exit",()=>clearTimeout(timer));
  }
  function sync(registry,enabled){
    for(const [id] of running){
      const a=registry[id];
      if(!a||!enabled(a)||!state(a)?.active)stop(id,true);
    }
    for(const a of Object.values(registry)){
      if(!enabled(a)||!state(a)?.active||running.has(a.id))continue;
      const b=packaged(a);
      if(!b)continue;
      const p=spawn("python",["-B","-u",path.join(b.dir,b.meta.service.entry),home],{
        cwd:b.dir,windowsHide:true,stdio:["pipe","pipe","ignore"]
      });
      running.set(a.id,p);
      p.stdin.on("error",()=>{});
      p.on("error",()=>{});
      p.stdout.on("data",buf=>{
        if(running.get(a.id)===p&&buf.toString().trim()==="unavailable")
          warn(a.name+" 数据暂不可用","插件会自动重试。");
      });
      p.once("close",()=>{
        if(running.get(a.id)!==p)return;
        warn(a.name+" 后台服务中断","请检查 Python 环境，稍后自动重试。");
        setTimeout(()=>{if(running.get(a.id)===p)running.delete(a.id)},60000).unref();
      });
    }
  }
  return {state,set,sync,close(){for(const id of running.keys())stop(id,false)}};
}
module.exports={attach,setup,launcher,manager,provider:a=>packaged(a)||a};

