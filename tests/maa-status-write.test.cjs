"use strict";

const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const {setTimeout:delay}=require("node:timers/promises");
const {createQueue}=require("../src/main/maa/queue.cjs");
const {projection}=require("../src/main/business.cjs");
const {quickActions}=require("../packages/flyos-mobile/ui/app.js");

// Both requests have been accepted and the first is running when we begin
// injecting faults. No real launcher, remote service or notification is used.
async function accepted(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-checkpoint-"));
  const layout={data:()=>home,plugins:path.join(home,"plugins")};
  const file=path.join(home,"maa-queue.json");
  const ready=Promise.withResolvers(),finish=Promise.withResolvers();
  const runs=[],reports=[],shutdowns=[];
  let digest="approved";
  const read=()=>JSON.parse(fs.readFileSync(file,"utf8"));
  const options={
    layout,allowed:()=>true,remote:{},digest:()=>digest,
    reports:{async round(row){
      reports.push([row.id,row.status]);
      return "模拟回执 "+row.id;
    }},
    runner:{
      async run(round,ctx){
        const {current}=queue.snapshot();
        runs.push(current.id);
        ctx.claim();
        if(runs.length===1){ready.resolve();await finish.promise;}
        return {state:"success"};
      },
      async shutdown(){shutdowns.push(true);return true},
    },
  };
  const queue=createQueue(options);
  t.after(()=>{finish.resolve();fs.rmSync(home,{recursive:true,force:true})});
  const first=await queue.submit({daily:true},{requestId:"admitted-one"});
  await ready.promise;
  const second=await queue.submit({daily:true},{source:"定时",requestId:"admitted-two"});
  const ids=[first.id,second.id];
  assert.deepEqual(read().pending.map(row=>row.id),ids);
  const stop=async()=>{
    finish.resolve();
    await queue.stop("drain");
    queue.resume();
  };
  async function verify(){
    assert.deepEqual(runs,ids);
    assert.deepEqual(reports,ids.map(id=>[id,"成功"]));
    assert.equal(shutdowns.length,1);
    assert.equal(queue.busy(),false);
    assert.equal(queue.storageProblem(),"");
    const state=read();
    assert.deepEqual(state.pending,[]);
    assert.deepEqual(state.requests,[["admitted-one",first.id],["admitted-two",second.id]]);
    const expected=[second.id,first.id].map(id=>[id,"成功","模拟回执 "+id]);
    const reopened=createQueue(options);
    for(const history of [queue.snapshot().history,state.history,reopened.snapshot().history])
      assert.deepEqual(history.map(r=>[r.id,r.status,r.report]),expected);
    for(const requestId of ["admitted-one","admitted-two"])
      await assert.rejects(reopened.submit({daily:true},{requestId}),/重复/);
    assert.equal(runs.length,2);
  }
  return {file,queue,ids,runs,reports,shutdowns,read,stop,finish,verify,authorize:value=>{digest=value}};
}

// Identify execution, cleanup and delivery by persisted contents. Other
// tests inject at a particular file operation (numeric index).
const phases=["首轮结果","首轮复用","首轮战报","次轮开始","次轮结果","次轮关机","次轮战报"];
function phase(state){
  const row=state.history[0];
  if(state.pending[0]?.started)return "次轮开始";
  if(!row)return "";
  const prefix=state.history.length===1?"首轮":"次轮";
  if(row.report?.startsWith("模拟回执"))return prefix+"战报";
  return prefix+(row.cleanup==="pending"?"结果":row.closed?"关机":"复用");
}
function fault(t,file,index,{code="EBUSY",count=1,stage=false,onError}={}){
  let attempts=0,failures=0;
  const method=stage?"writeFileSync":"renameSync",original=fs[method];
  const mock=t.mock.method(fs,method,(...args)=>{
    const target=stage?args[0]===file+".tmp":args[1]===file;
    if(target)attempts++;
    const hit=target&&(typeof index==="string"
      ? phase(JSON.parse(stage?args[1]:fs.readFileSync(args[0])))===index : attempts>=index);
    if(hit&&failures<count){
      failures++;
      onError?.();
      throw Object.assign(Error("simulated storage failure"),{code});
    }
    return original(...args);
  });
  return {attempts:()=>attempts,failures:()=>failures,restore:()=>mock.mock.restore()};
}

for(const step of phases){
  test("MAA 已受理队列出现一次 EBUSY，仅重试写入 · "+step,async t=>{
    const h=await accepted(t);
    const lock=fault(t,h.file,step);
    await h.stop();
    lock.restore();
    assert.equal(lock.failures(),1);
    assert.equal(lock.attempts(),phases.length+1);
    await h.verify();
  });
}

