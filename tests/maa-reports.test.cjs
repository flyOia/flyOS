"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const {setImmediate:flush} = require("node:timers/promises");
const {createQueue} = require("../src/main/maa/queue.cjs");
const {service} = require("../src/main/maa/maa-bark.cjs");
const {waitingImage,readImage,closedImage,expiredImage,unknown} = require("../src/main/maa/maa-report-store.cjs");

function setup(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-report-flow-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const layout={data:()=>home,plugins:home,logs:home};
  const file=path.join(home,"reports.json"),queueFile=path.join(home,"maa-queue.json");
  const read=()=>JSON.parse(fs.readFileSync(file));
  const history=()=>JSON.parse(fs.readFileSync(queueFile)).history;
  fs.writeFileSync(file,JSON.stringify({auto:true,roundIds:["prior"]}));
  const sent=[],runs=[];
  let granted=true;
  const allowed=()=>granted;
  const deps={authorized:allowed,key:async()=>"mock",network:async()=>null,
    post:async message=>sent.push(message.body.split(" · ")[0])};
  const queue=reports=>createQueue({layout,remote:{},reports,allowed,runner:{
    async run(round){runs.push(round.title);granted=false;return {state:"success"}}
  }});
  return {file,layout,queueFile,read,history,queue,sent,runs,deps,grant(value){granted=value},
    service:()=>service(layout,null,deps)};
}
const lock=code=>Object.assign(Error("simulated lock"),{code});

function imageFlow(t){
  const h=setup(t),reads=[],date=new Date();
  date.setDate(date.getDate()-1);
  let now=date.setHours(12,0,0,0);
  t.mock.method(Date,"now",()=>now);
  const day=[date.getFullYear(),date.getMonth()+1,date.getDate()].map(n=>String(n).padStart(2,"0")).join("-");
  fs.mkdirSync(path.join(h.layout.logs,"maa"));
  fs.writeFileSync(path.join(h.layout.logs,"maa","daily.log"),
    ["已读取勾选 · 模拟任务","已收到 MAA 远程回执","队列已结束"]
      .map((msg,i)=>day.slice(5)+" 12:00:0"+i+" "+msg).join("\n"));
  Object.assign(h.deps,{
    network:async()=>({}),render:async()=>Buffer.from("preview"),
    async publish(_net,_buf,_ttl,read){
      reads.push(read);
      return {url:"https://mock.invalid/"+reads.length,close(){}};
    },
    post:async msg=>h.sent.push(msg.image),
    receiptChanged:()=>queue.syncReports()
  });
  const reports=service(h.layout,{snapshot:()=>Buffer.from("screen")},h.deps);
  const queue=createQueue({layout:h.layout,remote:{},reports,allowed:h.deps.authorized,
    runner:{async run(){now+=5000;return {state:"success"}}}});
  t.after(()=>reports.revoke());
  return {...h,reports,queue,reads,expire(){now+=13*3600000},
    send:op=>reports.action({op,id:op==="screen"?"mock":day+"T12:00:00"}),
    async idle(){while(reports.isBusy())await new Promise(resolve=>setTimeout(resolve,5))}};
}

function blockOnce(t,h,match,after){
  const rename=fs.renameSync;
  let blocked=false;
  t.mock.method(fs,"renameSync",(from,to)=>{
    if(!blocked&&to===h.file&&match(JSON.parse(fs.readFileSync(from)))){
      blocked=true;
      if(after)queueMicrotask(after);
      throw lock("EBUSY");
    }
    return rename(from,to);
  });
  return ()=>assert.ok(blocked);
}

