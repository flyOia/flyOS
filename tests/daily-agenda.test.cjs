"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const create=require("../src/main/agenda.cjs");
const {dayKey,shift,shiftMonth,span,occurs,dayAfterSave,entriesFor,homeworkRows}=require("../src/main/agenda-model.mjs");

function fixture(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-agenda-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const posts=[], state={now:new Date("2026-12-31T23:55:10")};
  const open=()=>create({home,notify:(...args)=>posts.push(args),now:()=>state.now});
  const service=open();
  assert.deepEqual(service.command({op:"list"}),[]);
  return {service,command:service.command,posts,state,open,home};
}
const first={op:"add",title:"复习",day:"2027-01-01",at:"00:10",lead:15,repeat:"daily"};

test("跨年、周一为首日与月末翻页按本机日期计算",()=>{
  assert.equal(shift("2026-12-31",1),"2027-01-01");
  assert.equal(shiftMonth("2028-01-31",1),"2028-02-29");
  assert.equal(shiftMonth("2026-01-31",1),"2026-02-28");
  assert.deepEqual(span("2027-01-01","week"),["2026-12-28","2026-12-29","2026-12-30","2026-12-31","2027-01-01","2027-01-02","2027-01-03"]);
  const month=span("2027-05-03","month");
  assert.equal(month.length,42);
  assert.equal(month[0],"2027-04-26");
  assert.deepEqual(span("2028-02-29","day"),["2028-02-29"]);
  assert.equal(occurs({...first,repeat:"weekday"},"2027-01-02"),false);
  assert.equal(occurs({...first,repeat:"weekly"},"2027-01-08"),true);
  assert.equal(occurs({...first,repeat:"monthly",day:"2027-01-31"},"2027-02-28"),false);
  assert.equal(occurs(first,"2026-12-31"),false);
});
test("单份日程在月历和每日任务之间共享，单次完成、改期、删除不复制记录",t=>{
  const {command,open}=fixture(t);
  const [row]=command(first);
  const completed=command({op:"complete",id:row.id,revision:row.revision,day:first.day,done:true});
  const on=day=>entriesFor(day,completed,[],[],first.day);
  assert.equal(on(first.day)[0].done,true);
  assert.equal(on("2027-01-02")[0].done,false);
  assert.throws(()=>command({...row,op:"delete"}));
  const next=command({...completed[0],op:"edit",at:"08:30",title:"调整时间"});
  assert.deepEqual(next[0].done,[first.day]);
  const moved=command({...next[0],op:"edit",day:"2027-02-01",repeat:"none"});
  assert.equal(moved.length,1);
  assert.equal(moved[0].id,row.id);
  assert.deepEqual(moved[0].done,[]);
  assert.deepEqual(open().command({op:"list"}),moved);
  assert.deepEqual(command({...moved[0],op:"delete"}),[]);
});
test("跨午夜提前提醒按日防重，重启、改标题、已完成及无提醒均不重发",t=>{
  const {service,posts,state,open,command}=fixture(t);
  const [row]=command(first);
  command({...first,at:"",lead:null,repeat:"none"});
  service.tick();service.tick();
  assert.deepEqual(posts,[["日程提醒","复习 · 2027-01-01 00:10"]]);
  command({...row,op:"edit",title:"复习二"});
  const again=open();
  again.tick();assert.equal(posts.length,1);
  const [rev]=again.command({op:"list"});
  again.command({...rev,op:"complete",day:"2027-01-02",done:true});
  state.now=new Date("2027-01-01T23:55:10");
  again.tick();assert.equal(posts.length,1);
  state.now=new Date("2027-01-02T23:55:59");
  again.tick();assert.equal(posts.length,2);
  assert.match(posts[1][1],/复习二/);
});
test("输入校验及外部改写保护，独立日程损坏不改动自动任务",t=>{
  const {command,home,service,posts,open}=fixture(t);
  for(const bad of [{day:"2027-02-29"},{at:"24:00"},{repeat:"arbitrary"},{title:" "},{lead:-1},{lead:1.5},{at:""}])
    assert.throws(()=>command({...first,...bad}));
  const [row]=command(first);
  const auto=path.join(home,"daily.json"),file=path.join(home,"agenda.json");
  fs.writeFileSync(auto,"[]");
  fs.writeFileSync(file,"[");
  service.tick();
  assert.deepEqual(posts,[]);
  assert.throws(()=>command({...row,op:"delete"}));
  assert.throws(()=>open().command({op:"list"}));
  assert.equal(fs.readFileSync(auto,"utf8"),"[]");
  assert.equal(fs.readFileSync(file,"utf8"),"[");
});
test("学习通按同步结果分类，逾期仅带入今天，已提交只读，程序启动保留原回执",()=>{
  const now=new Date("2026-12-27T12:00:00"),day=dayKey(now);
  const rows=[[-28,"未交"],[5,"未交"],[30,"未交"],[1,"待批阅"],[3,"已完成"]].map(([hours,group],i)=>
    ({group,title:"作业"+i,course:"示例",due:now.getTime()/1000+hours*3600}));
  rows.push({title:"无日期",group:"未交"});
  const assignments=homeworkRows({rows},now);
  assert.deepEqual(assignments.map(r=>r.status),["已逾期","待批阅","已完成","即将截止","待提交","待提交"]);
  assert.equal(entriesFor(day,[],assignments,[],day).some(r=>r.late),false);
  const todo=entriesFor(day,[],assignments,[],day,true);
  assert.equal(todo.filter(r=>r.late).length,1);
  assert.equal(todo.filter(r=>r.done).length,2);
  assert.ok(todo.every(r=>!r.item));
  assert.equal(entriesFor("2026-12-28",[],assignments,[],day,true).length,1);
  const tasks=[{target:"plugins/maa/daily.py",id:"daily",at:"04:00",enabled:true,last:day,status:"已启动 04:00"}];
  const [auto]=entriesFor(day,[],[],tasks,day);
  assert.equal(auto.title,"MAA · 日常任务");
  assert.equal(auto.status,tasks[0].status);
  assert.equal(auto.done,true);
  assert.equal(entriesFor("2026-12-28",[],[],tasks,day)[0].done,false);
});

