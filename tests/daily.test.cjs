"use strict";

const {test}=require("node:test");
const assert=require("node:assert/strict");
const path=require("node:path"),fs=require("node:fs"),os=require("node:os");
const daily=require("../src/main/daily.cjs");
const {createDailyStore}=require("../src/main/daily-store.cjs");

function fixture(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-daily-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const file=path.join(home,"daily.json"),target=path.join(home,"stub.py");
  fs.writeFileSync(target,"# never executed");
  const rows=[{id:"active",enabled:true,target,at:"21:00"},{id:"paused",enabled:false,target,at:"22:00"}];
  const put=(data=rows)=>fs.writeFileSync(file,typeof data==="string"?data:JSON.stringify(data));
  const read=()=>JSON.parse(fs.readFileSync(file,"utf8"));
  const calls=[],events=[],alerts=[];
  let time=0;
  const open=(io=fs)=>daily({
    home,store:createDailyStore(home,io),now:()=>new Date(2026,11,23,21,0,time),
    run:async(target,due)=>{assert.ok(due());calls.push(target)},
    report:(_,body)=>alerts.push(body),send:event=>events.push(event),
  });
  return {file,home,target,rows,put,read,calls,alerts,events,open,advance:seconds=>{time=seconds},
    add:timer=>timer.edit({op:"add",target,at:"23:00"})};
}
const busy=()=>{throw Object.assign(Error("mock file lock"),{code:"EBUSY"})};

for(const [method,failures] of [["lstatSync",1],["readFileSync",1],["readFileSync",3]]){
  test("首次读取每日任务受阻后保留旧编号、停用设置和今日记录 · "+method+" "+failures,async t=>{
    const f=fixture(t);f.put();
    let left=failures;
    const timer=f.open({...fs,[method](file,...args){
      if(file===f.file&&left>0){left--;busy()}
      return fs[method](file,...args);
    }});
    assert.match(timer.issue(),/daily\.json/);
    assert.throws(()=>f.add(timer),/daily\.json/);
    assert.throws(()=>timer.ensure(f.target,"04:00"),/daily\.json/);
    assert.deepEqual(f.read(),f.rows);
    await Promise.all([timer.tick(),timer.tick()]);
    f.advance(10);await timer.tick();
    assert.equal(timer.issue(),"");
    assert.equal(timer.list().length,2);
    assert.equal(f.events.at(-1).dailyIssue,"");
    f.add(timer);
    const rows=f.read();
    assert.equal(rows.length,3);
    assert.equal(rows[0].id,"active");
    assert.equal(rows[0].last,"2026-12-23");
    assert.deepEqual(rows[1],f.rows[1]);
    await f.open().tick();
    assert.deepEqual(f.calls,[f.target]);
  });
}

test("读取恢复后已超过触发分钟只标记错过，不延迟补跑",async t=>{
  const f=fixture(t);f.put();
  let failures=2;
  const timer=f.open({...fs,readFileSync(...args){if(failures-->0)busy();return fs.readFileSync(...args)}});
  const tick=timer.tick();
  f.advance(60);
  await tick;
  assert.deepEqual(f.calls,[]);
  assert.equal(f.read()[0].missed,"2026-12-23");
});

test("持续占用限次等待，解锁前文件消失也不能创建空白配置",async t=>{
  const f=fixture(t);f.put();
  let hits=0,locked=true;
  const timer=f.open({...fs,readFileSync(...args){
    if(locked){hits++;busy()}
    return fs.readFileSync(...args);
  }});
  await timer.tick();
  assert.equal(hits,6);
  assert.deepEqual(f.read(),f.rows);
  assert.throws(()=>timer.edit({op:"delete",id:"paused"}),/daily\.json/);
  locked=false;fs.unlinkSync(f.file);
  await assert.rejects(timer.reload(),/daily\.json/);
  assert.throws(()=>f.add(timer),/daily\.json/);
  assert.equal(fs.existsSync(f.file),false);
  f.put();await timer.reload();await timer.tick();
  assert.deepEqual(f.calls,[f.target]);
});

test("内容损坏、重复键或任务编号重复不能按空配置处理",async t=>{
  const f=fixture(t);
  for(const raw of ["{","null","{}", "[null]",JSON.stringify([...f.rows,f.rows[0]]),
    JSON.stringify([{...f.rows[0],enabled:"false"}]),JSON.stringify([{...f.rows[0],last:"yesterday"}]),
    JSON.stringify(f.rows).replace('"enabled":true','"enabled":true,"en\\u0061bled":false')]){
    f.put(raw);const timer=f.open();
    await timer.tick();
    assert.match(timer.issue(),/daily\.json/);
    assert.throws(()=>timer.ensure(f.target,"04:00"),/daily\.json/);
    assert.throws(()=>f.add(timer),/daily\.json/);
    assert.equal(fs.readFileSync(f.file,"utf8"),raw);
  }
  assert.deepEqual(f.calls,[]);
});

