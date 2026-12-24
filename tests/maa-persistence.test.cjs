"use strict";
const {test}=require("node:test"), assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {service}=require("../src/main/maa/maa-bark.cjs");
const {records}=require("../src/main/maa/maa-records.cjs");

function setup(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-daily-result-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const layout={data:()=>home,logs:home,plugins:home};
  const file=path.join(home,"reports.json");
  fs.mkdirSync(path.join(home,"maa"));
  const start=Date.now()/1000-60, date=new Date(start*1000);
  const pad=n=>String(n).padStart(2,"0");
  const stamp=pad(date.getMonth()+1)+"-"+pad(date.getDate())+" "+
    [date.getHours(),date.getMinutes(),date.getSeconds()].map(pad).join(":")+" ";
  const lines=["已读取勾选 · 模拟任务","已收到 MAA 远程回执","执行结果 · "+start+" · 已完成"];
  function save(closed,reportTicket){
    const log=[...lines];
    if(closed!==undefined)log.push("队列已结束 · "+(closed?"模拟器已关闭":"模拟器关闭失败"));
    fs.writeFileSync(path.join(home,"maa","daily.log"),log.map(s=>stamp+s).join("\n"));
    fs.writeFileSync(path.join(home,"state.json"),JSON.stringify({started:start,active:closed===undefined,
      ended:(start+10)*1000,execution:"已完成",closed,reportTicket}));
  }
  save();
  const sent=[];
  const open=extra=>service(layout,null,{authorized:()=>true,key:async()=>"mock",network:async()=>null,
    post:async msg=>sent.push(msg),...extra});
  async function register(reports){
    save(undefined,reports.capture(start));
    assert.equal(await reports.stage(start),true);
  }
  return {open,start,save,register,sent,file,home,read:()=>JSON.parse(fs.readFileSync(file))};
}

test("确认结果独立于关闭状态，旧版未结束日志仍为未确认",()=>{
  const prefix="12-23 20:00:01 ";
  const first=[ "已读取勾选 · 模拟","已收到 MAA 远程回执" ];
  const parse=lines=>records(lines.map(s=>prefix+s).join("\n"))[0];
  assert.equal(parse(first).state,"未确认");
  const result=[...first,"执行结果 · 123.5 · 有报错"];
  assert.equal(parse(result).state,"有报错");
  assert.equal(parse(result).closed,undefined);
  const closed=parse([...result,"队列有报错 · 模拟器关闭失败"]);
  assert.equal(closed.state,"有报错");
  assert.equal(closed.closed,false);
  assert.equal(parse([first[0],result[2]]).state,"未确认");
});

for(const phase of ["closing","closed","failed","no-key","timeout","revoked","switched","expired"]){
  test("模拟中断和重启，自动战报按同一轮登记和核对 · "+phase,async t=>{
    const h=setup(t);
    const reports=h.open();
    await h.register(reports);
    await reports.resume();
    assert.equal(h.sent.length,0);
    if(phase!=="closing")h.save(phase!=="failed");
    if(phase==="switched"){
      await reports.action({op:"auto",value:false});
      await reports.action({op:"auto",value:true});
    }
    if(phase==="expired"){
      const state=h.read();state.pendingRounds[0].ended-=86400000;
      fs.writeFileSync(h.file,JSON.stringify(state));
    }
    if(phase==="no-key")await h.open({key:async()=>{throw Error("busy")}}).resume();
    if(phase==="revoked")await h.open({authorized:()=>false}).resume();
    assert.equal(h.sent.length,0);
    const restart=h.open(phase==="timeout"?{post:async m=>{h.sent.push(m);throw Error("timeout")}}:{});
    await Promise.all([restart.resume(),restart.resume()]);
    const again=h.open();
    await again.resume();
    const {runs}=await again.action({op:"summary"});
    assert.equal(runs[0].state,"已完成");
    assert.equal(h.sent.length,Number(!["switched","expired"].includes(phase)));
    assert.equal(h.read().pendingRounds.length,0);
    if(phase==="closing")assert.match(h.sent[0].body,/关闭.*未确认/);
    if(phase==="failed")assert.match(h.sent[0].body,/关闭失败/);
    if(phase==="timeout")assert.match(runs[0].report,/未确认/);
    if(phase==="closed")assert.match(runs[0].report,/已发|接收/);
  });
}