for(const mode of ["read","handoff","revoke","expired","early-expiry","timeout","last-busy","finish-busy","late"]){
  test("图片回执跨过 POST 确认与按轮保存时仍以终态为准 · "+mode,{timeout:5000},async t=>{
    const h=imageFlow(t),{reports,queue}=h;
    const settle=()=>{
      if(mode==="revoke"||mode==="finish-busy")return reports.revoke();
      if(mode==="expired"||mode==="early-expiry")h.expire();
      h.reads[0]();
    };
    let checkFault;
    if(mode.endsWith("-busy"))checkFault=blockOnce(t,h,s=>mode==="last-busy"?
      s.last?.status===waitingImage:s.roundResults?.[0][1]===waitingImage,settle);
    if(mode==="handoff"){
      // Schedule at the last synchronous step of send(), even if saving
      // "last" itself adds more awaits between the POST and the return.
      const append=fs.appendFileSync;
      t.mock.method(fs,"appendFileSync",(file,line,...args)=>{
        if(path.basename(file)==="bark.log"&&line.includes(waitingImage))queueMicrotask(settle);
        return append(file,line,...args);
      });
    }
    h.deps.post=msg=>{
      h.sent.push(msg.image);
      if(mode==="timeout"||mode==="early-expiry")settle();
      if(mode==="timeout")return Promise.reject(Error("mock timeout"));
      const post=Promise.withResolvers();
      queueMicrotask(()=>{
        post.resolve();
        // Resume send() first, then settle the link before deliver() unwinds.
        if(["read","revoke","expired"].includes(mode))queueMicrotask(settle);
      });
      return post.promise;
    };
    const {id}=await queue.submit({daily:true});
    await queue.stop("drain");queue.resume();
    checkFault?.();
    if(mode==="late"){
      assert.equal(h.history()[0].report,waitingImage);
      settle();
    }
    assert.equal(h.reads.length,1);
    await h.idle();
    const expected=({revoke:closedImage,expired:expiredImage,"early-expiry":expiredImage,
      timeout:unknown,"finish-busy":closedImage})[mode]||readImage;
    assert.equal(reports.receipt(id),expected);
    assert.equal(h.read().last.roundId,id);
    assert.equal(h.read().last.status,expected);
    assert.equal(h.read().last.accepted===true,mode!=="timeout");
    assert.deepEqual(h.read().roundResults,[[id,expected]]);
    assert.equal(queue.snapshot().history[0].report,expected);
    assert.equal(h.history()[0].report,expected);
    h.reads[0]();
    reports.revoke();
    const restart=h.service();
    await restart.resume();
    assert.equal(restart.receipt(id),expected);
    assert.equal((await restart.action({op:"summary"})).bark.last.status,expected);
    assert.deepEqual(h.sent,["https://mock.invalid/1"]);
  });
}

for(const op of ["screen","report"])for(const mode of ["initial","during","read","revoke","newer","external","replaced"]){
  test("手动图片推送只重试对应的最近回执 · "+op+" "+mode,{timeout:5000},async t=>{
    const h=imageFlow(t),initial=["initial","during","replaced"].includes(mode);
    let external;
    const replace=()=>{
      const last={...h.read().last,kind:"external"};
      external=JSON.stringify({auto:false,roundIds:["external","prior"],last});
      fs.writeFileSync(h.file,external);
    };
    const checkFault=blockOnce(t,h,s=>s.last?.status===(initial?waitingImage:mode==="revoke"?closedImage:readImage),
      mode==="during"?()=>h.reads[0]():mode==="replaced"?replace:undefined);
    await h.send(op);
    if(mode==="initial")assert.equal(h.read().last?.status,waitingImage);
    if(mode==="revoke")h.reports.revoke();
    else h.reads[0]();
    checkFault();
    if(mode==="external")replace();
    if(mode==="newer")await h.send(op); // Same clock tick and same source ID.
    await h.idle();
    if(mode==="external"||mode==="replaced")assert.equal(fs.readFileSync(h.file,"utf8"),external);
    else{
      const status=mode==="newer"?waitingImage:mode==="revoke"?closedImage:readImage;
      assert.equal(h.read().last?.status,status);
      assert.equal((await h.reports.action({op:"summary"})).bark.last.status,status);
      assert.deepEqual(h.read().roundIds,["prior"]);
    }
    assert.equal(h.sent.length,mode==="newer"?2:1);
    h.reports.revoke();
    await h.idle();
  });
}

test("新截图回执写入重试时，旧轮取图只推进原轮记录",{timeout:5000},async t=>{
  const h=imageFlow(t),{queue}=h;
  const {id}=await queue.submit({daily:true});
  await queue.stop("drain");queue.resume();
  assert.equal(h.history()[0].report,waitingImage);
  const checkFault=blockOnce(t,h,s=>s.last?.kind==="模拟器截图",h.reads[0]);
  await h.send("screen");
  checkFault();
  await h.idle();
  assert.deepEqual(h.read().roundResults,[[id,readImage]]);
  assert.equal(h.history()[0].report,readImage);
  assert.equal(h.read().last.id,"mock");
  assert.equal(h.read().last.status,waitingImage);
  h.reads[1]();
  await h.idle();
  assert.equal(h.read().last.status,readImage);
  assert.equal(h.sent.length,2);
});

test("手动截图回执一直被占用，四次重试后停止且不重投",{timeout:8000},async t=>{
  const h=imageFlow(t),rename=fs.renameSync;
  let attempts=0;
  t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===h.file){attempts++;throw lock("EBUSY")}
    return rename(from,to);
  });
  assert.equal(await h.send("screen"),waitingImage);
  assert.equal(attempts,5);
  assert.equal(h.reports.isBusy(),false);
  assert.deepEqual(h.read(),{auto:true,roundIds:["prior"]});
  assert.equal(h.sent.length,1);
});

