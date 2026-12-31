"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {createQueue}=require("../src/main/maa/queue.cjs");
const {service}=require("../src/main/maa/maa-bark.cjs");
const {createReportStore,waitingImage,readImage,unknown}=require("../src/main/maa/maa-report-store.cjs");
const {readState}=require("../src/main/maa/queue-state.cjs");
const write=(file,data)=>{
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,typeof data==="string"?data:JSON.stringify(data));
};
function setup(t) {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-finish-"));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const layout={plugins:path.join(base,"plugins"),logs:path.join(base,"logs"),data:()=>base};
  const app=path.join(layout.plugins,"maa","app"), daily=path.join(layout.logs,"maa","daily.log");
  for(const k of ["MAA.exe","MaaCore.dll","resource/config.json","config/gui.new.json"])write(path.join(app,k),{});
  const noon=new Date();
  noon.setDate(noon.getDate()-1);
  const start=noon.setHours(12,0,0,0);
  let now=start;
  t.mock.method(Date,"now",()=>now);
  const day=[noon.getFullYear(),noon.getMonth()+1,noon.getDate()].map(n=>String(n).padStart(2,"0")).join("-");
  const lines=["已读取勾选 · 更新数据","已连接原版 MAA · PID 42","开始任务: 更新数据 (仓库识别)",
    "完成任务: 更新数据 (仓库识别)","已收到 MAA 远程回执"];
  const save=()=>write(daily,lines.map((s,i)=>day.slice(5)+" 12:00:0"+i+" "+s).join("\n"));
  const depot=path.join(base,"depot-history.json"), scan=path.join(app,"data/DepotData.json");
  write(scan,{done:true,syncTime:new Date(start+3000).toISOString(),data:{"30012":8}});
  const history=path.join(base,"maa-queue.json"),report=path.join(base,"reports.json");
  let authorized=true;
  const posts=[],renders=[];
  const allowed=()=>authorized;
  const open=(overrides={})=>service(layout,null,{authorized:allowed,key:async()=>"mock",network:async()=>({}),
    render:async r=>{renders.push(r.id);return Buffer.from("mock")},publish:async()=>({url:"https://mock.invalid/test",close(){}}),
    post:async message=>posts.push(message.image),...overrides});
  return {layout,start,day,lines,save,depot,scan,daily,history,report,posts,renders,allowed,open,
    authorize(value){authorized=value},advance(ms){now+=ms}};
}
for(const mode of ["failed-log","stopped-log","failed-queue","missing-after","duplicate-after","switched","expired"]){
  test("授权恢复后日志与队列冲突，不入库也不消耗原轮战报 · "+mode,async t=>{
    const h=setup(t),failed=mode==="failed-queue";
    const row={id:"queue-original",title:"完整日常",source:"电脑",daily:true,started:h.start,ended:h.start+6000,
      status:failed?"失败":"成功",closed:true,cleanup:"closed",report:"等待授权后发送"};
    h.lines.push(failed?"队列已结束":mode==="stopped-log"?"未完成 · 已停止":"队列有报错");
    h.save();h.advance(7000);
    write(h.history,{history:[row],pending:[],requests:[]});
    const reports=h.open();
    await reports.round(row,false);
    const next=h.open();
    await next.resume();await next.resume();
    const summary=await next.action({op:"summary"});
    assert.equal(fs.existsSync(h.depot),false);
    assert.equal(h.posts.length,0);
    assert.equal(summary.runs[0].depotStatus,"本轮未确认");
    assert.match(summary.runs[0].report,/不一致/);
    assert.equal(JSON.parse(fs.readFileSync(h.report)).pendingRounds[0].id,row.id);
    if(mode==="missing-after"||mode==="duplicate-after"){
      if(mode==="missing-after")fs.unlinkSync(h.daily);
      else fs.appendFileSync(h.daily,"\n"+fs.readFileSync(h.daily,"utf8"));
      await h.open().resume();
      assert.equal(h.posts.length,0);
      assert.equal(JSON.parse(fs.readFileSync(h.report)).pendingRounds[0].id,row.id);
    }
    if(mode==="switched")for(const value of [false,true])await next.action({op:"auto",value});
    if(mode==="expired")h.advance(86400000);
    h.lines[h.lines.length-1]=failed?"队列有报错":"队列已结束";h.save();
    const recovered=h.open();
    await recovered.resume();await h.open().resume();
    assert.equal(h.posts.length,Number(!["switched","expired"].includes(mode)));
    if(h.posts.length)assert.ok(h.posts[0]);
    assert.equal(JSON.parse(fs.readFileSync(h.depot))[h.day].data["30012"],8);
    assert.deepEqual(JSON.parse(fs.readFileSync(h.report)).pendingRounds,[]);
    assert.deepEqual(JSON.parse(fs.readFileSync(h.report)).roundIds,[row.id]);
  });
}

// daily.log records 12:00:00 through 12:00:05, but the queue owns only
// [12:00:00.450, 12:00:05.150]. Shutdown finishes after the scan window.
for(const flow of ["round","resume","pending-only"]){
  for(const ms of [220,450,5150,5720]){
    test("仓库快照受原轮毫秒起止限制 · "+flow+" +"+ms,async t=>{
      const h=setup(t),reports=h.open(),inside=ms===450||ms===5150;
      const scan={at:h.start+ms,data:{"30012":8}};
      write(h.scan,{done:true,syncTime:new Date(scan.at).toISOString(),data:scan.data});
      let runs=0,shutdowns=0;
      const runner={
        async run(_,ctx){
          runs++;ctx.claim();
          h.lines.push("队列已结束");h.save();h.advance(4700);
          h.authorize(flow==="round");
          return {state:"success"};
        },
        async shutdown(){shutdowns++;h.advance(1500);return true}
      };
      const queue=reports=>createQueue({layout:h.layout,remote:{},allowed:h.allowed,reports,runner});
      h.advance(450);
      const q=queue(reports),{id}=await q.submit({daily:true});
      await q.stop("drain");
      const [row]=readState(h.history).history;
      assert.deepEqual([row.started,row.ended],[h.start+450,h.start+5150]);
      assert.equal(fs.existsSync(h.depot),inside&&flow==="round");
      assert.equal(h.posts.length,Number(flow==="round"));
      if(flow==="pending-only"){
        const [pending]=JSON.parse(fs.readFileSync(h.report)).pendingRounds;
        assert.deepEqual([pending.id,pending.started,pending.ended],[id,row.started,row.ended]);
        fs.unlinkSync(h.history);
      }
      h.authorize(true);
      const next=h.open(),restored=queue(next);
      await next.resume();restored.syncReports();await h.open().resume();
      assert.deepEqual([runs,shutdowns,h.posts.length],[1,1,1]);
      assert.ok(h.posts[0]);
      assert.deepEqual(JSON.parse(fs.readFileSync(h.report)).roundIds,[id]);
      if(inside)assert.deepEqual(JSON.parse(fs.readFileSync(h.depot)),{[h.day]:scan});
      else assert.equal(fs.existsSync(h.depot),false);
      const [run]=(await next.action({op:"summary"})).runs;
      assert.equal(run.depotStatus==="已入库",inside);
    });
  }
}

function scanRound(h,started=450,ended=5150){
  const row={id:"scan",daily:true,source:"定时",title:"完整日常",status:"成功",closed:true,cleanup:"closed",
    started:h.start+started,ended:h.start+ended};
  h.lines.push("队列已结束");h.save();h.advance(12000);
  write(h.history,{history:[row],pending:[],requests:[]});
  return row;
}

// Recovery reads the log for depot reconciliation, report preparation and
// the final check before claiming. Only disturb the selected daily.log read.
for(const [mode,attempts] of [
  ["prepare",[2]],["first-two",[1,2]],["claim",[3]],["text-claim",[3]],["interrupted",[2]],["changed",[2]]
]){
  test("原轮日常日志读取受阻，保留待发编号和上一条真实回执 · "+mode,async t=>{
    const h=setup(t),row=scanRound(h);
    const last={id:"prior",roundId:"prior",kind:"队列战报",status:"Bark 已接收",at:h.start-1000};
    write(h.report,{auto:true,last,roundIds:[last.id],roundResults:[[last.id,last.status]]});
    write(h.depot,{}); // Updates to an existing ledger commit via rename.
    if(mode==="text-claim")write(h.daily,"");
    h.authorize(false);
    await h.open().round(row,false);
    h.authorize(true);
    let opened=0,watch,closed=0,faults=0,writes=0;
    const open=fs.openSync,read=fs.readSync,rename=fs.renameSync;
    t.mock.method(fs,"renameSync",(from,to)=>{
      if(to===h.depot)writes++;
      return rename(from,to);
    });
    const busy=t.mock.method(fs,"openSync",(file,...args)=>{
      if(file!==h.daily||args[0]!=="r"||!attempts.includes(++opened))return open(file,...args);
      if(mode==="interrupted"||mode==="changed"){
        watch=open(file,...args);
        return watch;
      }
      faults++;
      throw Object.assign(Error("EBUSY synthetic-private-path/daily.log"),{code:"EBUSY"});
    });
    const short=t.mock.method(fs,"readSync",(fd,...args)=>{
      if(fd!==watch)return read(fd,...args);
      watch=undefined;
      faults++;
      if(mode==="interrupted")return 0;
      const n=read(fd,...args);
      fs.appendFileSync(h.daily,"\n");
      return n;
    });
    const reports=h.open({publish:async()=>({url:"https://mock.invalid/first",close(){closed++}})});
    const queue=createQueue({layout:h.layout,remote:{},reports,allowed:h.allowed});
    await Promise.all([reports.resume(),reports.resume()]);
    busy.mock.restore();short.mock.restore();
    queue.syncReports();
    const pending=JSON.parse(fs.readFileSync(h.report));
    assert.equal(faults,attempts.length);
    assert.equal(writes,Number(!["first-two","text-claim"].includes(mode)));
    assert.deepEqual(h.posts,[]);
    assert.equal(closed,Number(mode==="claim"));
    assert.deepEqual(pending.pendingRounds.map(r=>r.id),[row.id]);
    assert.deepEqual(pending.roundIds,[last.id]);
    assert.deepEqual(pending.roundResults,[[last.id,last.status]]);
    assert.deepEqual(pending.last,last);
    if(mode==="text-claim")h.save();
    const log=path.join(h.layout.logs,"maa","bark.log");
    const view=await reports.action({op:"summary"});
    const hint=readState(h.history).history[0].report;
    assert.match(hint,/日常日志.*未发送.*复核/);
    assert.equal(view.runs[0].report,hint);
    assert.doesNotMatch(JSON.stringify([pending,view,hint,fs.existsSync(log)&&fs.readFileSync(log,"utf8")]),
      /synthetic-private-path|EBUSY|flyos-finish-/);
    const next=h.open(),restored=createQueue({layout:h.layout,remote:{},reports:next,allowed:h.allowed});
    assert.equal(next.receipt(row.id),hint);
    await next.resume();restored.syncReports();await next.resume();await h.open().resume();
    assert.deepEqual(h.posts,["https://mock.invalid/test"]);
    assert.equal(writes,1);
    assert.equal(JSON.parse(fs.readFileSync(h.depot))[h.day].data["30012"],8);
    assert.match(readState(h.history).history[0].report,/Bark 已接收/);
    const sent=JSON.parse(fs.readFileSync(h.report));
    assert.deepEqual(sent.roundIds,[row.id,last.id]);
    assert.deepEqual(sent.pendingRounds,[]);
  });
}

for(const [source,mode] of [["电脑","normal"],["定时","unknown"],["电脑","switched"],["定时","expired"]]){
  test("首次收尾先登记，持续读不到日常日志时不重复执行或关机 · "+source+" "+mode,async t=>{
    const h=setup(t),reports=h.open();
    let runs=0,shutdowns=0,reads=0,registered;
    const runner={
      async run(_,ctx){
        runs++;ctx.claim();
        h.lines.push("队列已结束");h.save();h.advance(6000);
        return {state:"success"};
      },
      async shutdown(){shutdowns++;return true}
    };
    const queue=reports=>createQueue({layout:h.layout,remote:{},allowed:h.allowed,reports,runner});
    const open=fs.openSync;
    const busy=t.mock.method(fs,"openSync",(file,...args)=>{
      if(file===h.daily&&args[0]==="r"){
        if(!reads++)registered=fs.existsSync(h.report)&&JSON.parse(fs.readFileSync(h.report)).pendingRounds?.[0]?.id;
        throw Object.assign(Error("EACCES synthetic-private-path/daily.log"),{code:"EACCES"});
      }
      return open(file,...args);
    });
    const q=queue(reports),{id}=await q.submit({daily:true},{source});
    await q.stop("drain");
    assert.equal(registered,id);
    assert.match(readState(h.history).history[0].report,/日常日志.*未发送.*复核/);
    const restarted=h.open();
    await restarted.resume();await restarted.resume();
    assert.ok(reads>0&&reads<=5);
    assert.equal(JSON.parse(fs.readFileSync(h.report)).pendingRounds[0].id,id);
    assert.deepEqual(h.posts,[]);
    assert.equal(fs.existsSync(h.depot),false);
    busy.mock.restore();
    h.authorize(false);restarted.revoke();await restarted.resume();
    assert.equal(fs.existsSync(h.depot),false);
    assert.deepEqual(h.posts,[]);
    if(mode==="switched")for(const value of [false,true])await restarted.action({op:"auto",value});
    if(mode==="expired")h.advance(86400000);
    h.authorize(true);
    const next=h.open({post:async msg=>{
      h.posts.push(msg.image);
      if(mode==="unknown")throw Error("mock timeout");
    }});
    const restored=queue(next);
    await next.resume();restored.syncReports();await next.resume();await h.open().resume();
    const skip=mode==="switched"||mode==="expired";
    assert.deepEqual(h.posts,skip?[]:["https://mock.invalid/test"]);
    assert.deepEqual([runs,shutdowns],[1,1]);
    assert.equal(JSON.parse(fs.readFileSync(h.depot))[h.day].data["30012"],8);
    assert.deepEqual(JSON.parse(fs.readFileSync(h.report)).roundIds,[id]);
    const [row]=readState(h.history).history;
    assert.equal(row.source,source);
    assert.equal(row.report,skip?"未自动推送":mode==="unknown"?"战报未确认送达":"Bark 已接收 · 等待取图");
  });
}

for(const mode of ["directory","linked","unconfigured"]){
  test("日志原件不可用时保留原轮，未配置 Bark 的轮次不因后来设置而发送 · "+mode,async t=>{
    const h=setup(t),row=scanRound(h),saved=h.daily+".saved";
    const unconfigured=mode==="unconfigured";
    await h.open().round(row,false);
    if(mode==="directory"){
      fs.renameSync(h.daily,saved);
      fs.mkdirSync(h.daily);
    }else fs.linkSync(h.daily,saved);
    const reports=h.open(unconfigured?{key:undefined}:{});
    await reports.resume();
    assert.deepEqual(h.posts,[]);
    assert.equal(fs.existsSync(h.depot),false);
    if(unconfigured)assert.equal(reports.receipt(row.id),"未配置 Bark");
    else assert.match(reports.receipt(row.id),/日常日志.*未发送/);
    if(mode==="directory"){
      fs.rmdirSync(h.daily);
      fs.renameSync(saved,h.daily);
    }else fs.unlinkSync(saved);
    await h.open().resume();await h.open().resume();
    assert.deepEqual(h.posts,unconfigured?[]:["https://mock.invalid/test"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(h.report)).roundIds,[row.id]);
    assert.equal(JSON.parse(fs.readFileSync(h.depot))[h.day].data["30012"],8);
  });
}

test("文字准备期间原轮日志恢复，重新核对后只发图片",async t=>{
  const h=setup(t),row=scanRound(h);
  write(h.daily,"");
  await h.open().round(row,false);
  const reports=h.open({key:async()=>{h.save();return "mock"}});
  await reports.resume();
  assert.deepEqual(h.posts,[]);
  assert.match(reports.receipt(row.id),/未发送.*复核/);
  await h.open().resume();await h.open().resume();
  assert.deepEqual(h.posts,["https://mock.invalid/test"]);
  assert.equal(JSON.parse(fs.readFileSync(h.depot))[h.day].data["30012"],8);
});

