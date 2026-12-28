"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {createQueue}=require("../src/main/maa/queue.cjs");
const {service}=require("../src/main/maa/maa-bark.cjs");
function temp(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-outcome-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
const layout=dir=>({data:()=>dir,plugins:dir,logs:dir});
const read=(dir,file="maa-queue.json")=>JSON.parse(fs.readFileSync(path.join(dir,file)));
function copy(t,home){
  const second=temp(t);
  for(const name of fs.readdirSync(home)){
    const file=path.join(home,name);
    if(fs.statSync(file).isFile()&&!name.endsWith(".tmp"))fs.copyFileSync(file,path.join(second,name));
  }
  return second;
}

for(const point of ["closing","key","posting","ack","failed-close","off","disabled-later","failed","unknown"]){
  test("执行结束后中断，不重放执行、关机或已提交的战报 · "+point,{timeout:6000},async t=>{
    const home=temp(t),stall=Promise.withResolvers(),release=Promise.withResolvers();
    const stop=async()=>{stall.resolve();await release.promise};
    const result=point==="failed"?"failed":point==="unknown"?"unknown":"success";
    const status=result==="success"?"成功":result==="failed"?"失败":"未确认";
    const suspended=["closing","failed","unknown","off","disabled-later"].includes(point);
    const pausedAtKey=point==="key"||point==="failed-close";
    let runs=0,closes=0,posts=0;
    const deps={key:async()=>{if(pausedAtKey)await stop();return "mock"},
      network:async()=>null,post:async()=>{posts++;if(point==="posting")await stop()}};
    const reports=service(layout(home),null,deps);
    if(point==="off")await reports.action({op:"auto",value:false});
    const runner={
      async run(_,ctx){runs++;ctx.claim();return {state:result}},
      async shutdown(){closes++;if(suspended)await stop();return point!=="failed-close"}
    };
    const options={layout:layout(home),remote:{},reports,runner,allowed:()=>true};
    const q=createQueue(options);
    const {id}=await q.submit({daily:true},{requestId:"confirmed-round"});
    if(point==="ack")await q.stop("drain");else await stall.promise;
    try{
      if(point==="disabled-later")for(const value of [false,true])await reports.action({op:"auto",value});
      const dir=copy(t,home);
      const persisted=read(dir);
      assert.equal(persisted.history[0]?.id,id);
      assert.equal(persisted.history[0].status,status);
      assert.equal(persisted.pending.length,0);
      const reopen=async()=>{
        const r=service(layout(dir),null,{...deps,key:async()=>"mock",post:async()=>{posts++}});
        const queue=createQueue({...options,layout:layout(dir),reports:r});
        await Promise.all([r.resume(),r.resume()]);
        queue.syncReports();
        await assert.rejects(queue.submit({daily:true},{requestId:"confirmed-round"}),/重复/);
        const row=queue.snapshot().history[0];
        assert.equal(row.status,status);
        assert.equal(row.id,id);
        assert.equal(row.closed,suspended?undefined:point!=="failed-close");
        if(suspended)assert.match(row.detail,/关闭.*未确认/);
        if(point==="failed-close")assert.match(row.detail,/关闭失败/);
        if(point==="posting")assert.equal(row.report,"战报未确认送达");
        else if(point==="off"||point==="disabled-later")assert.match(row.report,/未开启|未自动/);
        else assert.equal(row.report,"Bark 已接收");
        assert.equal(read(dir).history[0].report,row.report);
      };
      await reopen();await reopen();
      assert.deepEqual([runs,closes,posts],[1,1,Number(point!=="off"&&point!=="disabled-later")]);
    }finally{
      release.resolve();await q.stop("drain");
    }
  });
}

// Inject at the exact file transition, including the window after a successful
// POST and before the queue has its final copy of the receipt.
for(const phase of ["result","shutdown","registered","ack","reports-ack"]){
  test("结果、关机和回执分步保存 · "+phase,{timeout:5000},async t=>{
    const home=temp(t),dir=layout(home);
    let runs=0,closes=0,sent=0,blocked=0;
    const deps={key:async()=>"mock",network:async()=>null,post:async()=>{sent++}};
    const runner={async run(_,ctx){ctx.claim();runs++;return {state:"success"}},
      async shutdown(){closes++;return true}};
    const serviceAt=d=>service(layout(d),null,deps);
    const options={layout:dir,remote:{},reports:serviceAt(home),runner,allowed:()=>true};
    const q=createQueue(options),real=fs.renameSync;
    const mock=t.mock.method(fs,"renameSync",(from,to)=>{
      let block=false;
      if(to===path.join(home,"maa-queue.json")){
        const row=JSON.parse(fs.readFileSync(from)).history[0];
        if(row){
          if(phase==="result")block=row.cleanup==="pending";
          if(phase==="shutdown")block=row.closed===true&&!!row.reportTicket;
          if(phase==="registered")block=row.report==="等待战报回执";
          if(phase==="ack")block=row.report==="Bark 已接收";
        }
      }
      if(phase==="reports-ack"&&to===path.join(home,"reports.json"))
        block=JSON.parse(fs.readFileSync(from)).roundResults?.[0]?.[1]==="Bark 已接收";
      if(block){blocked++;throw Object.assign(Error("full"),{code:"ENOSPC"})}
      return real(from,to);
    });
    const {id}=await q.submit({daily:true},{requestId:"storage-trigger"});
    await q.stop("drain");q.resume();mock.mock.restore();
    assert.ok(blocked>0);
    const ack=phase==="ack"||phase==="reports-ack";
    assert.deepEqual([runs,closes,sent],[1,Number(phase!=="result"),Number(ack)]);
    assert.equal(q.snapshot().history[0].status,"成功");
    if(phase==="registered"){
      await options.reports.resume();
      assert.equal(sent,0);
    }
    if(ack){
      const replica=copy(t,home);
      const r=serviceAt(replica),q2=createQueue({...options,reports:r,layout:layout(replica)});
      await r.resume();q2.syncReports();
      assert.equal(q2.snapshot().history[0].report,"Bark 已接收");
      assert.equal(read(replica).history[0].report,"Bark 已接收");
      assert.equal(read(replica,"reports.json").roundResults[0][1],"Bark 已接收");
      assert.equal(sent,1);
    }
    if(phase!=="reports-ack"){
      assert.equal(q.snapshot().storagePaused,true);
      await q.command({op:"retryStorage"});
    }
    await q.stop("drain");q.resume();await options.reports.resume();q.syncReports();
    const row=read(home).history[0];
    assert.equal(row.id,id);
    assert.equal(row.closed,true);
    assert.equal(row.report,"Bark 已接收");
    assert.deepEqual([runs,closes,sent],[1,1,1]);
  });
}

test("下一项入队写入尚未完成时，当前轮的执行结果已经落盘",async t=>{
  const home=temp(t),ready=Promise.withResolvers(),done=Promise.withResolvers();
  let runs=0;
  const q=createQueue({layout:layout(home),remote:{},allowed:()=>true,
    runner:{async run(){runs++;ready.resolve();await done.promise;return {state:"success"}}}});
  const first=await q.submit({daily:true});await ready.promise;
  let failed=false, state;
  const rename=fs.renameSync;
  t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===path.join(home,"maa-queue.json")){
      if(!failed){
        failed=true;throw Object.assign(Error("busy"),{code:"EBUSY"});
      }
      // Observe the durable result just before the next admission commits.
      // A delayed setImmediate may run after both rounds have already finished.
      const candidate=JSON.parse(fs.readFileSync(from,"utf8"));
      if(!state && candidate.pending.some(r=>r.id!==first.id))state=read(home);
    }
    return rename(from,to);
  });
  const second=q.submit({daily:true},{source:"定时"});
  done.resolve();
  await second;await q.stop("drain");
  assert.ok(failed && state);
  assert.equal(state.history[0].id,first.id);
  assert.equal(state.history[0].status,"成功");
  assert.ok(!state.pending.some(r=>r.id===first.id));
  assert.equal(runs,2);
});

