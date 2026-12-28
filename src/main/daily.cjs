const path=require("node:path"),fs=require("node:fs"),{randomUUID,createHash}=require("node:crypto");
const allowed=/\.(exe|lnk|bat|cmd|py|pyw|ps1)$/i;
const pad=n=>String(n).padStart(2,"0");
function date(d){
  return [d.getFullYear(),pad(1+d.getMonth()),pad(d.getDate())].join("-");
}
function clock(d){return pad(d.getHours())+":"+pad(d.getMinutes())}
const {setTimeout:delay}=require("node:timers/promises");
const {createDailyStore,validTime,temporary}=require("./daily-store.cjs");
const retryDelays=[80,240,600,1200];
// These rows are for the calendar only. The scheduler continues to gate
// work on last, missed and the original durable admission receipts.
function remember(task,day,at,status){
  const entries=new Map((task.occurrences||[]).map(row=>[row.day,row]));
  if(task.last&&!entries.has(task.last)&&task.status){
    const clock=task.status.match(/^(?:手动补跑)?已启动 (\d\d:\d\d)$/)?.[1];
    entries.set(task.last,{day:task.last,at:validTime(clock)?clock:"",status:task.status});
  }
  entries.set(day,{day,at:validTime(at)?at:"",status});
  return [...entries.values()].sort((a,b)=>a.day.localeCompare(b.day)).slice(-90);
}
function triggerKey(id,day){
  return day+":"+createHash("sha256").update(id).digest("hex");
}
module.exports=function daily({home,run,report,send,logDir,lookup=()=>null,now=()=>new Date(),store=createDailyStore(home)}){
  let tasks=[],issue="",transient=false,recovering,closed=false;
  // The scheduler keeps known outcomes through a configuration reload.
  // For MAA, the queue is also authoritative after a process restart.
  const receipts=new Map();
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
  function publish(){
    send({tasks,dailyIssue:issue});
  }
  function unavailable(error,saving=false){
    transient=temporary(error);
    const message=saving?"每日任务未保存。请核对 daily.json 是否已被修改或占用，再重新读取。":
      transient?"daily.json 暂不可读，已暂停每日任务。请检查文件占用或访问权限。":
      "daily.json 缺失或内容无效，已暂停每日任务。请保留原件并恢复有效配置。";
    if(issue!==message){
      issue=message;
      audit(message);
      publish();
    }
  }
  // Keep an in-flight entry until its callback settles, even if a later
  // edit invalidates it. Restoring a prior copy cannot revive that attempt.
  const pending=new Map();
  let byId=new Map();
  function sameTask(row,task){
    return row?.id===task.id && row.enabled && row.target===task.target &&
      row.at===task.at && row.changed===task.changed && row.revision===task.revision;
  }
  function install(rows){
    tasks=rows;
    byId=new Map(rows.map(row=>[row.id,row]));
    for(const ticket of pending.values()){
      if(!sameTask(byId.get(ticket.task.id),ticket.task))ticket.cancelled=true;
    }
  }
  function gate(task,day,at,kind){
    const key=triggerKey(task.id,day);
    const ticket={task,cancelled:false};
    pending.set(key,ticket);
    const due=()=>{
      if(closed||ticket.cancelled||pending.get(key)!==ticket)return false;
      // Startup, a version change or an I/O retry can delay this check.
      // Refresh the snapshot only if storage no longer matches it.
      if(issue){
        if(!transient||!read())return false;
      }else{
        try{store.verify()}catch{if(!read())return false}
      }
      const row=byId.get(task.id);
      return !ticket.cancelled && sameTask(row,task) &&
        (kind!=="makeup" || (row.missed===day && row.last!==day && date(now())===day));
    };
    due.trigger=Object.freeze({key,at,kind});
    return Object.freeze(due);
  }
  function statusFor(receipt){
    return (receipt.source==="电脑"?"手动补跑已启动 ":"已启动 ")+receipt.at;
  }
  function reconcile(rows){
    const today=date(now());
    let changed=false;
    const next=rows.map(t=>{
      let receipt=receipts.get(t.id);
      if(receipt?.target!==t.target)receipt=null;
      // A restart can also occur after midnight, with yesterday's receipt
      // still missing. Never apply it to a later day's trigger.
      const dates=[today];
      if(t.last&&t.last<today&&t.status==="正在启动")dates.push(t.last);
      if(t.missed&&t.missed<today&&(!t.last||t.missed>t.last))dates.push(t.missed);
      for(const day of dates){
        const found=lookup(t.target,triggerKey(t.id,day));
        if(!found)continue;
        if(!receipt||day>=receipt.day)receipt={day,at:found.at,target:t.target,status:statusFor(found),roundId:found.id};
        break;
      }
      if(!receipt||(t.last&&t.last>receipt.day))return t;
      const {day,status,roundId}=receipt;
      if(t.last===day&&t.status===status&&t.roundId===roundId&&t.missed!==day)return t;
      changed=true;
      const updated={...t,last:day,status,occurrences:remember(t,day,receipt.at,status)};
      if(roundId)updated.roundId=roundId;
      else delete updated.roundId;
      if(t.missed===day)updated.missed=null;
      return updated;
    });
    return changed?next:rows;
  }
  function read(initial=false){
    let restored;
    try{restored=store.load()}
    catch(error){unavailable(error);return false}
    const repaired=reconcile(restored);
    if(repaired!==restored){
      try{store.save(repaired)}
      catch(error){unavailable(error,true);return false}
    }
    install(repaired);
    issue="";
    transient=false;
    if(!initial)publish();
    return true;
  }
  read(true);
  async function recover(){
    for(const ms of [0,...retryDelays]){
      if(ms)await delay(ms);
      if(closed)return false;
      if(!issue||read())return true;
      if(!transient)break;
    }
    return false;
  }
  function retry(){
    if(!recovering)recovering=recover().finally(()=>{recovering=undefined});
    return recovering;
  }
  function requireReady(){
    if(issue)throw Error(issue);
    if(closed)throw Error("调度器已退出");
  }
  function save(next){
    requireReady();
    try{store.save(next)}
    catch(error){unavailable(error,true);throw Error(issue)}
    install(next);
    publish();
    return tasks;
  }
  async function record(task,day,status,result,at){
    const roundId=typeof result?.id==="string"?result.id:undefined;
    const prior=receipts.get(task.id);
    if(!prior||prior.target!==task.target||prior.day<=day)receipts.set(task.id,{day,at:result?.existing?result.at:at,target:task.target,status,roundId});
    const next=reconcile(tasks);
    if(next===tasks||closed)return;
    // Update the visible receipt even if its local copy cannot be saved.
    // Only the file transaction is retryable. Never call run/launch again.
    install(next);
    if(!issue){
      try{save(next);return}
      catch{ /* save already recorded the storage problem */ }
    }
    publish();
    if(transient)await retry();
  }
  function edit({op,id,at,target}){
    requireReady();
    if(op==="add"||op==="time"){
      if(!validTime(at))throw Error("请选择时间");
    }
    if(op==="add"){
      if(!path.isAbsolute(target)||!allowed.test(target)||!fs.statSync(target).isFile())throw Error("请选择应用或脚本");
      return save([...tasks,{id:randomUUID(),target,at,enabled:true,changed:editStamp()}]);
    }
    if(op==="delete")return save(tasks.filter(t=>t.id!==id));
    if(op==="toggle"||op==="time"){
      const edit={changed:editStamp(),revision:randomUUID(),missed:null};
      return save(tasks.map(t=>t.id!==id?t:{...t,...edit,...(op==="toggle"?{enabled:!t.enabled}:{at})}));
    }
    throw Error("未知操作");
  }
  async function dispatch(task,day,at,due){
    audit("按时触发",task);
    let outcome,result;
    try{
      const {target}=task;
      if(!allowed.test(target)||!path.isAbsolute(target)||!fs.existsSync(target))throw Error("文件不存在或不受支持");
      result=await run(target,due);
      audit("启动已受理",task);
      outcome=result?.existing?statusFor(result):"已启动 "+at;
    }catch(e){
      audit("启动失败",task,e.message);
      outcome=e.code==="MAA_SCHEDULE_NOT_SENT"?e.message:"启动失败";
      report("每日任务启动失败",path.basename(task.target)+"\n"+e.message);
    }
    await record(task,day,outcome,result,at);
  }

  // Hand off all due tasks in order. A slow acknowledgement must not
  // prevent the next task from registering in its scheduled minute.
  function scan(admissions){
    const d=now(),day=date(d),at=clock(d);
    if(previous&&d-previous>45000)audit("检查中断",null,"上次检查 "+date(previous)+" "+clock(previous)+" 间隔 "+Math.round((d-previous)/1000)+" 秒")
    previous=d
    if(!beat||d-beat>=300000||d<beat){audit("调度心跳",null,"启用数="+tasks.filter(t=>t.enabled).length);beat=d}
    const repaired=reconcile(tasks);
    if(repaired!==tasks)save(repaired);
    for(const original of tasks.slice()){
      if(closed||issue)return;
      const t=byId.get(original.id);
      if(!sameTask(t,original)||t.last===day||t.missed===day||at<t.at)continue;
      const key=triggerKey(t.id,day);
      if(pending.has(key))continue;
      if(at>t.at){
        if(!t.changed||t.changed<=day+" "+t.at){
          save(tasks.map(a=>a.id===t.id?{...a,missed:day,occurrences:remember(a,day,a.at,"已错过")}:a));
          audit("错过执行时间，未补跑",t);
        }
        continue;
      }
      const triggered={...t,last:day,status:"正在启动",occurrences:remember(t,day,at,"正在启动")};
      delete triggered.roundId;
      save(tasks.map(a=>a.id===t.id?triggered:a));
      const due=gate(triggered,day,at,"scheduled");
      admissions.push(dispatch(triggered,day,at,due).finally(()=>pending.delete(key)));
    }
  }

  async function tick(){
    const admissions=[];
    try{
      for(let attempt=0;!closed;attempt++){
        if(issue&&(!transient||!await retry()))return;
        if(closed||issue)return;
        try{scan(admissions);return}
        catch(error){
          // Repair, missed and start markers share this bounded recovery.
          // Re-read and check the clock before a new admission.
          if(!issue)throw error;
          if(!transient||attempt>=retryDelays.length)return;
          await delay(retryDelays[attempt]);
        }
      }
    }finally{
      await Promise.all(admissions);
    }
  }

  async function manual(target,launch,intent){
    if(closed)throw Error("调度器已退出");
    const d=now(),day=date(d),at=clock(d);
    const matches=t=>path.resolve(t.target).toLowerCase()===path.resolve(target).toLowerCase();
    const missed=t=>matches(t)&&t.enabled&&t.missed===day&&t.last!==day;
    let task;
    if(intent===undefined){
      // Legacy callers may omit intent. An unreadable schedule is ambiguous.
      requireReady();
      const candidates=tasks.filter(missed);
      if(candidates.length>1)throw Error("请指定要补跑的每日任务");
      task=candidates[0];
    }else if(intent?.kind==="makeup"){
      requireReady();
      task=byId.get(intent.id);
      if(!task||!missed(task)||intent.day!==day||intent.at!==task.at||
          intent.changed!==task.changed||intent.revision!==task.revision)
        throw Error("补跑任务已变化或已受理，请重新核对");
    }else if(intent?.kind!=="manual")throw Error("未知的手动任务类型");
    async function start(due){
      audit(task?"手动补跑":"手动执行",task);
      try{
        const result=await launch(due);
        audit("手动启动已受理",task);
        return result;
      }catch(error){
        audit("手动启动失败",task,error.message);
        throw error;
      }
    }
    if(!task)return start();
    try{store.verify()}catch(error){unavailable(error);throw Error("每日任务暂时无法核对，补跑未提交")}
    const key=triggerKey(task.id,day);
    if(pending.has(key))throw Error("正在受理本次任务，请勿重复补跑");
    const due=gate(task,day,at,"makeup");
    try{
      const result=await start(due);
      await record(task,day,result?.existing?statusFor(result):"手动补跑已启动 "+at,result,at);
      if(issue)return {...result,dailyIssue:issue};
      return result;
    }finally{pending.delete(key)}
  }
  function ensure(target,at){
    requireReady();
    if(!tasks.some(t=>t.target.toLowerCase()===target.toLowerCase()))edit({op:"add",target,at});
  }
  async function reload(){
    if(closed)throw Error("调度器已退出");
    if(!issue&&read())return tasks;
    if(!await retry())throw Error(issue);
    requireReady();
    return tasks;
  }
  return {edit,ensure,tick,manual,audit,reload,list:()=>tasks,issue:()=>issue,close(){closed=true}};
};
