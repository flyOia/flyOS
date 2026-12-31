"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {randomUUID}=require("node:crypto");
const plugins=require("../src/main/plugins.cjs");
const {checkRelease,runtimeSeal,checkRuntime,fileSeal}=require("../src/main/plugin-update.cjs");

function write(file,value){
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,typeof value==="string"?value:JSON.stringify(value));
}
function setup(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-update-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const root=path.join(home,"plugins"),live=path.join(root,"maa"),src=path.join(home,"source");
  for(const dir of [live,src]){
    for(const file of ["manifest.json","worker.py","daily.py","open.py"])
      write(path.join(dir,file),fs.readFileSync(path.resolve(__dirname,"../packages/maa",file),"utf8"));
  }
  return {home,root,live,src};
}

const externalWrites=["accepted","timeout","switch","external-marker"];
for(const interrupted of [false,true])for(const mode of ["marker","lock","active-lock",...externalWrites]){
  const external=externalWrites.includes(mode);
  test((external?"B4 托管 MAA 回滚保留外部进程的战报决定":"R7 托管 MAA 回滚合并防重标记且不恢复旧锁")+" · "+mode+(interrupted?" 重启":" 即时"),async t=>{
    const {initialize,paths}=require("../src/main/profile.cjs");
    const {createVersions}=require("../src/main/devkit/versions.cjs");
    const {reportFile}=require("../src/main/maa/maa-report-file.cjs");
    const {service}=require("../src/main/maa/maa-bark.cjs");
    const {home,live,src}=setup(t);
    const settings={bin:home,profile:home,appData:home,userData:path.join(home,"user")};
    const layout=initialize(paths(settings)),lab=initialize(paths({...settings,sandbox:true}));
    const dir=layout.data("maa"),report=path.join(dir,"reports.json"),lock=report+".lock";
    const row={id:"pending",source:"定时",title:"模拟",status:"成功",started:Date.now()-1000,ended:Date.now()};
    const original=JSON.stringify({auto:true,pendingRounds:[row]});
    write(report,original);
    const flags=reportFile(dir);
    flags.block("before");
    const previous=fs.readdirSync(dir).find(name=>name.endsWith(".unconfirmed"));
    if(mode==="lock")write(lock,"old");
    fs.appendFileSync(path.join(src,"worker.py"),"\n# candidate\n");
    const old=plugins.read(live).digest;
    const meta=createVersions({layout:lab,root:lab.plugins}).publish("maa",src,plugins.read(src).digest,[],"测试");
    let digest=old,changed=false,expected=original,posts=0;
    const hooks={layout,root:layout.plugins,busy:()=>false,enabled:a=>a.digest===digest,
      activate:(_,a)=>{digest=a.digest},resume:async()=>{},confirm:async()=>true,
      pause:async()=>{if(changed&&interrupted)throw Error("模拟中断")},
      verify:async(_,a)=>{
        if(a.digest===old)return {maa:{checked:[]}};
        changed=true;
        if(external){
          const script=`
            const [base,dir,mode]=process.argv.slice(1);
            const load=name=>require(require("node:path").join(base,name));
            let count=0;
            (async()=>{
              if(mode==="switch")load("maa-report-store.cjs").createReportStore(dir).setAutomatic(false);
              else if(mode==="external-marker")load("maa-report-file.cjs").reportFile(dir).block("pending");
              else await load("maa-bark.cjs").service({data:()=>dir,logs:dir,plugins:dir},null,{
                key:async()=>"mock",post:async()=>{count++;if(mode==="timeout")throw Error("mock timeout")}
              }).resume();
              process.stdout.write(String(count));
            })();
          `;
          posts=Number(require("node:child_process").execFileSync(process.execPath,["-e",script,
            path.dirname(require.resolve("../src/main/maa/maa-bark.cjs")),dir,mode],
            {encoding:"utf8",env:{PATH:process.env.PATH},timeout:5000,windowsHide:true}));
          expected=fs.readFileSync(report,"utf8");
          write(path.join(dir,"failed-migration.json"),{failed:true});
          throw Error("模拟验证失败");
        }
        if(mode==="lock")fs.unlinkSync(lock);
        if(mode==="active-lock"){
          fs.unlinkSync(path.join(dir,previous));
          write(lock,"active");
        }
        flags.block(row.id);
        write(report,{auto:false});
        throw Error("模拟验证失败");
      }};
    const versions=createVersions(hooks);
    await assert.rejects(versions.change(meta),interrupted?/保留备份/:/模拟验证失败/);
    if(interrupted)await createVersions({...hooks,pause:async()=>{}}).recover();
    assert.ok(changed);
    const restored=fs.readFileSync(report,"utf8");
    if(mode==="active-lock")assert.equal(fs.readFileSync(lock,"utf8"),"active");
    else assert.equal(fs.existsSync(lock),false);
    const reports=service(layout,null,{key:async()=>"mock",post:async()=>posts++});
    await reports.resume();
    if(external){
      assert.equal(posts,Number(mode==="accepted"||mode==="timeout"));
      assert.equal(restored,expected);
      assert.equal(fs.existsSync(path.join(dir,"failed-migration.json")),false);
      assert.ok(flags.blocked("before"));
      assert.equal(JSON.parse(restored).auto,mode!=="switch");
      assert.equal(reports.receipt(row.id),mode==="accepted"?"Bark 已接收":mode==="switch"?"未自动推送":"战报未确认送达");
      return;
    }
    assert.equal(restored,original);
    assert.equal(posts,0);
    assert.ok(flags.blocked(row.id)&&flags.blocked("before"));
    assert.equal(reports.receipt(row.id),"战报未确认送达");
  });
}

