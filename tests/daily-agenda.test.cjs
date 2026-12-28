"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const create=require("../src/main/agenda.cjs");
const {dayKey,shift,shiftMonth,span,occurs,entriesFor,homeworkRows}=require("../src/main/agenda-model.mjs");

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
