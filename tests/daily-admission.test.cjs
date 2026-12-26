"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const path=require("node:path"),fs=require("node:fs"),os=require("node:os");
const daily=require("../src/main/daily.cjs");
const {createDailyStore}=require("../src/main/daily-store.cjs");
const day="2026-12-23";

function setup(t,times,run,lookup){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"daily-admit-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const file=path.join(home,"daily.json"),target=path.join(home,"daily.py");
  fs.writeFileSync(target,"# never executed");
  const write=rows=>fs.writeFileSync(file,JSON.stringify(rows));
  const read=()=>JSON.parse(fs.readFileSync(file));
  const rows=times.map((at,i)=>({id:"t"+i,at,target,enabled:true}));
  write(rows);
  let seconds=55,fault;
  const store=createDailyStore(home,{...fs,renameSync(src,dest){
    if(fault?.(JSON.parse(fs.readFileSync(src)))){
      fault=null;
      throw Object.assign(Error("busy"),{code:"EBUSY"});
    }
    fs.renameSync(src,dest);
  }});
  const calls=[];
  const timer=daily({home,store,lookup,send(){},report(){},
    now:()=>new Date(2026,11,23,21,0,seconds),
    run(_,due){calls.push(due);return run?run(due,calls.length):{ok:true,id:"r"+calls.length}}});
  return {timer,target,rows,read,write,calls,at:s=>{seconds=s},block:fn=>{fault=fn}};
}

for(const mode of ["missed","repair","reverse","elapsed"]){
  test("13-A · 错过标记或旧回执受阻，恢复后核对当前分钟 · "+mode,async t=>{
    let repair=false,hits=0;
    const key=day+":"+require("node:crypto").createHash("sha256").update("t0").digest("hex");
    const h=setup(t,mode==="reverse"?["21:00","19:00"]:["19:00","21:00"],null,
      (_,id)=>repair&&id===key?{id:"old",at:"19:00",source:"定时"}:null);
    repair=mode==="repair";
    h.block(rows=>{
      if(!rows.some(row=>repair?row.roundId==="old":row.missed===day))return false;
      hits++;return true;
    });
    const checking=h.timer.tick();
    if(mode==="elapsed")h.at(65);
    await checking;
    h.at(70);await h.timer.tick();
    assert.equal(hits,1);
    assert.equal(h.calls.length,mode==="elapsed"?0:1);
    if(repair)assert.equal(h.read()[0].roundId,"old");
    const due=h.read().find(row=>row.at==="21:00");
    if(mode==="elapsed")assert.equal(due.missed,day);
    else assert.equal(due.roundId,"r1");
  });
}

test("同分钟的两项在首个异步回执前登记，跨分钟和重复心跳不漏跑、不重放",async t=>{
  const first=Promise.withResolvers();
  const h=setup(t,["21:00","21:00","21:01"],(_,n)=>n===1?first.promise:{id:"r"+n,ok:true});
  const started=h.timer.tick();
  try{
    assert.equal(h.calls.length,2);
    assert.deepEqual(h.read().slice(0,2).map(t=>t.last),[day,day]);
    assert.notEqual(h.calls[0].trigger.key,h.calls[1].trigger.key);
    h.at(65);await h.timer.tick();
    assert.equal(h.calls.length,3);
  }finally{first.resolve({ok:true,id:"r1"});await started}
  await h.timer.tick();
  assert.deepEqual(h.read().map(t=>t.roundId),["r1","r2","r3"]);
});

for(const op of ["same","other","toggle","time","delete","replace"]){
  test("13-B · 等待中重读与实际编辑分开处理 · "+op,async t=>{
    const first=Promise.withResolvers();
    const h=setup(t,["21:00","22:00"],()=>first.promise);
    const pending=h.timer.tick();
    try{
      h.block(()=>true);
      assert.throws(()=>h.timer.edit({op:"time",id:"t1",at:"23:00"}));
      if(op==="replace")h.write(h.read().map(row=>({...row,target:row.target+".py"})));
      await h.timer.reload();
      if(op==="other")h.timer.edit({op:"toggle",id:"t1"});
      if(op==="toggle")for(let i=0;i<2;i++)h.timer.edit({op,id:"t0"});
      if(op==="time")for(const at of ["21:01","21:00"])h.timer.edit({op,id:"t0",at});
      if(op==="delete")h.timer.edit({op,id:"t0"});
      assert.equal(h.calls[0](),["same","other"].includes(op));
    }finally{first.resolve({id:"r1",ok:true});await pending}
  });
}