test("图片认领落盘失败时关闭链接，保留真实回执且不记录私人路径",async t=>{
  const h=setup(t),row=scanRound(h),rename=fs.renameSync;
  const last={id:"prior",roundId:"prior",status:"Bark 已接收",at:h.start-1};
  write(h.report,{auto:true,last});
  let closed=0;
  const reports=h.open({publish:async()=>({url:"https://mock.invalid/first",close(){closed++}})});
  const busy=t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===h.report&&JSON.parse(fs.readFileSync(from)).roundIds?.includes(row.id))
      throw Object.assign(Error("EBUSY synthetic-private-path/reports.json"),{code:"EBUSY"});
    return rename(from,to);
  });
  assert.match(await reports.round(row,true),/准备失败/);
  busy.mock.restore();
  const pending=JSON.parse(fs.readFileSync(h.report));
  assert.deepEqual(pending.last,last);
  assert.equal(pending.pendingRounds[0].id,row.id);
  assert.equal(closed,1);
  assert.doesNotMatch(fs.readFileSync(path.join(h.layout.logs,"maa","bark.log"),"utf8"),/synthetic-private-path|EBUSY/);
  assert.deepEqual(h.posts,[]);
  await h.open().resume();await h.open().resume();
  assert.deepEqual(h.posts,["https://mock.invalid/test"]);
});

function depotCallback(h,clock,count){
  const detail={what:"DepotInfo",details:{done:true,data:{"30012":count}}};
  return "["+h.day+" 12:00:"+clock+"][Px42] Assistant::append_callback | SubTaskExtraInfo "+JSON.stringify(detail);
}

for(const mode of ["callback","snapshot","older","missing","newer"]){
  test("关闭推送后恢复仓库只认原轮扫描 · "+mode,async t=>{
    const h=setup(t),row=scanRound(h),reports=h.open();
    if(mode==="callback"||mode==="snapshot"){
      const lines=[depotCallback(h,"00.220",77),depotCallback(h,"05.720",99)];
      if(mode==="callback"){
        lines.splice(1,0,depotCallback(h,"03.000",8));
        fs.unlinkSync(h.scan);
      }
      write(path.join(h.layout.plugins,"maa/app/debug/asst.log"),lines.join("\n"));
    }else{
      write(h.depot,{[h.day]:{at:h.start+(mode==="newer"?5720:210),data:{"30012":22}}});
      if(mode==="missing")fs.unlinkSync(h.scan);
    }
    await reports.action({op:"auto",value:false});
    await reports.round(row,false);
    const next=h.open();
    await next.resume();await h.open().resume();
    const [run]=(await next.action({op:"summary"})).runs;
    const at=({missing:210,newer:5720}[mode]??3000);
    assert.deepEqual(JSON.parse(fs.readFileSync(h.depot)),{[h.day]:{at:h.start+at,data:{"30012":at===3000?8:22}}});
    if(mode==="missing")assert.match(run.depotStatus,/^尚未入库/);
    else assert.equal(run.depotStatus,mode==="newer"?"当天已有更新记录":"已入库");
    assert.deepEqual(h.posts,[]);
  });
}

test("两轮同一进程共用日志秒数，下一轮回调只归下一轮",async t=>{
  const h=setup(t),first=scanRound(h);
  const second={...first,id:"later",started:h.start+5350,ended:h.start+10150};
  write(h.history,{history:[second,first],pending:[],requests:[]});
  fs.appendFileSync(h.daily,"\n"+h.lines.map((s,i)=>h.day.slice(5)+" 12:00:"+String(i+5).padStart(2,"0")+" "+s).join("\n"));
  fs.unlinkSync(h.scan);
  write(path.join(h.layout.plugins,"maa/app/debug/asst.log"),depotCallback(h,"05.720",99));
  const reports=h.open();
  await reports.round(first,true);
  assert.equal(fs.existsSync(h.depot),false);
  await reports.round(second,false);
  await h.open().resume();await h.open().resume();
  assert.deepEqual(JSON.parse(fs.readFileSync(h.depot)),{[h.day]:{at:h.start+5720,data:{"30012":99}}});
  assert.deepEqual((await reports.action({op:"summary"})).runs.map(r=>r.depotStatus),["已入库","当天已有更新记录"]);
  assert.deepEqual(h.renders,[h.day+"T12:00:00",h.day+"T12:00:05"]);
  assert.equal(h.posts.length,2);
});

for(const [start,end,ms,inside,missingHistory] of [
  [-2500,9000,-550,false],[-2500,9000,6700,false],[-2500,9000,5720,true],
  [450,5150,220,false],[450,5150,5720,false],[450,5150,3000,true],
  [450,5150,210,false,true],[450,5150,5720,false,true],[450,5150,3000,true,true],[-2500,9000,6300,true,true]
]){
  test("单轮净增须同时符合队列和日志，保留日报与作战掉落 · "+[start,end,ms].join("/")+(missingHistory?" 仅待发":""),async t=>{
    const h=setup(t),row=scanRound(h,start,end),app=path.join(h.layout.plugins,"maa/app");
    fs.unlinkSync(h.scan);
    const previous=new Date(Date.parse(h.day+"T00:00:00Z")-86400000).toISOString().slice(0,10);
    write(h.depot,{[previous]:{at:h.start-86400000,data:{"30012":1}},[h.day]:{at:h.start+ms,data:{"30012":8}}});
    write(path.join(app,"resource/item_index.json"),{"30012":{name:"固源岩"}});
    write(path.join(app,"data/DailyReport",h.day+".json"),{version:1,sessions:[{
      stage:"1-7",times:1,sanity:6,drops:{"30012":2},startTime:new Date(h.start+1000).toISOString(),
      endTime:new Date(h.start+3000).toISOString()
    }]});
    const open=()=>service(h.layout,null,{authorized:h.allowed,key:async()=>"mock",network:async()=>({}),
      render:async r=>{h.renders.push(r.loot);return Buffer.from("mock")},
      publish:async()=>({url:"https://mock.invalid/image",close(){}}),post:async msg=>h.posts.push(msg.body)});
    await open().round(row,false);
    if(missingHistory){
      fs.unlinkSync(h.history);
      const [pending]=(await open().action({op:"summary"})).runs;
      assert.equal(pending.depotStatus==="已入库",inside);
    }
    const next=open();
    await next.resume();await open().resume();
    const {runs,loot}=await open().action({op:"summary"});
    await open().action({op:"preview",id:runs[0].id});
    assert.equal(loot[h.day].depot.items[0].qty,7);
    assert.equal(runs[0].depotStatus==="已入库",inside);
    assert.equal(h.posts.length,1);
    assert.match(h.posts[0],/固源岩 ×2/);
    assert.equal(h.posts[0].includes("固源岩 +7"),inside);
    assert.equal(h.renders.length,2);
    for(const report of h.renders){
      assert.equal(report.items[0].qty,2);
      assert.equal(report.depot?.items[0].qty,inside?7:undefined);
    }
  });
}

for(const reverse of [false,true]){
  test("队列历史缺失时连续补发仍各自保留仓库范围，后续通知不改变归属 · "+(reverse?"倒序":"顺序"),async t=>{
    const h=setup(t),first=scanRound(h),second={...first,id:"second",started:h.start+5350,ended:h.start+10150};
    fs.appendFileSync(h.daily,"\n"+h.lines.map((s,i)=>h.day.slice(5)+" 12:00:"+String(i+5).padStart(2,"0")+" "+s).join("\n"));
    fs.unlinkSync(h.scan);
    write(path.join(h.layout.plugins,"maa/app/debug/asst.log"),depotCallback(h,"05.720",99));
    const pending=h.open();
    for(const row of reverse?[second,first]:[first,second])await pending.round(row,false);
    fs.unlinkSync(h.history);
    const next=h.open();
    await next.resume();
    const check=async()=>{
      const {runs}=await h.open().action({op:"summary"});
      assert.deepEqual(runs.map(r=>r.depotStatus),["已入库","当天已有更新记录"]);
      assert.equal(JSON.parse(fs.readFileSync(h.depot))[h.day].at,h.start+5720);
    };
    await check();
    await next.round({id:"unrelated",title:"自选",status:"成功",source:"电脑",started:h.start+10500,ended:h.start+11500},true);
    await h.open().resume();
    await check();
    assert.equal(h.posts.length,3);
    assert.equal(h.renders.length,2);
    next.revoke();
  });
}

test("旧版独立日常无队列时间时保留日志末秒容差",async t=>{
  const h=setup(t);
  h.lines.push("执行结果 · "+h.start/1000+" · 已完成");h.save();h.advance(7000);
  write(h.scan,{done:true,syncTime:new Date(h.start+5720).toISOString(),data:{"30012":8}});
  const reports=h.open();
  await reports.resume();
  assert.equal(JSON.parse(fs.readFileSync(h.depot))[h.day].at,h.start+5720);
  assert.equal((await reports.action({op:"summary"})).runs[0].depotStatus,"已入库");
});

for(const mode of ["after","before","edge","callback","off","newer","outside"]){
  test("跨过凌晨四点时按仓库扫描时刻归档 · "+mode,async t=>{
    const h=setup(t);
    const start=h.start-8*3600000-(mode==="outside"?6000:2000);
    h.advance(start-h.start+7000);
    const stamp=at=>new Date(at).toTimeString().slice(0,8);
    const at=start+({before:1000,edge:2000,outside:6000}[mode]??3000);
    const previous=new Date(Date.parse(h.day+"T00:00:00Z")-86400000).toISOString().slice(0,10);
    const day=mode==="before"?previous:h.day;
    h.lines.push("队列已结束");
    write(h.daily,h.lines.map((s,i)=>h.day.slice(5)+" "+stamp(start+i*1000)+" "+s).join("\n"));
    const row={id:"cross-day",source:"定时",title:"完整日常",started:start,ended:start+6000,
      daily:true,closed:true,cleanup:"closed",status:"成功"};
    write(h.history,{history:[row],pending:[],requests:[]});
    if(mode==="callback"){
      fs.unlinkSync(h.scan);
      const detail={what:"DepotInfo",details:{done:true,data:{"30012":8}}};
      write(path.join(h.layout.plugins,"maa/app/debug/asst.log"),
        "["+h.day+" "+stamp(at)+".000][Px42] Assistant::append_callback | SubTaskExtraInfo "+JSON.stringify(detail));
    }else write(h.scan,{done:true,syncTime:new Date(at).toISOString(),data:{"30012":8}});
    if(mode==="newer")write(h.depot,{[day]:{at:at+90000,data:{"30012":22}}});
    const service=h.open();
    if(mode==="off")await service.action({op:"auto",value:false});
    await service.round(row,false);
    await service.resume();await h.open().resume();
    assert.equal(h.posts.length,Number(mode!=="off"));
    const run=(await service.action({op:"summary"})).runs[0];
    if(mode==="outside"){
      assert.equal(fs.existsSync(h.depot),false);
      assert.doesNotMatch(run.depotStatus,/^已入库/);
    }else{
      const newer=mode==="newer";
      assert.deepEqual(JSON.parse(fs.readFileSync(h.depot)),
        {[day]:{at:newer?at+90000:at,data:{"30012":newer?22:8}}});
      if(!newer)assert.equal(run.depotStatus,"已入库");
    }
  });
}

for(const mode of ["duplicates","rename-busy","render","posting-check"]){
  test("补发认领前保持冲突标记 · "+mode,async t=>{
    const h=setup(t),row={id:"pending-evidence",title:"完整日常",source:"电脑",daily:true,
      started:h.start,ended:h.start+6000,status:"成功",closed:true,cleanup:"closed"};
    h.lines.push("队列有报错");h.save();h.advance(7000);
    const bad=fs.readFileSync(h.daily,"utf8");
    if(mode==="duplicates")fs.appendFileSync(h.daily,"\n"+bad);
    write(h.history,{history:[row],pending:[],requests:[]});
    const original=h.open();
    await original.round(row,false);
    let faults=0,closed=0;
    const rename=fs.renameSync;
    const lock=t.mock.method(fs,"renameSync",(from,to)=>{
      if(mode==="rename-busy"&&to===h.report&&!faults++){
        throw Object.assign(Error("test lock"),{code:"EBUSY"});
      }
      return rename(from,to);
    });
    await original.resume();
    lock.mock.restore();
    assert.equal(h.posts.length,0);
    if(mode==="rename-busy"){
      assert.ok(faults>=2);
      fs.unlinkSync(h.daily);
      await h.open().resume();
    }
    if(mode==="render"||mode==="posting-check"){
      h.lines[h.lines.length-1]="队列已结束";h.save();
      const change=()=>write(h.daily,bad.replace("队列有报错","未完成 · 已停止"));
      const during=service(h.layout,null,{authorized:h.allowed,key:async()=>"mock",network:async()=>({}),
        render:async()=>{if(mode==="render")change();return Buffer.from("mock")},
        publish:async()=>{if(mode==="posting-check")change();return {url:"https://mock.invalid",close(){closed++;}}},
        post:async()=>h.posts.push("unexpected")});
      await during.resume();
      during.revoke();
      assert.equal(closed,1);
    }
    assert.equal(h.posts.length,0);
    assert.equal(JSON.parse(fs.readFileSync(h.report)).pendingRounds[0].id,row.id);
    h.lines[h.lines.length-1]="队列已结束";h.save();
    await h.open().resume();await h.open().resume();
    assert.equal(h.posts.length,1);
    assert.ok(h.posts[0]);
  });
}

// Prior versions only wrote a delayed GET to "last". That GET could
// arrive even after a timeout. It cannot establish acceptance by itself.
for(const mode of ["waiting","unknown","accepted"]){
  test("升级后按同轮证据恢复取图，保留未知的投递结果 · "+mode,async t=>{
    const h=setup(t),id="older-round";
    const prior=mode==="waiting"?"Bark 已接收 · 等待取图":"战报未确认送达";
    const expected=mode==="unknown"?prior:"图片已被读取";
    const last={id:"fixture",roundId:id,status:"图片已被读取",at:h.start};
    if(mode==="accepted")last.accepted=true;
    write(h.report,{auto:true,last,roundIds:[id],roundResults:[[id,prior]]});
    write(h.history,{history:[{id,title:"完整日常",report:prior}],pending:[],requests:[]});
    for(let i=0;i<2;i++){
      const reports=h.open(),queue=createQueue({layout:h.layout,remote:{},reports,allowed:h.allowed});
      await reports.resume();queue.syncReports();
      assert.equal(reports.receipt(id),expected);
      assert.equal((await reports.action({op:"summary"})).bark.last.status,expected);
      assert.equal(queue.snapshot().history[0].report,expected);
      assert.equal(readState(h.history).history[0].report,expected);
    }
    assert.deepEqual(h.posts,[]);
  });
}