test("MAA 状态临时文件连续两次写入受阻后恢复，保留原轮次和战报",async t=>{
  const h=await accepted(t);
  const lock=fault(t,h.file,1,{stage:true,code:"EPERM",count:2});
  await h.stop();
  lock.restore();
  assert.equal(lock.failures(),2);
  await h.verify();
});

for(const step of phases){
  test("MAA 不能保存时保留等待项，复核后仅继续未下发的轮次 · "+step,{timeout:10000},async t=>{
    const h=await accepted(t);
    const lock=fault(t,h.file,step,{count:Infinity,code:step==="首轮结果"?"EBUSY":"ENOSPC"});
    await h.stop();
    const expected=step.startsWith("次轮")&&step!=="次轮开始"?2:1;
    const posted=step==="次轮战报"?2:step==="首轮结果"||step==="首轮复用"?0:1;
    const had=h.queue.snapshot();
    assert.match(had.problem,/写入失败/);
    assert.equal(had.storagePaused,true);
    assert.equal(had.saving,false);
    assert.equal(had.current,null);
    assert.deepEqual(had.waiting.map(r=>[r.id,r.status]),h.ids.slice(expected).map(id=>[id,"等待中"]));
    assert.deepEqual(h.runs,h.ids.slice(0,expected));
    assert.deepEqual(h.reports,h.runs.slice(0,posted).map(id=>[id,"成功"]));
    assert.equal(h.shutdowns.length,Number(step==="次轮关机"||step==="次轮战报"));
    assert.equal(had.history.length,expected);
    assert.equal(lock.failures(),step==="首轮结果"?5:1);
    const attempts=lock.attempts();
    await delay(120);
    assert.equal(lock.attempts(),attempts);
    const mobile=projection("maa",had);
    assert.equal(mobile.storagePaused,true);
    assert.equal(mobile.blocked,true);
    assert.deepEqual(quickActions({id:"maa",status:"ready",data:mobile,actions:["launch"]}),[]);
    await assert.rejects(h.queue.submit({daily:true},{requestId:"new-attempt"}),/写入失败/);
    await assert.rejects(h.queue.submit({daily:true},{requestId:"admitted-two"}),/重复/);
    lock.restore();
    const retry=h.queue.command({op:"retryStorage"});
    await assert.rejects(h.queue.command({op:"retryStorage"}),/可恢复|正在保存/);
    assert.equal((await retry).ok,true);
    await h.stop();
    await h.verify();
  });
}

test("手动恢复拒绝不同版本和外部改写的请求或回执，恢复正确记录后可以继续",async t=>{
  const h=await accepted(t);
  const lock=fault(t,h.file,1,{code:"ENOSPC",count:Infinity});
  await h.stop();
  lock.restore();
  const original=h.read();
  h.authorize("different");
  await assert.rejects(h.queue.command({op:"retryStorage"}),/授权/);
  h.authorize("approved");
  for(const change of [{requests:[]},{history:[{id:"foreign",title:"新记录",report:"冲突"}]}]){
    const data=JSON.stringify({...original,...change});
    fs.writeFileSync(h.file,data);
    await assert.rejects(h.queue.command({op:"retryStorage"}),/文件已变化/);
    assert.equal(fs.readFileSync(h.file,"utf8"),data);
    assert.equal(h.queue.snapshot().waiting[0].id,h.ids[1]);
    assert.equal(h.runs.length,1);
    assert.equal(h.reports.length,0);
  }
  fs.writeFileSync(h.file,JSON.stringify(original));
  await h.queue.command({op:"retryStorage"});
  await h.stop();
  await h.verify();
});

test("重试写入开始状态时立即停用，不下发已取消的轮次，模拟器只收尾一次",async t=>{
  const h=await accepted(t);
  const hit=Promise.withResolvers();
  fault(t,h.file,"次轮开始",{onError:()=>hit.resolve()});
  h.finish.resolve();
  await hit.promise;
  assert.equal(h.queue.snapshot().saving,true);
  await h.queue.stop("now");
  assert.deepEqual(h.runs,[h.ids[0]]);
  assert.deepEqual(h.reports,[[h.ids[0],"成功"]]);
  assert.equal(h.shutdowns.length,1);
  assert.deepEqual(h.read().pending,[]);
  assert.deepEqual(h.read().history.map(r=>r.status),["已取消","成功"]);
});