test("13-C · 配置异常不允许补跑，显式普通手动任务保持独立",async t=>{
  const h=setup(t,["19:00","20:00"]);
  await h.timer.tick();
  const sent=[];
  const launch=async due=>{sent.push(due?.trigger);return {ok:true,id:"r"+sent.length}};
  const request={kind:"makeup",id:"t1",day,at:"20:00"};
  const submit=arg=>h.timer.manual(h.target,launch,arg);
  h.block(()=>true);
  assert.throws(()=>h.timer.edit({op:"toggle",id:"t0"}));
  await assert.rejects(submit(request),/补跑|daily.json/);
  await assert.rejects(submit(undefined));
  assert.equal(sent.length,0);
  await submit({kind:"manual"});
  assert.deepEqual(sent,[undefined]);
  await h.timer.reload();
  for(const data of [{day:"2026-12-22"},{id:"unknown"},{at:"19:00"},{kind:"invalid"}])
    await assert.rejects(submit({...request,...data}));
  await submit(request);
  assert.ok(sent[1]?.key.startsWith(day+":"));
  assert.equal(h.read()[1].roundId,"r2");
  assert.equal(h.read()[0].missed,day);
  await assert.rejects(submit(request));
  assert.equal(sent.length,2);
});

test("13-C · 点击前原文件被外部停用，旧补跑请求不能下发",async t=>{
  const h=setup(t,["19:00"]);
  await h.timer.tick();
  h.write([{...h.read()[0],enabled:false}]);
  let sent=0;
  await assert.rejects(h.timer.manual(h.target,async()=>{sent++;return {ok:true}},
    {kind:"makeup",id:"t0",at:"19:00",day}));
  assert.equal(sent,0);
  assert.equal(h.read()[0].enabled,false);
});

test("本轮扫描中途停用后续项，不能按旧快照重新启用它",async t=>{
  const h=setup(t,["21:00","21:00"],(_,n)=>{
    if(n===1)h.timer.edit({op:"toggle",id:"t1"});
    return {ok:true,id:"r"+n};
  });
  await h.timer.tick();
  assert.equal(h.calls.length,1);
  assert.equal(h.read()[1].enabled,false);
});

test("等待期间的外部停用必须生效，恢复旧副本也不复活已取消的请求",async t=>{
  const release=Promise.withResolvers();
  const h=setup(t,["21:00"],()=>release.promise);
  const pending=h.timer.tick();
  try{
    const original=h.read();
    assert.ok(h.calls[0]());
    h.write([{...original[0],enabled:false}]);
    assert.equal(h.calls[0](),false);
    h.write(original);await h.timer.reload();
    assert.equal(h.calls[0](),false);
    await h.timer.tick();
    assert.equal(h.calls.length,1);
  }finally{release.resolve({ok:true,id:"r1"});await pending}
});

test("补跑只受理一次，保存回执受阻仍返回原编号，重新读取不重发",async t=>{
  const h=setup(t,["20:00"]);
  await h.timer.tick();
  const request={kind:"makeup",id:"t0",day,at:"20:00"};
  const ack=Promise.withResolvers();
  let starts=0;
  const submit=()=>h.timer.manual(h.target,due=>{
    assert.equal(due.trigger.kind,"makeup");
    assert.ok(due());
    starts++;
    return ack.promise;
  },request);
  const pending=submit();
  await assert.rejects(submit(),/正在受理/);
  h.block(()=>true);
  ack.resolve({ok:true,id:"accepted"});
  assert.equal((await pending).id,"accepted");
  await h.timer.reload();await h.timer.tick();
  assert.equal(h.read()[0].missed,null);
  assert.equal(h.read()[0].roundId,"accepted");
  assert.equal(starts,1);
});