// Both pending reports can be prepared in the same millisecond on recovery.
// The GET callbacks belong to the individual links, not to the latest POST.
for(const mode of ["first","second","reverse","early","closed","restart","lost","expired","busy"]){
  test("双轮补发后按原轮同步取图回执 · "+mode,{timeout:5000},async t=>{
    const h=setup(t),reads=[],posts=[];
    h.lines.push("队列已结束");
    write(h.daily,[0,1].flatMap(n=>h.lines.map((s,i)=>h.day.slice(5)+" 12:00:"+n+i+" "+s)).join("\n"));
    h.advance(20000);
    const rows=[0,1].map(n=>({id:"round-"+n,source:n?"定时":"电脑",daily:true,title:"完整日常",
      started:h.start+n*10000,ended:h.start+n*10000+6000,status:"成功",report:"等待授权后发送"}));
    write(h.history,{history:[...rows].reverse(),pending:[],requests:[]});
    let q;
    const open=()=>service(h.layout,null,{authorized:h.allowed,key:async()=>"mock",network:async()=>({}),
      render:async()=>Buffer.from("mock"),publish:async(net,buf,ttl,read)=>{
        reads.push(read);return {url:"https://mock.invalid/"+reads.length,close(){}};
      },post:async message=>{
        posts.push(message.image);
        if(mode==="early")reads.at(-1)();
        if(mode==="lost"&&posts.length===2)throw Error("mock timeout");
      },receiptChanged:()=>q.syncReports()});
    const reports=open();
    for(const row of rows)await reports.round(row,false);
    q=createQueue({layout:h.layout,remote:{},reports,allowed:h.allowed});
    await reports.resume();q.syncReports();
    assert.deepEqual(posts,["https://mock.invalid/1","https://mock.invalid/2"]);
    const waiting="Bark 已接收 · 等待取图",read="图片已被读取",closed="Bark 已接收 · 取图链接已关闭";
    const expired="取图链接已过期 · 未检测到下载",unknown="战报未确认送达";
    const expected=mode==="early"?[read,read]:[waiting,mode==="lost"?unknown:waiting];
    const order=JSON.parse(fs.readFileSync(h.report)).roundResults.map(([id])=>id);
    const check=async svc=>{
      const summary=await svc.action({op:"summary"});
      assert.deepEqual(rows.map(r=>svc.receipt(r.id)),expected);
      assert.deepEqual(q.snapshot().history.map(r=>r.report).reverse(),expected);
      assert.deepEqual(summary.runs.map(r=>r.report).reverse(),expected);
      assert.deepEqual(readState(h.history).history.map(r=>r.report).reverse(),expected);
      assert.equal(summary.bark.last.roundId,rows[1].id);
      if(mode!=="lost")assert.equal(summary.bark.last.status,expected[1]);
      else assert.doesNotMatch(summary.bark.last.status,/已接收|已被读取/);
    };
    await check(reports);
    if(mode==="busy"){
      const rename=fs.renameSync;
      let locked=true;
      t.mock.method(fs,"renameSync",(from,to)=>{
        if(to===h.report&&locked){locked=false;throw Object.assign(Error("busy"),{code:"EBUSY"});}
        return rename(from,to);
      });
    }
    if(mode==="closed"){reports.revoke();expected.fill(closed);}
    if(mode==="expired"){h.advance(13*3600000);expected.fill(expired);}
    for(const index of ({first:[0,0],second:[1],reverse:[1,0],closed:[0,1],expired:[0,1],lost:[1],busy:[0]})[mode]||[]){
      reads[index]();
      if(expected[index]===waiting)expected[index]=read;
      while(reports.isBusy())await new Promise(r=>setTimeout(r,10));
      await check(reports);
    }
    const reboot=open();
    q=createQueue({layout:h.layout,remote:{},reports:reboot,allowed:h.allowed});
    await reboot.resume();q.syncReports();
    for(const i of [0,1])if(expected[i]===waiting)expected[i]=closed;
    await check(reboot);
    assert.equal(posts.length,2);
    const saved=JSON.parse(fs.readFileSync(h.report));
    assert.equal(saved.pendingRounds.length,0);
    const receipts=new Map(saved.roundResults);
    assert.deepEqual([...receipts.keys()],order);
    assert.deepEqual(rows.map(row=>receipts.get(row.id)),expected);
    reports.revoke();reboot.revoke();
  });
}

for(const mode of ["executing","retry","reboot"]){
  test("图片已读取时保留同轮回执，不重做发送 · "+mode,{timeout:5000},async t=>{
    const h=setup(t),blocked=Promise.withResolvers(),release=Promise.withResolvers();
    h.lines.push("队列已结束");h.save();
    let q,read,posts=0,attempts=0,writes,writeFaults=0;
    const open=()=>service(h.layout,null,{authorized:h.allowed,key:async()=>"mock",network:async()=>({}),
      render:async()=>Buffer.from("mock"),publish:async(_net,_buf,_ttl,onRead)=>{
        read=onRead;
        return {url:"https://mock.invalid/image",close(){}};
      },post:async()=>{posts++},receiptChanged:()=>q.syncReports()});
    const reports=open();
    const queue=reports=>createQueue({layout:h.layout,remote:{},allowed:h.allowed,reports,runner:{
      async run(){
        if(!attempts++){h.advance(6000);return {state:"success"};}
        blocked.resolve();
        await release.promise;
        return {state:"success"};
      }
    }});
    q=queue(reports);
    const rename=fs.renameSync;
    if(mode!=="executing")writes=t.mock.method(fs,"renameSync",(from,to)=>{
      if(to===h.report){
        const status=JSON.parse(fs.readFileSync(from)).roundResults?.[0]?.[1];
        if((mode==="retry"&&status==="Bark 已接收 · 等待取图")||(mode==="reboot"&&status==="图片已被读取")){
          writeFaults++;
          blocked.resolve();
          throw Object.assign(Error("test write"),{code:mode==="retry"?"EBUSY":"ENOSPC"});
        }
      }
      return rename(from,to);
    });
    const {id}=await q.submit({daily:true});
    if(mode==="retry"){
      await blocked.promise;read();writes.mock.restore();
      await q.stop("drain");
    }else{
      await q.stop("drain");q.resume();
      if(mode==="executing"){
        await reports.action({op:"auto",value:false});
        await q.submit({daily:true});await blocked.promise;
      }
      read();
      if(mode==="reboot")writes.mock.restore();
    }
    while(reports.isBusy())await new Promise(r=>setTimeout(r,5));
    const page=await reports.action({op:"summary"});
    assert.equal(q.snapshot().history[0].report,"图片已被读取");
    assert.equal(writeFaults,mode==="executing"?0:1);
    assert.equal(page.runs[0].report,"图片已被读取");
    if(mode==="executing"){
      assert.equal(readState(h.history).pending.length,1);
      release.resolve();
      while(q.busy())await new Promise(r=>setTimeout(r,5));
    }
    assert.equal(readState(h.history).history.find(r=>r.id===id).report,"图片已被读取");
    const restored=open();
    q=queue(restored);
    await restored.resume();
    assert.equal(restored.receipt(id),"图片已被读取");
    assert.equal(posts,1);
    reports.revoke();restored.revoke();
  });
}

for(const mode of ["normal","off","switched","expired","missing","different","busy","unconfigured"]){
  test("恢复独立核对仓库和投递，不重跑或关机 · "+mode,async t=>{
    const h=setup(t),reports=h.open(mode==="unconfigured"?{key:undefined}:{});
    let executions=0,shutdowns=0;
    if(mode==="off")await reports.action({op:"auto",value:false});
    const queue=createQueue({layout:h.layout,remote:{},reports,allowed:h.allowed,runner:{
      async run(_,ctx){
        executions++;ctx.claim();
        h.lines.push("队列已结束");h.save();h.advance(6000);h.authorize(false);
        return {state:"success"};
      },async shutdown(){shutdowns++;return true}
    }});
    const {id}=await queue.submit({daily:true},{requestId:"original-request"});
    await queue.stop("drain");
    if(mode==="unconfigured"){
      assert.equal(readState(h.history).history[0].report,"未配置 Bark");
      assert.deepEqual(JSON.parse(fs.readFileSync(h.report)).roundResults,[[id,"未配置 Bark"]]);
    }
    await reports.resume();
    assert.equal(h.posts.length,0);
    assert.equal(fs.existsSync(h.depot),false);
    if(mode==="switched")for(const value of [false,true])await reports.action({op:"auto",value});
    if(mode==="expired")h.advance(25*3600000);
    if(mode==="missing")fs.renameSync(h.daily,h.daily+".old");
    if(mode==="different")write(h.scan,{done:true,syncTime:new Date(h.start+100000).toISOString(),data:{"30012":20}});
    if(mode==="busy")write(h.depot,"{");
    h.authorize(true);
    const fresh=h.open();
    await fresh.resume();
    if(mode==="busy"){
      assert.equal(fs.readFileSync(h.depot,"utf8"),"{");
      write(h.depot,{});
      await fresh.resume();
    }
    const before=fs.statSync(h.depot,{throwIfNoEntry:false,bigint:true})?.ino;
    await fresh.resume();
    await h.open().resume();
    assert.equal(fs.statSync(h.depot,{throwIfNoEntry:false,bigint:true})?.ino,before);
    if(["missing","different"].includes(mode))assert.equal(before,undefined);
    else{
      assert.equal(JSON.parse(fs.readFileSync(h.depot))[h.day].data["30012"],8);
      assert.match((await fresh.action({op:"summary"})).runs[0].depotStatus,/已入库/);
    }
    assert.equal(h.posts.length,Number(!["off","switched","expired","unconfigured"].includes(mode)));
    if(mode==="unconfigured")assert.equal(fresh.receipt(id),"未配置 Bark");
    if(mode==="missing")assert.deepEqual(h.posts,[undefined]);
    else if(h.posts.length)assert.ok(h.posts[0]);
    assert.deepEqual([executions,shutdowns],[1,1]);
  });
}
test("主线独立日常在入库前失去授权，旧票据重启只补齐原轮",async t=>{
  const h=setup(t),r=h.open(),started=h.start/1000;
  h.lines.push("执行结果 · "+started+" · 已完成");h.save();h.advance(6000);
  const state={started,ended:h.start+5000,execution:"已完成"};
  write(path.join(h.layout.data(),"state.json"),{...state,reportTicket:r.capture(started)});
  assert.ok(await r.stage(started));
  h.lines.push("队列已结束 · 模拟器已关闭");h.save();
  write(path.join(h.layout.data(),"state.json"),{...state,closed:true,active:false});
  h.authorize(false);r.defer(started);
  await r.resume();
  assert.equal(fs.existsSync(h.depot),false);
  assert.equal(h.posts.length,0);
  h.authorize(true);
  await h.open().resume();await h.open().resume();
  assert.equal(h.posts.length,1);
  assert.equal(JSON.parse(fs.readFileSync(h.depot))[h.day].data["30012"],8);
});
test("日志轮转后 100 条过期旧票据不会挤占新战报",async t=>{
  const h=setup(t);
  write(h.report,{auto:true,pendingRounds:Array.from({length:100},(_,i)=>({
    id:"daily:"+i,ended:h.start-90000000,status:"已完成",ticket:{auto:true}
  }))});
  const r=h.open();
  await r.resume();
  const outcome=await r.round({id:"next",title:"自选",status:"成功",source:"电脑",started:h.start-3000,ended:h.start},true);
  assert.match(outcome,/Bark 已接收/);
  assert.equal(h.posts.length,1);
  assert.equal(JSON.parse(fs.readFileSync(h.report)).pendingRounds.length,0);
});
for(const field of ['"requests"','"requ\\u0065sts"','"history"']){
  test("重复队列键拒绝执行并保留原件 · "+field,async t=>{
    const h=setup(t);
    const raw='{"history":[],"pending":[],"requests":[["original-01","prior"]],'+field+':[]}';
    write(h.history,raw);
    assert.throws(()=>readState(h.history),/队列/);
    let n=0;
    const q=createQueue({layout:h.layout,sandbox:true,allowed:()=>true,runner:{async run(){n++}}});
    await assert.rejects(q.submit({daily:true},{requestId:"original-01"}));
    assert.equal(n,0);
    assert.equal(fs.readFileSync(h.history,"utf8"),raw);
  });
}

for(const source of ["电脑","定时"]){
  test("官方物品变更保留日常授权，收尾入库和模拟图片各一次 · "+source,async t=>{
    const h=setup(t),dir=path.join(h.layout.plugins,"maa");
    const {read}=require("../src/main/plugins.cjs"),items=require("../src/main/maa/maa-items.cjs");
    const file=path.join(dir,"app/resource/item_index.json");
    write(path.join(dir,"manifest.json"),{id:"maa",application:true,apiVersion:1,name:"MAA",widgets:[{template:"metric",size:"1x1"}]});
    write(path.join(dir,"app/config/gui.new.json"),{Current:"Default",Gui:{},Configurations:{Default:{TaskQueue:[]}}});
    const sample=name=>({"30012":{name,icon:"30012.png",description:null,usage:"演示",classifyType:"MATERIAL",sortId:1}});
    write(file,sample("原版"));
    const baseline=read(dir,{maaPolicy:{mode:"smart",resources:true}});
    const raw=JSON.stringify(sample("新版"));
    const doc=items.inventory({truncated:false,sha:"a".repeat(40),tree:[{path:"resource/item_index.json",
      mode:"100644",type:"blob",size:Buffer.byteLength(raw),
      sha:require("node:crypto").createHash("sha1").update("blob "+Buffer.byteLength(raw)+"\0"+raw).digest("hex")}]});
    t.mock.method(items,"verify",items.verifier(doc).verify);
    const digest=()=>read(dir,{maaPolicy:baseline.maaPolicy}).digest;
    const allowed=()=>digest()===baseline.digest;
    let n=0,closed=0;
    const reports=h.open();
    const q=createQueue({layout:h.layout,remote:{},reports,allowed,digest,runner:{
      async run(_,ctx){
        ctx.claim();n++;h.lines.push("队列已结束");h.save();h.advance(6000);write(file,raw);
        assert.equal(await ctx.confirm(),true);return {state:"success"};
      },async shutdown(){closed++;return true}
    }});
    await q.submit({daily:true},{source});await q.stop("drain");
    await reports.resume();await h.open().resume();
    assert.equal(q.snapshot().history[0].status,"成功");
    assert.deepEqual([n,closed,h.posts.length,h.renders.length],[1,1,1,1]);
    assert.equal(JSON.parse(fs.readFileSync(h.depot))[h.day].data["30012"],8);
  });
}

function olderDaily(h,total,legacy=false,padding=""){
  const lines=[],history=[];
  for(let i=0;i<total;i++){
    const at=h.start+i*60000;
    const clock=h.day.slice(5)+" 12:"+String(i).padStart(2,"0")+":0";
    const messages=i===0?[...h.lines]:["已读取勾选 · 后续日常","已收到 MAA 远程回执"];
    if(legacy&&i===0)messages.push("执行结果 · "+at/1000+" · 已完成");
    messages.push("队列已结束 · 模拟器已关闭");
    lines.push(...messages.map((msg,n)=>clock+n+" "+msg));
    if(!i&&padding)lines.push(padding);
    history.unshift({id:i===0&&legacy?"daily:"+at/1000:"job-"+i,daily:true,started:at,ended:at+7000,
      title:"完整日常",source:"定时",closed:true,cleanup:"closed",status:"成功"});
  }
  const target=history.at(-1);
  write(h.history,{history:legacy?history.slice(0,-1):history,requests:[],pending:[]});
  write(h.daily,lines.join("\n"));
  write(h.report,{auto:true,pendingRounds:[legacy?{id:target.id,status:"已完成",ticket:{auto:true},ended:target.ended}:target]});
  h.advance(65*60000);
  return target;
}

for(const expired of [false,true]){
  test("最终读取发现失败时同时撤权，"+(expired?"到期后取消":"日志轮转后仍保留冲突"),async t=>{
    const h=setup(t),row=olderDaily(h,1),open=fs.openSync;
    const original=fs.readFileSync(h.daily,"utf8");
    let prepared=false,withdrawn=false,closed=0;
    const watch=t.mock.method(fs,"openSync",(file,...args)=>{
      if(prepared&&file===h.daily&&args[0]==="r"){
        withdrawn=true;
        h.authorize(false);
        if(expired)h.advance(row.ended+86400000-Date.now());
      }
      return open(file,...args);
    });
    const reports=h.open({publish:async()=>{
      write(h.daily,original.replace("队列已结束","队列有报错"));
      prepared=true;
      return {url:"https://mock.invalid/first",close(){closed++}};
    }});
    await reports.resume();
    watch.mock.restore();
    assert.deepEqual([withdrawn,closed,h.posts.length],[true,1,0]);
    const before=JSON.parse(fs.readFileSync(h.report));
    fs.renameSync(h.daily,h.daily+".old");
    h.authorize(true);
    const next=h.open();
    await next.resume();await h.open().resume();
    assert.deepEqual(h.posts,[]);
    if(expired){
      assert.deepEqual(before.pendingRounds,[]);
      assert.deepEqual(before.roundIds,[row.id]);
      assert.equal(next.receipt(row.id),"未自动推送");
      return;
    }
    assert.equal(before.pendingRounds[0].requireVerifiedRun,true);
    assert.match(next.receipt(row.id),/不一致/);
    const after=JSON.parse(fs.readFileSync(h.report));
    assert.deepEqual(after.pendingRounds,before.pendingRounds);
    assert.deepEqual(after.roundIds||[],[]);
    write(h.daily,original);
    await h.open().resume();await h.open().resume();
    assert.deepEqual(h.posts,["https://mock.invalid/test"]);
  });
}