test("重新读取中断记录时出现短暂占用，可完成状态保存且不重发原请求",async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-reconcile-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const file=path.join(home,"maa-queue.json");
  const stored={history:[],pending:[{id:"old",title:"完整日常",status:"执行中"}],requests:[["interrupted-01","old"]]};
  fs.writeFileSync(file,JSON.stringify(stored));
  const lock=fault(t,file,1);
  const q=createQueue({layout:{plugins:path.join(home,"plugins"),data:()=>home},allowed:()=>true,remote:{},
    reports:{round(){assert.fail("unexpected report")}},runner:{run(){assert.fail("unexpected run")}}});
  for(let n=0;n<100&&q.busy();n++)await delay(10);
  assert.equal(lock.attempts(),2);
  assert.equal(q.storageProblem(),"");
  assert.equal(q.snapshot().history[0].status,"未确认");
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).pending,[]);
  await assert.rejects(q.submit({daily:true},{requestId:"interrupted-01"}),/重复/);
});

// Scheduler calls are one-shot. A slot held during checkpoint retries has
// neither an admission receipt nor a request ID on disk until storage recovers.
function timerFor(h){
  const home=path.dirname(h.file),target=path.join(home,"daily.py");
  fs.writeFileSync(target,"# never executed");
  const alerts=[],receipts=[];
  let seconds=0,calls=0;
  const schedule=require("../src/main/daily.cjs")({
    home,logDir:home,now:()=>new Date(2026,11,23,21,0,seconds),send(){},
    report:(title,body)=>alerts.push(body),
    async run(_,due){
      calls++;
      const receipt=await h.queue.submit({daily:true},{source:"定时",due});
      receipts.push(receipt.id);
    },
  });
  schedule.edit({op:"add",at:"21:00",target});
  return {
    tick:()=>schedule.tick(),again(){seconds+=10;return schedule.tick()},
    calls:()=>calls,task:()=>schedule.list()[0],alerts,receipts,
    disable:()=>schedule.edit({op:"toggle",id:schedule.list()[0].id}),
    audit:()=>fs.readFileSync(path.join(home,"scheduler.log"),"utf8"),
  };
}

const scheduled=(queue,id)=>queue.submit({daily:true},{source:"定时",requestId:id});
for(const step of phases){
  test("保存期间的定时触发仅首次入队一次 · "+step,async t=>{
    const h=await accepted(t),timer=timerFor(h),hit=Promise.withResolvers();
    const lock=fault(t,h.file,step,{onError:()=>hit.resolve()});
    h.finish.resolve();
    await hit.promise;
    assert.ok(h.queue.snapshot().saving);
    const tick=timer.tick();
    assert.equal(timer.task().last,"2026-12-23");
    assert.equal(timer.task().status,"正在启动");
    await timer.again();
    assert.deepEqual(timer.receipts,[]);
    await tick;
    lock.restore();
    await timer.again();
    await h.stop();
    assert.equal(timer.calls(),1);
    assert.equal(timer.receipts.length,1);
    assert.equal(timer.task().status,"已启动 21:00");
    assert.deepEqual(timer.alerts,[]);
    const expected=[...h.ids,...timer.receipts];
    assert.deepEqual(h.runs,expected);
    assert.deepEqual(h.reports,expected.map(id=>[id,"成功"]));
    assert.deepEqual(h.read().history.map(r=>r.id),expected.reverse());
    assert.equal(h.queue.storageProblem(),"");
  });
}

test("重试开始标记时，多个定时轮按序等待，拒绝重复编号和手机或桌面重发",async t=>{
  const h=await accepted(t),hit=Promise.withResolvers();
  const lock=fault(t,h.file,"次轮开始",{onError:()=>hit.resolve()});
  const write=fs.writeFileSync,marked=[];
  t.mock.method(fs,"writeFileSync",(...args)=>{
    if(args[0]===h.file+".tmp")marked.push(JSON.parse(args[1]));
    return write(...args);
  });
  h.finish.resolve();
  await hit.promise;
  const a=scheduled(h.queue,"timer-first"),b=scheduled(h.queue,"timer-second");
  await assert.rejects(scheduled(h.queue,"timer-first"),/重复/);
  await assert.rejects(scheduled(h.queue,"admitted-two"),/重复/);
  await assert.rejects(h.queue.submit({tasks:["Award"]},{source:"手机",requestId:"not-replayed"}),/重试保存/);
  await assert.rejects(h.queue.submit({daily:true}),/重试保存/);
  assert.equal(h.read().requests.length,2);
  assert.equal(h.queue.snapshot().waiting.length,1);
  const [first,second]=await Promise.all([a,b]);
  lock.restore();
  await h.stop();
  const expected=[...h.ids,first.id,second.id];
  assert.deepEqual(h.runs,expected);
  assert.deepEqual(h.read().requests.map(([request])=>request),["admitted-one","admitted-two","timer-first","timer-second"]);
  for(const state of marked.filter(s=>s.pending[0]?.id===h.ids[1]&&s.requests.length>2)){
    assert.equal(state.pending[0].status,"执行中");
    assert.ok(state.pending[0].started);
  }
  assert.ok(marked.some(s=>s.pending.length===3&&s.pending[0].id===h.ids[1]));
});