test("未入箱的同轮提醒可恢复，重启和重复检查只成功入箱一次",t=>{
  const {home,command,state}=fixture(t);
  const [row]=command(first);
  const attempts=[];
  let blocked=true;
  const open=()=>create({home,now:()=>state.now,enqueue(key,title,body){
    attempts.push(key);
    if(blocked)throw Object.assign(Error("inbox unavailable"),{notWritten:true});
  }});
  const a=open();
  a.tick();
  assert.equal(a.command({op:"reminders"})[0].state,"pending");
  assert.equal(JSON.parse(fs.readFileSync(path.join(home,"agenda.json")))[0].reminded,undefined);
  blocked=false;
  const b=open();
  b.tick();b.tick();open().tick();
  assert.equal(attempts.length,2);
  assert.equal(attempts[0],attempts[1]);
  assert.deepEqual(b.command({op:"reminders"}),[]);
  assert.equal(b.command({op:"list"})[0].revision,row.revision);
});

test("已入箱后回执丢失按编号复核，不能确认时保留提示而不重发",t=>{
  const {home,command,state}=fixture(t);
  command(first);
  command({...first,title:"作业"});
  let attempts=0;
  const visible=new Set();
  const open=()=>create({home,now:()=>state.now,received:key=>visible.has(key),
    enqueue(key,title,body){
      attempts++;
      if(body.includes("复习"))visible.add(key);
      throw Error("lost receipt");
    }});
  open().tick();
  const b=open();b.tick();b.tick();
  assert.equal(attempts,2);
  const warnings=b.command({op:"reminders"});
  assert.equal(warnings.length,1);
  assert.equal(warnings[0].title,"作业");
  assert.equal(warnings[0].state,"unknown");
  assert.throws(()=>b.command({...warnings[0],op:"retryReminder"}));
  b.command({...warnings[0],op:"dismissReminder"});
  b.tick();
  assert.deepEqual(b.command({op:"reminders"}),[]);
  assert.equal(attempts,2);
});