test("同分钟两项都已登记，保存第一份回执时受阻不会漏掉另一份或重放",async t=>{
  const h=setup(t,["21:00","21:00"]);
  let injected=0;
  h.block(rows=>{
    if(rows[0].roundId!=="r1"||rows[1].last!==day)return false;
    injected++;h.at(65);return true;
  });
  await h.timer.tick();await h.timer.reload();await h.timer.tick();
  assert.equal(injected,1);
  assert.equal(h.calls.length,2);
  assert.deepEqual(h.read().map(t=>t.roundId),["r1","r2"]);
  assert.equal(h.timer.issue(),"");
});

test("等待时重读触发前的旧副本，重复心跳仍只提交原触发",async t=>{
  const ack=Promise.withResolvers();
  const h=setup(t,["21:00"],()=>ack.promise);
  const waiting=h.timer.tick();
  try{
    h.write(h.rows);await h.timer.reload();
    await h.timer.tick();h.at(65);await h.timer.tick();
    assert.equal(h.calls.length,1);
    assert.ok(h.calls[0]());
  }finally{ack.resolve({ok:true,id:"prior"});await waiting}
  assert.equal(h.read()[0].roundId,"prior");
  assert.equal(h.read()[0].missed,undefined);
});

// Exercise the standalone main process without a window, external program or socket.
for(const stop of [false,true]){
  test("MAA 同分钟的下一轮等待实际进程关闭，放行前再次核对启停 · "+stop,async t=>{
    const {createRequire}=require("node:module"),vm=require("node:vm");
    const {EventEmitter}=require("node:events"),{PassThrough}=require("node:stream");
    const home=fs.mkdtempSync(path.join(os.tmpdir(),"daily-worker-"));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    const root=path.join(home,"plugins"),dir=path.join(root,"maa");
    fs.mkdirSync(dir,{recursive:true});
    for(const f of ["manifest.json","daily.py","worker.py","open.py"])
      fs.copyFileSync(path.resolve(__dirname,"../packages/maa",f),path.join(dir,f));
    const grant=require("../src/main/plugins.cjs").read(dir).digest;
    fs.writeFileSync(path.join(home,"enabled.json"),JSON.stringify({maa:grant}));
    const main=path.resolve(__dirname,"../src/main/main.cjs"),load=createRequire(main),workers=[];
    const mocks={
      electron:{app:{getPath:()=>home,requestSingleInstanceLock:()=>false,quit(){}},
        protocol:{registerSchemesAsPrivileged(){}}},
      "./layout.cjs":{base:home,plugins:root,system:home,logs:home,data:()=>home},
      child_process:{spawn(){
        const child=new EventEmitter();
        for(const stream of ["stdin","stdout","stderr"])child[stream]=new PassThrough();
        child.stdout.end("locked\n");
        workers.push(child);
        return child;
      }},
    };
    const ctx=vm.createContext({__dirname:path.dirname(main),require:k=>mocks[k]??load(k),
      clearTimeout,setTimeout,console,process:{env:{}}});
    vm.runInContext(fs.readFileSync(main,"utf8"),ctx);
    vm.runInContext("scan();maaRemote={reserve:()=>({release(){}})}",ctx);
    let seconds=55;
    const timer=daily({home,now:()=>new Date(2026,11,23,21,0,seconds),
      send(){},report(){},run:(_,due)=>ctx.runMaa(due)});
    for(let i=0;i<2;i++)timer.edit({op:"add",at:"21:00",target:path.join(dir,"daily.py")});
    const pending=timer.tick();
    await new Promise(setImmediate);
    assert.equal(workers.length,1);
    if(stop)timer.edit({op:"toggle",id:timer.list()[1].id});
    seconds=65;
    await timer.tick();
    workers[0].emit("close");
    await pending;
    assert.equal(workers.length,stop?1:2);
    if(!stop)workers[1].emit("close");
    assert.equal(timer.list()[1].missed,stop?null:undefined);
    assert.equal(timer.list()[1].enabled,!stop);
  });
}