test("收尾时授权复核抛错只延后战报，恢复后按原轮次提交一次",async t=>{
  const home=temp(t),dir=layout(home);
  let checked=true,sent=0;
  const reports=service(dir,null,{key:async()=>"mock",network:async()=>null,post:async()=>sent++});
  const q=createQueue({layout:dir,allowed:()=>true,reports,remote:{},
    recheck(){if(!checked)throw Error("busy");return true},
    runner:{async run(){checked=false;return {state:"success"}}}});
  await q.submit({daily:true});await q.stop("drain");
  assert.equal(sent,0);
  assert.equal(read(home).history[0].report,"等待授权后发送");
  checked=true;q.resume();await reports.resume();q.syncReports();
  assert.equal(read(home).history[0].report,"Bark 已接收");
  assert.equal(sent,1);
});

test("日常记录只在唯一匹配时显示该轮的关闭结果和战报回执",t=>{
  const home=temp(t),dir=layout(home),d=new Date();
  const pad=n=>String(n).padStart(2,"0");
  const stamp=pad(d.getMonth()+1)+"-"+pad(d.getDate())+" 00:00:00 ";
  fs.mkdirSync(path.join(home,"maa"));
  fs.writeFileSync(path.join(home,"maa","daily.log"),
    ["已读取勾选 · 测试","已收到 MAA 远程回执","队列已结束"].map(s=>stamp+s).join("\n"));
  const started=d.setHours(0,0,0,0),ended=started+200;
  const row={daily:true,started,ended,closed:false,report:"Bark 已接收",detail:"模拟器关闭失败，请检查 MuMu"};
  const first=history=>{
    fs.writeFileSync(path.join(home,"maa-queue.json"),JSON.stringify({history}));
    return require("../src/main/maa/maa-records.cjs").summary(dir).runs[0];
  };
  const run=first([row]);
  assert.equal(run.state,"已完成");
  assert.equal(run.report,row.report);
  assert.equal(run.closingNote,row.detail);
  assert.equal(first([row,{...row,report:"战报未确认送达"}]).report,undefined);
});