for(const mode of ["pending","legacy","checkpoint","shutdown","authorized"]){
  test("未配置 Bark 先结束原轮推送，后来只补仓库 · "+mode,async t=>{
    const h=setup(t),legacy=mode==="legacy"||mode==="checkpoint";
    const row=legacy?olderDaily(h,1,true):scanRound(h);
    const reports=h.open({key:undefined});
    if(legacy)fs.renameSync(h.daily,h.daily+".old");
    if(mode==="checkpoint"){
      write(h.report,{auto:true});
      write(path.join(h.layout.data(),"state.json"),{started:h.start/1000,ended:row.ended,
        execution:"已完成",reportTicket:{auto:true}});
    }
    h.authorize(legacy||mode==="authorized");
    if(mode==="pending")await h.open().round(row,false);
    if(legacy||mode==="pending")await reports.resume();
    else if(mode==="shutdown")await h.open().round(row,false,reports.capture());
    else await reports.round(row,h.allowed());
    const before=JSON.parse(fs.readFileSync(h.report));
    assert.equal(fs.existsSync(h.depot),mode==="authorized");
    if(legacy)fs.renameSync(h.daily+".old",h.daily);
    h.authorize(true);
    const next=h.open();
    await next.resume();await h.open().resume();
    assert.deepEqual(h.posts,[]);
    assert.deepEqual(before.roundIds,[row.id]);
    assert.deepEqual(before.roundResults,[[row.id,"未配置 Bark"]]);
    assert.deepEqual(before.pendingRounds,[]);
    assert.equal(next.receipt(row.id),"未配置 Bark");
    assert.equal(JSON.parse(fs.readFileSync(h.depot))[h.day].data["30012"],8);
  });
}

for(const busy of [false,true]){
  test("未授权登记时密钥文件存在或暂时不可读，恢复后只投递一次 · "+busy,async t=>{
    const h=setup(t),row=scanRound(h),key=path.join(h.layout.data(),"bark.dpapi");
    write(key,"mock");
    const stat=fs.lstatSync;
    const watch=t.mock.method(fs,"lstatSync",(file,...args)=>{
      if(busy&&file===key)throw Object.assign(Error("mock lock"),{code:"EBUSY"});
      return stat(file,...args);
    });
    h.authorize(false);
    const reports=h.open({key:undefined});
    assert.equal(await reports.round(row,false),"等待授权后发送");
    await reports.resume();
    assert.equal(JSON.parse(fs.readFileSync(h.report)).pendingRounds[0].id,row.id);
    watch.mock.restore();
    h.authorize(true);
    await h.open().resume();await h.open().resume();
    assert.deepEqual(h.posts,["https://mock.invalid/test"]);
  });
}

for(const image of [true,false])for(const mode of ["expiry","withdrawal","timeout"]){
  test("认领文件替换后的 HTTP 提交边界 · "+(image?"图片":"文字")+mode,async t=>{
    const h=setup(t),row=scanRound(h),rename=fs.renameSync;
    if(!image)row.daily=false;
    const last={id:"prior",roundId:"prior",status:"Bark 已接收",at:h.start-1};
    write(h.report,{auto:true,last,roundIds:[last.id],roundResults:[[last.id,last.status]]});
    let replaced=false,closed=0;
    const requests=[],locked=[];
    t.mock.method(require("node:https"),"request",options=>{
      requests.push(options.method);
      locked.push(fs.existsSync(h.report+".lock"));
      const req=new (require("node:events").EventEmitter)();
      req.end=()=>{
        locked.push(fs.existsSync(h.report+".lock"));
        req.emit("error",Error("mock timeout"));
      };
      return req;
    });
    const reports=h.open({post:undefined,publish:async()=>({url:"https://mock.invalid/first",close(){closed++}})});
    const watch=t.mock.method(fs,"renameSync",(from,to)=>{
      rename(from,to);
      if(replaced||to!==h.report||JSON.parse(fs.readFileSync(to)).roundIds[0]!==row.id)return;
      replaced=true;
      if(mode==="expiry")h.advance(row.ended+86400000-Date.now());
      if(mode==="withdrawal")h.authorize(false);
    });
    const result=await reports.round(row,true);
    watch.mock.restore();
    const saved=JSON.parse(fs.readFileSync(h.report)),defer=mode==="withdrawal";
    assert.equal(replaced,true);
    assert.deepEqual(requests,mode==="timeout"?["POST"]:[]);
    assert.deepEqual(locked,mode==="timeout"?[true,true]:[]);
    assert.equal(fs.existsSync(h.report+".lock"),false);
    assert.equal(closed,Number(image));
    reports.revoke();
    assert.equal(closed,Number(image));
    assert.equal(result,defer?"等待授权后发送":mode==="expiry"?"未自动推送":"战报未确认送达");
    assert.deepEqual(saved.pendingRounds.map(r=>r.id),defer?[row.id]:[]);
    assert.deepEqual(saved.roundIds,defer?[last.id]:[row.id,last.id]);
    assert.deepEqual(saved.roundResults,defer?[[last.id,last.status]]:[[row.id,result],[last.id,last.status]]);
    if(mode!=="timeout")assert.deepEqual(saved.last,last);
    if(defer)assert.equal(saved.depotWindows,undefined);
    h.authorize(true);
    const next=h.open();
    await next.resume();await h.open().resume();
    assert.deepEqual(h.posts,defer?[image?"https://mock.invalid/test":undefined]:[]);
    assert.deepEqual(JSON.parse(fs.readFileSync(h.report)).roundIds,[row.id,last.id]);
    await next.round({...row,id:"new",daily:false,started:Date.now()-500,ended:Date.now()},true);
    assert.equal(h.posts.length,Number(defer)+1);
  });
}

test("认领后撤权同时关闭上轮链接，保留上轮回执与本轮待发",async t=>{
  const h=setup(t),first=scanRound(h),rename=fs.renameSync;
  const next={...first,id:"second",daily:false};
  let lost=false,closed=0;
  const reports=h.open({
    authorized:()=>{
      if(lost){lost=false;h.authorize(false);reports.revoke()}
      return h.allowed();
    },
    publish:async()=>({url:"https://mock.invalid/prior",close(){closed++}})
  });
  await reports.round(first,true);
  const watch=t.mock.method(fs,"renameSync",(from,to)=>{
    rename(from,to);
    if(h.allowed()&&to===h.report&&JSON.parse(fs.readFileSync(to)).roundIds[0]===next.id)lost=true;
  });
  const result=await reports.round(next,true);
  watch.mock.restore();
  const saved=JSON.parse(fs.readFileSync(h.report));
  assert.equal(closed,1);
  assert.deepEqual(h.posts,["https://mock.invalid/prior"]);
  assert.equal(result,"等待授权后发送");
  assert.deepEqual(saved.pendingRounds.map(r=>r.id),[next.id]);
  assert.deepEqual(saved.roundIds,[first.id]);
  assert.deepEqual(saved.roundResults,[[first.id,"Bark 已接收 · 取图链接已关闭"]]);
  assert.equal(saved.last.status,saved.roundResults[0][1]);
  h.authorize(true);
  await reports.resume();await h.open().resume();
  assert.deepEqual(h.posts,["https://mock.invalid/prior",undefined]);
});

for(const mode of ["busy","damaged","replaced"]){
  test("撤权后只撤回尚未提交的本轮认领，保留外部原件 · "+mode,async t=>{
    const h=setup(t),row=olderDaily(h,1),rename=fs.renameSync;
    let claimed=false,faults=0,closed=0,external;
    const reports=h.open({publish:async()=>({url:"https://mock.invalid/first",close(){closed++}})});
    const watch=t.mock.method(fs,"renameSync",(from,to)=>{
      if(to===h.report&&claimed&&mode==="busy"&&!faults++)
        throw Object.assign(Error("mock lock"),{code:"EBUSY"});
      rename(from,to);
      if(to!==h.report||claimed)return;
      const saved=JSON.parse(fs.readFileSync(to));
      if(saved.roundIds?.[0]!==row.id)return;
      claimed=true;
      h.authorize(false);
      if(mode==="damaged")external='{"auto":';
      if(mode==="replaced")external=JSON.stringify({...saved,roundResults:[[row.id,"Bark 已接收"]]});
      if(external)write(h.report,external);
    });
    await reports.resume();
    watch.mock.restore();
    assert.deepEqual([claimed,closed,h.posts.length],[true,1,0]);
    if(external)assert.equal(fs.readFileSync(h.report,"utf8"),external);
    else{
      assert.equal(faults,2);
      assert.equal(JSON.parse(fs.readFileSync(h.report)).pendingRounds[0].id,row.id);
    }
    h.authorize(true);
    await h.open().resume();await h.open().resume();
    if(external)assert.equal(fs.readFileSync(h.report,"utf8"),external);
    assert.deepEqual(h.posts,external?[]:["https://mock.invalid/test"]);
  });
}

// Inject only at the replacement which first moves this row out of pending.
function interceptClaim(t,h,row,after,before){
  const rename=fs.renameSync;
  let intercepted=false;
  const watch=t.mock.method(fs,"renameSync",(from,to)=>{
    if(intercepted||to!==h.report)return rename(from,to);
    const next=JSON.parse(fs.readFileSync(from));
    if(next.roundResults?.[0]?.[0]!==row.id||next.roundResults[0][1]!==unknown)return rename(from,to);
    intercepted=true;
    const prior=fs.readFileSync(to,"utf8");
    before?.();
    rename(from,to);
    after?.(next,prior);
  });
  return ()=>{watch.mock.restore();assert.ok(intercepted)};
}

for(const image of [true,false])for(const mode of ["off","cycle","restored","pending","last","receipt","token","duplicate","damaged","unreadable"]){
  test("提交前重读磁盘开关与认领归属 · "+(image?"图片 ":"文字 ")+mode,async t=>{
    const h=setup(t),row=scanRound(h);
    if(!image)row.daily=false;
    let closed=0,external,blocked=false;
    const read=fs.readFileSync;
    const fault=t.mock.method(fs,"readFileSync",(file,...args)=>{
      if(blocked&&file===h.report)throw Object.assign(Error("mock lock"),{code:"EBUSY"});
      return read(file,...args);
    });
    const check=interceptClaim(t,h,row,(claimed,prior)=>{
      if(mode==="unreadable"){blocked=true;return}
      if(mode==="off")claimed.auto=false;
      if(mode==="cycle")claimed.autoCycle="another";
      if(mode==="pending")claimed.pendingRounds=[row];
      if(mode==="last")claimed.last={roundId:row.id,status:"Bark 已接收",at:Date.now()};
      if(mode==="receipt")claimed.roundResults=[[row.id,"Bark 已接收"]];
      if(mode==="token")claimed.roundClaims=[[row.id,"another-writer"]];
      if(mode==="duplicate")claimed.roundResults.push([row.id,"Bark 已接收"]);
      external=mode==="restored"?prior:mode==="damaged"?'{"auto":':JSON.stringify(claimed);
      write(h.report,external);
    });
    const reports=h.open({
      publish:async()=>({url:"https://mock.invalid/first",close(){closed++}}),
      post:async msg=>{h.posts.push(msg.image);throw Error("mock timeout")}
    });
    const result=await reports.round(row,true);
    check();fault.mock.restore();
    const saved=fs.readFileSync(h.report,"utf8");
    const restart=h.open();
    await reports.resume();await restart.resume();await h.open().resume();
    assert.deepEqual(h.posts,[]);
    assert.equal(closed,Number(image));
    if(mode==="off"||mode==="cycle"){
      assert.equal(result,"未自动推送");
      const state=JSON.parse(saved);
      assert.equal(state.auto,mode!=="off");
      assert.equal(state.autoCycle,mode==="cycle"?"another":undefined);
      assert.deepEqual(state.roundResults,[[row.id,result]]);
    }else{
      assert.equal(result,unknown);
      if(external)assert.equal(saved,external);
      else assert.deepEqual(JSON.parse(saved).roundResults,[[row.id,unknown]]);
    }
    if(mode==="restored"){
      assert.equal(restart.receipt(row.id),unknown);
      assert.equal(fs.readFileSync(h.report,"utf8"),external);
      await restart.round({...row,id:"next",daily:false},true);
      await h.open().resume();
      assert.deepEqual(h.posts,[undefined]);
    }
    assert.equal(reports.isBusy(),false);
  });
}

test("提交前重读磁盘确认过期，保存取消时不能覆盖外部回执",async t=>{
  const h=setup(t),row=scanRound(h);
  let expired=false,external,closed=0;
  const reports=h.open({
    authorized:()=>{
      if(expired&&!external){
        const state=JSON.parse(fs.readFileSync(h.report));
        external=JSON.stringify({...state,roundResults:[[row.id,"Bark 已接收"]]});
        write(h.report,external);
      }
      return true;
    },
    publish:async()=>({url:"https://mock.invalid/first",close(){closed++}})
  });
  const check=interceptClaim(t,h,row,()=>{
    expired=true;
    h.advance(row.ended+86400000-Date.now());
  });
  await reports.round(row,true);
  check();
  assert.ok(external);
  assert.deepEqual([closed,h.posts.length],[1,0]);
  assert.equal(fs.readFileSync(h.report,"utf8"),external);
  assert.equal(h.open().receipt(row.id),"Bark 已接收");
});

// Use the file-backed key path. Stub only the PowerShell process that
// decrypts the key so no credentials or platform utilities are required.
function withMockKeyFile(h,overrides={}){
  const file=require.resolve("../src/main/maa/maa-bark.cjs");
  const load=require("node:module").createRequire(file);
  const {EventEmitter}=require("node:events");
  const key=path.join(h.layout.data(),"bark.dpapi");
  write(key,"mock");
  let reads=0,closed=0;
  function spawn(command){
    assert.equal(command,"powershell.exe");
    reads++;
    const proc=new EventEmitter();
    proc.stdout=new EventEmitter();proc.stdin=new EventEmitter();
    proc.stdin.end=bytes=>{
      assert.deepEqual(bytes,fs.readFileSync(key));
      proc.stdout.emit("data",Buffer.from("mock-key-123"));proc.emit("close",0);
    };
    return proc;
  }
  const ctx={module:{exports:{}},process:{env:{}},Buffer,setTimeout,clearTimeout,Date,
    require:id=>id==="node:child_process"?{spawn}:load(id)};
  require("node:vm").runInNewContext(fs.readFileSync(file,"utf8"),ctx);
  const reports=ctx.module.exports.service(h.layout,null,{authorized:h.allowed,
    network:async()=>({}),render:async()=>Buffer.from("mock"),
    publish:async()=>({url:"https://mock.invalid/first",close(){closed++}}),
    post:async msg=>h.posts.push(msg.image),...overrides});
  return {reports,key,counts:()=>[reads,closed]};
}

// Run a separate service with the same synthetic clock and files. No host
// profile, real key, network service or emulator is inherited.
function secondProcess(h,op){
  const script=`
    const [moduleDir,home,op,now]=process.argv.slice(1);
    const fs=require("node:fs"),p=require("node:path"),key=p.join(home,"bark.dpapi");
    const layout={data:()=>home,logs:p.join(home,"logs"),plugins:p.join(home,"plugins")};
    Date.now=()=>Number(now);
    const store=require(p.join(moduleDir,"maa-report-store.cjs")).createReportStore(home);
    (async()=>{
      if(op==="delete")fs.unlinkSync(key);
      else if(op==="replace")fs.writeFileSync(key,"next");
      else if(op==="denied")fs.chmodSync(key,0);
      else if(op==="scan"||op==="publish"){
        const service=require(p.join(moduleDir,"maa-bark.cjs")).service;
        const reports=service(layout,null,{key:async()=>"mock",network:async()=>({}),
          render:async()=>Buffer.from("mock"),publish:async()=>({url:"https://mock.invalid/child",close(){}}),
          post:async()=>{if(op==="scan")process.exitCode=2}});
        await reports.resume();
      }else{
        try{store.setAutomatic(false);if(op==="cycle")store.setAutomatic(true)}
        catch(error){if(error.code!=="EBUSY")throw error;return "busy"}
      }
      return "done";
    })().then(result=>process.stdout.write(result));
  `;
  return require("node:child_process").execFileSync(process.execPath,["-e",script,
    path.dirname(require.resolve("../src/main/maa/maa-bark.cjs")),h.layout.data(),op,String(Date.now())],
    {encoding:"utf8",env:{PATH:process.env.PATH},timeout:5000,windowsHide:true});
}