test("两个连续检查点短暂受阻，两次定时触发各自对应唯一入队记录",async t=>{
  const h=await accepted(t),first=Promise.withResolvers(),second=Promise.withResolvers();
  const rename=fs.renameSync;
  let blocked=0;
  t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===h.file){
      const state=JSON.parse(fs.readFileSync(from,"utf8"));
      if(!blocked||blocked===1&&state.pending[0]?.status==="执行中"){
        (blocked++?second:first).resolve();
        throw Object.assign(Error("transient lock"),{code:"EBUSY"});
      }
    }
    return rename(from,to);
  });
  h.finish.resolve();
  await first.promise;
  const a=scheduled(h.queue,"timer-at-result");
  await second.promise;
  const b=scheduled(h.queue,"timer-at-start");
  const ids=[(await a).id,(await b).id];
  await h.stop();
  assert.equal(blocked,2);
  assert.deepEqual(h.runs,[...h.ids,...ids]);
  assert.equal(h.reports.length,4);
  assert.equal(h.read().requests.length,4);
});

test("等待时授权变更会拒绝尚未提交的定时轮，不消耗新请求编号",async t=>{
  const h=await accepted(t),hit=Promise.withResolvers();
  fault(t,h.file,"次轮战报",{onError:()=>hit.resolve()});
  h.finish.resolve();
  await hit.promise;
  const trigger=scheduled(h.queue,"new-schedule");
  h.authorize("different");
  await assert.rejects(trigger,/未下发.*授权/);
  await h.stop();
  await h.verify();
});

for(const mode of ["now","drain"]){
  test("停用取消未受理的定时触发，等待位置与已受理轮次共用容量 · "+mode,async t=>{
    const h=await accepted(t),hit=Promise.withResolvers();
    fault(t,h.file,1,{onError:()=>hit.resolve()});
    h.finish.resolve();
    await hit.promise;
    const reservations=Array.from({length:49},(_,i)=>
      assert.rejects(scheduled(h.queue,"reserve-"+i),/未下发.*停用/));
    await assert.rejects(scheduled(h.queue,"reserve-49"),/队列已满/);
    await Promise.all([h.queue.stop(mode),...reservations]);
    assert.deepEqual(h.runs,mode==="now"?[h.ids[0]]:h.ids);
    assert.equal(h.read().requests.length,2);
    assert.equal(h.read().history.length,2);
    assert.equal(h.queue.busy(),false);
  });
}

test("定时触发在手动恢复的短暂重试中等待，恢复后排在原等待项之后",async t=>{
  const h=await accepted(t);
  const blocked=fault(t,h.file,1,{code:"ENOSPC"});
  await h.stop();
  blocked.restore();
  assert.equal(h.queue.snapshot().storagePaused,true);
  const retry=fault(t,h.file,1);
  const recovery=h.queue.command({op:"retryStorage"});
  assert.equal(h.queue.snapshot().saving,true);
  const trigger=scheduled(h.queue,"recovery-timer");
  const [,job]=await Promise.all([recovery,trigger]);
  retry.restore();
  await h.stop();
  assert.deepEqual(h.runs,[...h.ids,job.id]);
  assert.equal(h.read().requests.at(-1)[0],"recovery-timer");
});