// A failed candidate may write valid JSON that is older than the backup.
// Exercise the actual journal and both recovery paths, not just a comparator.
async function rollbackReports(t,before,candidate,interrupted){
  const {initialize,paths}=require("../src/main/profile.cjs");
  const {createVersions}=require("../src/main/devkit/versions.cjs");
  const {home,live,src}=setup(t);
  const settings={bin:home,profile:home,appData:home,userData:path.join(home,"user")};
  const layout=initialize(paths(settings)),lab=initialize(paths({...settings,sandbox:true}));
  const file=path.join(layout.data("maa"),"reports.json");
  write(file,before);
  fs.appendFileSync(path.join(src,"worker.py"),"\n# candidate\n");
  const meta=createVersions({layout:lab,root:lab.plugins}).publish("maa",src,plugins.read(src).digest,[],"测试");
  const old=plugins.read(live).digest;
  let digest=old,changed=false;
  const hooks={layout,root:layout.plugins,busy:()=>false,enabled:a=>a.digest===digest,
    activate:(_,a)=>{digest=a.digest},resume:async()=>{},confirm:async()=>true,
    pause:async()=>{if(changed&&interrupted)throw Error("模拟中断")},
    verify:async(_,a)=>{
      if(a.digest===old)return {maa:{checked:[]}};
      changed=true;
      write(file,candidate);
      throw Error("模拟验证失败");
    }};
  await assert.rejects(createVersions(hooks).change(meta),interrupted?/保留备份/:/模拟验证失败/);
  if(interrupted)await createVersions({...hooks,pause:async()=>{}}).recover();
  assert.ok(changed);
  assert.equal(digest,old);
  return {layout,file};
}