for(const image of [true,false])for(const op of ["off","cycle","delete","replace","denied"]){
  test("B1 最终核验期间跨进程更改开关或密钥 · "+(image?"图片 ":"文字 ")+op,async t=>{
    const h=setup(t),row=scanRound(h),{reports,key,counts}=withMockKeyFile(h);
    if(!image)row.daily=false;
    const open=fs.openSync,stat=fs.lstatSync,read=fs.readFileSync,lock=h.report+".lock";
    const policy=op==="off"||op==="cycle";
    let claimed=false,probes=0,changed,locked=false,denied=false;
    function change(){
      changed=secondProcess(h,op);
      if(op==="denied"){
        try{read(key);denied=true}catch(error){if(error.code!=="EACCES")throw error}
      }
    }
    const check=interceptClaim(t,h,row,()=>{claimed=true});
    // A cooperating writer can commit up to lock acquisition. A direct
    // key edit can occur even inside the critical section.
    t.mock.method(fs,"openSync",(file,...args)=>{
      if(claimed&&!changed&&policy&&file===lock)change();
      return open(file,...args);
    });
    t.mock.method(fs,"lstatSync",(file,...args)=>{
      if(claimed&&String(file).endsWith(".unconfirmed")){
        const inside=!!stat(lock,{throwIfNoEntry:false});
        locked||=inside;
        if(!changed&&(++probes===2||inside))change();
      }
      return stat(file,...args);
    });
    t.mock.method(fs,"readFileSync",(file,...args)=>{
      if(denied&&file===key)throw Object.assign(Error("mock denied"),{code:"EACCES"});
      return read(file,...args);
    });
    const result=await reports.round(row,true);
    check();
    if(op==="denied")fs.chmodSync(key,0o600);
    assert.equal(changed,"done");
    assert.deepEqual(h.posts,[]);
    assert.ok(locked);
    assert.equal(fs.existsSync(lock),false);
    assert.deepEqual(counts(),[1,Number(image)]);
    assert.equal(result,policy?"未自动推送":op==="delete"?"未配置 Bark":"战报准备失败，等待重试");
    assert.equal(JSON.parse(read(h.report)).pendingRounds.length,Number(op==="replace"||op==="denied"));
  });
}

for(const image of [true,false]){
  test("签收 B1 最终核验与 POST 启动共用锁，等待回执时解锁 · "+(image?"图片":"文字"),{timeout:10000},async t=>{
    const h=setup(t),row=scanRound(h),lock=h.report+".lock";
    if(!image)row.daily=false;
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    let claimed=false,contender,atPost;
    const check=interceptClaim(t,h,row,()=>{claimed=true});
    const reports=h.open({
      authorized:()=>{
        if(claimed&&!contender&&fs.existsSync(lock))contender=secondProcess(h,"off");
        return true;
      },
      post:()=>{
        atPost=secondProcess(h,"cycle");
        entered.resolve();
        return release.promise;
      }
    });
    t.after(()=>reports.revoke());
    const sending=reports.round(row,true);
    await entered.promise;
    try{
      check();
      assert.equal(contender,"busy");
      assert.equal(atPost,"busy");
      assert.equal(fs.existsSync(lock),false);
      assert.equal(secondProcess(h,"off"),"done");
    }finally{release.resolve();await sending}
    assert.match(reports.receipt(row.id),/^Bark 已接收/);
    assert.equal(JSON.parse(fs.readFileSync(h.report)).auto,false);
  });

  test("签收 B3 POST 同步入口遇并发冲突，锁外超时不重投 · "+(image?"图片":"文字"),async t=>{
    const h=setup(t),row=scanRound(h),other=createReportStore(h.layout.data());
    if(!image)row.daily=false;
    let pending,inside,afterUnlock;
    const reports=h.open({post:()=>{
      h.posts.push("sent");
      pending=other.holdConflicts([row.id]);
      inside=JSON.parse(fs.readFileSync(h.report)).roundConflicts;
      return pending.then(()=>{
        afterUnlock=JSON.parse(fs.readFileSync(h.report)).roundConflicts;
        throw Error("mock timeout");
      });
    }});
    const result=await reports.round(row,true);
    await pending;
    assert.equal(inside,undefined);
    assert.deepEqual(afterUnlock.map(([id])=>id),[row.id]);
    assert.equal(result,unknown);
    assert.equal(fs.existsSync(h.report+".lock"),false);
    await h.open().resume();
    assert.deepEqual(h.posts,["sent"]);
    const saved=JSON.parse(fs.readFileSync(h.report));
    assert.deepEqual(saved.pendingRounds,[]);
    assert.equal(saved.roundConflicts,undefined);
    assert.deepEqual(saved.roundResults,[[row.id,unknown]]);
  });

  test("签收 B1 同步启动异常属于已提交，解锁后只保存未确认 · "+(image?"图片":"文字"),async t=>{
    const h=setup(t),row=scanRound(h);
    if(!image)row.daily=false;
    const reports=h.open({post:()=>{
      h.posts.push(fs.existsSync(h.report+".lock"));
      throw Error("synchronous transport error");
    }});
    assert.equal(await reports.round(row,true),unknown);
    assert.equal(fs.existsSync(h.report+".lock"),false);
    await h.open().resume();
    assert.deepEqual(h.posts,[true]);
    const state=JSON.parse(fs.readFileSync(h.report));
    assert.equal(state.last.status,unknown);
    assert.deepEqual(state.roundResults,[[row.id,unknown]]);
  });
}

for(const mode of ["busy","expired","held"]){
  test("签收 B2 准备阶段冲突先于撤权和战报重读 · "+mode,async t=>{
    const h=setup(t),row=scanRound(h),reports=h.open();
    await reports.round(row,false);
    write(h.daily,"");
    const stat=fs.lstatSync,read=fs.readFileSync;
    let probes=0,failures=0;
    const switchLog=t.mock.method(fs,"lstatSync",(file,opts)=>{
      if(file===h.daily&&opts?.throwIfNoEntry===false&&++probes===2){
        h.lines[h.lines.length-1]="队列有报错";h.save();
        h.authorize(false);
        if(mode==="expired")h.advance(row.ended+86400000-Date.now());
      }
      return stat(file,opts);
    });
    const fault=t.mock.method(fs,"readFileSync",(file,...args)=>{
      if(file===h.report&&!h.allowed()&&(mode==="held"||failures<2)){
        failures++;
        throw Object.assign(Error("mock busy"),{code:mode==="held"?"EIO":"EBUSY"});
      }
      return read(file,...args);
    });
    await reports.resume();
    switchLog.mock.restore();fault.mock.restore();
    assert.equal(probes,2);
    if(mode==="held")assert.match(reports.receipt(row.id),/不一致/);
    else assert.equal(failures,2);
    fs.renameSync(h.daily,h.daily+".old");
    if(mode==="held")await reports.resume();
    const saved=JSON.parse(fs.readFileSync(h.report));
    h.authorize(true);
    const fresh=h.open();
    await fresh.resume();await h.open().resume();
    assert.deepEqual(h.posts,[]);
    if(mode==="expired"){
      assert.equal(reports.receipt(row.id),"未自动推送");
      assert.deepEqual(saved.pendingRounds,[]);
      assert.deepEqual(saved.roundResults,[[row.id,"未自动推送"]]);
    }else{
      assert.equal(saved.pendingRounds[0].requireVerifiedRun,true);
      assert.match(fresh.receipt(row.id),/不一致/);
    }
  });
}

for(const op of ["delete","marker"]){
  test("B1 最后授权回调内变化仍中止投递 · "+op,async t=>{
    const h=setup(t),row=scanRound(h);
    let claimed=false,changed=false;
    const {reports,key,counts}=withMockKeyFile(h,{authorized:()=>{
      if(claimed&&!changed&&fs.existsSync(h.report+".lock")){
        changed=true;
        if(op==="delete")fs.unlinkSync(key);
        else require("../src/main/maa/maa-report-file.cjs").reportFile(h.layout.data()).block(row.id);
      }
      return true;
    }});
    const check=interceptClaim(t,h,row,()=>{claimed=true});
    const result=await reports.round(row,true);
    check();
    assert.ok(changed);
    assert.deepEqual(h.posts,[]);
    assert.equal(result,op==="delete"?"未配置 Bark":unknown);
    assert.deepEqual(counts(),[1,1]);
  });
}

for(const image of [true,false]){
  test("B2 最终日志冲突遇撤权和两次战报读失败仍须持久化 · "+(image?"图片":"文字"),async t=>{
    const h=setup(t),row=scanRound(h),open=fs.openSync,read=fs.readFileSync;
    if(!image)write(h.daily,"");
    let prepared=false,closed=0,failures=0;
    function change(){h.lines[h.lines.length-1]="队列有报错";h.save();prepared=true}
    const reports=h.open({key:async()=>{if(!image)change();return "mock"},publish:async()=>{
      change();return {url:"https://mock.invalid/first",close(){closed++}};
    }});
    const watching=t.mock.method(fs,"openSync",(file,...args)=>{
      if(prepared&&file===h.daily&&args[0]==="r")h.authorize(false);
      return open(file,...args);
    });
    const locked=t.mock.method(fs,"readFileSync",(file,...args)=>{
      if(!h.allowed()&&file===h.report&&failures<2){
        failures++;throw Object.assign(Error("mock lock"),{code:"EBUSY"});
      }
      return read(file,...args);
    });
    await reports.round(row,true);
    watching.mock.restore();locked.mock.restore();
    assert.deepEqual([failures,closed],[2,Number(image)]);
    fs.renameSync(h.daily,h.daily+".old");h.authorize(true);
    const next=h.open();
    await next.resume();await h.open().resume();
    assert.deepEqual(h.posts,[]);
    assert.equal(JSON.parse(read(h.report)).pendingRounds[0].requireVerifiedRun,true);
    assert.match(next.receipt(row.id),/不一致/);
  });
}

for(const image of [true,false])for(const revoke of [true,false]){
  test("B3 另一进程在认领后发现冲突，撤回时带回证据 · "+(image?"图片 ":"文字 ")+(revoke?"撤权":"授权"),async t=>{
    const h=setup(t),row=scanRound(h);
    if(!image)write(h.daily,"");
    let claimed=false,scanned,closed=0;
    const check=interceptClaim(t,h,row,()=>{claimed=true});
    const reports=h.open({
      authorized:()=>{
        if(claimed&&!scanned){
          h.lines[h.lines.length-1]="队列有报错";h.save();
          scanned=secondProcess(h,"scan");
          fs.renameSync(h.daily,h.daily+".old");
          if(revoke)h.authorize(false);
        }
        return h.allowed();
      },
      publish:async()=>({url:"https://mock.invalid/first",close(){closed++}})
    });
    await reports.round(row,true);
    check();
    assert.equal(scanned,"done");
    h.authorize(true);
    const next=h.open();
    await next.resume();await h.open().resume();
    assert.deepEqual(h.posts,[]);
    assert.equal(closed,Number(image));
    const saved=JSON.parse(fs.readFileSync(h.report));
    assert.equal(saved.pendingRounds[0].requireVerifiedRun,true);
    assert.ok(!saved.roundIds?.includes(row.id));
    assert.match(next.receipt(row.id),/不一致/);
    h.lines[h.lines.length-1]="队列已结束";h.save();
    await h.open().resume();await h.open().resume();
    assert.deepEqual(h.posts,["https://mock.invalid/test"]);
  });
}

for(const mode of ["lock","marker","persistent"]){
  test("签收 B5 自然退出前完成有限清理或防重补写 · "+mode,{timeout:10000},async t=>{
    const h=setup(t),row=scanRound(h);
    row.daily=false;
    write(h.report,{auto:true,pendingRounds:[row]});
    const script=`
      const [base,home,mode,now]=process.argv.slice(1);
      const fs=require("node:fs"),path=require("node:path");
      const file=path.join(home,"reports.json"),prior=fs.readFileSync(file);
      const layout={data:()=>home,logs:home,plugins:home};
      Date.now=()=>Number(now);
      let until,attempts=0,posts=0;
      const method=mode==="marker"?"writeFileSync":"unlinkSync",original=fs[method];
      fs[method]=(name,...args)=>{
        if(mode==="marker"?String(name).endsWith(".unconfirmed"):name===file+".lock"){
          until??=performance.now()+25;
          attempts++;
          if(mode==="persistent"||performance.now()<until)
            throw Object.assign(Error("mock lock"),{code:"EBUSY"});
        }
        return original(name,...args);
      };
      process.on("exit",()=>fs.writeFileSync(1,JSON.stringify({attempts,posts})));
      if(mode==="marker"){
        const rename=fs.renameSync;
        fs.renameSync=(from,to)=>{
          rename(from,to);
          if(to===file&&JSON.parse(fs.readFileSync(file)).last)original(file,prior);
        };
        const reports=require(path.join(base,"maa-bark.cjs")).service(layout,null,{
          key:async()=>"mock",post:async()=>{posts++;throw Error("mock timeout")}
        });
        void reports.resume();
      }else require(path.join(base,"maa-report-store.cjs")).createReportStore(home).setAutomatic(false);
    `;
    const raw=require("node:child_process").execFileSync(process.execPath,["-e",script,
      path.dirname(require.resolve("../src/main/maa/maa-bark.cjs")),h.layout.data(),mode,String(Date.now())],
      {encoding:"utf8",env:{PATH:process.env.PATH},timeout:5000,windowsHide:true});
    const {attempts,posts}=JSON.parse(raw);
    if(mode==="persistent"){
      assert.equal(attempts,24); // Initial four attempts, then five groups of four.
      return;
    }
    assert.ok(attempts>4);
    await new Promise(resolve=>setTimeout(resolve,500));
    if(mode==="lock"){
      assert.equal(fs.existsSync(h.report+".lock"),false);
      assert.equal(secondProcess(h,"cycle"),"done");
    }else{
      assert.equal(posts,1);
      assert.ok(require("../src/main/maa/maa-report-file.cjs").reportFile(h.layout.data()).blocked(row.id));
      assert.equal(secondProcess(h,"scan"),"done");
      await h.open().resume();
      assert.deepEqual(h.posts,[]);
    }
  });
}

for(const mode of ["timer","next-write","replaced"]){
  test("B5 解锁占用 25 毫秒后自动恢复，绝不删除替换锁 · "+mode,async t=>{
    const h=setup(t),store=createReportStore(h.layout.data()),lock=h.report+".lock";
    const unlink=fs.unlinkSync;
    let until,attempts=0;
    const watch=t.mock.method(fs,"unlinkSync",file=>{
      if(file===lock){
        until??=performance.now()+25;
        attempts++;
        if(performance.now()<until)throw Object.assign(Error("mock lock"),{code:"EBUSY"});
      }
      return unlink(file);
    });
    store.setAutomatic(false);
    assert.ok(attempts>=4);
    assert.equal(JSON.parse(fs.readFileSync(h.report)).auto,false);
    if(mode==="replaced"){
      fs.renameSync(lock,lock+".original");
      write(lock,"another writer");
    }
    await new Promise(resolve=>setTimeout(resolve,mode==="next-write"?28:110));
    if(mode==="replaced"){
      assert.equal(fs.readFileSync(lock,"utf8"),"another writer");
      return;
    }
    if(mode==="next-write")createReportStore(h.layout.data()).setAutomatic(true);
    assert.equal(fs.existsSync(lock),false);
    watch.mock.restore();
    assert.equal(secondProcess(h,"cycle"),"done");
    assert.equal(store.load().auto,true);
  });
}

test("B5 独占创建锁后首次读取身份遇到 EIO 不遗留锁",t=>{
  const h=setup(t),store=createReportStore(h.layout.data()),lock=h.report+".lock";
  const open=fs.openSync,stat=fs.fstatSync;
  let target,hits=0;
  t.mock.method(fs,"openSync",(file,...args)=>{
    const fd=open(file,...args);
    if(file===lock)target=fd;
    return fd;
  });
  t.mock.method(fs,"fstatSync",(fd,...args)=>{
    if(fd===target&&!hits++)throw Object.assign(Error("mock fstat"),{code:"EIO"});
    return stat(fd,...args);
  });
  try{store.setAutomatic(false)}catch(error){assert.equal(error.code,"EIO")}
  assert.ok(hits>0);
  assert.equal(fs.existsSync(lock),false);
  createReportStore(h.layout.data()).setAutomatic(true);
  assert.equal(store.load().auto,true);
});