for(const mode of ["normal","read-once","read-twice","read-four","write","disk-full","off-on","expired"]){
  test("首次登记待发战报失败保留原编号，只恢复未投递轮次 · "+mode,{timeout:6000},async t=>{
    const h=setup(t),reports=h.service(),queue=h.queue(reports);
    const reads=({"read-once":1,"read-twice":2,"read-four":4})[mode]||0;
    const attempts=reads||Number(mode!=="normal");
    let hits=0;
    const method=reads?"readFileSync":"renameSync",original=fs[method];
    const injected=t.mock.method(fs,method,(...args)=>{
      if(args[reads?0:1]===h.file&&h.runs.length&&hits<attempts){
        hits++;
        throw lock(["disk-full","off-on","expired"].includes(mode)?"ENOSPC":"EBUSY");
      }
      return original(...args);
    });
    const {id}=await queue.submit({daily:true},{requestId:"original-1"});
    await queue.stop("drain");
    injected.mock.restore();
    assert.equal(hits,attempts);
    assert.equal(h.runs.length,1);
    assert.equal(h.sent.length,0);
    assert.deepEqual(h.read().roundIds,["prior"]);
    const pending=h.history()[0];
    if(["disk-full","off-on","expired"].includes(mode)){
      assert.match(pending.report,/登记失败/);
      assert.equal(pending.reportTicket.auto,true);
      if(mode==="off-on"){
        await reports.action({op:"auto",value:false});
        await reports.action({op:"auto",value:true});
      }
      if(mode==="expired"){
        const data=JSON.parse(fs.readFileSync(h.queueFile));
        data.history[0].ended=Date.now()-86400001;
        fs.writeFileSync(h.queueFile,JSON.stringify(data));
      }
    }else{
      assert.equal(pending.report,"等待授权后发送");
      assert.deepEqual(h.read().pendingRounds.map(r=>r.id),[id]);
    }
    const reboot=h.service(),q=h.queue(reboot);
    await reboot.resume();
    assert.equal(h.sent.length,0);
    h.grant(true);
    await Promise.all([reboot.resume(),reboot.resume()]);
    q.syncReports();
    const send=Number(!["off-on","expired"].includes(mode));
    assert.equal(h.sent.length,send);
    assert.deepEqual(h.read().roundIds,[id,"prior"]);
    assert.equal(h.history()[0].report,send?"Bark 已接收":"未自动推送");
    assert.equal(h.history()[0].reportTicket,undefined);
    const third=h.service();
    await third.resume();
    assert.equal(h.sent.length,send);
    assert.equal(h.runs.length,1);
  });
}

for(const at of ["shutdown","admission"]){
  for(const mode of ["normal","off","off-on","on-after-end"]){
    test("按轮次结束时的开关判断自动推送 · "+at+" "+mode,{timeout:6000},async t=>{
      const h=setup(t),reports=h.service();
      const toggle=value=>reports.action({op:"auto",value});
      if(mode==="on-after-end")await toggle(false);
      const running=Promise.withResolvers(),finish=Promise.withResolvers();
      const closing=Promise.withResolvers(),release=Promise.withResolvers();
      let runs=0,closes=0;
      const q=createQueue({layout:h.layout,remote:{},allowed:()=>true,reports,runner:{
        async run(_,ctx){ctx.claim();runs++;running.resolve();await finish.promise;return {state:"success"}},
        async shutdown(){closes++;closing.resolve();await release.promise;return true}
      }});
      await q.submit({daily:true});await running.promise;
      let timer;
      if(at==="admission"){
        const readFile=fs.readFileSync;
        let hits=0;
        const fail=t.mock.method(fs,"readFileSync",(f,...args)=>{
          if(f===h.queueFile&&!hits++){throw lock("EBUSY")}
          return readFile(f,...args);
        });
        timer=q.submit({daily:true},{source:"定时"});
        fail.mock.restore();
        assert.equal(hits,1);
      }
      finish.resolve();
      if(at==="shutdown")await closing.promise;
      else await flush();
      const row=q.snapshot().current;
      assert.ok(Number.isFinite(row.ended));
      assert.equal(row.status,"成功");
      assert.deepEqual(h.sent,[]);
      if(mode==="off"||mode==="off-on")await toggle(false);
      if(mode==="off-on"||mode==="on-after-end")await toggle(true);
      release.resolve();
      if(timer)await timer;
      await q.stop("drain");
      if(!timer){
        q.resume();
        await q.submit({daily:true},{source:"定时"});
        await q.stop("drain");
      }
      await h.service().resume();
      assert.deepEqual(h.sent,mode==="normal"?["电脑","定时"]:mode==="off"?[]:["定时"]);
      assert.equal(runs,2);assert.equal(closes,timer?1:2);
    });
  }
}

