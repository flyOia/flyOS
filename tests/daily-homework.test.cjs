"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {execFileSync}=require("node:child_process");
const path=require("node:path");
const {homeworkRows,entriesFor,dayKey}=require("../src/main/agenda-model.mjs");
const {projection}=require("../src/main/business.cjs");

test("无截止时间的历史提交和未交项不计入每日进度，日期变更也不漂移",()=>{
  const rows=Array.from({length:10},()=>({title:"已交",group:"已完成",status:"已批阅",due:null}));
  rows.push({title:"无时间",group:"未交",due:null},{title:"已截止",group:"未交",time:"已截止"},
    {title:"已批阅",group:"已完成",time:"已截止"},{title:"有截止",group:"未交",due:new Date("2026-12-27T13:00:00").getTime()/1000});
  for(const d of [27,28]){
    const now=new Date(2026,11,d,12);
    const items=homeworkRows({rows},now);
    const today=entriesFor(dayKey(now),[],items,[],dayKey(now),true);
    assert.deepEqual(today.map(e=>e.title),["有截止"]);
    assert.equal(items.filter(e=>!e.day).length,13);
    assert.equal(items.find(e=>e.title==="已截止").status,"已逾期");
    assert.equal(items.find(e=>e.title==="已批阅").late,false);
    assert.equal(items.find(e=>e.title==="无时间").late,false);
    assert.equal(today[0].late,d===28);
  }
});
test("只有日期按当天归属，未提供具体时刻时不编造时间",()=>{
  const board={rows:[{title:"有日期",group:"未交",dueDay:"2026-12-27"},
    {title:"坏日期",group:"未交",dueDay:"2026-02-29"}]};
  const a=homeworkRows(board,new Date("2026-12-27T22:00:00"));
  assert.equal(a[0].day,"2026-12-27");assert.equal(a[0].at,"");assert.equal(a[0].late,false);
  assert.ok(!a[1].day);
  assert.equal(homeworkRows(board,new Date("2026-12-28T00:00:01"))[0].late,true);
});
test("同步解析显式日期、倒计时、过期与未知文案，不读取个人快照",()=>{
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith("FLYOS_")));
  execFileSync(process.platform==="win32"?"python":"python3",["-B","-X","utf8","-c",[
    "from provider import deadline, deadline_details",
    "from datetime import datetime",
    "now=datetime(2026,12,27,9,0).timestamp()",
    "assert deadline('剩余 1 天 2 小时 5 分钟',now)==now+93900",
    "assert deadline('截止时间 2026-12-20 15:00',now)==datetime(2026,12,20,15).timestamp()",
    "assert deadline('2026年12月28日 09:15:30 截止',now)==datetime(2026,12,28,9,15,30).timestamp()",
    "assert deadline_details('截止日期 2026/12/27',now)['dueDay']=='2026-12-27'",
    "assert deadline_details('已截止',now)['overdue']",
    "assert deadline('开始时间 2026-12-27 11:00',now) is None",
    "assert not deadline_details('未截止',now)['overdue']",
    "for text in ['截止 2026-02-29 09:30','2026-12-31 27:00','未知','已截止','']:",
    "    assert deadline(text,now) is None",
  ].join("\n")],{cwd:path.resolve(__dirname,"../packages/homework"),env,timeout:15000,windowsHide:true});
});
test("手机只投影可信日期和截止状态，不透传来源原文",()=>{
  const rows=[{group:"未交",title:"题目",dueDay:"2026-12-29"},{group:"未交",overdue:true,time:"private"},
    {group:"待批阅",overdue:true,time:"private"},{group:"未交",dueDay:"invalid"}];
  const result=projection("homework",{widgets:{board:{rows}}});
  assert.deepEqual(result.deadlineHints,["2026-12-29","已截止","",""]);
  assert.ok(!JSON.stringify(result).includes("private"));
});
