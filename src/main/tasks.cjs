"use strict";
// Sampling is background work. Only a manual refresh and finite queue jobs
// block a shutdown. Long-running station monitoring can be stopped directly.
function createTasks({queue, pending, related=()=>[], plugin, disable, changed, isEnabled}) {
  const refreshes=()=>[...pending,...related()].filter(([,job])=>job.manual);
  const stopping=new Map();
  function activity(){
    const rows=[];
    const q=queue();
    if(q?.busy()){
      const {current,waiting,closing,saving,storagePaused,readFault}=q.snapshot();
      const step=String(current?.step||"");
      const count=step.match(/(\d+)\s*\/\s*(\d+)/);
      rows.push({id:"maa",title:saving?(readFault?"正在重新读取队列":"正在重试保存队列"):storagePaused?"MAA 队列存储异常":closing?"正在关闭模拟器":[current?.title||"MAA 任务",step||current?.status].filter(Boolean).join(" · "),
        waiting:waiting.length,stopping:stopping.get("maa"),
        progress:count&&+count[2]?Math.round(100*+count[1]/+count[2]):undefined});
    }
    for(const [id] of refreshes())if(!rows.some(r=>r.id===id))
      rows.push({id,title:(plugin(id)?.name||id)+" 正在刷新",waiting:0,stopping:stopping.get(id)});
    return rows;
  }
  async function request({id,mode}={}){
    if(!["idle","after","now"].includes(mode)||typeof id!=="string"||!isEnabled(plugin(id)))
      throw Error("插件不可用或操作无效");
    if(stopping.has(id))throw Error("已在停用中");
    const busy=activity().find(r=>r.id===id);
    if(mode==="idle"&&busy)return busy;
    const digest=plugin(id).digest;
    stopping.set(id,mode);
    const q=id==="maa"?queue():null;
    try{
      changed();
      if(q?.busy()){
        await q.stop(mode==="now"?"now":"drain");
        const issue=q.storageProblem?.();
        if(issue)throw Error(issue);
      }
      const jobs=refreshes().filter(([key])=>key===id).map(([,job])=>job);
      if(mode==="now")for(const job of jobs)job.controller?.abort();
      if(jobs.length)await Promise.all(jobs.map(job=>job.done));
      if(plugin(id)?.digest!==digest||q?.busy())throw Error("状态已变化，请重新确认");
      await disable(id);
      return null;
    }finally{
      stopping.delete(id);
      q?.resume();
      changed();
    }
  }
  return {activity,request,stopping:id=>stopping.has(id)};
}
module.exports={createTasks};
