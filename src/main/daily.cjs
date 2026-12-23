const path=require("node:path"),fs=require("node:fs"),{randomUUID}=require("node:crypto");
const allowed=/\.(exe|lnk|bat|cmd|py|pyw|ps1)$/i;
const pad=n=>String(n).padStart(2,"0");
function date(d){
  return [d.getFullYear(),pad(1+d.getMonth()),pad(d.getDate())].join("-");
}
function clock(d){return pad(d.getHours())+":"+pad(d.getMinutes())}
module.exports=function daily({home,load,write,run,report,send,logDir,now=()=>new Date()}){
  const file=path.join(home,"daily.json");
  let tasks=load(file,[]);
  if(!Array.isArray(tasks))throw Error("每日任务配置无效");
  const journal=logDir&&path.join(logDir,"scheduler.log")
  let previous,beat
  function audit(event,t,detail=""){
    if(!journal)return
    try{
      const stamp=now()
      const line=[date(stamp),clock(stamp)+":"+pad(stamp.getSeconds()),event,t?.id,t?.at,detail].filter(Boolean).join(" ")
      fs.appendFileSync(journal,line+"\n")
    }catch(e){console.error("scheduler log",e.message)}
  }
  audit("调度器启动",null,"PID="+process.pid)
  function editStamp(){
    const d=now()
    return date(d)+" "+clock(d)
  }
  function save(next){
    write(file,next);
    tasks=next;
    send({tasks});
    return tasks;
  }
  function edit({op,id,at,target}){
    if(op==="add"||op==="time"){
      if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(at))throw Error("请选择时间");
    }
    if(op==="add"){
      if(!path.isAbsolute(target)||!allowed.test(target)||!fs.statSync(target).isFile())throw Error("请选择应用或脚本");
      return save([...tasks,{id:randomUUID(),target,at,enabled:true,changed:editStamp()}]);
    }
    if(op==="delete")return save(tasks.filter(t=>t.id!==id));
    if(op==="toggle"||op==="time")return save(tasks.map(t=>t.id!==id?t:
      op==="toggle"?{...t,enabled:!t.enabled,changed:editStamp(),missed:null}:{...t,at,changed:editStamp(),missed:null}));
    throw Error("未知操作");
  }
  async function tick(){
    const d=now(),day=date(d);
    if(previous&&d-previous>45000)audit("检查中断",null,"上次检查 "+date(previous)+" "+clock(previous)+" 间隔 "+Math.round((d-previous)/1000)+" 秒")
    previous=d
    if(!beat||d-beat>=300000||d<beat){audit("调度心跳",null,"启用数="+tasks.filter(t=>t.enabled).length);beat=d}
    for(const t of tasks.slice()){
      if(t.enabled&&t.last!==day&&t.missed!==day&&clock(d)>t.at&&(!t.changed||t.changed<=day+" "+t.at)&&tasks.includes(t)){
        audit("错过执行时间，未补跑",t)
        save(tasks.map(a=>a.id===t.id?{...a,missed:day}:a))
        continue
      }
      if(!t.enabled||t.missed===day||t.last===day||t.at!==clock(d))continue;
      if(!tasks.includes(t))continue;
      const mark=status=>save(tasks.map(a=>a.id===t.id?{...a,last:day,status}:a));
      audit("按时触发",t);mark("正在启动");
      try{
        if(!allowed.test(t.target)||!path.isAbsolute(t.target)||!fs.existsSync(t.target))throw Error("文件不存在或不受支持");
        // A launch may be waiting for a runtime file. An edit cancels that wait.
        await run(t.target,()=>tasks.some(a=>a.id===t.id&&a.enabled&&a.target===t.target&&
          a.at===t.at&&a.last===day&&a.changed===t.changed));
        audit("启动已受理",t);mark("已启动 "+clock(d));
      }catch(e){
        audit("启动失败",t,e.message);mark("启动失败");
        report("每日任务启动失败",path.basename(t.target)+"\n"+e.message);
      }
    }
  }
  async function manual(target,launch){
    const d=now(),day=date(d)
    const t=tasks.find(a=>path.resolve(a.target).toLowerCase()===target.toLowerCase())
    const makeup=t?.enabled&&t.missed===day&&t.last!==day
    audit(makeup?"手动补跑":"手动执行",t)
    let result
    try{result=await launch()}catch(e){audit("手动启动失败",t,e.message);throw e}
    audit("手动启动已受理",t)
    if(makeup)save(tasks.map(a=>a===t?{...a,last:day,status:"手动补跑已启动 "+clock(d)}:a))
    return result
  }
  return {edit,tick,manual,audit,list:()=>tasks};
};
