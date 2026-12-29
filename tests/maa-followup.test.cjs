"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {createQueue}=require("../src/main/maa/queue.cjs");
const {service}=require("../src/main/maa/maa-bark.cjs");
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
  const open=()=>service(layout,null,{authorized:allowed,key:async()=>"mock",network:async()=>({}),
    render:async r=>{renders.push(r.id);return Buffer.from("mock")},publish:async()=>({url:"https://mock.invalid/test",close(){}}),
    post:async message=>posts.push(message.image)});
  return {layout,start,day,lines,save,depot,scan,daily,history,report,posts,renders,allowed,open,
    authorize(value){authorized=value},advance(ms){now+=ms}};
}
for(const mode of ["normal","off","switched","expired","missing","different","busy"]){
  test("恢复独立核对仓库和投递，不重跑或关机 · "+mode,async t=>{
    const h=setup(t),reports=h.open();
    let executions=0,shutdowns=0;
    if(mode==="off")await reports.action({op:"auto",value:false});
    const queue=createQueue({layout:h.layout,remote:{},reports,allowed:h.allowed,runner:{
      async run(_,ctx){
        executions++;ctx.claim();
        h.lines.push("队列已结束");h.save();h.advance(6000);h.authorize(false);
        return {state:"success"};
      },async shutdown(){shutdowns++;return true}
    }});
    await queue.submit({daily:true},{requestId:"original-request"});
    await queue.stop("drain");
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
    assert.equal(h.posts.length,Number(!["off","switched","expired"].includes(mode)));
    if(h.posts.length&&mode!=="missing")assert.ok(h.posts[0]);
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