test("错过原定分钟仅手动补发明确失败的提醒，重复提交不重发",t=>{
  const {home,command,state}=fixture(t);
  command(first);
  let sent=0;
  const a=create({home,now:()=>state.now,enqueue(){
    if(!sent++)throw Object.assign(Error("busy"),{notWritten:true});
  }});
  a.tick();
  const [warning]=a.command({op:"reminders"});
  state.now=new Date("2027-01-01T00:01:00");a.tick();
  assert.equal(sent,1);
  const retry={...warning,op:"retryReminder"};
  a.command(retry);
  assert.throws(()=>a.command(retry));
  assert.equal(sent,2);
});

test("真实临时收件箱在写入受阻后恢复，弹窗失败不重复入箱",t=>{
  const {home,state,command}=fixture(t);
  command(first);
  const inbox=path.join(home,"inbox");
  let scans=0;
  const service=create({home,now:()=>state.now,...require("../src/main/agenda-inbox.cjs")(home,()=>{
    scans++;throw Error("模拟弹窗不可用");
  })});
  service.tick();
  assert.equal(service.command({op:"reminders"})[0].state,"pending");
  fs.mkdirSync(inbox);
  service.tick();service.tick();
  const names=fs.readdirSync(inbox);
  assert.equal(names.length,1);
  assert.match(names[0],/^[a-f0-9]{32}\.json$/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(inbox,names[0]))).title,"日程提醒");
  assert.equal(scans,1);
  assert.deepEqual(service.command({op:"reminders"}),[]);
});

test("收件箱成功而日程写回中断，重启只核对原编号",t=>{
  const {home,state,command}=fixture(t);
  command(first);
  const inbox=path.join(home,"inbox");fs.mkdirSync(inbox);
  const createInbox=require("../src/main/agenda-inbox.cjs");
  const open=()=>create({home,now:()=>state.now,...createInbox(home,()=>{})});
  const rename=fs.renameSync;
  let saves=0;
  t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===path.join(home,"agenda.json")&&++saves===2)throw Error("模拟写回中断");
    return rename(from,to);
  });
  open().tick();
  assert.equal(fs.readdirSync(inbox).length,1);
  const reboot=open();
  reboot.tick();reboot.tick();
  assert.deepEqual(reboot.command({op:"reminders"}),[]);
  assert.equal(fs.readdirSync(inbox).length,1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home,"agenda.json")))[0].reminded,first.day);
});

for(const mode of ["short","minute","edited","completed","deleted","writeback"]){
  test("日程登记受阻保留同分钟的每一项 · "+mode,t=>{
    const {home,command,service,state,posts,open}=fixture(t);
    const [one]=command(first);
    command({...first,title:"清单"});
    const rename=fs.renameSync;
    let blocked=true;
    t.mock.method(fs,"renameSync",(from,to)=>{
      if(blocked&&to===path.join(home,"agenda.json"))throw Object.assign(Error("busy"),{code:"EBUSY"});
      return rename(from,to);
    });
    const start=state.now.getTime();
    for(let n=0;n<(mode==="short"?1:6);n++){
      state.now=new Date(start+10000*n);service.tick();
      assert.equal(posts.length,0);
      const warnings=service.command({op:"reminders"});
      assert.equal(warnings.length,2);
      assert.ok(warnings.every(r=>r.state==="unregistered"));
    }
    blocked=false;
    if(mode==="short"){
      service.tick();service.tick();open().tick();
      assert.equal(posts.length,2);assert.deepEqual(service.command({op:"reminders"}),[]);
      return;
    }
    state.now=new Date(start+60000);
    if(mode==="edited"||mode==="completed"||mode==="deleted"){
      const rows=JSON.parse(fs.readFileSync(path.join(home,"agenda.json")));
      if(mode==="edited"){rows[0].revision="changed";rows[0].at="10:00"}
      if(mode==="completed")rows[0].done=[first.day];
      if(mode==="deleted")rows.shift();
      fs.writeFileSync(path.join(home,"agenda.json"),JSON.stringify(rows));
    }
    const reboot=open();
    reboot.tick();
    assert.equal(posts.length,0);
    const warnings=reboot.command({op:"reminders"});
    if(mode==="edited"||mode==="completed"||mode==="deleted"){
      assert.deepEqual(warnings.map(w=>w.title),["清单"]);
      assert.throws(()=>reboot.command({op:"retryReminder",...one,day:first.day}));
      return;
    }
    assert.equal(warnings.length,2);
    const retry={...warnings[0],op:"retryReminder"};
    if(mode==="writeback"){
      blocked=true;assert.throws(()=>reboot.command(retry));blocked=false;
      assert.equal(posts.length,0);
      assert.equal(reboot.command({op:"reminders"}).length,2);
    }
    reboot.command(retry);
    assert.throws(()=>reboot.command(retry));
    reboot.command({...warnings[1],op:"dismissReminder"});
    assert.equal(posts.length,1);
    const final=open();final.tick();
    assert.deepEqual(final.command({op:"reminders"}),[]);
  });
}