test("保存最终暂停时明确记录定时轮未下发，重试保存不补发该触发",async t=>{
  const h=await accepted(t),timer=timerFor(h),hit=Promise.withResolvers();
  const rename=fs.renameSync;
  let failures=0;
  const lock=t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===h.file){
      hit.resolve();
      throw Object.assign(Error("simulated lock"),{code:failures++?"ENOSPC":"EBUSY"});
    }
    return rename(from,to);
  });
  h.finish.resolve();
  await hit.promise;
  await timer.tick();
  await h.stop();
  lock.mock.restore();
  assert.equal(h.queue.snapshot().storagePaused,true);
  assert.equal(timer.task().last,"2026-12-23");
  assert.match(timer.task().status,/未下发.*写入失败/);
  assert.match(timer.audit(),/未下发.*写入失败/);
  assert.match(timer.alerts[0],/未下发.*写入失败/);
  await h.queue.command({op:"retryStorage"});
  await timer.again();
  await h.stop();
  assert.equal(timer.calls(),1);
  assert.equal(timer.receipts.length,0);
  assert.equal(timer.alerts.length,1);
  await h.verify();
});

for(const stage of [true,false]){
  test("定时轮首次写盘重试，期间收取的定时轮保持顺序 · "+(stage?"暂存":"替换"),async t=>{
    const h=await accepted(t);
    const blocked=fault(t,h.file,1,{stage,count:2});
    const one=scheduled(h.queue,"first-timer");
    const two=scheduled(h.queue,"later-timer");
    assert.ok(h.queue.snapshot().saving);
    await assert.rejects(scheduled(h.queue,"first-timer"),/重复/);
    await assert.rejects(h.queue.submit({daily:true}),/重试保存/);
    h.finish.resolve();
    const [a,b]=await Promise.all([one,two]);
    blocked.restore();
    await h.stop();
    const ids=[...h.ids,a.id,b.id];
    assert.equal(blocked.failures(),2);
    assert.deepEqual(h.runs,ids);
    assert.deepEqual(h.read().requests.map(([,id])=>id),ids);
    assert.equal(h.shutdowns.length,1);
  });
}
for(const mode of ["edit","revoke","stop","disk"]){
  test("定时首次持久化受阻后重新检查任务、授权与原文件 · "+mode,async t=>{
    const h=await accepted(t),blocked=fault(t,h.file,1);
    let due=true;
    const attempt=h.queue.submit({daily:true},{source:"定时",requestId:"not-sent-1",due:()=>due});
    const refusal=assert.rejects(attempt,/定时轮未下发/);
    blocked.restore();
    const old=fs.readFileSync(h.file);
    if(mode==="edit")due=false;
    if(mode==="revoke")h.authorize("new-approval");
    if(mode==="disk")fs.writeFileSync(h.file,JSON.stringify({...h.read(),requests:[]}));
    if(mode==="stop"){
      const stop=h.queue.stop("drain");h.finish.resolve();await stop;
    }
    await refusal;
    if(mode==="disk"){
      assert.deepEqual(h.read().requests,[]);
      fs.writeFileSync(h.file,old);
    }
    h.authorize("approved");
    await h.stop();
    if(mode==="disk"){
      // Restoring the bytes is necessary, but only an explicit confirmation
      // may release the second accepted job after a detected conflict.
      assert.deepEqual(h.runs,[h.ids[0]]);
      assert.equal(h.queue.snapshot().storagePaused,true);
      assert.deepEqual(h.queue.snapshot().waiting.map(row=>row.id),[h.ids[1]]);
      await h.queue.command({op:"retryStorage"});
      await h.stop();
    }
    await h.verify();
  });
}
test("启动暂时无法读取队列，保留触发到读取完成并重新核对历史编号",async t=>{
  const h=await accepted(t);await h.stop();
  const layout={data:()=>path.dirname(h.file),plugins:path.dirname(h.file)};
  const read=fs.readFileSync;let locks=2;
  t.mock.method(fs,"readFileSync",(f,...args)=>{
    if(f===h.file&&locks-->0)throw Object.assign(Error("occupied"),{code:"EBUSY"});
    return read(f,...args);
  });
  let calls=0;
  const q=createQueue({layout,remote:{},allowed:()=>true,digest:()=>"same",runner:{
    run:async()=>{calls++;return {state:"success"}}
  }});
  assert.ok(q.snapshot().readFault);
  const previous=assert.rejects(scheduled(q,"admitted-one"),/重复/);
  const next=scheduled(q,"new-timer");
  await previous;await next;
  await q.stop("drain");
  assert.equal(calls,1);
  assert.equal(q.snapshot().readFault,false);
  assert.equal(h.read().requests.length,3);
});
test("队列损坏后禁止用消失的文件覆盖旧记录，修复后可手动重新读取",async t=>{
  const h=await accepted(t);await h.stop();
  const original=fs.readFileSync(h.file);
  fs.writeFileSync(h.file,"{");
  const layout={data:()=>path.dirname(h.file),plugins:path.dirname(h.file)};
  const q=createQueue({layout,sandbox:true,allowed:()=>true});
  assert.ok(q.snapshot().storagePaused&&q.snapshot().readFault);
  fs.unlinkSync(h.file);
  await assert.rejects(q.command({op:"retryStorage"}),/无法读取/);
  assert.equal(fs.existsSync(h.file),false);
  fs.writeFileSync(h.file,original);
  await q.command({op:"retryStorage"});
  assert.equal(q.storageProblem(),"");
  await assert.rejects(scheduled(q,"admitted-one"),/重复/);
  assert.deepEqual(fs.readFileSync(h.file),original);
});