test("关机记录自相矛盾时不回写也不恢复通知",t=>{
  const home=temp(t),file=path.join(home,"maa-queue.json");
  const state=JSON.stringify({history:[{id:"a",title:"测试",ended:Date.now(),status:"成功",
    cleanup:"closed",closed:false,report:"等待登记战报",reportTicket:{auto:true}}],pending:[],requests:[]});
  fs.writeFileSync(file,state);
  let restore=0;
  const q=createQueue({layout:layout(home),remote:{},reports:{restore(){restore++}},allowed:()=>true});
  assert.equal(q.snapshot().storagePaused,true);
  assert.equal(restore,0);
  assert.equal(fs.readFileSync(file,"utf8"),state);
});

test("战报记录损坏时仍可查阅日常结果，不能覆盖推送设置",async t=>{
  const home=temp(t),file=path.join(home,"reports.json");
  fs.mkdirSync(path.join(home,"maa"));
  const stamp="12-23 08:00:00 ";
  fs.writeFileSync(path.join(home,"maa","daily.log"),
    ["已读取勾选 · 测试","已收到 MAA 远程回执","队列已结束"].map(s=>stamp+s).join("\n"));
  fs.writeFileSync(file,'{"auto":');
  const reports=service(layout(home),null,{});
  const data=await reports.action({op:"summary"});
  assert.match(data.reportProblem,/战报记录暂不可读/);
  assert.equal(data.runs[0].state,"已完成");
  await assert.rejects(reports.action({op:"auto",value:true}));
  assert.equal(fs.readFileSync(file,"utf8"),'{"auto":');
});

for(const [reason,text] of [["grantLost","授权"],["reviewTimeout","复核超时"],["unclaimed","领取超时"],["remoteFailed","远程执行失败"],["noReceipt","未收到执行回执"]]){
  test("模拟器收尾保留独立的日常执行原因 · "+reason,async t=>{
    const home=temp(t);
    let runs=0,closes=0;
    const q=createQueue({layout:layout(home),remote:{},allowed:()=>true,runner:{
      async run(_,ctx){runs++;ctx.claim();return {state:reason==="noReceipt"?"unknown":"failed",reason}},
      async shutdown(){closes++;return true}
    }});
    await q.submit({daily:true});await q.stop("drain");
    const row=read(home).history[0];
    assert.equal(row.status,reason==="noReceipt"?"未确认":"失败");
    assert.ok(row.detail.includes(text),row.detail);
    assert.match(row.detail,/模拟器已关闭/);
    assert.deepEqual([runs,closes],[1,1]);
  });
}