for(const mode of ["valid","empty","unrelated","wrong-body","invalid","duplicate","missing","large"]){
  test("核对投递原件的结构、编号和内容 · "+mode,t=>{
    const {home,command,state}=fixture(t);
    command(first);
    const dir=path.join(home,"inbox");fs.mkdirSync(dir);
    let calls=0,expected,file;
    const firstRun=create({home,now:()=>state.now,enqueue(key,title,body){
      calls++;
      file=path.join(dir,key+".json");
      expected=JSON.stringify({app:"flyOS",title,body});
      const text={valid:expected,empty:"",unrelated:JSON.stringify({app:"other",title,body}),
        "wrong-body":JSON.stringify({app:"flyOS",title,body:"different"}),invalid:"{",
        duplicate:expected.replace("{",'{"app":"other",'),large:expected+" ".repeat(33000)}[mode];
      if(text!==undefined)fs.writeFileSync(file,text);
      throw Error("missing acknowledgement");
    }});
    firstRun.tick();
    const prior=fs.existsSync(file)?fs.readFileSync(file):null;
    const inbox=require("../src/main/agenda-inbox.cjs")(home,()=>{});
    const reboot=create({home,now:()=>state.now,...inbox});
    reboot.tick();reboot.tick();
    const warnings=reboot.command({op:"reminders"});
    assert.equal(calls,1);
    if(mode==="valid")return assert.deepEqual(warnings,[]);
    assert.equal(warnings[0]?.state,"unknown");
    assert.throws(()=>reboot.command({...warnings[0],op:"retryReminder"}));
    if(prior)assert.deepEqual(fs.readFileSync(file),prior);
    else assert.equal(fs.existsSync(file),false);
    fs.writeFileSync(file,expected);
    state.now=new Date("2027-01-01T00:04:00");
    reboot.tick();
    assert.deepEqual(reboot.command({op:"reminders"}),[]);
  });
}

test("同名异常文件不得被补发覆盖",t=>{
  const {home}=fixture(t),dir=path.join(home,"inbox");
  fs.mkdirSync(dir);
  const key="c".repeat(32),file=path.join(dir,key+".json");
  fs.writeFileSync(file,"{}");
  const inbox=require("../src/main/agenda-inbox.cjs")(home,()=>{});
  assert.throws(()=>inbox.enqueue(key,"日程提醒","测试 · 今天 14:00"));
  assert.equal(fs.readFileSync(file,"utf8"),"{}");
});