for(const mode of ["single","concurrent","off","timeout","late-write","prior-unknown"]){
  test("战报认领不是最终结果，队列内存、磁盘、重启使用同轮回执 · "+mode,{timeout:6000},async t=>{
    const h=setup(t),entered=Promise.withResolvers(),release=Promise.withResolvers();
    let submissions=0,writeFaults=0;
    h.deps.post=async()=>{
      submissions++;entered.resolve();await release.promise;
      if(mode==="timeout")throw Error("simulated timeout");
    };
    const svc=h.service();
    const row={id:"round-1",title:"完整日常",source:"电脑",started:Date.now()-5000,ended:Date.now(),status:"成功"};
    row.report=await svc.round(row,false);
    if(mode==="prior-unknown")row.report="战报未确认送达";
    fs.writeFileSync(h.queueFile,JSON.stringify({history:[row],pending:[],requests:[]}));
    const q=h.queue(svc);
    const first=svc.resume();await entered.promise;
    const another=mode==="concurrent"||mode==="timeout"?svc.resume():null;
    if(mode==="off")await svc.action({op:"auto",value:false});
    assert.equal(h.read().roundIds[0],row.id);
    assert.equal(h.read().pendingRounds.length,0);
    q.syncReports();
    assert.equal(h.history()[0].report,row.report);
    if(mode==="late-write"){
      const rename=fs.renameSync;
      t.mock.method(fs,"renameSync",(src,dest)=>{
        if(dest===h.file&&JSON.parse(fs.readFileSync(src)).roundResults?.[0]?.[1]==="Bark 已接收"&&!writeFaults++){
          throw lock("EBUSY");
        }
        return rename(src,dest);
      });
    }
    release.resolve();await Promise.all([first,another]);
    q.syncReports();
    if(mode==="late-write")assert.ok(writeFaults>=2);
    const final=mode==="timeout"?"战报未确认送达":"Bark 已接收";
    assert.equal(svc.receipt(row.id),final);
    assert.equal(q.snapshot().history[0].report,final);
    assert.equal(h.history()[0].report,final);
    const reboot=h.service(),again=h.queue(reboot);
    await reboot.resume();again.syncReports();
    assert.equal(again.snapshot().history[0].report,final);
    assert.equal(submissions,1);
  });
}

for(const legacy of [false,true]){
  for(const blocked of [false,true]){
    test("推送从关闭转为开启，旧轮不继承新周期 · legacy="+legacy+" blocked="+blocked,async t=>{
      const h=setup(t);
      const original=legacy?{auto:false}:{auto:false,autoCycle:"old-cycle"};
      fs.writeFileSync(h.file,JSON.stringify(original));
      const read=fs.readFileSync,entered=Promise.withResolvers(),release=Promise.withResolvers();
      let runs=0,hits=0;
      const mock=t.mock.method(fs,"readFileSync",(file,...args)=>{
        if(blocked&&file===h.file){hits++;throw lock("EBUSY")}
        return read(file,...args);
      });
      const reports=h.service();
      const q=createQueue({layout:h.layout,remote:{},reports,allowed:()=>true,runner:{
        async run(plan,{claim}){claim();runs++;return {state:"success"}},
        async shutdown(){entered.resolve();await release.promise;return true}
      }});
      await q.submit({daily:true});await entered.promise;
      mock.mock.restore();
      assert.equal(hits>0,blocked);
      assert.ok(q.snapshot().current.ended);
      await reports.action({op:"auto",value:true});
      const next=h.read().autoCycle;
      assert.ok(next&&next!==original.autoCycle);
      await reports.action({op:"auto",value:true});
      assert.equal(h.read().autoCycle,next);
      release.resolve();await q.stop("drain");q.resume();
      await h.service().resume();
      assert.deepEqual(h.sent,[]);
      await q.submit({daily:true},{source:"定时"});await q.stop("drain");
      assert.equal(runs,2);
      assert.deepEqual(h.sent,["定时"]);
    });
  }
}
test("旧版开启配置与未核实的周期都缺少编号时不自动认定为同一授权",async t=>{
  const h=setup(t),reports=h.service();
  const row={id:"unverified-cycle",title:"模拟",source:"电脑",status:"成功",started:Date.now()-100,ended:Date.now()};
  assert.equal(await reports.round(row,true,{unverified:true}),"未自动推送");
  await reports.resume();
  assert.deepEqual(h.sent,[]);
  await reports.round({...row,id:"verified"},true);
  assert.deepEqual(h.sent,["电脑"]);
});