for(const interrupted of [false,true])for(const mode of ["stale","requeue","reset","lost","cycle"]){
  test("签收 B4 托管回滚拒绝战报倒退 · "+mode+(interrupted?" 重启":" 即时"),async t=>{
    const row={id:"sent",source:"电脑",title:"模拟",status:"成功",started:Date.now()-1000,ended:Date.now()};
    const prior={auto:true,roundIds:[row.id],roundResults:[[row.id,"Bark 已接收"]]};
    const pending={auto:true,pendingRounds:[row]};
    const [before,candidate]={
      stale:[prior,pending],
      requeue:[prior,{...prior,roundIds:["new",row.id],pendingRounds:[row]}],
      reset:[{...prior,auto:false,autoCycle:"closed"},{...prior,autoCycle:"reset",roundIds:["new",row.id]}],
      lost:[{...pending,pendingRounds:[row,{...row,id:"lost"}]},{...prior,auto:false,autoCycle:"changed"}],
      cycle:[pending,{...pending,autoCycle:"reset"}]
    }[mode];
    const {layout,file}=await rollbackReports(t,before,candidate,interrupted);
    const restored=JSON.parse(fs.readFileSync(file));
    if(["stale","requeue","reset"].includes(mode)){
      let posts=0;
      const open=()=>require("../src/main/maa/maa-bark.cjs").service(layout,null,{key:async()=>"mock",post:async()=>posts++});
      await open().resume();await open().resume();
      assert.equal(posts,0);
    }
    assert.deepEqual(restored,before);
  });
}

for(const mode of ["tail","head","reordered","revived"]){
  test("签收 B4 三千条防重历史仅允许新编号挤出末尾 · "+mode,async t=>{
    const ids=Array.from({length:3000},(_,i)=>"old-"+i);
    const before={auto:true,roundIds:ids},candidate={auto:true,roundIds:["new",...ids.slice(0,-1)]};
    if(mode==="head")candidate.roundIds=["new",...ids.slice(1)];
    if(mode==="reordered")candidate.roundIds.splice(1,2,ids[1],ids[0]);
    if(mode==="revived")candidate.pendingRounds=[{id:ids.at(-1),ended:Date.now()}];
    const {file}=await rollbackReports(t,before,candidate,false);
    assert.ok(fs.readFileSync(file,"utf8")===JSON.stringify(mode==="tail"?candidate:before));
  });
}

for(const mode of ["result","last","read","regress","unchanged"]){
  test("签收 B4 只保留新增或推进的回执 · "+mode,async t=>{
    const last={id:"image",roundId:"a",at:1,status:"Bark 已接收 · 等待取图"};
    const before={auto:true,roundIds:["a"]};
    if(mode==="result")before.pendingRounds=[{id:"b",ended:Date.now()}];
    if(mode==="read"||mode==="regress")before.last={...last,status:mode==="read"?last.status:"图片已被读取"};
    const candidate={...before};
    if(mode==="result"){candidate.pendingRounds=[];candidate.roundResults=[["b","Bark 已接收"]]}
    else if(mode==="unchanged")candidate.recruitScan=true;
    else candidate.last={...last,status:mode==="read"?"图片已被读取":last.status};
    const {file}=await rollbackReports(t,before,candidate,false);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),["regress","unchanged"].includes(mode)?before:candidate);
  });
}

for(const interrupted of [false,true])for(const mode of ["pending-conflict","claim-conflict","result-downgrade","drop-claim-conflict"]){
  test("签收 B4 托管回滚保留新增冲突并拒绝旧回执倒退 · "+mode+(interrupted?" 重启":" 即时"),async t=>{
    const token="a".repeat(32);
    const row={id:"r1",source:"定时",title:"模拟",status:"成功",daily:true,started:Date.now()-1000,ended:Date.now()};
    const [before,candidate,keep]={
      "pending-conflict":[
        {auto:true,pendingRounds:[row]},
        {auto:true,pendingRounds:[{...row,requireVerifiedRun:true}]},
        true,
      ],
      "claim-conflict":[
        {auto:true,roundIds:["r1"],roundClaims:[["r1",token]],roundResults:[["r1","战报未确认送达"]]},
        {auto:true,roundIds:["r1"],roundClaims:[["r1",token]],roundConflicts:[["r1",token]],roundResults:[["r1","战报未确认送达"]]},
        true,
      ],
      "result-downgrade":[
        {auto:true,roundIds:["r1"],roundResults:[["r1","图片已被读取"]]},
        {auto:true,roundIds:["r2","r1"],roundResults:[["r2","Bark 已接收"],["r1","战报未确认送达"]]},
        false,
      ],
      "drop-claim-conflict":[
        {auto:true,roundIds:["r1"],roundClaims:[["r1",token]],roundConflicts:[["r1",token]],roundResults:[["r1","战报未确认送达"]]},
        {auto:true,roundIds:["r2","r1"],roundClaims:[["r1",token]],roundResults:[["r2","Bark 已接收"],["r1","战报未确认送达"]]},
        false,
      ],
    }[mode];
    const {layout,file}=await rollbackReports(t,before,candidate,interrupted);
    const actual=JSON.parse(fs.readFileSync(file));
    assert.deepEqual(actual,keep?candidate:before);
    if(mode==="pending-conflict"){
      let posts=0;
      const reports=require("../src/main/maa/maa-bark.cjs").service(layout,null,{key:async()=>"mock",post:async()=>posts++});
      await reports.resume();
      assert.equal(posts,0);
    }
  });
}

