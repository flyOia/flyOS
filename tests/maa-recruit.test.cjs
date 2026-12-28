"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {execFileSync}=require("node:child_process");
const {report}=require("../src/main/maa/maa-recruit.cjs");
const {createQueue}=require("../src/main/maa/queue.cjs");
const {service}=require("../src/main/maa/maa-bark.cjs");
const result={hired:[{stars:3,name:"示例甲"},{stars:3},{stars:4,name:"示例乙"}],
  pending:[{slot:4,stars:5,tags:["支援","治疗"]},{slot:2,stars:5,tags:["资深干员"]},
    {slot:4,stars:6,tags:["高级资深干员"]},{slot:2,stars:5,tags:["资深干员"]}],
  unread:0,uncertain:false};
function observations(){
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith("FLYOS_")));
  const output=execFileSync(process.platform==="win32"?"python":"python3",["-B","-X","utf8",path.join(__dirname,"maa-recruit.py")],
    {env:{...env,PYTHONOPTIMIZE:""},encoding:"utf8",timeout:15000,windowsHide:true});
  return JSON.parse(output);
}
test("Python 公招按本轮进程、任务和招募位归属，模拟识别和撤权",()=>{
  const view=report(observations().incomplete);
  assert.equal(view.earned,"未确认");
  assert.equal(view.unread,2);
  assert.equal(view.uncertain,true);
  assert.deepEqual(view.pending.map(r=>r.slot),[4]);
  assert.deepEqual(view.guarantees,[{stars:5,count:0},{stars:6,count:1}]);
  assert.match(view.lines.join("\n"),/部分记录无法核实/);
});
test("同位只列最高保底，机会与实际获得星级分开",()=>{
  const view=report(result);
  assert.equal(view.earned,"3★ × 2　4★ × 1");
  assert.deepEqual(view.groups[0].names,["示例甲"]);
  assert.deepEqual(view.guarantees,[{stars:5,count:1},{stars:6,count:1}]);
  assert.deepEqual(view.pending.map(r=>r.slot),[2,4]);
  assert.match(view.lines.join("\n"),/2 号位.*资深干员\n4 号位.*高级资深干员/);
  assert.equal(report({...result,hired:[],unread:1}).earned,"未确认");
  assert.equal(report({...result,hired:[{stars:8}]}),null);
  assert.equal(report({...result,pending:[{slot:0,stars:5,tags:["错位"]}]}),null);
  assert.equal(report({...result,hired:[{name:"https://mock.invalid",stars:5}]}),null);
});
function setup(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-recruit-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const layout={data:()=>dir,logs:dir,plugins:dir};
  const day=new Date();
  day.setDate(day.getDate()-1);
  const start=day.setHours(12,0,0,0), date=[day.getMonth()+1,day.getDate()].map(n=>String(n).padStart(2,"0")).join("-");
  let now=start;
  t.mock.method(Date,"now",()=>now);
  const posts=[],posters=[];
  let auth=true;
  const allowed=()=>auth;
  const open=()=>service(layout,null,{authorized:allowed,key:async()=>"mock",network:async()=>({}),
    render:async record=>{posters.push(record);return Buffer.from("mock")},
    publish:async()=>({url:"https://mock.invalid/report",close(){}}),post:async body=>posts.push(body)});
  const file=path.join(dir,"maa","daily.log");
  fs.mkdirSync(path.dirname(file));
  const lines=["已读取勾选 · 公开招募","开始任务: 公开招募","已确认招募 5","完成任务: 公开招募","已收到 MAA 远程回执","队列已结束"];
  const log=lines.map((s,i)=>date+" 12:00:0"+i+" "+s).join("\n");
  fs.writeFileSync(file,log);
  return {dir,layout,open,posts,posters,file,allowed,advance(){now+=6100},auth(value){auth=value}};
}
for(const scenario of ["live","resume","unknown","duplicate","refresh"]){
  test("公招日常落盘、重启、桌面预览和自动图片内容一致 · "+scenario,async t=>{
    const data=scenario==="refresh"?observations().refresh:result;
    const h=setup(t),s=h.open();
    const queue=createQueue({layout:h.layout,remote:{},reports:s,allowed:h.allowed,runner:{
      async run(_job,ctx){
        ctx.claim();h.advance();
        if(scenario==="resume")h.auth(false);
        if(scenario==="duplicate")fs.appendFileSync(h.file,"\n"+fs.readFileSync(h.file));
        return {state:scenario==="unknown"?"unknown":"success",recruitment:data};
      },async shutdown(){return true}
    }});
    await queue.submit({daily:true});await queue.stop("drain");
    if(scenario==="resume")assert.equal(h.posts.length,0);
    h.auth(true);
    const restart=h.open();
    await restart.resume();await restart.resume();
    const run=(await restart.action({op:"summary"})).runs[0];
    assert.equal(h.posts.length,1);
    if(["unknown","duplicate"].includes(scenario)){
      assert.ok(!run.recruitment);
      assert.doesNotMatch(h.posts[0].body,/示例甲|高级资深干员/);
    }else{
      assert.deepEqual(run.recruitment,report(data));
      if(scenario==="refresh"){
        assert.deepEqual(run.recruitment.pending.map(r=>r.slot),[4]);
        assert.equal(run.recruitment.unread,1);
        assert.match(h.posts[0].body,/已招募　未确认[\s\S]*4 号位[\s\S]*部分记录无法核实/);
        assert.doesNotMatch(h.posts[0].body,/2 号位|示例甲/);
      }else{
        assert.match(h.posts[0].body,/3★ × 2.*4★ × 1[\s\S]*2 号位.*资深干员[\s\S]*4 号位.*高级资深干员/);
      }
      assert.ok(h.posts[0].image);
      assert.deepEqual(h.posters[0].recruitment,run.recruitment);
      await restart.action({op:"preview",id:run.id});
      assert.deepEqual(h.posters.at(-1).recruitment,run.recruitment);
    }
  });
}
test("结算识别默认关闭，只在本机开启且当前授权有效时可用",async t=>{
  const h=setup(t),s=h.open();
  assert.equal(s.canScanRecruitment(),false);
  await s.action({op:"recruitScan",value:true});
  assert.equal(h.open().canScanRecruitment(),true);
  h.auth(false);assert.equal(s.canScanRecruitment(),false);
  h.auth(true);
  await s.action({op:"recruitScan",value:false});
  assert.equal(h.open().canScanRecruitment(),false);
});

test("保底组合与同位其他识别标签分列，标签不属于该招募位时拒绝混用",()=>{
  const slot={slot:1,stars:5,tags:["防护","治疗"],observed:["防护","治疗","支援","输出","近战位"]};
  const view=report({...result,pending:[slot]});
  assert.match(view.lines.join("\n"),/防护 \+ 治疗\n其他标签　支援、输出、近战位/);
  assert.equal(report({...result,pending:[{...slot,observed:["支援"]}]}),null);
});