test("安装待办只在确认首次创建或读回有效配置后添加，已有停用项保持停用",async t=>{
  const f=fixture(t),temp=f.file+".tmp";
  fs.writeFileSync(temp,"[]");
  const unresolved=f.open();
  assert.throws(()=>unresolved.ensure(f.target,"04:00"),/daily\.json/);
  fs.unlinkSync(temp);
  const timer=f.open();
  timer.ensure(f.target,"04:00");timer.ensure(f.target,"04:00");
  assert.equal(f.read().length,1);
  f.put([f.rows[1]]);
  f.open().ensure(f.target,"04:00");
  assert.deepEqual(f.read(),[f.rows[1]]);
});

for(const mode of ["before","during"]){
  test("编辑前或替换前发生外部改动，保留实际配置并要求重读 · "+mode,async t=>{
    const f=fixture(t);f.put();
    const changed=[{...f.rows[0],enabled:false},f.rows[1]];
    const timer=f.open({...fs,writeFileSync(file,...args){
      fs.writeFileSync(file,...args);
      if(file===f.file+".tmp"&&mode==="during")f.put(changed);
    }});
    if(mode==="before")f.put(changed);
    assert.throws(()=>f.add(timer),/daily\.json/);
    assert.deepEqual(f.read(),changed);
    await timer.reload();await timer.tick();
    assert.deepEqual(f.calls,[]);
    f.add(timer);
    assert.deepEqual(f.read().slice(0,2),changed);
  });
}

test("启动回执写入失败时保留当天的下发标记，重新读取及重启不再执行",async t=>{
  const f=fixture(t);f.put();
  let count=0;
  const timer=f.open({...fs,renameSync(...args){
    if(++count===2)busy();
    return fs.renameSync(...args);
  }});
  await timer.tick();
  assert.equal(count,3);
  assert.equal(timer.issue(),"");
  assert.equal(f.read()[0].status,"已启动 21:00");
  assert.equal(f.read()[0].last,"2026-12-23");
  await timer.tick();await f.open().tick();
  assert.deepEqual(f.calls,[f.target]);
  assert.deepEqual(f.alerts,[]);
});

for(const method of ["readFileSync","renameSync"]){
  test("下发前保存触发标记被占用一次，当前分钟内只执行一次 · "+method,async t=>{
    const f=fixture(t);f.put();f.advance(55);
    let inject=false;
    const timer=f.open({...fs,[method](...args){
      if(inject){inject=false;busy()}
      return fs[method](...args);
    }});
    inject=true;
    await timer.tick();f.advance(65);await timer.tick();
    assert.deepEqual(f.calls,[f.target]);
    assert.equal(f.read()[0].last,"2026-12-23");
    assert.equal(f.read()[0].status,"已启动 21:00");
  });
}

test("标记保存重试前已过触发分钟或被停用，不按旧快照启动",async t=>{
  for(const mode of ["timeout","disable"]){
    const f=fixture(t);f.put();f.advance(55);
    let first=true;
    const timer=f.open({...fs,renameSync(...args){
      if(first){first=false;busy()}
      return fs.renameSync(...args);
    }});
    const attempt=timer.tick();
    if(mode==="disable")f.put([{...f.rows[0],enabled:false},f.rows[1]]);
    else f.advance(65);
    await attempt;
    assert.deepEqual(f.calls,[]);
    if(mode==="disable")assert.equal(f.read()[0].enabled,false);
    else assert.equal(f.read()[0].missed,"2026-12-23");
  }
});

for(const mode of ["early","late","elapsed","pause","other"]){
  test("每日任务回执与启动分离，持久化障碍不应重放首项 · "+mode,async t=>{
    const f=fixture(t),other=path.join(f.home,"other.py");
    fs.writeFileSync(other,"# never executed");
    const rows=[f.rows[0],{...f.rows[1],at:"21:00",enabled:true,target:other}];
    f.put(rows);
    f.advance(mode==="early"?20:55);
    let swaps=0,blocked=true;
    const timer=f.open({...fs,renameSync(from,to){
      if(++swaps===2&&mode==="other"){
        const current=f.read();
        current[1].enabled=false;
        f.put(current);
        busy();
      }
      if(swaps===2&&mode==="elapsed")f.advance(65);
      if(swaps===2&&mode!=="pause")busy();
      if(mode==="pause"&&blocked&&swaps>=2)throw Object.assign(Error("no space"),{code:"ENOSPC"});
      return fs.renameSync(from,to);
    }});
    await timer.tick();
    if(mode==="pause"){
      assert.match(timer.issue(),/未保存/);
      assert.deepEqual(f.calls,[f.target]);
      assert.equal(timer.list()[0].status,"已启动 21:00");
      blocked=false;await timer.reload();await timer.tick();
    }
    f.advance(70);
    await f.open().tick();
    const expected=["elapsed","other"].includes(mode)?[f.target]:[f.target,other];
    assert.deepEqual(f.calls,expected);
    assert.equal(f.read()[0].status,"已启动 21:00");
    if(mode==="elapsed")assert.equal(f.read()[1].missed,"2026-12-23");
    if(mode==="other")assert.equal(f.read()[1].enabled,false);
    if(expected.length===2)assert.equal(f.read()[1].status,"已启动 21:00");
    assert.deepEqual(f.alerts,[]);
  });
}