for(const interrupted of [false,true])for(const mode of ["switch","conflict"]){
  test("签收 B4 同一截图二次手动推送不误判为回执倒退 · "+mode+(interrupted?" 重启":" 即时"),async t=>{
    const row={id:"r1",source:"定时",title:"模拟",status:"成功",daily:true,started:Date.now()-1000,ended:Date.now()};
    const first={id:"shot-1",kind:"模拟器截图",at:1000,linkId:"1".repeat(32),status:"图片已被读取"};
    const resent={id:"shot-1",kind:"模拟器截图",at:2000,linkId:"2".repeat(32),status:"Bark 已接收 · 等待取图"};
    const before={auto:true,pendingRounds:[row],last:first};
    const candidate=mode==="switch"
      ? {auto:false,autoCycle:"closed",roundIds:[row.id],roundResults:[[row.id,"未自动推送"]],pendingRounds:[],last:resent}
      : {auto:true,pendingRounds:[{...row,requireVerifiedRun:true}],last:resent};
    const {layout,file}=await rollbackReports(t,before,candidate,interrupted);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),candidate);
    let posts=0;
    const reports=require("../src/main/maa/maa-bark.cjs").service(layout,null,{key:async()=>"mock",post:async()=>posts++});
    await reports.resume();
    assert.equal(posts,0);
  });
}

for(const damaged of [false,true]){
  test("R7 旧托管备份含锁时先核验原摘要，恢复只带回数据 · "+(damaged?"受损":"完整"),t=>{
    const {initialize,paths}=require("../src/main/profile.cjs");
    const {createVersions,validate}=require("../src/main/devkit/versions.cjs");
    const {home,live,root}=setup(t),id="maa",key=randomUUID();
    const layout=initialize(paths({bin:home,profile:home,appData:home,userData:path.join(home,"user")}));
    const dir=layout.data(id),backup=path.join(root,".versions",id,key),data=path.join(backup,"data");
    const {digest,version,dataVersion}=validate(live,id);
    write(path.join(data,"reports.json"),{auto:false});
    write(path.join(data,"reports.json.lock"),"old");
    const hash=require("node:crypto").createHash("sha256").update(JSON.stringify(["","dir"]));
    for(const name of fs.readdirSync(data).sort()){
      const bytes=fs.readFileSync(path.join(data,name));
      hash.update(JSON.stringify([name,bytes.length])).update(bytes);
    }
    fs.renameSync(live,path.join(backup,"code"));
    write(path.join(layout.system,"pending-plugin-update.json"),
      {id,key,old:{id,digest,version,dataVersion},active:false,hadData:true,dataSeal:hash.digest("hex")});
    if(damaged)write(path.join(data,"reports.json.lock"),"changed");
    const versions=createVersions({layout,root,activate(){}});
    if(damaged)assert.throws(()=>versions.recover(),/数据备份校验失败/);
    else versions.recover();
    assert.deepEqual(fs.readdirSync(dir),damaged?[]:["reports.json"]);
  });
}