for(const mode of ["timer","resume","save","blocked"]){
  test("B5 超时后防重标记持续占用，解除后补写并跨重启阻止投递 · "+mode,async t=>{
    const h=setup(t),row=scanRound(h),original=JSON.stringify({auto:true,pendingRounds:[row]});
    write(h.report,original);
    const save=fs.writeFileSync,rename=fs.renameSync;
    let until,marker,attempts=0;
    const blocked=t.mock.method(fs,"writeFileSync",(file,...args)=>{
      if(String(file).endsWith(".unconfirmed")){
        marker=file;attempts++;
        until??=performance.now()+25;
        if(mode!=="timer"||performance.now()<until)throw Object.assign(Error("mock lock"),{code:"EBUSY"});
      }
      return save(file,...args);
    });
    const revert=t.mock.method(fs,"renameSync",(from,to)=>{
      rename(from,to);
      if(to===h.report&&JSON.parse(fs.readFileSync(to)).last?.roundId===row.id)write(h.report,original);
    });
    const reports=h.open({post:async()=>{h.posts.push("sent");throw Error("mock timeout")}});
    await reports.resume();
    revert.mock.restore();
    assert.ok(attempts>=4);
    if(mode==="timer")await new Promise(resolve=>setTimeout(resolve,110));
    blocked.mock.restore();
    if(mode==="resume")await reports.resume();
    if(mode==="save")await reports.action({op:"recruitScan",value:true});
    if(mode==="blocked")assert.equal(reports.receipt(row.id),unknown);
    const persisted=fs.existsSync(marker);
    await h.open().resume();await h.open().resume();
    assert.deepEqual(h.posts,["sent"]);
    assert.ok(persisted);
  });
}

for(const change of ["异标识","无标识","仅发布进程","两处发布进程"])for(const action of ["read","revoke"]){
  test((change.endsWith("进程")?"签收 ":"")+"B6 迟到取图回调不能改写同编号的其他接收回执 · "+action+" "+change,async t=>{
    const h=setup(t),row=scanRound(h);
    let read;
    const reports=h.open({publish:async(_net,_buf,_ttl,onRead)=>{
      read=onRead;return {url:"https://mock.invalid/prior",close(){}};
    }});
    t.after(()=>reports.revoke());
    await reports.round(row,true);
    const saved=JSON.parse(fs.readFileSync(h.report));
    if(change.endsWith("进程")){
      saved.last.publisherPid++;
      if(change==="两处发布进程")saved.roundLinks[0][1].publisherPid++;
    }else saved.last={...saved.last,kind:"other",claimToken:change==="无标识"?undefined:"a".repeat(32)};
    const external=JSON.stringify(saved);
    write(h.report,external);
    if(action==="read")read();else reports.revoke();
    while(reports.isBusy())await new Promise(resolve=>setImmediate(resolve));
    assert.equal(fs.readFileSync(h.report,"utf8"),external);
    assert.equal(h.posts.length,1);
  });
}

for(const newer of [false,true]){
  test("B6 另一进程恢复时保留活跃链接，真实回调仍能更新对应轮次 · "+(newer?"较早一轮":"最近一轮"),async t=>{
    const h=setup(t),row=scanRound(h);
    let read;
    const reports=h.open({publish:async(_net,_buf,_ttl,onRead)=>{
      read=onRead;return {url:"https://mock.invalid/live",close(){}};
    }});
    t.after(()=>reports.revoke());
    await reports.round(row,true);
    if(newer)await reports.round({...row,id:"other",daily:false},true);
    const before=fs.readFileSync(h.report,"utf8");
    assert.equal(secondProcess(h,"scan"),"done");
    assert.equal(fs.readFileSync(h.report,"utf8"),before);
    read();
    while(reports.isBusy())await new Promise(resolve=>setImmediate(resolve));
    const after=JSON.parse(fs.readFileSync(h.report));
    assert.equal(new Map(after.roundResults).get(row.id),readImage);
    assert.equal(after.last.status,newer?"Bark 已接收":readImage);
    assert.equal(h.posts.length,newer?2:1);
  });
}

test("B6 另一进程扫描后本机 HTTP 取图仍更新原回执",{timeout:5000},async t=>{
  const h=setup(t),row=scanRound(h);
  const reports=h.open({network:async()=>({ip:"127.0.0.1",prefix:8}),publish:undefined});
  t.after(()=>reports.revoke());
  assert.equal(await reports.round(row,true),waitingImage);
  assert.equal(secondProcess(h,"scan"),"done");
  assert.equal(JSON.parse(fs.readFileSync(h.report)).last.status,waitingImage);
  const bytes=await new Promise((resolve,reject)=>{
    require("node:http").get(h.posts[0],res=>{
      const chunks=[];
      res.on("data",buf=>chunks.push(buf));
      res.once("end",()=>resolve(Buffer.concat(chunks)));
      res.once("error",reject);
    }).once("error",reject);
  });
  assert.equal(bytes.toString(),"mock");
  while(reports.isBusy())await new Promise(resolve=>setImmediate(resolve));
  assert.equal(JSON.parse(fs.readFileSync(h.report)).last.status,readImage);
  const {bark}=await reports.action({op:"summary"});
  for(const field of ["claimToken","linkId","publisherPid","linkExpiresAt"])assert.ok(!(field in bark.last));
});

test("签收 B6 旧版无发布进程的等待取图记录仍可重启收尾",async t=>{
  const h=setup(t),id="old-image";
  write(h.report,{auto:true,roundIds:[id],roundResults:[[id,waitingImage]],
    last:{id:"image",roundId:id,at:h.start,accepted:true,status:waitingImage}});
  const reports=h.open();
  await reports.resume();
  assert.match(reports.receipt(id),/取图链接已关闭/);
  assert.equal(JSON.parse(fs.readFileSync(h.report)).last.status,reports.receipt(id));
  assert.deepEqual(h.posts,[]);
});

test("B6 发布进程已退出，恢复时只关闭孤立链接",async t=>{
  const h=setup(t),row=scanRound(h);
  await h.open().round(row,false);
  assert.equal(secondProcess(h,"publish"),"done");
  const before=JSON.parse(fs.readFileSync(h.report));
  assert.equal(before.last.status,waitingImage);
  const next=h.open();
  await next.resume();
  assert.match(next.receipt(row.id),/取图链接已关闭/);
  assert.equal(JSON.parse(fs.readFileSync(h.report)).last.status,next.receipt(row.id));
  assert.deepEqual(h.posts,[]);
});

for(const image of [true,false])for(const mode of ["off","cycle","delete","off-during-key"]){
  test("R1 另一进程在认领后最后复核期间修改配置 · "+(image?"图片 ":"文字 ")+mode,async t=>{
    const h=setup(t),row=scanRound(h);
    if(!image)row.daily=false;
    let claimed=false,child;
    const change=()=>{
      if(!claimed||child)return;
      const source=`
        const [mod,home,mode]=process.argv.slice(1);
        const store=require(mod).createReportStore(home);
        if(mode==="delete")require("node:fs").unlinkSync(require("node:path").join(home,"bark.dpapi"));
        else {store.setAutomatic(false);if(mode==="cycle")store.setAutomatic(true)}
      `;
      child=require("node:child_process").spawnSync(process.execPath,["-e",source,
        require.resolve("../src/main/maa/maa-report-store.cjs"),h.layout.data(),mode],
        {windowsHide:true,timeout:5000,env:{PATH:process.env.PATH},encoding:"utf8"});
    };
    const {reports,key,counts}=withMockKeyFile(h,{authorized:()=>{
      if(mode!=="off-during-key")change();
      return true;
    }});
    const stat=fs.lstatSync;
    const watch=t.mock.method(fs,"lstatSync",(file,...args)=>{
      if(mode==="off-during-key"&&file===key)change();
      return stat(file,...args);
    });
    const check=interceptClaim(t,h,row,()=>{claimed=true});
    const result=await reports.round(row,true);
    check();watch.mock.restore();
    assert.equal(child?.status,0,child?.stderr);
    assert.deepEqual(h.posts,[]);
    assert.deepEqual(counts(),[1,Number(image)]);
    assert.equal(result,mode==="delete"?"未配置 Bark":"未自动推送");
    assert.equal(JSON.parse(fs.readFileSync(h.report)).auto,["cycle","delete"].includes(mode));
    await h.open().resume();
    assert.deepEqual(h.posts,[]);
  });
}

for(const image of [true,false])for(const mode of ["before","after","replace","denied","during-verify"]){
  test("R2 认领时密文不可读或等长替换，不使用旧密钥 · "+(image?"图片 ":"文字 ")+mode,async t=>{
    const h=setup(t),row=scanRound(h),{reports,key,counts}=withMockKeyFile(h);
    if(!image)row.daily=false;
    const read=fs.readFileSync;
    let deny=false,checking=false;
    const watch=t.mock.method(fs,"readFileSync",(file,...args)=>{
      if(file===key&&deny)throw Object.assign(Error("mock denied"),{code:"EACCES"});
      if(checking&&file===h.report){checking=false;write(key,"next")}
      return read(file,...args);
    });
    function change(){
      if(mode==="during-verify"){checking=true;return}
      if(mode==="replace")return write(key,"next");
      if(mode==="denied")deny=true;
      else{
        fs.chmodSync(key,0);
        // Windows chmod and privileged test runners may still allow a read.
        try{read(key);deny=true}catch(error){if(error.code!=="EACCES")throw error}
      }
    }
    const check=interceptClaim(t,h,row,mode==="before"?null:change,mode==="before"?change:null);
    const result=await reports.round(row,true);
    check();watch.mock.restore();fs.chmodSync(key,0o600);
    assert.deepEqual(h.posts,[]);
    assert.match(result,/准备失败/);
    assert.deepEqual(counts(),[1,Number(image)]);
    assert.deepEqual(JSON.parse(read(h.report)).pendingRounds.map(r=>r.id),[row.id]);
    await reports.resume();await h.open().resume();
    assert.deepEqual(counts(),[2,Number(image)]);
    assert.equal(h.posts.length,1);
    reports.revoke();
  });
}

for(const image of [true,false])for(const mode of ["lost","foreign","foreign-before-last","busy-marker","during-finish"]){
  test("R3 超时后必须按原认领保存最近记录与回执 · "+(image?"图片 ":"文字 ")+mode,async t=>{
    const h=setup(t),row=scanRound(h),rename=fs.renameSync;
    if(!image)row.daily=false;
    const original=JSON.stringify({auto:true,pendingRounds:[row]});
    write(h.report,original);
    let external,failed=false;
    const replace=()=>{
      const claimed=JSON.parse(fs.readFileSync(h.report));
      external=mode.startsWith("foreign")?JSON.stringify({...claimed,roundClaims:[[row.id,"f".repeat(32)]],
        roundResults:[[row.id,"Bark 已接收"]],last:{roundId:row.id,kind:"other",status:"Bark 已接收"}}):original;
      write(h.report,external);
    };
    const watch=t.mock.method(fs,"renameSync",(from,to)=>{
      rename(from,to);
      if(!external&&mode!=="during-finish"&&to===h.report&&JSON.parse(fs.readFileSync(to)).last?.roundId===row.id)replace();
    });
    const open=fs.openSync;
    const swap=t.mock.method(fs,"openSync",(file,...args)=>{
      if(mode==="during-finish"&&!external&&file===h.report+".lock"&&JSON.parse(fs.readFileSync(h.report)).last?.roundId===row.id)
        replace();
      return open(file,...args);
    });
    const save=fs.writeFileSync;
    t.mock.method(fs,"writeFileSync",(file,...args)=>{
      if(mode==="busy-marker"&&!failed&&String(file).endsWith(".unconfirmed")){
        failed=true;throw Object.assign(Error("mock lock"),{code:"EBUSY"});
      }
      return save(file,...args);
    });
    const reports=h.open({post:async msg=>{
      h.posts.push(msg.image);
      if(mode==="foreign-before-last")replace();
      throw Error("mock timeout");
    }});
    await reports.resume();
    watch.mock.restore();swap.mock.restore();
    assert.ok(external);
    const saved=fs.readFileSync(h.report,"utf8");
    const next=h.open();
    await next.resume();await h.open().resume();
    assert.equal(h.posts.length,1);
    assert.equal(saved,external);
    assert.equal(fs.readFileSync(h.report,"utf8"),external);
    assert.equal(next.receipt(row.id),mode.startsWith("foreign")?"Bark 已接收":unknown);
    if(!mode.startsWith("foreign"))assert.ok(require("../src/main/maa/maa-report-file.cjs").reportFile(h.layout.data()).blocked(row.id));
    if(mode==="busy-marker")assert.ok(failed);
  });
}

for(const disk of [true,false])test("R4 文字准备期间并发保存冲突，日志轮转也不能提交 · "+(disk?"磁盘":"内存"),async t=>{
  const h=setup(t),row=scanRound(h),waiting=Promise.withResolvers(),release=Promise.withResolvers();
  write(h.daily,"");
  const reports=h.open({key:async()=>{waiting.resolve();await release.promise;return "mock"}});
  const first=reports.round(row,true);
  await waiting.promise;
  h.lines[h.lines.length-1]="队列有报错";h.save();
  const rename=fs.renameSync;
  const full=t.mock.method(fs,"renameSync",(from,to)=>{
    if(!disk&&to===h.report)throw Object.assign(Error("mock full"),{code:"ENOSPC"});
    return rename(from,to);
  });
  const scan=reports.resume();
  await new Promise(resolve=>setImmediate(resolve));
  full.mock.restore();
  const saved=JSON.parse(fs.readFileSync(h.report));
  fs.unlinkSync(h.daily);
  release.resolve();
  await Promise.all([first,scan]);
  assert.equal(!!saved.pendingRounds[0].requireVerifiedRun,disk);
  if(!disk)await reports.resume();
  await h.open().resume();
  assert.deepEqual(h.posts,[]);
  assert.deepEqual(JSON.parse(fs.readFileSync(h.report)).pendingRounds,[{...saved.pendingRounds[0],requireVerifiedRun:true}]);
});

for(const mode of ["busy","handoff"]){
  test("R5 发现冲突后先保存证据，短暂占用或交接失败不丢失 · "+mode,async t=>{
    const h=setup(t),row=scanRound(h);
    h.lines[h.lines.length-1]="队列有报错";h.save();
    const reports=h.open();
    if(mode==="busy"){
      await reports.round(row,false);
      const read=fs.readFileSync;
      let failures=0;
      const watch=t.mock.method(fs,"readFileSync",(file,...args)=>{
        if(file===h.history)h.authorize(false);
        if(file===h.report&&!h.allowed()&&failures<2){
          failures++;throw Object.assign(Error("mock lock"),{code:"EBUSY"});
        }
        return read(file,...args);
      });
      await reports.resume();
      watch.mock.restore();
      assert.equal(failures,2);
    }else await reports.round(row,true,reports.capture(),async()=>false);
    const saved=JSON.parse(fs.readFileSync(h.report));
    fs.unlinkSync(h.daily);h.authorize(true);
    await h.open().resume();await h.open().resume();
    assert.deepEqual(h.posts,[]);
    assert.equal(saved.pendingRounds[0].requireVerifiedRun,true);
  });
}

for(const code of ["EBUSY","EPERM"]){
  test("R6 已提交的替换遇到短暂解锁故障仍然成功 · "+code,t=>{
    const h=setup(t),store=createReportStore(h.layout.data()),lock=h.report+".lock";
    const unlink=fs.unlinkSync;
    let attempts=0;
    t.mock.method(fs,"unlinkSync",file=>{
      if(file===lock&&!attempts++)throw Object.assign(Error("mock lock"),{code});
      return unlink(file);
    });
    store.setAutomatic(false);
    assert.equal(store.load().auto,false);
    assert.equal(fs.existsSync(lock),false);
    assert.ok(attempts>1&&attempts<=5);
    store.setAutomatic(true);
    assert.equal(store.load().auto,true);
  });
}