test("登记与备用记录同时受阻时保留本次提示，恢复后跨进程可见，不迟发",t=>{
  const {home,service,state,posts,open,command}=fixture(t);
  command(first);
  const rename=fs.renameSync,write=fs.writeFileSync;
  let locked=true;
  t.mock.method(fs,"renameSync",(from,to)=>{
    if(locked&&to===path.join(home,"agenda.json"))throw Error("busy");
    return rename(from,to);
  });
  t.mock.method(fs,"writeFileSync",(file,...args)=>{
    if(locked&&file===path.join(home,"agenda-pending.json"))throw Error("busy");
    return write(file,...args);
  });
  service.tick();
  assert.equal(service.command({op:"reminders"})[0].state,"unregistered");
  locked=false;state.now=new Date("2027-01-01T00:02:00");service.tick();
  const reboot=open();
  const [warning]=reboot.command({op:"reminders"});
  assert.equal(warning.state,"pending");assert.equal(posts.length,0);
  reboot.command({...warning,op:"dismissReminder"});
  assert.deepEqual(open().command({op:"reminders"}),[]);
});

test("多项提醒中第一条写回受阻，恢复时仅第二条未登记",t=>{
  const {home,state,command}=fixture(t);
  command(first);command({...first,title:"第二条"});
  const dir=path.join(home,"inbox");fs.mkdirSync(dir);
  const createInbox=require("../src/main/agenda-inbox.cjs");
  const open=()=>create({home,now:()=>state.now,...createInbox(home,()=>{})});
  const rename=fs.renameSync;let writes=0;
  t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===path.join(home,"agenda.json")&&++writes===2)throw Error("busy");
    return rename(from,to);
  });
  open().tick();
  const original=fs.readdirSync(dir);
  assert.equal(original.length,1);
  state.now=new Date("2027-01-01T00:04:00");
  const reboot=open();reboot.tick();
  const warnings=reboot.command({op:"reminders"});
  assert.deepEqual(warnings.map(w=>w.title),["第二条"]);
  assert.deepEqual(fs.readdirSync(dir),original);
  reboot.command({...warnings[0],op:"retryReminder"});
  assert.equal(fs.readdirSync(dir).length,2);
  assert.deepEqual(open().command({op:"reminders"}),[]);
});

for(const mode of ["truncated","locked","resume-in-minute","both-blocked","overlap","confirmed","unknown"]){
  test("备用记录读取失败时保留日程与受影响提醒 · "+mode,t=>{
    const {home,command,open,state,posts}=fixture(t);
    const [one]=command(first);
    command({...first,title:"第二条"});
    const all=command({...first,title:"普通待办",at:"",lead:null});
    const primary=path.join(home,"agenda.json"),file=path.join(home,"agenda-pending.json");
    const rows=JSON.parse(fs.readFileSync(primary));
    const backup=[{id:one.id,revision:one.revision,day:first.day,key:"a".repeat(32),
      start:first.day,at:first.at,lead:first.lead,repeat:first.repeat}];
    if(mode==="confirmed")rows[0].reminded=first.day;
    if(mode==="unknown")rows[0].deliveries=[{day:first.day,key:"b".repeat(32),state:"sending"}];
    fs.writeFileSync(primary,JSON.stringify(rows));
    const original=mode==="truncated"?"[":mode==="overlap"?JSON.stringify(backup):"[]";
    fs.writeFileSync(file,original);
    let locked=true;
    const read=fs.readFileSync,rename=fs.renameSync;
    const busy=()=>{throw Object.assign(Error("busy"),{code:"EBUSY"})};
    t.mock.method(fs,"readFileSync",(name,...args)=>
      name===file&&locked&&mode!=="truncated"?busy():read(name,...args));
    t.mock.method(fs,"renameSync",(source,dest)=>
      dest===primary&&locked&&mode==="both-blocked"?busy():rename(source,dest));
    const a=open();
    assert.deepEqual(a.command({op:"list"}),all);
    assert.equal(a.command({op:"list",withStatus:true}).readOnly,true);
    assert.throws(()=>a.command(first),/只读/);
    assert.throws(()=>a.command({...one,op:"delete"}),/只读/);
    const start=state.now.getTime();
    for(let n=0;n<(mode==="resume-in-minute"?1:6);n++){
      state.now=new Date(start+10000*n);
      a.tick();
      assert.equal(posts.length,0);
      assert.deepEqual(a.command({op:"list"}),all);
    }
    assert.equal(read(file,"utf8"),original);
    const pending=a.command({op:"reminders"});
    assert.deepEqual(a.command({op:"reminders",withStatus:true}),{readOnly:true,warnings:pending});
    assert.equal(pending.length,mode==="confirmed"?1:2);
    assert.throws(()=>a.command({...pending[0],op:"retryReminder"}),/只读/);
    assert.throws(()=>a.command({...pending[0],op:"dismissReminder"}),/只读/);
    // Restart before recovery when the primary file could store the missed minute.
    const b=mode==="both-blocked"||mode==="resume-in-minute"?a:open();
    if(b!==a)assert.deepEqual(b.command({op:"list"}),all);
    locked=false;
    if(mode==="truncated")fs.writeFileSync(file,"[]");
    state.now=new Date(start+(mode==="resume-in-minute"?10000:60000));
    b.tick();b.tick();
    assert.equal(b.command({op:"list",withStatus:true}).readOnly,false);
    const c=open();
    c.tick();
    if(mode==="resume-in-minute"){
      assert.equal(posts.length,2);
      assert.deepEqual(c.command({op:"reminders"}),[]);
      return;
    }
    assert.equal(posts.length,0);
    const warnings=c.command({op:"reminders"});
    assert.equal(warnings.length,mode==="confirmed"?1:2);
    if(mode==="unknown"){
      assert.equal(warnings[0].state,"unknown");
      assert.throws(()=>c.command({...warnings[0],op:"retryReminder"}),/安全补发/);
    }
    const retry={...warnings.at(-1),op:"retryReminder"};
    c.command(retry);
    assert.throws(()=>c.command(retry));
    if(warnings.length===2)c.command({...warnings[0],op:"dismissReminder"});
    assert.deepEqual(open().command({op:"reminders"}),[]);
    assert.equal(posts.length,1);
  });
}