for(const local of [false,true]){
  test("按发布文件识别重复版本，保留本机程序与整包授权 · "+local,async t=>{
    const {live,root,src}=setup(t);
    if(local){
      write(path.join(live,"app/MAA.exe"),"local executable");
      write(path.join(live,"MaaControl.exe"),"local bridge");
    }
    const installed=plugins.read(live),target=plugins.read(src);
    assert.equal(installed.digest!==target.digest,local);
    assert.throws(()=>checkRelease(installed,target),/已经是这一版本/);
    await assert.rejects(plugins.importDirectory(src,root),/已经是这一版本/);
    fs.appendFileSync(path.join(src,"worker.py"),"\n# changed\n");
    assert.equal(plugins.read(src).version,installed.version);
    assert.doesNotThrow(()=>checkRelease(installed,plugins.read(src)));
    await assert.rejects(plugins.importDirectory(src,root),/同名插件/);
    assert.equal(plugins.read(live).digest,installed.digest);
    assert.deepEqual(fs.readdirSync(root),["maa"]);
  });
}

for(const change of ["append","add","remove","config","protected"]){
  test("待切换副本不得覆盖复制期间的新数据 · "+change,t=>{
    const {home,live}=setup(t);
    const file=path.join(live,"app/data/DailyReport/2026-12-24.json");
    const config=path.join(live,"app/config/gui.new.json");
    const settings=left=>({Current:"Default",Configurations:{Default:{TaskQueue:[]}},Gui:{WindowPlacement:{NormalPosition:{Left:left}}}});
    write(config,settings(42));
    if(change!=="add")write(file,{version:1,sessions:[]});
    const staged=path.join(home,"next");
    fs.cpSync(live,staged,{recursive:true});
    const initial=plugins.read(staged),seal=runtimeSeal(initial);
    if(change==="remove")fs.unlinkSync(file);
    if(change==="protected")fs.appendFileSync(path.join(live,"worker.py"),"\n# changed");
    if(change==="config")write(config,settings(43));
    if(change==="append"||change==="add")write(file,{version:1,sessions:[{stage:"1-7",
      startTime:"2026-12-24T12:00:00Z",endTime:"2026-12-24T12:01:00Z",drops:{rock:1},
      times:1,rounds:1,sanity:6,medicinesUsed:0,expiringMedicinesUsed:0,stonesUsed:0}]});
    const current=plugins.read(live);
    assert.equal(initial.digest===current.digest,change!=="protected");
    if(change!=="protected")assert.throws(()=>checkRuntime(current,seal),/运行数据/);
    assert.doesNotThrow(()=>checkRuntime(plugins.read(staged),seal));
  });
}

test("插件导入时源日报变化，拒绝交接并移除临时副本",t=>{
  const {root,src}=setup(t);
  const vm=require("node:vm"),moduleFile=require.resolve("../src/main/plugins.cjs");
  const load=require("node:module").createRequire(moduleFile);
  const dest=path.join(root,"other");
  fs.mkdirSync(dest);
  const file=path.join(src,"app/data/DailyReport/2026-12-24.json");
  write(file,{version:1,sessions:[]});
  let changed=false;
  const io={...fs,copyFileSync(from,to,mode){
    fs.copyFileSync(from,to,mode);
    if(from===file){fs.appendFileSync(file,"\n");changed=true}
  }};
  const ctx=vm.createContext({module:{},__filename:moduleFile,Buffer,URL,require:key=>key==="fs"?io:load(key)});
  vm.runInContext(fs.readFileSync(moduleFile,"utf8"),ctx);
  assert.throws(()=>ctx.copyChecked(src,dest),/运行数据/);
  assert.equal(changed,true);
  assert.deepEqual(fs.readdirSync(dest),[]);
  assert.ok(fs.readFileSync(file,"utf8").endsWith("\n"));
});