test("R8 百轮冲突持续占锁共用一次退避预算，下一次复核保存全部证据",async t=>{
  const h=setup(t),lines=[],rows=[];
  const stamp=at=>h.day.slice(5)+" "+new Date(at).toTimeString().slice(0,8);
  for(let i=0;i<100;i++){
    const started=h.start+i*10000;
    rows.push({id:"conflict-"+i,daily:true,title:"完整日常",status:"成功",started,ended:started+5000});
    for(const [index,msg] of ["已读取勾选 · 模拟","已收到 MAA 远程回执","队列有报错"].entries())
      lines.push(stamp(started+index*1000)+" "+msg);
  }
  write(h.history,{history:rows,requests:[],pending:[]});
  write(h.daily,lines.join("\n"));h.advance(1000000);
  write(h.report,{auto:true,pendingRounds:rows});
  write(h.report+".lock","another writer");
  // Count every requested backoff without sleeping for hundreds of seconds.
  let delay=0;
  function loadWith(file,id,replacement){
    const source=require.resolve(file),load=require("node:module").createRequire(source);
    const ctx={module:{exports:{}},process:{env:{}},Buffer,setTimeout,clearTimeout,Date,
      require:key=>key===id?replacement:load(key)};
    require("node:vm").runInNewContext(fs.readFileSync(source,"utf8"),ctx);
    return ctx.module.exports;
  }
  const store=loadWith("../src/main/maa/maa-report-store.cjs","node:timers/promises",{setTimeout:async ms=>{delay+=ms}});
  const {service}=loadWith("../src/main/maa/maa-bark.cjs","./maa-report-store.cjs",store);
  const reports=service(h.layout,null,{authorized:h.allowed,key:async()=>"mock",post:async()=>h.posts.push("unexpected")});
  await reports.resume();
  assert.ok(delay>0&&delay<=2120,"累计退避 "+delay+" ms");
  assert.ok(rows.every(r=>/不一致/.test(reports.receipt(r.id))));
  assert.equal(fs.readFileSync(h.report+".lock","utf8"),"another writer");
  fs.unlinkSync(h.report+".lock");fs.unlinkSync(h.daily);h.authorize(false);
  await reports.resume();
  const saved=JSON.parse(fs.readFileSync(h.report));
  assert.equal(saved.pendingRounds.filter(r=>r.requireVerifiedRun).length,100);
  assert.deepEqual(h.posts,[]);
});

for(const mode of ["other-lock","other-temp","create-failed","cleanup-busy"]){
  test("R9 清理时复核本次创建的文件身份 · "+mode,t=>{
    const h=setup(t),store=createReportStore(h.layout.data()),lock=h.report+".lock";
    const rename=fs.renameSync,open=fs.openSync,save=fs.writeFileSync,unlink=fs.unlinkSync;
    const failure=Object.assign(Error("mock write"),{code:"EACCES"});
    let tmp,blocked=false;
    function deny(file){
      if(mode==="create-failed"&&typeof file==="string"&&file.startsWith(h.report+".")&&file.endsWith(".tmp")){
        tmp=file;
        const fd=open(file,"wx");
        try{save(fd,"other")}finally{fs.closeSync(fd)}
        throw failure;
      }
    }
    t.mock.method(fs,"openSync",(file,...args)=>{deny(file);return open(file,...args)});
    t.mock.method(fs,"writeFileSync",(file,...args)=>{deny(file);return save(file,...args)});
    t.mock.method(fs,"renameSync",(from,to)=>{
      if(to!==h.report)return rename(from,to);
      tmp=from;
      if(mode==="other-lock"){
        rename(from,to);
        rename(lock,lock+".old");save(lock,"other");return;
      }
      if(mode==="other-temp"){rename(tmp,tmp+".old");save(tmp,"other")}
      throw failure;
    });
    t.mock.method(fs,"unlinkSync",file=>{
      if(mode==="cleanup-busy"&&file===tmp&&!blocked){
        blocked=true;throw Object.assign(Error("mock lock"),{code:"EBUSY"});
      }
      return unlink(file);
    });
    if(mode==="other-lock"){
      store.setAutomatic(false);
      assert.equal(fs.readFileSync(lock,"utf8"),"other");
    }else{
      assert.throws(()=>store.setAutomatic(false),error=>error===failure);
      assert.equal(fs.existsSync(lock),false);
      if(mode==="cleanup-busy"){assert.ok(blocked);assert.equal(fs.existsSync(tmp),false)}
      else assert.equal(fs.readFileSync(tmp,"utf8"),"other");
    }
  });
}

test("R10 冗余认领按有效编号去重，历史满额也不写入超限记录",async t=>{
  const h=setup(t),row=scanRound(h),token="a".repeat(32);
  const ids=Array.from({length:3000},(_,i)=>"old-"+i);
  write(h.report,{auto:true,roundIds:ids,roundResults:ids.map(id=>[id,unknown]),
    roundClaims:[...Array.from({length:3100},()=>[ids[0],token]),["orphan",token],[ids[1],"invalid"]]});
  let atPost;
  await h.open({post:async()=>{atPost=JSON.parse(fs.readFileSync(h.report))}}).round(row,true);
  assert.ok(atPost);
  assert.equal(atPost.roundClaims.length,2);
  assert.equal(atPost.roundClaims[0][0],row.id);
  assert.deepEqual(JSON.parse(fs.readFileSync(h.report)).roundClaims,[[ids[0],token]]);
});

test("R10 候选战报超过严格 JSON 值数限制时保留原件",t=>{
  const h=setup(t),raw=JSON.stringify({auto:true,padding:Array(249996).fill(null)});
  write(h.report,raw);
  const store=createReportStore(h.layout.data());
  const snapshot=store.load();
  assert.throws(()=>store.save({extra:[true,false]},snapshot),{code:"JSON_LIMIT"});
  assert.ok(fs.readFileSync(h.report,"utf8")===raw);
  assert.equal(store.load().auto,true);
});

for(const image of [true,false])for(const mode of ["late","EBUSY","EACCES","EPERM"]){
  test("R11 提交前识别防重标记，标记创建受阻有限重试 · "+(image?"图片 ":"文字 ")+mode,async t=>{
    const h=setup(t),row=scanRound(h),file=require("../src/main/maa/maa-report-file.cjs").reportFile(h.layout.data());
    if(!image)row.daily=false;
    let attempts=0,closed=0;
    const writeSync=fs.writeFileSync;
    t.mock.method(fs,"writeFileSync",(name,...args)=>{
      if(mode!=="late"&&String(name).endsWith(".unconfirmed")&&!attempts++)
        throw Object.assign(Error("mock lock"),{code:mode});
      return writeSync(name,...args);
    });
    const check=interceptClaim(t,h,row,(_,prior)=>{
      if(mode==="late")file.block(row.id);
      else write(h.report,prior);
    });
    const reports=h.open({publish:async()=>({url:"https://mock.invalid/first",close(){closed++}})});
    await reports.round(row,true);
    check();
    const next=h.open();
    await next.resume();await h.open().resume();
    assert.deepEqual(h.posts,[]);
    assert.equal(closed,Number(image));
    assert.ok(file.blocked(row.id));
    assert.equal(next.receipt(row.id),unknown);
    if(mode!=="late")assert.ok(attempts>=2&&attempts<=5);
  });
}

for(const mode of ["conflict","wait"]){
  test("R12 防重标记优先于旧等待提示并同步队列 · "+mode,async t=>{
    const h=setup(t),row=scanRound(h);
    row.report=mode==="conflict"?"日常日志与队列结果不一致，等待复核":"日常日志暂时无法核对，战报未发送，等待复核";
    write(h.history,{history:[row],pending:[],requests:[]});
    write(h.report,{auto:true,pendingRounds:[{...row,requireVerifiedRun:mode==="conflict"}]});
    const reports=h.open();
    require("../src/main/maa/maa-report-file.cjs").reportFile(h.layout.data()).block(row.id);
    const queue=createQueue({layout:h.layout,remote:{},allowed:h.allowed,reports});
    await reports.resume();queue.syncReports();
    assert.equal(reports.receipt(row.id),unknown);
    assert.equal(queue.snapshot().history[0].report,unknown);
    assert.equal(readState(h.history).history[0].report,unknown);
    assert.deepEqual(h.posts,[]);
  });
}

for(const mode of ["blocked","expired"]){
  test("R12 一百条已阻止或过期的队列战报不占新轮名额 · "+mode,async t=>{
    const h=setup(t),file=require("../src/main/maa/maa-report-file.cjs").reportFile(h.layout.data());
    const rows=Array.from({length:100},(_,i)=>({id:"old-"+i,ended:Date.now()-(mode==="expired"?86400000:0)}));
    write(h.report,{auto:true,pendingRounds:rows});
    if(mode==="blocked")for(const r of rows)file.block(r.id);
    const reports=h.open();
    const status=await reports.round({id:"new",source:"电脑",title:"模拟",status:"成功",started:h.start-1000,ended:h.start},true);
    assert.equal(status,"Bark 已接收");
    assert.deepEqual(JSON.parse(fs.readFileSync(h.report)).pendingRounds,[]);
    await h.open().resume();
    assert.equal(h.posts.length,1);
  });
}

for(const image of [true,false])for(const mode of ["before","after","busy"]){
  test("认领期间重新核对本机密钥 · "+(image?"图片 ":"文字 ")+mode,async t=>{
    const h=setup(t),row=scanRound(h),{reports,key,counts}=withMockKeyFile(h);
    if(!image)row.daily=false;
    const stat=fs.lstatSync;
    let busy=false;
    const watch=t.mock.method(fs,"lstatSync",(file,...args)=>{
      if(busy&&file===key)throw Object.assign(Error("mock lock"),{code:"EBUSY"});
      return stat(file,...args);
    });
    const check=interceptClaim(t,h,row,()=>{
      if(mode==="after")fs.unlinkSync(key);
      busy=mode==="busy";
    },()=>{if(mode==="before")fs.unlinkSync(key)});
    const result=await reports.round(row,true);
    check();watch.mock.restore();
    assert.deepEqual(h.posts,[]);
    assert.deepEqual(counts(),[1,Number(image)]);
    const saved=JSON.parse(fs.readFileSync(h.report));
    assert.equal(saved.last,undefined);
    if(busy){
      assert.match(result,/准备失败/);
      assert.deepEqual(saved.pendingRounds.map(r=>r.id),[row.id]);
      assert.ok(!saved.roundIds?.includes(row.id));
    }else{
      assert.equal(result,"未配置 Bark");
      assert.deepEqual(saved.roundResults,[[row.id,result]]);
      write(key,"mock");
    }
    await h.open().resume();await h.open().resume();
    assert.deepEqual(h.posts,busy?[image?"https://mock.invalid/test":undefined]:[]);
  });
}

for(const phase of ["staged","rename"])for(const mode of ["switch","read"]){
  test("战报写入互斥，保留先提交的开关和上轮取图回执 · "+phase+" "+mode,async t=>{
    const h=setup(t),row=scanRound(h);
    const last={roundId:"prior",id:"prior",status:waitingImage,accepted:true,at:h.start-1};
    write(h.report,{auto:true,last,roundIds:["prior"],roundResults:[["prior",waitingImage]]});
    const other=createReportStore(h.layout.data()),reports=h.open();
    let entered=false,rejected,settling;
    function compete(){
      entered=true;
      if(mode==="switch"){
        try{other.setAutomatic(false)}catch(error){rejected=error.code}
      }else settling=other.finish("prior",readImage);
      h.authorize(false);
    }
    const method=phase==="staged"?"openSync":"renameSync",original=fs[method];
    const watch=t.mock.method(fs,method,(file,...args)=>{
      if(phase==="rename"&&!entered&&args[0]===h.report&&JSON.parse(fs.readFileSync(file)).roundIds?.[0]===row.id)
        compete();
      if(phase==="staged"&&!entered&&file===h.report+".lock"&&
        JSON.parse(fs.readFileSync(h.report)).pendingRounds?.[0]?.id===row.id)compete();
      return original(file,...args);
    });
    await reports.round(row,true);
    watch.mock.restore();
    await settling;
    assert.ok(entered);
    assert.deepEqual(h.posts,[]);
    if(mode==="switch"&&phase==="rename"){
      assert.equal(rejected,"EBUSY");
      other.setAutomatic(false);
    }else assert.equal(rejected,undefined);
    const saved=JSON.parse(fs.readFileSync(h.report));
    if(mode==="switch"){
      assert.equal(saved.auto,false);
      assert.equal(new Map(saved.roundResults).get(row.id),"未自动推送");
    }else{
      assert.equal(saved.last.status,readImage);
      assert.deepEqual(saved.roundResults,[["prior",readImage]]);
      await h.open().resume();
      assert.equal(JSON.parse(fs.readFileSync(h.report)).last.status,readImage);
    }
    assert.deepEqual(fs.readdirSync(h.layout.data()).filter(f=>/^reports\.json\..*(lock|tmp)$/.test(f)),[]);
  });
}

for(const mode of ["held","denied","rename"]){
  test("战报写入互斥，异常清理只移除自己创建的文件 · "+mode,t=>{
    const h=setup(t),lock=h.report+".lock",other="another writer";
    write(h.report,{auto:true});
    const store=createReportStore(h.layout.data());
    if(mode==="held")write(lock,other);
    const method=mode==="denied"?"openSync":"renameSync",original=fs[method];
    const watch=t.mock.method(fs,method,(...args)=>{
      if(mode==="denied"&&args[0]===lock)throw Object.assign(Error("mock denied"),{code:"EACCES"});
      if(mode==="rename"&&args[1]===h.report)throw Object.assign(Error("mock rename"),{code:"EEXIST"});
      return original(...args);
    });
    assert.throws(()=>store.setAutomatic(false),{code:{held:"EBUSY",denied:"EACCES",rename:"EEXIST"}[mode]});
    watch.mock.restore();
    if(mode==="held"){
      assert.equal(fs.readFileSync(lock,"utf8"),other);
      fs.unlinkSync(lock);
    }
    assert.deepEqual(fs.readdirSync(h.layout.data()).filter(f=>f.startsWith("reports.json.")),[]);
    assert.equal(store.load().auto,true);
    store.setAutomatic(false);
    assert.equal(store.load().auto,false);
    assert.equal(fs.existsSync(lock),false);
  });
}

for(const mode of ["scan","no-scan","newer","bad-ledger","stopped","multiple"]){
  test("仓库核对时撤权仍保留每轮日志冲突 · "+mode,async t=>{
    const h=setup(t);
    olderDaily(h,mode==="multiple"?2:1);
    const rows=readState(h.history).history;
    write(h.report,{auto:true,pendingRounds:rows});
    let log=fs.readFileSync(h.daily,"utf8").replaceAll("队列已结束",mode==="stopped"?"未完成 · 已停止":"队列有报错");
    if(mode==="no-scan")log=log.replaceAll("仓库识别","普通任务");
    if(mode==="newer")write(h.depot,{[h.day]:{at:h.start+9000,data:{"30012":12}}});
    if(mode==="bad-ledger")write(h.depot,"{");
    write(h.daily,log);
    const read=fs.readFileSync,open=fs.openSync;
    let lost=false;
    const watch=t.mock.method(fs,"readFileSync",(file,...args)=>{
      if(file===h.history&&mode==="scan"){lost=true;h.authorize(false)}
      return read(file,...args);
    });
    const opened=t.mock.method(fs,"openSync",(file,...args)=>{
      if(file===h.daily&&mode!=="scan"){lost=true;h.authorize(false)}
      return open(file,...args);
    });
    await h.open().resume();
    watch.mock.restore();opened.mock.restore();
    const saved=JSON.parse(fs.readFileSync(h.report));
    assert.ok(lost);
    fs.renameSync(h.daily,h.daily+".old");
    h.authorize(true);
    await h.open().resume();await h.open().resume();
    assert.deepEqual(h.posts,[]);
    assert.deepEqual(saved.pendingRounds.filter(r=>r.requireVerifiedRun).map(r=>r.id),rows.map(r=>r.id));
    assert.deepEqual(JSON.parse(fs.readFileSync(h.report)).pendingRounds,saved.pendingRounds);
    if(mode==="bad-ledger")assert.equal(fs.readFileSync(h.depot,"utf8"),"{");
  });
}

test("仓库核对时队列损坏，已核实的独立日常仍可入库",async t=>{
  const h=setup(t);
  olderDaily(h,2,true);
  write(h.history,"{");
  write(h.report,{auto:false});
  await h.open({key:undefined}).resume();
  assert.equal(fs.readFileSync(h.history,"utf8"),"{");
  assert.equal(JSON.parse(fs.readFileSync(h.depot))[h.day].data["30012"],8);
  assert.deepEqual(h.posts,[]);
});