test("连续四个保存等待时点分别触发一次定时轮，恢复后严格按顺序执行",{timeout:10000},async t=>{
  const h=await accepted(t),hits=Array.from({length:4},()=>Promise.withResolvers());
  let i=0;
  const lock=fault(t,h.file,1,{count:4,onError:()=>hits[i++].resolve()});
  const timers=[];
  h.finish.resolve();
  for(const [index,signal] of hits.entries()){
    await signal.promise;
    assert.ok(h.queue.snapshot().saving);
    timers.push(scheduled(h.queue,"backoff-timer-"+index));
  }
  const received=await Promise.all(timers);
  lock.restore();
  await h.stop();
  const ids=[...h.ids,...received.map(x=>x.id)];
  assert.deepEqual(h.runs,ids);
  assert.deepEqual(h.reports,ids.map(id=>[id,"成功"]));
  assert.deepEqual(h.read().history.map(x=>x.id),ids.reverse());
});

for(const mode of ["result","later","admit","staging","malformed"]){
  test("队列文件冲突后暂停所有写回，核对原件再恢复 · "+mode,{timeout:5000},async t=>{
    const h=await accepted(t);
    const old=fs.readFileSync(h.file);
    const edit=mode==="malformed"?"{":JSON.stringify({...h.read(),requests:[...h.read().requests,["another-id","external"]]});
    const external=()=>fs.writeFileSync(h.file,edit);
    if(mode==="result")external();
    else if(mode==="admit"||mode==="staging"){
      if(mode==="staging"){
        const write=fs.writeFileSync;
        const staging=t.mock.method(fs,"writeFileSync",(f,...args)=>{
          const value=write(f,...args);
          if(f===h.file+".tmp"){external();staging.mock.restore()}
          return value;
        });
      }else external();
      await assert.rejects(h.queue.submit({daily:true},{requestId:"new-manual"}),/文件已变化/);
    }else{
      const lock=fault(t,h.file,1);
      const first=assert.rejects(scheduled(h.queue,"schedule-one"),/文件已变化/);
      const second=assert.rejects(scheduled(h.queue,"schedule-two"),/文件已变化/);
      external();
      await Promise.all([first,second]);
      lock.restore();
    }
    if(mode!=="result"){
      assert.ok(h.queue.snapshot().storagePaused);
      await assert.rejects(scheduled(h.queue,"later-id"),/文件已变化/);
      await assert.rejects(h.queue.submit({daily:true},{requestId:"manual-id"}),/文件已变化/);
    }
    await h.stop();
    const paused=h.queue.snapshot();
    assert.ok(paused.storagePaused);
    assert.match(paused.problem,/文件已变化/);
    const mobile=projection("maa",paused);
    assert.ok(mobile.storagePaused&&mobile.blocked);
    assert.deepEqual(quickActions({id:"maa",status:"ready",data:mobile,actions:["launch"]}),[]);
    await assert.rejects(h.queue.submit({tasks:["Award"]},{source:"手机",requestId:"phone-after-conflict"}),/文件已变化/);
    assert.deepEqual(h.runs,[h.ids[0]]);
    assert.deepEqual(h.reports,[]); // A conflict blocks delivery until the result is durable.
    assert.equal(paused.history[0].id,h.ids[0]);
    assert.equal(paused.waiting[0].id,h.ids[1]);
    await assert.rejects(h.queue.command({op:"retryStorage"}),/文件已变化/);
    assert.equal(fs.readFileSync(h.file,"utf8"),edit);
    assert.equal(fs.existsSync(h.file+".tmp"),false);
    fs.writeFileSync(h.file,old);
    await h.queue.command({op:"retryStorage"});
    await h.stop();await h.verify();
  });
}
test("重试开始标记期间定时入队发生冲突，已等待的下一轮不应下发",async t=>{
  const h=await accepted(t);
  const rename=fs.renameSync,first=Promise.withResolvers(),second=Promise.withResolvers();
  let startLock=false,timerLock=false;
  const mock=t.mock.method(fs,"renameSync",(source,dest)=>{
    if(dest===h.file){
      const state=JSON.parse(fs.readFileSync(source));
      if(!startLock&&state.pending[0]?.id===h.ids[1]&&state.pending[0]?.started){
        startLock=true;first.resolve();
        throw Object.assign(Error("lock"),{code:"EBUSY"});
      }
      if(startLock&&!timerLock&&state.requests.length>2){
        timerLock=true;second.resolve();
        throw Object.assign(Error("lock"),{code:"EBUSY"});
      }
    }
    return rename(source,dest);
  });
  h.finish.resolve();await first.promise;
  const timer=assert.rejects(scheduled(h.queue,"deferred-1"),/文件已变化/);
  await second.promise;
  const original=fs.readFileSync(h.file);
  const edited=JSON.stringify({...h.read(),requests:[]});
  fs.writeFileSync(h.file,edited);
  await timer;mock.mock.restore();
  await h.stop();
  assert.deepEqual(h.runs,[h.ids[0]]);
  assert.equal(fs.readFileSync(h.file,"utf8"),edited);
  fs.writeFileSync(h.file,original);
  await h.queue.command({op:"retryStorage"});
  await h.stop();await h.verify();
});