test("实际 Python 日常脚本在关闭前保存执行结论，错误回调不产生成功记录",()=>{
  const env={...process.env,PYTHONOPTIMIZE:""};
  for(const k of Object.keys(env))if(k.startsWith("FLYOS_"))delete env[k];
  require("node:child_process").execFileSync(process.platform==="win32"?"python":"python3",
    ["-B","-X","utf8",path.join(__dirname,"maa-persistence.py")],{env,timeout:15000,windowsHide:true});
});

test("等待回执时重启不会重复发送，明确回执可替代暂时的未确认",async t=>{
  const h=setup(t),started=Promise.withResolvers(),finish=Promise.withResolvers();
  const live=h.open({post:async msg=>{h.sent.push(msg);started.resolve();await finish.promise}});
  await h.register(live);h.save(true);
  const sending=live.finish(h.start);
  await started.promise;
  try{
    assert.equal((await live.action({op:"summary"})).runs[0].report,"等待战报回执");
    const restart=h.open();
    await restart.resume();
    assert.match((await restart.action({op:"summary"})).runs[0].report,/未确认/);
    assert.equal(h.sent.length,1);
  }finally{finish.resolve();await sending}
  const next=h.open();
  await next.resume();
  assert.match((await next.action({op:"summary"})).runs[0].report,/已发|接收/);
  assert.equal(h.sent.length,1);
});

for(const action of ["restart","switch","revoked","removed","unreadable"]){
  test("执行结果已写盘、待发尚未登记，恢复时仍按当时的开关核对 · "+action,async t=>{
    const h=setup(t),worker=h.open();
    h.save(undefined,worker.capture(h.start));
    await worker.resume();
    assert.equal(h.sent.length,0);
    if(action==="switch")for(const value of [false,true])await worker.action({op:"auto",value});
    if(action==="removed")fs.unlinkSync(h.file);
    if(action==="unreadable")fs.writeFileSync(h.file,'{"auto":true,"auto":false}');
    let granted=true;
    const next=h.open({authorized:()=>granted,key:async()=>{granted=action!=="revoked";return "mock"}});
    await next.resume();
    assert.equal(h.sent.length,Number(action==="restart"));
    if(action==="unreadable")assert.equal(fs.readFileSync(h.file,"utf8"),'{"auto":true,"auto":false}');
    await h.open().resume();
    assert.equal(h.sent.length,Number(["restart","revoked"].includes(action)));
  });
}

test("发送成功后按轮保存回执失败，重启只修复记录",async t=>{
  const h=setup(t),reports=h.open(),rename=fs.renameSync;
  await h.register(reports);h.save(true);
  const fault=t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===h.file&&JSON.parse(fs.readFileSync(from)).roundResults?.[0]?.[1]?.startsWith("已发"))
      throw Object.assign(Error("full"),{code:"ENOSPC"});
    return rename(from,to);
  });
  await reports.finish(h.start);
  fault.mock.restore();
  assert.equal(h.read().roundResults[0][1],"战报未确认送达");
  await h.open().resume();
  assert.match(h.read().roundResults[0][1],/已发/);
  assert.equal(h.sent.length,1);
});

test("战报存储不可读时仍能查看执行历史，并保留原件",async t=>{
  const h=setup(t);
  h.save(false);
  const broken='{"auto":';
  fs.writeFileSync(h.file,broken);
  const reports=h.open();
  const data=await reports.action({op:"summary"});
  assert.equal(data.runs[0].state,"已完成");
  assert.equal(data.runs[0].closed,false);
  assert.match(data.reportProblem,/战报记录暂不可读/);
  await assert.rejects(reports.action({op:"auto",value:true}));
  assert.equal(fs.readFileSync(h.file,"utf8"),broken);
});