for(const legacy of [true,false]){
  test("准备阶段读到冲突日志时满 24 小时，立即取消 · "+(legacy?"独立日常":"队列"),async t=>{
    const h=setup(t),row=olderDaily(h,1,legacy);
    write(h.daily,fs.readFileSync(h.daily,"utf8").replace(legacy?" · 已完成":"队列已结束",legacy?" · 有报错":"队列有报错"));
    const open=fs.openSync;
    let reads=0;
    t.mock.method(fs,"openSync",(file,...args)=>{
      if(file===h.daily&&args[0]==="r"&&++reads===2)h.advance(row.ended+86400000-Date.now());
      return open(file,...args);
    });
    const reports=h.open();
    await reports.resume();
    assert.equal(reads,2);
    assert.deepEqual(h.posts,[]);
    assert.equal(reports.receipt(row.id),"未自动推送");
    const saved=JSON.parse(fs.readFileSync(h.report));
    assert.deepEqual(saved.pendingRounds,[]);
    assert.deepEqual(saved.roundIds,[row.id]);
    assert.deepEqual(saved.roundResults,[[row.id,"未自动推送"]]);
  });
}

for(const legacy of [true,false]){
  const changes=["append","end","step","expiry","withdrawal"];
  if(legacy)changes.push("missing","duplicate","state","busy","pid","closed");
  for(const change of changes){
    test("图片准备后仍须核对同一轮日常日志 · "+(legacy?"旧版":"队列")+change,async t=>{
      const h=setup(t),row=olderDaily(h,2,legacy);
      const original=fs.readFileSync(h.daily,"utf8");
      let prepared=false,rechecked=false,closed=0;
      const stat=fs.lstatSync;
      const lock=t.mock.method(fs,"lstatSync",(file,...args)=>{
        if(file===h.daily&&prepared&&!rechecked){
          rechecked=true;
          if(change==="busy")throw Object.assign(Error("private-fault"),{code:"EBUSY"});
          if(change==="expiry")h.advance(row.ended+86400000-Date.now());
          if(change==="withdrawal")h.authorize(false);
        }
        return stat(file,...args);
      });
      const reports=h.open({publish:async()=>{
        prepared=true;
        if(change==="missing")fs.unlinkSync(h.daily);
        if(change==="duplicate")write(h.daily,original+"\n"+original);
        if(change==="state")write(h.daily,original.replace(" · 已完成"," · 有报错"));
        if(change==="closed")write(h.daily,original.replace("模拟器已关闭","模拟器关闭失败"));
        if(change==="pid")write(h.daily,original.replace("PID 42","PID 43"));
        if(change==="end")write(h.daily,original.replace("12:00:05","12:00:04"));
        if(change==="step")write(h.daily,original.replaceAll("仓库识别","其他任务"));
        if(change==="append")fs.appendFileSync(h.daily,"\n"+h.day.slice(5)+" 12:50:00 已读取勾选 · 另一轮");
        return {url:"https://mock.invalid/test",close(){closed++}};
      }});
      t.after(()=>reports.revoke());
      await reports.resume();
      lock.mock.restore();
      const ok=change==="append",expired=change==="expiry";
      const saved=JSON.parse(fs.readFileSync(h.report));
      assert.ok(prepared);
      if(["busy","expiry","withdrawal"].includes(change))assert.ok(rechecked);
      assert.equal(h.posts.length,Number(ok));
      assert.equal(closed,Number(!ok));
      assert.deepEqual(saved.pendingRounds.map(r=>r.id),ok||expired?[]:[row.id]);
      assert.deepEqual(saved.roundIds||[],ok||expired?[row.id]:[]);
      assert.doesNotMatch(JSON.stringify(saved),/private-fault/);
      if(expired)assert.equal(reports.receipt(row.id),"未自动推送");
      if(legacy&&!ok&&!expired&&change!=="withdrawal")assert.match(reports.receipt(row.id),/日常日志.*未发送/);
      h.authorize(true);
      write(h.daily,original);
      await h.open().resume();await h.open().resume();
      assert.deepEqual(h.posts,expired?[]:["https://mock.invalid/test"]);
      assert.deepEqual(JSON.parse(fs.readFileSync(h.report)).roundIds,[row.id]);
    });
  }
}

test("旧版日常读取受阻不影响下一条待发，重启后只补原图",async t=>{
  const h=setup(t),row=olderDaily(h,1,true);
  await h.open().round({id:"other",title:"模拟自选",source:"电脑",status:"成功",
    started:h.start+8000,ended:h.start+10000},false);
  const open=fs.openSync,reports=h.open();
  let count=0;
  const busy=t.mock.method(fs,"openSync",(file,...args)=>{
    if(file===h.daily&&++count===2)throw Object.assign(Error("mock lock"),{code:"EBUSY"});
    return open(file,...args);
  });
  await reports.resume();busy.mock.restore();
  assert.match(reports.receipt(row.id),/日常日志.*未发送/);
  assert.deepEqual(h.posts,[undefined]);
  assert.deepEqual(JSON.parse(fs.readFileSync(h.report)).roundIds,["other"]);
  await h.open().resume();await h.open().resume();
  assert.deepEqual(h.posts,[undefined,"https://mock.invalid/test"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(h.report)).roundIds,[row.id,"other"]);
});

for(const [total,legacy,large] of [[30,false,false],[31,false,false],[31,true,false],[45,false,true]]){
  test("展示只保留 30 条，恢复按原轮查询 · "+[total,legacy,large].join("/"),async t=>{
    const h=setup(t),target=olderDaily(h,total,legacy,large?"模拟填充\n".repeat(110000):"");
    const service=h.open();
    assert.ok((await service.action({op:"summary"})).runs.length<=30);
    await service.resume();
    await h.open().resume();
    assert.equal(h.posts.length,1);
    assert.ok(h.posts[0]);
    assert.deepEqual(h.renders,[h.day+"T12:00:00"]);
    assert.equal(JSON.parse(fs.readFileSync(h.depot))[h.day].data["30012"],8);
    const state=JSON.parse(fs.readFileSync(h.report));
    assert.equal(state.pendingRounds.length,0);
    assert.deepEqual(state.roundIds,[target.id]);
  });
}
test("恢复窗口跨过展示边界仍拒绝两份相同日志，不拿邻轮补仓库或图片",async t=>{
  const h=setup(t);olderDaily(h,30);
  const old=fs.readFileSync(h.daily,"utf8");
  write(h.daily,old.split("\n").slice(0,6).join("\n")+"\n"+old);
  await h.open().resume();
  assert.equal(fs.existsSync(h.depot),false);
  assert.equal(h.renders.length,0);
  assert.deepEqual(h.posts,[undefined]);
});

for(const mode of ["name","icon","remove"]){
  test("同一轮物品资源变化重新绘制，重复预览不投递 · "+mode,async t=>{
    const h=setup(t);
    h.lines.push("队列已结束");h.save();h.advance(10000);
    const app=path.join(h.layout.plugins,"maa/app"),index=path.join(app,"resource/item_index.json");
    const icon=path.join(app,"resource/template/items/30012.png");
    const item=name=>({"30012":{name,icon:"30012.png",description:null,usage:"演示",classifyType:"MATERIAL",sortId:1}});
    write(index,item("原名"));
    const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
    fs.mkdirSync(path.dirname(icon),{recursive:true});
    fs.writeFileSync(icon,png);
    const session={stage:"1-7",times:1,sanity:6,rounds:1,medicinesUsed:0,expiringMedicinesUsed:0,
      stonesUsed:0,drops:{"30012":2},startTime:new Date(h.start+1000).toISOString(),endTime:new Date(h.start+3000).toISOString()};
    write(path.join(app,"data/DailyReport",h.day+".json"),{version:1,sessions:[session]});
    const serviceForPreview=service(h.layout,null,{render:async r=>{
      const {name,icon}=r.loot.items[0];
      h.renders.push(name);
      return Buffer.from(JSON.stringify({name,icon}));
    },post:async()=>h.posts.push("unexpected")});
    const summary=()=>serviceForPreview.action({op:"summary"});
    const first=await summary(),id=first.runs[0].id;
    const preview=async()=>JSON.parse(Buffer.from((await serviceForPreview.action({op:"preview",id})).split(",")[1],"base64"));
    const original=await preview();
    assert.equal(original.name,"原名");
    assert.equal(original.icon,png.toString("base64"));
    if(mode==="name"){
      const stamp=fs.statSync(index).mtime;
      write(index+".new",item("新版"));fs.utimesSync(index+".new",stamp,stamp);fs.renameSync(index+".new",index);
    }else if(mode==="remove")fs.unlinkSync(icon);
    else{
      // Insert a valid metadata chunk into the fixture at the same path.
      const chunk=Buffer.from("00000001735247420000000000","hex");
      chunk.writeUInt32BE(require("node:zlib").crc32(chunk.subarray(4,9)),9);
      const updated=Buffer.concat([png.subarray(0,33),chunk,png.subarray(33)]);
      require("../src/main/maa/maa-png.cjs").validateFrame(updated);
      fs.writeFileSync(icon,updated);
    }
    const second=await summary();
    const actual=await preview();
    if(mode==="name")assert.equal(actual.name,"新版");
    else if(mode==="icon")assert.ok(actual.icon&&actual.icon!==original.icon);
    else assert.equal(actual.icon,undefined);
    assert.notEqual(first.loot[h.day].previewRevision,second.loot[h.day].previewRevision);
    assert.deepEqual(await preview(),actual);
    assert.equal(h.renders.length,2);
    assert.equal(h.posts.length,0);
  });
}

test("相同时间戳和字节数的索引或图标替换后仍刷新预览",async t=>{
  const h=setup(t);
  h.lines.push("队列已结束");h.save();h.advance(10000);
  const app=path.join(h.layout.plugins,"maa/app"),index=path.join(app,"resource/item_index.json");
  const icon=path.join(app,"resource/template/items/30012.png");
  const item=name=>({"30012":{name,icon:"30012.png"}});
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
  function art(intent){
    const block=Buffer.from("00000001735247420000000000","hex");
    block[8]=intent;
    block.writeUInt32BE(require("node:zlib").crc32(block.subarray(4,9)),9);
    const image=Buffer.concat([png.subarray(0,33),block,png.subarray(33)]);
    require("../src/main/maa/maa-png.cjs").validateFrame(image);
    return image;
  }
  write(index,item("旧名"));
  fs.mkdirSync(path.dirname(icon),{recursive:true});
  fs.writeFileSync(icon,art(0));
  write(path.join(app,"data/DailyReport",h.day+".json"),{version:1,sessions:[{
    stage:"1-7",times:1,sanity:6,drops:{"30012":2},startTime:new Date(h.start+1000).toISOString(),
    endTime:new Date(h.start+3000).toISOString()
  }]});
  const before=new Map([index,icon].map(f=>[f,fs.lstatSync(f,{bigint:true})]));
  const real=fs.lstatSync;
  t.mock.method(fs,"lstatSync",(file,opt)=>opt?.bigint&&before.has(file)?before.get(file):real(file,opt));
  const r=service(h.layout,null,{render:async record=>Buffer.from(JSON.stringify(record.loot.items[0]))});
  const view=async()=>JSON.parse(Buffer.from((await r.action({op:"preview",id:h.day+"T12:00:00"})).split(",")[1],"base64"));
  const old=await view();
  write(index,item("新名"));fs.writeFileSync(icon,art(1));
  const fresh=await view();
  assert.equal(old.name,"旧名");
  assert.equal(fresh.name,"新名");
  assert.notEqual(old.icon,fresh.icon);
  assert.equal(fresh.icon,art(1).toString("base64"));
});

// Windows can give two equal-length writes the same file metadata.
function sameLogStamp(t,file){
  const stat=fs.lstatSync(file,{bigint:true});
  for(const method of ["lstatSync","fstatSync"]){
    const original=fs[method];
    t.mock.method(fs,method,(...args)=>{
      const current=original(...args);
      return current?.ino===stat.ino&&current.dev===stat.dev&&current.size===stat.size?stat:current;
    });
  }
}
for(const change of ["intact","missing","duplicate","different","same-change","same-restore"]){
  test("旧版日常准备期间恢复授权，只按原编号重建唯一图片 · "+change,{timeout:5000},async t=>{
    const h=setup(t),row=olderDaily(h,31,true);
    const before=fs.readFileSync(h.daily,"utf8");
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    const closed=[];
    let links=0,allowed=true;
    const reports=service(h.layout,null,{
      authorized:()=>allowed,key:async()=>"mock",network:async()=>({}),
      render:async rec=>{h.renders.push(rec.id);return Buffer.from("mock")},
      publish:async()=>{
        const i=++links;
        if(i===1){entered.resolve();await release.promise}
        return {url:"https://mock.invalid/"+i,close(){closed.push(i)}};
      },
      post:async msg=>h.posts.push(msg.image)
    });
    t.after(()=>reports.revoke());
    const first=reports.resume();
    await entered.promise;
    allowed=false;reports.revoke();
    if(change==="missing")fs.renameSync(h.daily,h.daily+".old");
    if(change==="duplicate")write(h.daily,before+"\n"+before);
    if(change==="same-change")sameLogStamp(t,h.daily);
    if(["different","same-change","same-restore"].includes(change)){
      const changed=before.replace(" · 已完成"," · 有报错");
      assert.notEqual(changed,before);
      assert.equal(Buffer.byteLength(before),Buffer.byteLength(changed));
      write(h.daily,changed);
    }
    allowed=true;
    const recovered=reports.resume();
    release.resolve();await Promise.all([first,recovered]);
    const state=JSON.parse(fs.readFileSync(h.report));
    assert.deepEqual(closed,[1]);
    if(change!=="intact"){
      assert.deepEqual(h.posts,[]);
      assert.deepEqual(state.pendingRounds.map(entry=>entry.id),[row.id]);
      assert.ok(!state.roundIds?.includes(row.id));
      if(change==="same-restore")sameLogStamp(t,h.daily);
      write(h.daily,before);
      await reports.resume();
    }
    assert.deepEqual(h.posts,["https://mock.invalid/2"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(h.report)).roundIds,[row.id]);
    await h.open().resume();
    assert.equal(h.posts.length,1);
  });
}

test("历史日志跨块等长替换后重查原轮，读取中断不沿用缓存",t=>{
  const h=setup(t),row=olderDaily(h,31,true,"多块填充\n".repeat(110000));
  const original=fs.readFileSync(h.daily,"utf8");
  const changed=original.replace(" · 已完成"," · 有报错");
  assert.ok(Buffer.byteLength(original)>1024*1024);
  assert.equal(Buffer.byteLength(original),Buffer.byteLength(changed));
  const read=()=>require("../src/main/maa/maa-records.cjs").legacyRun(h.layout,row.id);
  sameLogStamp(t,h.daily);
  assert.equal(read().state,"已完成");
  write(h.daily,changed);
  assert.equal(read().state,"有报错");
  const readSync=fs.readSync;
  const short=t.mock.method(fs,"readSync",(fd,buf,off,len,pos)=>pos>0?0:readSync(fd,buf,off,len,pos));
  assert.throws(read,/读取中断/);
  short.mock.restore();
  write(h.daily,original);
  assert.equal(read().state,"已完成");
});

test("日志在内容核对和重新解析之间变化，不缓存冲突结果",t=>{
  const h=setup(t),row=olderDaily(h,1,true);
  const original=fs.readFileSync(h.daily,"utf8");
  const changed=original.replace(" · 已完成"," · 有报错");
  const read=()=>require("../src/main/maa/maa-records.cjs").legacyRun(h.layout,row.id);
  sameLogStamp(t,h.daily);
  assert.equal(read().state,"已完成");
  write(h.daily,changed);
  const readSync=fs.readSync;
  let reads=0;
  const switching=t.mock.method(fs,"readSync",(fd,buf,off,len,pos)=>{
    if(pos===0&&++reads===2)write(h.daily,original);
    return readSync(fd,buf,off,len,pos);
  });
  assert.throws(read,/日志已变化/);
  switching.mock.restore();
  assert.equal(reads,2);
  assert.equal(read().state,"已完成");
});