for(const [rule,origin,day] of [
  ["daily","2026-12-29","2027-01-02"],
  ["weekly","2026-09-21","2027-01-04"],
  ["monthly","2026-12-31","2027-03-31"],
  ["weekday","2026-12-25","2027-01-04"],
]){
  test("编辑重复日程保持当前发生日和完成记录 · "+rule,t=>{
    const {command,open}=fixture(t);
    const [created]=command({...first,repeat:rule,day:origin});
    const [before]=command({op:"complete",id:created.id,revision:created.revision,day,done:true});
    const change={...before,op:"edit",title:"改名",at:"11:20",lead:30};
    command(change);
    const selected=dayAfterSave(day,change,before);
    assert.equal(selected,day);
    const rows=open().command({op:"list"});
    assert.equal(rows.length,1);
    assert.equal(rows[0].day,origin);
    assert.deepEqual(rows[0].done,[day]);
    const [entry]=entriesFor(selected,rows,[],[],day);
    assert.equal(entry.title,"改名");
    assert.equal(entry.at,"11:20");
    assert.equal(entry.done,true);
  });
}
test("改期、新建或当前日期不再适用时跟随新日期，勾选和删除不跳页",()=>{
  const day="2027-01-04",original={...first,day:"2026-09-21",repeat:"weekly"};
  const edit={...original,op:"edit"};
  assert.equal(dayAfterSave(day,{...edit,repeat:"daily"},original),day);
  assert.equal(dayAfterSave(day,{...edit,repeat:"none"},original),original.day);
  assert.equal(dayAfterSave(day,{...edit,repeat:"monthly"},original),original.day);
  assert.equal(dayAfterSave(day,{...edit,day:"2026-12-28"},original),"2026-12-28");
  assert.equal(dayAfterSave(day,{...edit,day:"2027-01-09",repeat:"none"},{...original,repeat:"none"}),"2027-01-09");
  assert.equal(dayAfterSave(day,first),first.day);
  for(const op of ["delete","complete"])assert.equal(dayAfterSave(day,{op,day:original.day},original),day);
});