test("启动只读失败一次，构造期间立即重读成功也能完成调度初始化",async t=>{
  const h=await accepted(t);await h.stop();
  const layout={data:()=>path.dirname(h.file),plugins:path.dirname(h.file)};
  const readFile=fs.readFileSync;
  let reads=0,calls=0;
  t.mock.method(fs,"readFileSync",(f,...args)=>{
    if(f===h.file&&++reads===1)throw Object.assign(Error("once"),{code:"EBUSY"});
    return readFile(f,...args);
  });
  const q=createQueue({layout,remote:{},allowed:()=>true,runner:{
    async run(){calls++;return {state:"success"}}
  }});
  assert.ok(reads>=2);
  assert.equal(q.snapshot().storagePaused,false);
  assert.equal(q.snapshot().saving,false);
  await assert.rejects(scheduled(q,"admitted-one"),/重复/);
  await scheduled(q,"new-timer");
  await q.stop("drain");
  assert.equal(calls,1);
  assert.deepEqual(h.read().requests.map(([id])=>id),["admitted-one","admitted-two","new-timer"]);
});

function idleStorage(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-admission-read-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const file=path.join(home,"maa-queue.json");
  const initial={history:[],pending:[],requests:[["prior-001","prior"]]};
  fs.writeFileSync(file,JSON.stringify(initial));
  const runs=[],reports=[];
  let digest="original";
  const queue=createQueue({
    layout:{plugins:home,data:()=>home},remote:{},allowed:()=>!!digest,digest:()=>digest,
    runner:{async run(){runs.push(queue.snapshot().current.id);return {state:"success"}}},
    reports:{async round(row){reports.push(row.id);return "模拟回执"}}
  });
  function block(op,n=1){
    let failures=0;
    const original=fs[op];
    const m=t.mock.method(fs,op,(target,...args)=>{
      if(target===file&&failures<n){
        failures++;
        throw Object.assign(Error("mock read contention"),{code:"EBUSY"});
      }
      return original(target,...args);
    });
    return ()=>{m.mock.restore();return failures};
  }
  return {queue,file,initial,block,runs,reports,authorize:v=>{digest=v}};
}

for(const op of ["lstatSync","readFileSync"]){
  test("定时入队前检查遇到单次占用，同分钟反复检查仅执行一次 · "+op,async t=>{
    const h=idleStorage(t),timer=timerFor(h);
    if(op==="lstatSync")assert.equal(h.queue.storageProblem(),"");
    const release=h.block(op);
    const tick=timer.tick();
    assert.equal(timer.task().status,"正在启动");
    assert.equal(h.queue.snapshot().readFault,true);
    assert.deepEqual(h.runs,[]);
    assert.equal(fs.existsSync(h.file+".tmp"),false);
    await timer.again();
    await tick;
    assert.equal(release(),1);
    await timer.again();await h.queue.stop("drain");
    assert.equal(timer.calls(),1);
    assert.equal(timer.receipts.length,1);
    assert.deepEqual(timer.alerts,[]);
    assert.deepEqual(h.runs,timer.receipts);
    assert.deepEqual(h.reports,timer.receipts);
    assert.deepEqual(JSON.parse(fs.readFileSync(h.file)).requests,h.initial.requests);
    await assert.rejects(scheduled(h.queue,"prior-001"),/重复/);
  });
}

