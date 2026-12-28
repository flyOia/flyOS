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
test("同步解析显式日期、倒计时、过期与未知文案，不读取个人快照",()=>checkLabels(`
assert deadline('剩余 1 天 2 小时 5 分钟',now)==now+93900
assert deadline('截止时间 2026-12-20 15:00',now)==datetime(2026,12,20,15).timestamp()
assert deadline('2026年12月28日 09:15:30 截止',now)==datetime(2026,12,28,9,15,30).timestamp()
assert deadline_details('截止日期 2026/12/27',now)['dueDay']=='2026-12-27'
assert deadline_details('已截止',now)['overdue']
assert deadline('开始时间 2026-12-27 11:00',now) is None
assert not deadline_details('未截止',now)['overdue']
for text in ['截止 2026-02-29 09:30','2026-12-31 27:00','未知','已截止','']:
    assert deadline(text,now) is None
`));
test("手机只投影可信日期和截止状态，不透传来源原文",()=>{
  const upcoming=dayKey(new Date(Date.now()+3*86400000));
  const rows=[{group:"未交",title:"题目",dueDay:upcoming},{group:"未交",overdue:true,time:"private"},
    {group:"待批阅",overdue:true,time:"private"},{group:"未交",dueDay:"invalid"}];
  const result=projection("homework",{widgets:{board:{rows}}});
  assert.deepEqual(result.deadlineHints,["已截止",upcoming,"",""]);
  assert.deepEqual(result.groups,["未交","未交","未交","待批阅"]);
  assert.equal(result.titles[1],"题目");
  assert.ok(!JSON.stringify(result).includes("private"));
});

function checkLabels(script){
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith("FLYOS_")));
  execFileSync(process.platform==="win32"?"python":"python3",["-B","-X","utf8","-c",[
    "from provider import deadline, deadline_details",
    "from datetime import datetime",
    "now=datetime(2026,12,27,9,0).timestamp()",
    script,
  ].join("\n")],{cwd:path.resolve(__dirname,"../packages/homework"),env:{...env,PYTHONOPTIMIZE:""},timeout:15000,windowsHide:true});
}

test("发布日期不掩盖倒计时，剩余时长只读取相邻的单位",()=>checkLabels(`
assert deadline("发布时间 2026-12-01 08:00，剩余 3 天",now)==now+259200
assert deadline("剩余：2 小时 10 分，2026-12-01 08:00 发布",now)==now+7800
assert deadline("开始 2026-12-01，剩余 1天2小时3分4秒，开放 20 天",now)==now+93784
assert deadline("剩余 5 分钟，已过期",now) is None
for label in ("剩余 未知，已开放 3 天", "剩余 -3 天", "剩余 1.5 天", "剩余 1000000 秒"):
    assert deadline(label,now) is None, label
`));
test("已截止状态不会把开始、发布和提交时间变成截止日",()=>checkLabels(`
for label in ("2026-12-10 18:00 发布，已截止","已截止，开始时间 2026-12-10",
              "提交时间 2026/12/11 18:00，已结束","发布日期 2026年12月1日 已逾期"):
    assert deadline_details(label,now)=={"due":None,"dueDay":None,"overdue":True}, label
`));
test("只提取明确的截止端点，保留纯日期和无法消歧的时间范围",()=>checkLabels(`
end=datetime(2026,12,29,13,50).timestamp()
for label in ("开始时间 2026-12-11 09:00，截止时间 2026-12-29 13:50",
              "截止时间 2026-12-29 13:50 发布时间 2026-12-11 09:00",
              "2026-12-11 09:00 发布，2026-12-29 13:50 截止",
              "发布时间 2026-12-11 09:00 截止时间：2026-12-29 13:50 剩余 1 天"):
    assert deadline(label,now)==end, label
assert deadline_details("发布 2026-12-11，到期日期 2026/12/29",now)["dueDay"]=="2026-12-29"
for text in ("2026-12-11 09:00 至 2026-12-29 13:50", "截止 2026-12-27，截止 2026-12-28"):
    info=deadline_details(text,now)
    assert info["dueDay"] is None and info["due"] is None, text
`));
test("桌面待交清单按本地日期排列，未定时刻不生成时间戳",()=>{
  const now=new Date(2026,11,27,8), due=new Date(2026,11,28,1).getTime()/1000;
  const items=homeworkRows({rows:[{title:"未定"},{title:"明天",due},{title:"今天",dueDay:"2026-12-27"},
    {title:"明确逾期",overdue:true}].map(row=>({...row,group:"未交"}))},now);
  assert.deepEqual(items.map(row=>row.title),["明确逾期","今天","明天","未定"]);
  assert.equal(items[1].due,undefined);
  assert.equal(items[1].at,"");
});

test("同日按时刻再按仅日期排列，跨日与未定项在后，同值保持快照顺序",()=>{
  const rows=[
    {title:"未定",dueDay:"2026-02-29"},{title:"仅日期",dueDay:"2026-03-08"},
    {title:"次日",due:new Date(2026,2,9,0,1).getTime()/1000},
    {title:"当晚",due:new Date(2026,2,8,23,59).getTime()/1000},
    {title:"同日另一项",dueDay:"2026-03-08"},
  ].map(row=>({...row,group:"未交"}));
  const expected=["当晚","仅日期","同日另一项","次日","未定"];
  const desktop=homeworkRows({rows},new Date(2026,2,8,1));
  const phone=projection("homework",{widgets:{board:{rows}}});
  assert.deepEqual(desktop.map(row=>row.title),expected);
  assert.deepEqual(phone.titles,expected);
  assert.deepEqual(phone.deadlineHints,["","2026-03-08","2026-03-08","",""]);
  assert.equal(rows[0].title,"未定");
});

for(const separator of ["，",",","、"]){
  test("跨日倒计时接受相邻时长之间的分隔符 "+separator,()=>checkLabels(`
start=datetime(2026,12,28,23,30).timestamp()
assert deadline("剩余 1 天${separator}2 小时 30 分钟", start)==datetime(2026,12,30,2).timestamp()
assert deadline("发布时间 2026-12-10 09:00，剩余时间：1天 ${separator} 2小时、30分, 4秒",start)==start+95404
assert deadline("剩余 0天${separator} 0小时${separator} 30分钟",start)==datetime(2026,12,29,0).timestamp()
assert deadline("剩余 0 秒",start)==start
`));
}
test("倒计时遇到无关文字、非法时长或连续分隔符停止，并尊重明确的截止文案",()=>checkLabels(`
for tail in ("开放 2 小时", "发布 7 天", "已用 1 天", "2 次，开放 8 小时", "，2 小时", "-2 小时", "1.5 小时"):
    assert deadline("剩余 1 天，"+tail,now)==now+86400, tail
assert deadline("剩余，2 小时",now) is None
assert deadline("剩余 1 天，2 小时，已截止",now) is None
assert deadline("截止时间 2026-12-30 18:00，剩余 1天，2小时",now)==datetime(2026,12,30,18).timestamp()
assert deadline_details("截止日期 2026-12-30，剩余 1天，2小时",now)["dueDay"]=="2026-12-30"
`));