test("每日任务读回同一编号的旧副本时修复显示，不覆盖另一个目标",async t=>{
  const f=fixture(t);f.put();
  const timer=f.open();await timer.tick();
  f.put();assert.throws(()=>f.add(timer),/未保存/);
  await timer.reload();await timer.tick();
  assert.deepEqual(f.calls,[f.target]);
  assert.equal(f.read()[0].status,"已启动 21:00");
  const other=path.join(f.home,"replaced.py");
  fs.writeFileSync(other,"# mock");
  f.put([{...f.rows[0],target:other,enabled:false}]);
  assert.throws(()=>f.add(timer),/未保存/);
  await timer.reload();
  assert.equal(timer.list()[0].last,undefined);
  assert.equal(f.read()[0].target,other);
});

const {entriesFor}=require("../src/main/agenda-model.mjs");
const eventsOn=(tasks,day,today)=>entriesFor(day,[],[],tasks,today);
test("改期与停用不会篡改当日启动回执，过去无证据的日期不补造计划",t=>{
  const f=fixture(t),day="2026-12-23";
  f.put([{...f.rows[0],at:"08:00",last:day,status:"已启动 08:00"}]);
  const timer=f.open();
  timer.edit({op:"time",at:"19:00",id:"active"});
  const today=eventsOn(timer.list(),day,day);
  assert.equal(today.length,1);
  assert.equal(today[0].at,"08:00");
  assert.deepEqual(eventsOn(timer.list(),"2026-12-01",day),[]);
  assert.equal(eventsOn(timer.list(),"2026-12-24",day)[0].at,"19:00");
  timer.edit({op:"toggle",id:"active"});
  assert.equal(eventsOn(timer.list(),day,day)[0].at,"08:00");
  assert.deepEqual(eventsOn(timer.list(),"2026-12-24",day),[]);
  timer.close();
});
test("跨日重启保留每天的真实启动时间，任务修改不产生额外调度",async t=>{
  const f=fixture(t);
  f.put([f.rows[0]]);
  const timer=f.open();
  await timer.tick();
  timer.edit({op:"time",at:"22:00",id:"active"});
  f.advance(25*3600);
  await timer.tick();await timer.tick();
  timer.close();
  const reboot=f.open(),day="2026-12-24";
  assert.equal(eventsOn(reboot.list(),"2026-12-23",day)[0].at,"21:00");
  assert.equal(eventsOn(reboot.list(),day,day)[0].at,"22:00");
  assert.equal(f.calls.length,2);
  reboot.close();
});
test("错过、手动补跑与失败记录使用各自时刻，已保存的日程不依赖最新设置",async t=>{
  const f=fixture(t),day="2026-12-23";
  f.put([{...f.rows[0],at:"19:00"}]);
  const timer=f.open();
  await timer.tick();
  assert.equal(eventsOn(timer.list(),day,day)[0].status,"已错过");
  await timer.manual(f.target,async()=>({id:"manual"}));
  timer.edit({op:"time",at:"20:00",id:"active"});
  const [row]=eventsOn(timer.list(),day,day);
  assert.equal(row.at,"21:00");assert.equal(row.done,true);
  timer.close();
  const failed=daily({home:f.home,now:()=>new Date(2026,11,24,20,0),report(){},send(){},
    run:async()=>{throw Error("synthetic failure")}});
  await failed.tick();
  failed.edit({op:"time",at:"07:00",id:"active"});
  const [event]=eventsOn(failed.list(),"2026-12-24","2026-12-24");
  assert.equal(event.at,"20:00");
  assert.equal(event.done,false);
  assert.equal(event.status,"启动失败");
  failed.close();
});

test("历史日期只显示保存过的状态，旧失败记录不编造启动时间",t=>{
  const f=fixture(t), today="2026-12-23";
  f.put([{...f.rows[0],last:"2026-12-21",status:"启动失败",at:"21:00"}]);
  const timer=f.open();
  assert.equal(eventsOn(timer.list(),"2026-12-21",today)[0].at,"");
  assert.deepEqual(eventsOn(timer.list(),"2026-12-22",today),[]);
  timer.close();
});
test("定时历史按天限量保留，重复日期的损坏原件不覆盖",async t=>{
  const f=fixture(t);
  const occurrences=Array.from({length:90},(_,day)=>({
    day:new Date(Date.UTC(2026,0,day+1)).toISOString().slice(0,10),at:"08:00",status:"已启动 08:00"
  }));
  f.put([{...f.rows[0],occurrences}]);
  let timer=f.open();
  await timer.tick();timer.close();
  const [row]=f.read();
  assert.equal(row.occurrences.length,90);
  assert.equal(row.occurrences[0].day,occurrences[1].day);
  assert.equal(row.occurrences.at(-1).day,"2026-12-23");
  f.put([{...row,occurrences:[occurrences[0],occurrences[0]]}]);
  const raw=fs.readFileSync(f.file,"utf8");
  timer=f.open();assert.ok(timer.issue());
  assert.equal(fs.readFileSync(f.file,"utf8"),raw);
  timer.close();
});