test("队列重读等待期间保留定时顺序，手动请求和重复编号不随恢复重放",async t=>{
  const h=idleStorage(t),release=h.block("readFileSync",2);
  const a=scheduled(h.queue,"timer-0001"),b=scheduled(h.queue,"timer-0002");
  await assert.rejects(scheduled(h.queue,"timer-0001"),/重复/);
  await assert.rejects(scheduled(h.queue,"prior-001"),/重复/);
  await assert.rejects(h.queue.submit({daily:true}),/重试/);
  const ids=(await Promise.all([a,b])).map(result=>result.id);
  assert.equal(release(),2);
  await h.queue.stop("drain");
  assert.deepEqual(h.runs,ids);
  assert.deepEqual(h.reports,ids);
  assert.deepEqual(JSON.parse(fs.readFileSync(h.file)).requests.map(([id])=>id),["prior-001","timer-0001","timer-0002"]);
});

for(const mode of ["edited","revoked","upgraded","other","missing","invalid","persistent"]){
  test("定时入队前重读不能绕过调度、授权和磁盘核对 · "+mode,{timeout:6000},async t=>{
    const h=idleStorage(t),timer=timerFor(h);
    const release=h.block("readFileSync",mode==="persistent"?Infinity:1);
    const tick=timer.tick();
    if(mode==="edited")timer.disable();
    if(mode==="revoked")h.authorize(false);
    if(mode==="upgraded")h.authorize("new-digest");
    let expected=JSON.stringify(h.initial);
    if(mode==="other")expected=JSON.stringify({...h.initial,requests:[...h.initial.requests,["external-id","external"]]});
    if(mode==="invalid")expected="{";
    if(mode==="missing")fs.unlinkSync(h.file);
    else if(mode==="other"||mode==="invalid")fs.writeFileSync(h.file,expected);
    await tick;
    assert.equal(release(),mode==="persistent"?5:1);
    await timer.again();await h.queue.stop("drain");
    assert.equal(timer.calls(),1);
    assert.match(timer.task().status,/未下发/);
    if(mode==="persistent")assert.match(timer.task().status,/无法读取/);
    assert.deepEqual(h.runs,[]);
    assert.deepEqual(h.reports,[]);
    assert.equal(h.queue.snapshot().storagePaused,["other","invalid","missing"].includes(mode));
    if(mode==="missing")assert.equal(fs.existsSync(h.file),false);
    else assert.equal(fs.readFileSync(h.file,"utf8"),expected);
  });
}

for(const early of [true,false]){
  test("冲突后即使文件恢复也要等待电脑确认，回执和等待顺序不丢失 · 恢复原件于结束"+(early?"前":"后"),async t=>{
    const h=await accepted(t);
    const original=fs.readFileSync(h.file);
    const other=JSON.stringify({...h.read(),requests:[...h.read().requests,["foreign-id","different"]]});
    fs.writeFileSync(h.file,other);
    await assert.rejects(h.queue.submit({daily:true},{requestId:"reject-me"}),/文件已变化/);
    if(early)fs.writeFileSync(h.file,original);
    await assert.rejects(h.queue.command({op:"retryStorage"}),/正在保存|可恢复/);
    h.finish.resolve();
    for(let n=0;n<100&&h.queue.snapshot().current;n++)await delay(5);
    if(!early)fs.writeFileSync(h.file,original);
    const state=h.queue.snapshot();
    assert.equal(state.storagePaused,true);
    assert.equal(state.current,null);
    assert.equal(state.history[0].id,h.ids[0]);
    assert.equal(state.history[0].status,"成功");
    assert.deepEqual(state.waiting.map(row=>row.id),[h.ids[1]]);
    assert.deepEqual(h.runs,[h.ids[0]]);
    assert.deepEqual(h.reports,[]); // A conflict blocks delivery until the result is durable.
    assert.deepEqual(fs.readFileSync(h.file),original);
    assert.ok(projection("maa",state).storagePaused);
    await assert.rejects(scheduled(h.queue,"new-timer"),/文件已变化/);
    await assert.rejects(h.queue.submit({tasks:["Award"]},{requestId:"phone-id",source:"手机"}),/文件已变化/);
    assert.equal((await h.queue.command({op:"retryStorage"})).ok,true);
    await h.stop();await h.verify();
  });
}