test("待发记录的结束时间在未来，不自动投递也不影响当前轮",async t=>{
  const h=setup(t);
  const svc=h.service();
  const now=Date.now();
  const row={id:"future",source:"电脑",title:"未来记录",started:now+1000,ended:now+2000,status:"成功"};
  await svc.round(row,true);
  await svc.resume();
  assert.equal(h.sent.length,0);
  assert.equal(svc.receipt(row.id),"未自动推送");
  await svc.round({...row,id:"normal",started:now-1000,ended:now},true);
  assert.equal(h.sent.length,1);
});

for(const mode of ["shutdown","registration","handoff","concurrent","revoked","retired","check-failed","off-on","expired","unknown"]){
  test("授权先于战报交接恢复，保存后只核对原轮 · "+mode,{timeout:8000},async t=>{
    const h=setup(t),blocked=Promise.withResolvers(),finishClose=Promise.withResolvers();
    const rename=fs.renameSync;
    let runs=0,closes=0,hits=0,posts=0,current=true,blockedCheck=false,approved="original";
    let savedBeforePost=false;
    h.deps.post=async()=>{
      posts++;
      const [row]=h.history();
      savedBeforePost=row.report==="等待授权后发送"&&!row.reportTicket&&h.read().roundIds.includes(row.id);
      if(mode==="unknown")throw Error("mock receipt lost");
    };
    const reports=h.service();
    const options={layout:h.layout,remote:{},reports,allowed:h.deps.authorized,
      isCurrent:()=>current,digest:()=>approved,
      recheck(){
        if(blockedCheck)throw Error("private-approval-error");
        return h.deps.authorized();
      },
      runner:{
        async run(_,ctx){runs++;ctx.claim();h.grant(false);return {state:"success"}},
        async shutdown(){
          closes++;
          if(mode==="shutdown"){blocked.resolve();await finishClose.promise}
          return true;
        }
      }};
    const q=createQueue(options);
    t.mock.method(fs,"renameSync",(src,dest)=>{
      if(mode!=="shutdown"&&!hits&&(mode==="registration"?dest===h.file:
          dest===h.queueFile&&JSON.parse(fs.readFileSync(src)).history[0]?.report==="等待授权后发送")){
        hits++;blocked.resolve();throw lock("EBUSY");
      }
      return rename(src,dest);
    });
    const {id}=await q.submit({daily:true},{requestId:"recover-once"});
    await blocked.promise;
    assert.equal(posts,0);
    if(mode==="shutdown")approved="reapproved";
    h.grant(true);
    const resume=reports.resume();
    if(mode==="concurrent")await Promise.all([resume,reports.resume(),reports.resume()]);
    if(mode==="revoked")h.grant(false);
    if(mode==="retired")current=false;
    if(mode==="check-failed")blockedCheck=true;
    if(mode==="off-on")for(const value of [false,true])await reports.action({op:"auto",value});
    if(mode==="expired"){
      const late=Date.now()+25*3600000;
      t.mock.method(Date,"now",()=>late);
    }
    finishClose.resolve();
    await Promise.all([q.stop("drain"),resume]);
    const cancel=["off-on","expired"].includes(mode);
    const defer=["revoked","retired","check-failed"].includes(mode);
    const expected=defer?"等待授权后发送":cancel?"未自动推送":mode==="unknown"?"战报未确认送达":"Bark 已接收";
    assert.equal(hits,Number(mode!=="shutdown"));
    assert.equal(posts,Number(!cancel&&!defer));
    if(posts)assert.ok(savedBeforePost);
    assert.equal(q.snapshot().history[0].report,expected);
    assert.equal(h.history()[0].report,expected);
    assert.equal(h.read().pendingRounds?.length||0,Number(defer));
    // Only a later, valid recovery may release a deferred report. A lost
    // reply or an earlier notification preference is never a new delivery.
    h.grant(true);blockedCheck=false;
    const fresh=h.service(),reboot=createQueue({...options,reports:fresh,isCurrent:()=>true});
    await fresh.resume();await fresh.resume();reboot.syncReports();
    assert.deepEqual([runs,closes,posts],[1,1,Number(!cancel)]);
    assert.equal(reboot.snapshot().history[0].id,id);
    assert.equal(reboot.snapshot().history[0].report,defer?"Bark 已接收":expected);
    await assert.rejects(reboot.submit({daily:true},{requestId:"recover-once"}),/重复/);
  });
}
