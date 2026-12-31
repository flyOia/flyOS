"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {createRequire}=require("node:module"),vm=require("node:vm");
const {EventEmitter}=require("node:events");
const {setTimeout:delay}=require("node:timers/promises");
const {execFileSync}=require("node:child_process");
const {initialize,paths}=require("../src/main/profile.cjs");
const {createVersions}=require("../src/main/devkit/versions.cjs");
const {read}=require("../src/main/plugins.cjs");
const {sources,copyCode}=require("../src/main/devkit/fixtures.cjs");
const {createQueue}=require("../src/main/maa/queue.cjs");

function write(dir,file,value){
  const dest=path.join(dir,file);
  fs.mkdirSync(path.dirname(dest),{recursive:true});
  fs.writeFileSync(dest,Buffer.isBuffer(value)||typeof value==="string"?value:JSON.stringify(value));
  return dest;
}

// Real desktop IPC, registry, update manager, mobile catalog and scheduler.
// No Electron, real task executors, accounts, notification senders or sockets.
function host(t,{id="maa",pair=false,prepare=()=>{},balance,sample=async()=>({maa:{checked:["模拟"]}})}={}){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-lifecycle-"));
  const settings={bin:home,profile:path.join(home,"daily"),appData:home,userData:path.join(home,"user")};
  const layout=initialize(paths(settings)),lab=initialize(paths({...settings,sandbox:true}));
  const live=path.join(layout.plugins,id),src=path.join(lab.plugins,id);
  copyCode(read(sources(id)),live);
  copyCode(read(sources(id)),src);
  prepare({home,live,src,layout});
  const old=read(live),allowed={[id]:old.digest};
  if(balance){
    const dir=path.join(layout.plugins,"deepseek");
    copyCode(read(sources("deepseek")),dir);
    allowed.deepseek=read(dir).digest;
  }
  if(id==="maa")write(layout.system,"maa-authorized-files.json",{digest:old.digest,parts:old.parts});
  if(pair){
    const name="flyos-mobile",dir=path.join(layout.plugins,name);
    copyCode(read(sources(name)),dir);
    allowed[name]=read(dir).digest;
    t.mock.method(require("node:http"),"createServer",()=>Object.assign(new EventEmitter(),{
      listen(port,address,ready){this.listening=true;ready()},
      close(){this.listening=false},closeAllConnections(){}
    }));
  }
  write(layout.system,"enabled.json",allowed);
  const main=path.resolve(__dirname,"../src/main/main.cjs"),loader=createRequire(main);
  let prompts=0;
  const calls=[];
  const overrides={
    electron:{app:{getPath:()=>layout.system,setPath(){},commandLine:{appendSwitch(){}},requestSingleInstanceLock:()=>false,quit(){}},
      protocol:{registerSchemesAsPrivileged(){}},dialog:{showMessageBox:async()=>{prompts++;return {response:1}}}},
    "./layout.cjs":layout,
    "../../packages/ai-quota/services/hostbalance.cjs":balance,
    "./plugins.cjs":{...loader("./plugins.cjs"),sample:(a,signal)=>sample(a,old,layout,signal)},
    "./maa/queue.cjs":{createQueue:options=>createQueue({...options,remote:{},runner:{
      async run(round,{claim}){claim();calls.push({title:round.title,digest:options.digest()});return {state:"success"}},
      async shutdown(){return true}
    }})}
  };
  const ctx=vm.createContext({__dirname:path.dirname(main),process:{env:{},platform:balance?"win32":undefined},Date,clearTimeout,setTimeout,AbortController,Buffer,console,
    require:key=>overrides[key]??loader(key)});
  const run=code=>vm.runInContext(code,ctx,{filename:main});
  run(fs.readFileSync(main,"utf8"));
  run("developer=createDeveloper();scan()");
  if(id==="maa")run("maaQueue=createMaaQueue()");
  t.after(()=>{
    run("clearTimeout(maaTimer);mobile.close();developer.close()");
    fs.rmSync(home,{recursive:true,force:true});
  });
  const versions=createVersions({layout:lab,root:lab.plugins});
  const publish=()=>versions.publish(id,src,read(src).digest,[],"测试版本");
  const dev=data=>ctx.action("developer",{id,...data});
  const change=meta=>dev({op:"change",key:meta.key,digest:meta.digest,rollback:!!meta.rollback});
  function restart(){
    const fresh=vm.createContext({__dirname:path.dirname(main),process:{env:{}},Date,clearTimeout,setTimeout,
      AbortController,Buffer,console,require:key=>overrides[key]??loader(key)});
    const evaluate=code=>vm.runInContext(code,fresh,{filename:main});
    evaluate(fs.readFileSync(main,"utf8"));
    evaluate("developer=createDeveloper();setupPlugins();maaRuntimeReady=true;scan()");
    t.after(()=>evaluate("clearTimeout(maaTimer);mobile.close();developer.close()"));
    return {ctx:fresh,run:evaluate,recovery:evaluate("developer.recover()")};
  }
  return {layout,old,live,src,ctx,run,calls,publish,dev,change,restart,prompts:()=>prompts};
}

for(const rollback of [true,false]){
  test("MAA 验证期间隔离所有入口，定时轮交给唯一队列 · "+(rollback?"恢复旧版":"切换新版"),{timeout:6000},async t=>{
    const started=Promise.withResolvers(),probe=Promise.withResolvers();
    const h=host(t,{
      prepare:({src})=>fs.appendFileSync(path.join(src,"worker.py"),"\n# candidate\n"),
      sample(a,old){
        if(a.digest===old.digest)return {maa:{checked:["旧版"]}};
        started.resolve();
        return probe.promise;
      },
    });
    const before=h.run("maaQueue"),meta=h.publish();
    const update=h.change(meta);
    const completion=rollback?assert.rejects(update,/采样失败/):update;
    await started.promise;
    const command={op:"submit",payload:{daily:true},requestId:"review-race-0000"};
    await assert.rejects(h.ctx.action("maaQueue",command),/正在验证/);
    await assert.rejects(h.ctx.runMaa("电脑"),/正在验证/);
    const mobile=h.run('business.handlers.get("maa:setStage")');
    assert.equal(mobile.available(),false);
    assert.throws(()=>mobile({payload:{tasks:["Award"]},requestId:"phone-0000"}),/不可用/);
    const first=h.ctx.runMaa("定时"),second=h.ctx.runMaa("定时");
    assert.equal(h.run("maaQueue"),before);
    assert.equal(h.calls.length,0);
    const file=path.join(h.layout.data("maa"),"maa-queue.json");
    assert.equal(fs.existsSync(file),false);
    probe.resolve(rollback?{maa:{error:"候选采样出错"}}:{maa:{checked:["新版"]}});
    await completion;
    const q=h.run("maaQueue");
    assert.notEqual(q,before);
    assert.equal(before.busy(),false);
    await assert.rejects(before.submit({daily:true}),/授权无效/);
    const [a,b]=await Promise.all([first,second]);
    const c=await h.ctx.action("maaQueue",command);
    await assert.rejects(h.ctx.action("maaQueue",command),/重复请求/);
    await q.stop("drain");
    assert.deepEqual(q.snapshot().history.map(r=>r.id),[c.id,b.id,a.id]);
    assert.deepEqual(h.calls.map(c=>c.digest),Array(3).fill(rollback?h.old.digest:meta.digest));
    const disk=JSON.parse(fs.readFileSync(file));
    assert.deepEqual(disk.requests,[[command.requestId,c.id]]);
    assert.equal(disk.history.length,3);
    assert.equal((await h.dev({op:"versions"})).status.phase,rollback?"rolledBack":"success");
  });
}

test("MAA 采样进程返回 0 但业务配置读取失败时回滚，旧版本能重新读取",async t=>{
  let bad;
  const h=host(t,{
    prepare({live,src}){
      for(const name of ["MAA.exe","MaaCore.dll","resource/config.json"])write(live,"app/"+name,{});
      write(live,"app/config/gui.new.json",{Gui:{},Current:"Default",Configurations:{Default:{TaskQueue:[{IsEnable:true,TaskType:"Fight"}]}}});
      write(live,"app/MAA.deps.json",{runtimeTarget:{name:"demo"},libraries:{"MAA/6.23.5":{}}});
      const filename=path.join(src,"worker.py");
      fs.writeFileSync(filename,fs.readFileSync(filename,"utf8").replace("profile=c['Current']","profile=c['Missing']"));
    },
    sample(a,old,layout){
      const script='import runpy,sys,types,subprocess;sys.modules["msvcrt"]=types.SimpleNamespace();runpy.run_path("worker.py",run_name="__main__")';
      const result=JSON.parse(execFileSync(process.platform==="win32"?"python":"python3",["-B","-X","utf8","-c",script],{
        cwd:a.dir,windowsHide:true,env:{...process.env,FLYOS_ROOT:layout.base,FLYOS_MAA_PLUGIN:a.dir,
          FLYOS_MAA_DATA:layout.data("maa"),ProgramFiles:layout.base}}));
      if(a.digest!==old.digest)bad=result;
      return result;
    },
  });
  await assert.rejects(h.change(h.publish()),/采样失败/);
  assert.match(bad.maa.error,/Missing/);
  assert.equal(bad.error,bad.maa.error);
  assert.equal((await h.dev({op:"versions"})).status.phase,"rolledBack");
  assert.equal(read(h.live).digest,h.old.digest);
  assert.deepEqual(h.run("memory.maa.data.maa.checked"),["刷理智"]);
  assert.equal((await h.dev({op:"list"})).items[0].health,"正常");
  h.run('recordSample(registry.maa,{maa:{error:"private business error"}},false,5)');
  const report=await h.dev({op:"inspect"});
  assert.equal(report.health,"插件异常");
  assert.doesNotMatch(report.diagnostic,/private business error/);
});

const report=Buffer.from(JSON.stringify({version:1,sessions:[{
  stage:"1-7",startTime:"2026-12-23T10:00:00+08:00",endTime:"2026-12-23T10:01:00+08:00",
  times:1,rounds:1,sanity:6,medicinesUsed:0,expiringMedicinesUsed:0,stonesUsed:0,drops:{"30012":1}
}]}));
const reportFile="app/data/DailyReport/2026-12-23.json";

test("真实调度器遇到日报嵌套对象写完、数组与根对象未闭合时不漏跑也不重复",async t=>{
  for(const missing of [1,2,3]){
    const h=host(t);
    const file=write(h.live,reportFile,report.subarray(0,-missing));
    const scheduler=require("../src/main/daily.cjs")({
      home:h.layout.system,send(){},report(){},
      now:()=>new Date(2026,11,23,10,1),run:()=>h.ctx.runMaa("定时"),
    });
    scheduler.edit({op:"add",at:"10:01",target:path.join(h.live,"daily.py")});
    await scheduler.tick();
    await delay(35);
    assert.equal(h.calls.length,0);
    fs.appendFileSync(file,report.subarray(-missing));
    await scheduler.tick();
    await h.run("maaQueue").stop("drain");
    assert.equal(h.calls.length,1);
    assert.match(scheduler.list()[0].status,/已启动/);
    assert.equal(h.run("maaAudit.history().length"),0);
    assert.equal(read(h.live).digest,h.old.digest);
  }
});

test("仅运行数据的未完成输入可等待，格式错误、完整但不合规、敏感配置均立即拒绝",()=>{
  const policy=require("../src/main/maa/maa-state.cjs");
  const now="2026-12-23T10:00:00+08:00";
  const stats=Buffer.from(JSON.stringify({done:true,syncTime:now,source:"local",own_opers:[
    {id:"test",name:"重装干员",elite:1,level:2,own:true,potential:1,rarity:4}
  ]}));
  for(const [type,name,data] of [["daily",reportFile,report],["stats","app/data/OperBoxData.json",stats]]){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-json-"));
    try{
      const file=path.join(dir,"sample.json");
      const verify=()=>policy.validate(file,name,type,fs.lstatSync(file,{bigint:true}));
      for(let i=0;i<data.length;i++){
        fs.writeFileSync(file,data.subarray(0,i));
        assert.throws(verify,policy.isRuntimePending,"prefix length "+i);
      }
      fs.writeFileSync(file,data);
      assert.equal(verify(),null);
      for(const invalid of ["{}",'{"version":1,"sessions":[{}]}','{"a":1,"a":2}', '{"a":[]}', '{"a":]','{"a":"bad\\q"}']){
        fs.writeFileSync(file,invalid);
        assert.throws(verify,e=>!policy.isRuntimePending(e));
      }
      fs.writeFileSync(file,'{"Current":"');
      assert.throws(()=>policy.validate(file,"app/config/gui.new.json","config",fs.lstatSync(file,{bigint:true})),
        e=>!policy.isRuntimePending(e));
    }finally{fs.rmSync(dir,{recursive:true,force:true})}
  }
});

for(const mode of ["host","verified"]){
  test("日常版 Mobile 可修复至当前宿主附带的精确版本，不放行任意服务 · "+mode,async t=>{
    const h=host(t,{id:"flyos-mobile",prepare:({live})=>fs.appendFileSync(path.join(live,"ui/app.js"),"\n// legacy")});
    assert.ok(h.run('enabled(registry["flyos-mobile"])'));
    assert.ok(h.run("mobileIssue"));
    const {host:bundle}=await h.dev({op:"versions"});
    assert.equal(bundle.digest,read(sources("flyos-mobile")).digest);
    const next=mode==="host"?bundle:h.publish();
    assert.notEqual(h.old.digest,next.digest);
    await h.change(next);
    assert.equal(h.prompts(),1);
    assert.equal(h.run("mobileIssue"),"");
    assert.deepEqual((await h.ctx.action("mobile",{op:"status"})).devices,[]);
    assert.equal(read(h.live).digest,next.digest);
    const state=await h.dev({op:"versions"});
    assert.equal(state.status.phase,"success");
    assert.equal(state.backups[0].digest,h.old.digest);
    await assert.rejects(h.change({...state.backups[0],rollback:true}),/宿主/);
    fs.appendFileSync(path.join(h.src,"services/server.cjs"),"\n// changed");
    await assert.rejects(h.change(h.publish()),/宿主/);
    assert.equal(h.prompts(),1);
    assert.equal(read(h.live).digest,next.digest);
  });
}

const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
const frame="app/debug/oper/2026.12.23-12.12.16.357_raw.png";

for(const [next,operation,code] of [
  ["app/session","readdir","EPERM"],["app/config/gui.new.json","readFile","EACCES"],[],
]){
  test("空闲截图短暂占用不掩盖后续读取故障 · "+(next||"仅截图"),t=>{
    t.mock.timers.enable({apis:["Date"],now:Date.now()});
    const h=host(t,{prepare:({live})=>{
      write(live,"app/config/gui.new.json",{Current:"Default",Gui:{},Configurations:{Default:{TaskQueue:[]}}});
      fs.mkdirSync(path.join(live,"app","session"),{recursive:true});
    }});
    function blocked(file,op,code){
      const method=op+"Sync",read=fs[method];
      const lock=t.mock.method(fs,method,(name,...args)=>{
        if(name===file)throw Object.assign(Error("private-message"),{code});
        return read(name,...args);
      });
      assert.equal(h.run("recheckMaa()"),false);
      lock.mock.restore();
      assert.ok(h.run("registry.maa.runtimePending && !enabled(registry.maa)"));
    }
    const generation=h.run("maaGeneration");
    blocked(write(h.live,frame,png),"readFile","EBUSY");
    assert.match(h.run("registry.maa.problem"),/readFile.*EBUSY/);
    assert.equal(h.run("maaAudit.history().length"),0);
    const start=h.run("maaWriteStarted.at");
    if(next){
      t.mock.timers.tick(500);
      blocked(path.join(h.live,next),operation,code);
      assert.equal(h.run("maaWriteStarted.at"),start);
    }
    assert.ok(h.run("recheckMaa()"));
    assert.equal(h.run("maaGeneration"),generation);
    assert.equal(h.calls.length,0);
    const entries=require("../src/main/maa/maa-auth.cjs").audit(h.layout.system).history();
    if(!next)return assert.equal(entries.length,0);
    assert.equal(entries.length,1);
    assert.equal(entries[0].busy,false);
    assert.equal(entries[0].diff[0].file,next);
    assert.match(entries[0].reason,new RegExp(operation+".*"+code+".*保留原授权代次"));
    assert.doesNotMatch(entries[0].reason,/private-|EBUSY/);
  });
}

test("空闲截图持续占用到定时轮开始，沿用首次时限并保留忙碌记录",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const h=host(t),file=write(h.live,frame,png),read=fs.readFileSync;
  const lock=t.mock.method(fs,"readFileSync",(name,...args)=>{
    if(name===file)throw Object.assign(Error("private-message"),{code:"EBUSY"});
    return read(name,...args);
  });
  const generation=h.run("maaGeneration"),queue=h.run("maaQueue");
  assert.equal(h.run("recheckMaa()"),false);
  const start=h.run("maaWriteStarted.at");
  assert.equal(h.run("maaAudit.history().length"),0);
  t.mock.timers.tick(500);
  const {id}=await h.ctx.runMaa("定时");
  assert.match(queue.snapshot().current.step,/等待 MAA/);
  assert.equal(h.calls.length,0);
  assert.equal(h.run("maaWriteStarted.at"),start);
  assert.ok(h.run("maaWriteStarted.busy && maaWriteStarted.scan"));
  assert.equal(h.run("recheckMaa()"),false);
  lock.mock.restore();
  assert.ok(h.run("recheckMaa()"));
  await queue.stop("drain");
  assert.equal(h.run("maaGeneration"),generation);
  assert.equal(h.calls.length,1);
  assert.equal(queue.snapshot().history[0].id,id);
  const entries=require("../src/main/maa/maa-auth.cjs").audit(h.layout.system).history();
  assert.equal(entries.length,1);
  assert.equal(entries[0].busy,true);
  assert.equal(entries[0].at,start);
  assert.equal(entries[0].diff[0].file,frame);
  assert.match(entries[0].reason,/readFile.*EBUSY.*保留原授权代次/);
});

for(const persistent of [false,true]){
  test("空闲截图叠加目录故障后仍须记录任务期间的复核 · "+(persistent?"同一目录":"截图"),async t=>{
    t.mock.timers.enable({apis:["Date"],now:Date.now()});
    const h=host(t),file=write(h.live,frame,png),dir=path.join(h.live,"app/session");
    fs.mkdirSync(dir);
    const read=fs.readFileSync,list=fs.readdirSync,queue=h.run("maaQueue");
    const screenshot=t.mock.method(fs,"readFileSync",(name,...args)=>{
      if(name===file)throw Object.assign(Error("private-message"),{code:"EBUSY"});
      return read(name,...args);
    });
    const start=Date.now();
    assert.equal(h.run("recheckMaa()"),false);
    assert.equal(h.run("maaAudit.history().length"),0);
    const directory=t.mock.method(fs,"readdirSync",(name,...args)=>{
      if(name===dir)throw Object.assign(Error("private-message"),{code:"EPERM"});
      return list(name,...args);
    });
    t.mock.timers.tick(200);
    assert.equal(h.run("recheckMaa()"),false);
    if(!persistent)directory.mock.restore();
    t.mock.timers.tick(300);
    await h.ctx.runMaa("定时");
    assert.match(queue.snapshot().current.step,/等待 MAA/);
    assert.equal(h.run("maaWriteStarted.at"),start);
    assert.equal(h.run("recheckMaa()"),false);
    screenshot.mock.restore();
    if(persistent)directory.mock.restore();
    assert.ok(h.run("recheckMaa()"));
    await queue.stop("drain");
    assert.equal(h.calls.length,1);
    const entries=require("../src/main/maa/maa-auth.cjs").audit(h.layout.system).history();
    assert.equal(entries.length,2);
    assert.deepEqual(entries.map(e=>[e.at,e.busy]),[[start,true],[start,false]]);
    assert.match(entries[1].reason,/readdir.*EPERM/);
    assert.match(entries[0].reason,persistent?/readdir.*EPERM/:/readFile.*EBUSY/);
  });
}

// Inject the original metadata fault at the real scheduler/queue boundary.
for(const mode of ["normal","readFileSync","lstatSync","script","revoke"]){
  test("到点时截图属性或内容暂不可读，按原授权核对实际执行次数 · "+mode,async t=>{
    const h=host(t), file=write(h.live,frame,png);
    const schedule=require("../src/main/daily.cjs")({
      home:h.layout.system,send(){},report(){},now:()=>new Date(2026,11,23,21,0,55),
      run:(_,due)=>h.ctx.runMaa("定时",due),
    });
    schedule.edit({op:"add",target:path.join(h.live,"daily.py"),at:"21:00"});
    const method=mode==="readFileSync"?mode:"lstatSync", original=fs[method];
    let blocked=mode!=="normal", errors=0;
    t.mock.method(fs,method,(target,...args)=>{
      if(blocked&&target===file){
        errors++;
        if(mode===method)blocked=false;
        throw Object.assign(Error("busy"),{code:"EBUSY"});
      }
      return original(target,...args);
    });
    await schedule.tick();
    if(mode==="script")fs.appendFileSync(path.join(h.live,"worker.py"),"\n# changed");
    if(mode==="revoke")write(h.layout.system,"enabled.json",{});
    blocked=false;
    await schedule.tick();
    await h.run("maaQueue").stop("drain");
    const expected=Number(!["script","revoke"].includes(mode));
    assert.equal(h.calls.length,expected);
    assert.equal(h.run("maaQueue.snapshot().history.length"),1);
    if(expected){
      assert.equal(errors,Number(mode!=="normal"));
      assert.equal(h.run("maaAudit.history().length"),0);
    }
  });
}

for(const mode of ["complete","timeout","late-complete","protected","revoked"]){
  test("桌面复核对配对码和授权历史的影响 · "+mode,async t=>{
    const h=host(t,{pair:true});
    const bridge=h.run("mobile"),status=()=>bridge.command({op:"status"});
    bridge.command({op:"configure",origin:"https://example.invalid",port:17880});
    const code=bridge.command({op:"pair",grants:[{id:"maa",digest:h.old.digest,actions:[]}]}).pairing;
    assert.ok(code?.url);
    const filename=write(h.live,frame,png.subarray(0,25));
    assert.equal(h.run("recheckMaa()"),false);
    assert.deepEqual(status().pairing,code);
    assert.equal(status().plugins.some(p=>p.id==="maa"),false);
    assert.equal(h.run("maaAudit.history().length"),0);
    assert.equal(h.run("registry.maa.invalid===true"),false);
    const expired=mode==="timeout"||mode==="late-complete";
    if(expired)h.run("maaWriteStarted.at-=4000");
    if(mode==="protected")fs.appendFileSync(path.join(h.live,"worker.py"),"\n# changed\n");
    if(mode==="revoked")await h.ctx.action("revokeMaa");
    if(mode==="complete"||mode==="late-complete")fs.appendFileSync(filename,png.subarray(25));
    assert.equal(h.run("recheckMaa()"),mode==="complete");
    assert.deepEqual(status().pairing,mode==="complete"?code:null);
    assert.equal(status().plugins.some(p=>p.id==="maa"),mode==="complete");
    assert.equal(h.run("maaAudit.history().length"),mode==="protected"||expired?1:0);
    if(mode==="protected")assert.match(h.run("maaAudit.history()[0].reason"),/worker\.py/);
    if(expired){
      if(mode==="timeout")fs.appendFileSync(filename,png.subarray(25));
      assert.equal(h.run("recheckMaa()"),true);
      assert.equal(status().pairing,null);
    }
  });
}

test("候选版与恢复版都无法采样时，释放定时等待并保持禁止执行",{timeout:6000},async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const h=host(t,{
    prepare:({src})=>fs.appendFileSync(path.join(src,"worker.py"),"\n# candidate\n"),
    sample(a,old){
      if(a.digest===old.digest)return {maa:{error:"旧版读取失败"}};
      started.resolve();
      return release.promise;
    }
  });
  const update=assert.rejects(h.change(h.publish()),/恢复未通过检查/);
  await started.promise;
  const timer=assert.rejects(h.ctx.runMaa("定时"),/未能恢复/);
  release.resolve({maa:{error:"新版读取失败"}});
  await Promise.all([timer,update]);
  assert.equal(h.run("heldSchedules.length"),0);
  assert.equal(h.calls.length,0);
  assert.equal(h.run("enabled(registry.maa)"),false);
  assert.equal(h.run("list()[0].updating"),false);
  assert.match(h.run("list()[0].problem"),/恢复检查失败/);
  assert.equal((await h.dev({op:"list"})).items[0].health,"插件异常");
  assert.equal((await h.dev({op:"versions"})).status.phase,"failed");
});

test("Mobile 修复未通过检查时保留旧文件和配对数据，始终禁止执行不匹配的服务",async t=>{
  const h=host(t,{id:"flyos-mobile",prepare:({live,layout})=>{
    fs.appendFileSync(path.join(live,"ui/app.js"),"\n// prior build");
    // Invalid local settings force a startup error before creating any listener.
    write(layout.system,"flyos-mobile/devices.json","partial");
  }});
  const meta=(await h.dev({op:"versions"})).host;
  await assert.rejects(h.change(meta));
  assert.equal(read(h.live).digest,h.old.digest);
  assert.equal(fs.readFileSync(path.join(h.layout.system,"flyos-mobile/devices.json"),"utf8"),"partial");
  assert.throws(()=>h.run('mobile.command({op:"status"})'),/重新安装/);
  const {status}=await h.dev({op:"versions"});
  assert.equal(status.phase,"rolledBack");
  assert.match(status.message,/仍保持停用/);
});

const persisted = {
  history:[{id:"prior",title:"完整日常",status:"成功"}], pending:[],
  requests:[["request1","prior"]]
};
for(const [failure,corrupt] of [
  ["JSON 截断","{"],
  ["历史被清空",{...persisted,history:[]}],
  ["请求编号被删除",{...persisted,requests:[]}],
  ["请求编号重复",{...persisted,requests:[...persisted.requests,["request1","other"]]}],
  ["等待项结构异常",{...persisted,pending:[{}]}],
  ["队列文件消失",null],
]){
  test("MAA 采样成功但队列迁移失败，先恢复记录再放行定时轮 · "+failure,{timeout:6000},async t=>{
    const entered=Promise.withResolvers(),finish=Promise.withResolvers();
    const h=host(t,{
      prepare({src,layout}){
        fs.appendFileSync(path.join(src,"worker.py"),"\n# new package\n");
        write(layout.data("maa"),"maa-queue.json",persisted);
      },
      async sample(a,old,layout){
        const file=path.join(layout.data("maa"),"maa-queue.json");
        if(a.digest!==old.digest){
          if(corrupt===null)fs.unlinkSync(file);
          else write(layout.data("maa"),"maa-queue.json",corrupt);
          entered.resolve();
          await finish.promise;
        }else assert.deepEqual(JSON.parse(fs.readFileSync(file)),persisted);
        return {maa:{checked:["刷理智"]}};
      }
    });
    const rejected=assert.rejects(h.change(h.publish()),/队列历史|请求记录/);
    await entered.promise;
    const waiting=h.ctx.runMaa("定时");
    assert.equal(h.calls.length,0);
    finish.resolve();
    await rejected;
    await waiting;
    assert.equal((await h.dev({op:"versions"})).status.phase,"rolledBack");
    assert.equal(read(h.live).digest,h.old.digest);
    assert.equal(h.calls.length,1);
    assert.equal(h.calls[0].digest,h.old.digest);
    const q=h.run("maaQueue");
    await assert.rejects(q.submit({daily:true},{requestId:"request1"}),/重复/);
    await q.stop("drain");
    const saved=JSON.parse(fs.readFileSync(path.join(h.layout.data("maa"),"maa-queue.json")));
    assert.deepEqual(saved.history.at(-1),persisted.history[0]);
    assert.deepEqual(saved.requests,persisted.requests);
    assert.equal((await h.dev({op:"list"})).items[0].health,"正常");
  });
}

test("MAA 队列复核只读，健康中心报告真实的队列读取异常",async t=>{
  const {readState}=require("../src/main/maa/queue-state.cjs");
  const h=host(t,{prepare({layout}){write(layout.data("maa"),"maa-queue.json",persisted)}});
  const file=path.join(h.layout.data("maa"),"maa-queue.json");
  const before=fs.statSync(file,{bigint:true});
  assert.deepEqual(readState(file),persisted);
  assert.equal(fs.statSync(file,{bigint:true}).mtimeNs,before.mtimeNs);
  h.run('recordSample(registry.maa,{maa:{checked:[]}},false,1)');
  assert.equal((await h.dev({op:"list"})).items[0].health,"正常");
  for(const invalid of ["{",{}, {...persisted,requests:null},{...persisted,requests:[["request1"]]},
    {...persisted,requests:[["request1",{}]]},{...persisted,pending:persisted.history}]){
    write(h.layout.data("maa"),"maa-queue.json",invalid);
    assert.throws(()=>readState(file),/队列历史/);
    const info=await h.dev({op:"inspect"});
    assert.equal(info.health,"插件异常");
    assert.match(info.diagnostic,/队列数据读写异常/);
  }
  h.run("maaQueue=createMaaQueue()");
  assert.equal((await h.dev({op:"list"})).items[0].health,"插件异常");
  await assert.rejects(h.ctx.runMaa("定时"),/队列历史/);
  assert.equal(h.calls.length,0);
});

for(const mode of ["refused","confirmed-off","confirmed-on","unknown"]){
  test("充电站放行与恢复日志 · "+mode,async t=>{
    const cp=require("node:child_process");
    const {PassThrough}=require("node:stream");
    const {createInterface}=require("node:readline");
    const later=global.setTimeout;
    t.mock.method(global,"setTimeout",(fn,ms,...args)=>later(fn,ms===14000?35:ms,...args));
    const id="charger-monitor",calls=[];
    let children=0,journal,cooldown;
    t.mock.method(cp,"spawn",(_cmd,args)=>{
      assert.equal(path.basename(args.at(-1)),"host.py");
      const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
      const n=++children;
      createInterface({input:child.stdin}).on("line",line=>{
        const {id:job,op}=JSON.parse(line);
        calls.push([n,op]);
        let ok=true,data=true;
        if(n===2&&op==="release"){
          assert.equal(JSON.parse(fs.readFileSync(journal,"utf8")).phase,"releasing");
          if(mode==="refused")ok=false;
          else{
            if(mode!=="confirmed-off")fs.writeFileSync(cooldown,"new cooldown");
            return; // worker may have polled, but the acknowledgment was lost
          }
        }
        if(n===2&&op==="lifecycle"){
          if(mode==="unknown")return;
          data={running:true,released:mode==="confirmed-on"};
        }
        child.stdout.write(JSON.stringify({id:job,ok,data})+"\n");
      });
      child.stdin.once("end",()=>{child.stdout.end();child.emit("close",0)});
      return child;
    });
    const h=host(t,{id,prepare({layout,src}){
      fs.appendFileSync(path.join(src,"mobile/public/index.html"),"\n<!-- candidate -->");
      write(layout.data(id),"config.json",{});
      cooldown=write(layout.data(id),"state.json","old cooldown");
      journal=path.join(layout.system,"pending-plugin-update.json");
    }});
    await h.run("business.sync()");
    const target=h.publish();
    const update=h.change(target);
    if(mode==="confirmed-on")await update;
    else await assert.rejects(update,/放行/);
    const rolledBack=["refused","confirmed-off"].includes(mode);
    const phase=rolledBack?"rolledBack":mode==="unknown"?"unconfirmed":"success";
    assert.equal((await h.dev({op:"versions"})).status.phase,phase);
    assert.equal(read(h.live).digest,rolledBack?h.old.digest:target.digest);
    assert.equal(children,rolledBack?3:2);
    assert.equal(calls.filter(([worker,op])=>worker===2&&op==="release").length,1);
    assert.equal(calls.filter(([worker,op])=>worker===2&&op==="lifecycle").length,mode==="refused"?0:1);
    if(rolledBack)assert.ok(calls.some(([worker,op])=>worker===3&&op==="release"));
    if(mode==="unknown"){
      assert.equal(fs.existsSync(journal),true);
      await assert.rejects(h.run("business.sync()"),/确认/);
      // A restart must not replace a possibly delivered cooldown with the old one.
      const recovered=createVersions({layout:h.layout,root:h.layout.plugins});
      recovered.recover();
      assert.equal(recovered.list(id).status.phase,"unconfirmed");
      assert.equal(read(h.live).digest,target.digest);
    }
    assert.equal(fs.existsSync(journal),false);
    assert.equal(fs.readFileSync(cooldown,"utf8"),rolledBack?"old cooldown":"new cooldown");
    await h.run("business.close()");
  });
}

// Simulate the real worker protocol without launching Python. Delayed replies
// expose the interval in which the service is internally enabled for probing.
function chargerSwitch(t,hold){
  const cp=require("node:child_process");
  const {PassThrough}=require("node:stream");
  const {createInterface}=require("node:readline");
  const id="charger-monitor",calls=[];
  let children=0;
  t.mock.method(cp,"spawn",(_cmd,args)=>{
    assert.equal(path.basename(args.at(-1)),"host.py");
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
    const n=++children;
    createInterface({input:child.stdin}).on("line",line=>{
      const {id:token,op}=JSON.parse(line);
      calls.push([n,op]);
      const reply=ok=>child.stdout.write(JSON.stringify({id:token,ok,data:ok})+"\n");
      if(!hold(n,op,reply))reply(true);
    });
    child.stdin.once("end",()=>{child.stdout.end();child.emit("close",0)});
    return child;
  });
  const h=host(t,{id,prepare({layout,src}){
    write(layout.data(id),"config.json",{});
    fs.appendFileSync(path.join(src,"mobile/public/index.html"),"\n<!-- probe -->");
  }});
  const state=()=>h.run('list().find(item=>item.id==="charger-monitor")');
  const permissions=path.join(h.layout.system,"enabled.json");
  const grant=()=>JSON.parse(fs.readFileSync(permissions))[id];
  return {...h,id,state,grant,permissions,calls,children:()=>children};
}

for(const rollback of [false,true]){
  test("充电站切换全程显示更新中，启停与切换互斥 · "+(rollback?"失败恢复":"成功放行"),{timeout:5000},async t=>{
    const candidate=Promise.withResolvers(),last=Promise.withResolvers();
    const h=chargerSwitch(t,(n,op,reply)=>{
      if(n===2&&op==="activate"){candidate.resolve(reply);return true}
      if(rollback?n===3&&op==="activate":n===2&&op==="release"){last.resolve(reply);return true}
    });
    const events=[];
    h.run("sendEvent=>{win={isDestroyed:()=>false,webContents:{send:(_,event)=>sendEvent(event)}}}")(
      e=>{if(e.plugins)events.push(e.plugins.find(p=>p.id===h.id).updating)});
    await h.run("business.sync()");
    const target=h.publish();
    const update=h.change(target);
    const done=rollback?assert.rejects(update,/操作未确认/):update;
    async function checkLocked(){
      assert.equal(h.state().updating,true);
      assert.equal(events.at(-1),true);
      const grant=h.grant();
      for(const mode of ["idle","after","now"])
        await assert.rejects(h.ctx.action("disablePlugin",{id:h.id,mode}),/切换版本/);
      await assert.rejects(h.ctx.action("toggle",h.id),/切换版本/);
      await assert.rejects(h.ctx.action("pluginService",{id:h.id,active:false}),/切换版本/);
      assert.equal(h.grant(),grant);
    }
    const probe=await candidate.promise;
    await checkLocked();
    probe(!rollback);
    const finish=await last.promise;
    await checkLocked();
    finish(true);
    await done;
    assert.equal(h.state().updating,false);
    assert.equal(events.at(-1),false);
    assert.equal(h.grant(),rollback?h.old.digest:target.digest);
    assert.equal(h.state().active,true);
    assert.equal(await h.ctx.action("disablePlugin",{id:h.id,mode:"idle"}),null);
    await h.run("business.sync()");
    assert.equal(h.state().active,false);
    assert.ok(!h.grant());
    assert.equal(h.children(),rollback?3:2);
    assert.deepEqual(h.calls.filter(([,op])=>op==="release").map(([n])=>n),[1,rollback?3:2]);
  });
}

test("旧事务恢复不覆盖已经持久化的停用，旧版不得重新放行监控",{timeout:5000},async t=>{
  const candidate=Promise.withResolvers();
  const h=chargerSwitch(t,(n,op,reply)=>{
    if(n===2&&op==="activate"){candidate.resolve(reply);return true}
  });
  await h.run("business.sync()");
  const update=assert.rejects(h.change(h.publish()),/操作未确认/);
  const finish=await candidate.promise;
  // A previous host may have acknowledged the disable before it crashed.
  fs.writeFileSync(h.permissions,JSON.stringify({[h.id]:false}));
  finish(false);
  await update;
  assert.equal((await h.dev({op:"versions"})).status.phase,"rolledBack");
  assert.equal(read(h.live).digest,h.old.digest);
  assert.equal(h.state().active,false);
  assert.equal(h.state().updating,false);
  assert.equal(h.grant(),false);
  assert.deepEqual(h.calls.filter(([,op])=>op==="release"),[[1,"release"]]);
  assert.equal(h.children(),2);
});

test("仍在等待采样完成时允许用户停用，已确认的更新随授权变化取消",async t=>{
  const id="charger-monitor";
  const h=host(t,{id,prepare:({src})=>fs.appendFileSync(path.join(src,"mobile/public/index.html"),"\n<!-- new -->")});
  h.run('pending.set("charger-monitor",{digest:registry["charger-monitor"].digest,manual:false})');
  const update=assert.rejects(h.change(h.publish()),/等待期间插件授权已改变/);
  await delay(10);
  assert.equal((await h.dev({op:"versions"})).status.phase,"waiting");
  assert.equal(await h.ctx.action("disablePlugin",{id,mode:"idle"}),null);
  await update;
  assert.equal(h.run("hasCharger()"),false);
  assert.equal(read(h.live).digest,h.old.digest);
  assert.ok(!JSON.parse(fs.readFileSync(path.join(h.layout.system,"enabled.json")))[id]);
});

for(const [scenario,bad,duringPause] of [
  ["文件已丢失",null],
  ["历史和请求已清空",{history:[],pending:[],requests:[]}],
  ["请求记录已丢失",{...persisted,requests:[]}],
  ["请求映射被替换",{...persisted,requests:[["request1","other"]]}],
  ["暂停期间请求记录丢失",{...persisted,requests:[]},true],
  ["暂停期间 JSON 被截断","{",true],
]){
  test("MAA 备份前检查运行中队列，异常中止时保留原实例 · "+scenario,async t=>{
    let file;
    const h=host(t,{prepare({src,layout}){
      fs.appendFileSync(path.join(src,"worker.py"),"\n# new version\n");
      file=write(layout.data("maa"),"maa-queue.json",persisted);
    }});
    const before=h.run("maaQueue"),target=h.publish();
    const request={op:"submit",requestId:"request1",payload:{daily:true}};
    const duplicate=()=>assert.rejects(h.ctx.action("maaQueue",request),/重复/);
    await duplicate();
    const invalidate=()=>{
      if(bad===null)fs.unlinkSync(file);
      else write(h.layout.data("maa"),"maa-queue.json",bad);
    };
    if(duringPause)h.run('mutate=>{business.pause=async id=>{if(id==="maa")mutate()}}')(invalidate);
    else invalidate();
    await assert.rejects(h.change(target),/队列历史|请求记录/);
    const state=await h.dev({op:"versions"});
    assert.equal(state.status.phase,"failed");
    assert.equal(state.backups.length,0);
    assert.equal(read(h.live).digest,h.old.digest);
    assert.equal(h.run("maaQueue"),before);
    assert.equal(before.snapshot().history[0].id,"prior");
    assert.ok(before.storageProblem());
    assert.equal((await h.dev({op:"list"})).items[0].health,"插件异常");
    await duplicate();
    assert.equal(h.calls.length,0);
    assert.equal(fs.existsSync(path.join(h.layout.system,"pending-plugin-update.json")),false);
    if(bad===null)assert.equal(fs.existsSync(file),false);
    else assert.equal(fs.readFileSync(file,"utf8"),typeof bad==="string"?bad:JSON.stringify(bad));
    if(!duringPause){
      // Repairing the exact original state permits a later, fresh confirmation.
      write(h.layout.data("maa"),"maa-queue.json",persisted);
      assert.equal(before.storageProblem(),"");
      await h.change(target);
      assert.equal((await h.dev({op:"versions"})).status.phase,"success");
      await duplicate();
      assert.equal(h.calls.length,0);
    }
  });
}

// The updater waits on MAA even when it is switching the charger or the
// mobile service. A paused last round has no worker and may have no FIFO tail.
for(const [id,mode] of [
  ["charger-monitor","last"],["charger-monitor","waiting"],["charger-monitor","conflict"],
  ["charger-monitor","closed"],["charger-monitor","report"],["charger-monitor","paused"],
  ["flyos-mobile","last"],["flyos-mobile","waiting"],["maa","last"],
  ["charger-monitor","transient"],["hello","unrelated"]
]){
  test("插件更新遇到 MAA 队列写入故障 · "+id+" "+mode,{timeout:9000},async t=>{
    const h=host(t,{id,prepare({live,src}){
      if(id==="maa")fs.appendFileSync(path.join(src,"worker.py"),"\n# new build");
      else if(id==="flyos-mobile")fs.appendFileSync(path.join(live,"ui/app.js"),"\n// older mobile");
      else fs.appendFileSync(path.join(src,id==="hello"?"widget.html":"mobile/public/index.html"),"\n<!-- candidate -->");
    }});
    const entered=Promise.withResolvers(),release=Promise.withResolvers(),runs=[],reports=[];
    let closes=0;
    const q=createQueue({layout:h.layout,remote:{},allowed:()=>true,reports:{
      async round(row){reports.push(row.id);return "模拟回执"}
    },runner:{
      async run(_,{claim}){
        claim();runs.push(q.snapshot().current.id);
        entered.resolve();await release.promise;
        return {state:"success"};
      },
      async shutdown(){closes++;return true}
    }});
    h.run("q=>{maaQueue=q}")(q);
    const file=path.join(h.layout.data("maa"),"maa-queue.json");
    const first=await q.submit({daily:true},{requestId:"desktop-one"});
    await entered.promise;
    const ids=[first.id];
    if(["waiting","conflict","paused","transient"].includes(mode))
      ids.push((await q.submit({daily:true},{source:"定时",requestId:"timer-two"})).id);
    const original=fs.readFileSync(file),target=h.publish();
    const change=()=>h.change(target).then(value=>({value}),error=>({error}));
    let outcome;
    if(mode!=="paused"&&mode!=="unrelated"){
      outcome=change();
      await delay(0);
      assert.equal((await h.dev({op:"versions"})).status.phase,"waiting");
    }
    const rename=fs.renameSync;
    let hits=0;
    const fault=t.mock.method(fs,"renameSync",(from,to)=>{
      if(to===file&&!hits){
        const row=JSON.parse(fs.readFileSync(from)).history[0];
        if(mode==="report"?row?.report==="模拟回执":mode==="closed"?row?.cleanup==="closed":!!row){
          hits++;
          throw Object.assign(Error("private-fault"),{code:mode==="transient"?"EBUSY":"ENOSPC"});
        }
      }
      return rename(from,to);
    });
    if(mode==="conflict")write(path.dirname(file),path.basename(file),{...JSON.parse(original),requests:[["foreign-id","foreign-round"]]});
    release.resolve();
    await q.stop("drain");
    q.resume();
    fault.mock.restore();
    assert.equal(hits,mode==="conflict"?0:1);
    assert.equal(q.snapshot().storagePaused,mode!=="transient");
    const result=await Promise.race([outcome||change(),delay(4000,null,{ref:false})]);
    assert.ok(result,"写入暂停时不能一直占用更新位置");
    const state=await h.dev({op:"versions"});
    const blocked=mode!=="transient"&&mode!=="unrelated";
    if(blocked){
      assert.match(result.error?.message||"",/MAA 队列.*重试保存/);
      assert.equal(state.status.phase,"failed");
      assert.match(state.status.message,/MAA 队列.*重试保存/);
      assert.doesNotMatch(state.status.message,/private-fault|foreign-id/);
      assert.equal(state.updating,false);
      assert.equal(state.backups.length,0);
      assert.equal(read(h.live).digest,h.old.digest);
      assert.equal(fs.existsSync(path.join(h.layout.system,"pending-plugin-update.json")),false);
      assert.equal(runs.length,1);
      assert.equal(reports.length,Number(mode==="report"));
      assert.equal(closes,Number(["closed","report"].includes(mode)));
    }else assert.equal(result.value?.ok,true);
    if(mode==="conflict"){
      assert.equal(JSON.parse(fs.readFileSync(file)).requests[0][0],"foreign-id");
      fs.writeFileSync(file,original);
    }
    if(mode!=="transient"){
      await q.command({op:"retryStorage"});
      await q.stop("drain");q.resume();
    }
    if(blocked)assert.equal((await h.change(target)).ok,true);
    assert.equal(h.prompts(),blocked?2:1);
    assert.equal(read(h.live).digest,target.digest);
    assert.deepEqual(runs,ids);
    assert.deepEqual(reports,ids);
    assert.equal(closes,1);
    assert.equal(q.storageProblem(),"");
    const active=h.run("maaQueue");
    await assert.rejects(active.submit({daily:true},{requestId:"desktop-one"}),/重复/);
  });
}

test("人工重试仍在写入时，MAA 更新等待保存和收尾完成",{timeout:9000},async t=>{
  const h=host(t,{prepare({src}){fs.appendFileSync(path.join(src,"worker.py"),"\n# verified build");}});
  const file=path.join(h.layout.data("maa"),"maa-queue.json");
  let failures=0,runs=0,closed=0;
  const rename=fs.renameSync;
  t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===file&&failures<3&&JSON.parse(fs.readFileSync(from)).history.length){
      failures++;
      throw Object.assign(Error("mock"),{code:failures===1?"ENOSPC":"EBUSY"});
    }
    return rename(from,to);
  });
  const q=createQueue({layout:h.layout,allowed:()=>true,remote:{},runner:{
    async run(_,{claim}){runs++;claim();return {state:"success"}},
    async shutdown(){closed++;return true}
  }});
  h.run("q=>{maaQueue=q}")(q);
  const {id}=await q.submit({daily:true},{requestId:"retry-once"});
  await q.stop("drain");q.resume();
  assert.equal(q.writePaused(),true);
  const target=h.publish(),saving=q.command({op:"retryStorage"});
  assert.equal(q.snapshot().saving,true);
  const change=h.change(target);
  await Promise.all([change,saving]);
  assert.deepEqual([failures,runs,closed,h.prompts()],[3,1,1,1]);
  assert.equal(read(h.live).digest,target.digest);
  assert.equal(h.run("maaQueue.snapshot().history[0].id"),id);
  await assert.rejects(h.run("maaQueue").submit({daily:true},{requestId:"retry-once"}),/重复/);
});

test("暂停充电站服务期间 MAA 保存失败，保留旧版并恢复服务",{timeout:9000},async t=>{
  const id="charger-monitor";
  const h=host(t,{id,prepare({src}){fs.appendFileSync(path.join(src,"mobile/public/index.html"),"\n<!-- update -->");}});
  const file=path.join(h.layout.data("maa"),"maa-queue.json"),rename=fs.renameSync;
  let runs=0;
  const q=createQueue({layout:h.layout,allowed:()=>true,sandbox:true,runner:{
    async run(){runs++;return {state:"success"}}
  }});
  h.run("q=>{maaQueue=q}")(q);
  const fault=t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===file&&JSON.parse(fs.readFileSync(from)).history.length)
      throw Object.assign(Error("mock"),{code:"ENOSPC"});
    return rename(from,to);
  });
  h.run("during=>{const pause=business.pause;business.pause=async id=>{await pause(id);await during()}}")(async()=>{
    await q.submit({daily:true},{requestId:"late-save"});
    await q.stop("drain");q.resume();
  });
  await assert.rejects(h.change(h.publish()),/MAA 队列.*重试保存/);
  fault.mock.restore();
  const state=await h.dev({op:"versions"});
  assert.equal(state.updating,false);
  assert.equal(state.backups.length,0);
  assert.equal(read(h.live).digest,h.old.digest);
  assert.equal(h.run("hasCharger()"),true);
  assert.equal(fs.existsSync(path.join(h.layout.system,"pending-plugin-update.json")),false);
  await q.command({op:"retryStorage"});await q.stop("drain");
  assert.equal(runs,1);
});

async function waitingChargerUpdate(t){
  const id="charger-monitor";
  const h=host(t,{id,prepare({src,layout}){
    fs.appendFileSync(path.join(src,"mobile/public/index.html"),"\n<!-- waiting release -->");
    copyCode(read(sources("hello")),path.join(layout.plugins,"hello"));
  }});
  const entered=Promise.withResolvers(),finish=Promise.withResolvers();
  const queue=createQueue({layout:h.layout,sandbox:true,allowed:()=>true,runner:{async run(){
    entered.resolve();
    await finish.promise;
    return {state:"success"};
  }}});
  h.run("q=>{maaQueue=q}")(queue);
  const drain=async()=>{finish.resolve();await queue.stop("drain")};
  await h.ctx.runMaa("定时");
  await entered.promise;
  const target=h.publish();
  const update=h.change(target).then(value=>({value}),error=>({error}));
  await delay(0);
  assert.equal((await h.dev({op:"versions"})).status.phase,"waiting");
  return {...h,id,queue,drain,target,update};
}

test("同版快速停用再启用不能复用旧确认，等待中的更新立即让出位置",{timeout:5000},async t=>{
  const h=await waitingChargerUpdate(t);
  try{
    assert.equal(await h.ctx.action("disablePlugin",{id:h.id,mode:"idle"}),null);
    await h.ctx.action("toggle",h.id);
    assert.equal(h.run("hasCharger()"),true);
    // Cancellation must be observable without waiting for the MAA job to finish.
    const {error}=await h.update;
    assert.equal(error?.code,"APPROVAL_CHANGED");
    const state=await h.dev({op:"versions"});
    assert.equal(state.status.phase,"cancelled");
    assert.equal(state.updating,false);
    assert.equal(state.backups.length,0);
    assert.equal(h.queue.busy(),true);
    assert.equal(h.prompts(),2);
    assert.equal(read(h.live).digest,h.old.digest);
  }finally{await h.drain()}
  assert.equal(read(h.live).digest,h.old.digest);
  await h.change(h.target);
  assert.equal(h.prompts(),3);
  assert.equal(read(h.live).digest,h.target.digest);
});

test("其他插件授权变更不会取消正在等待的充电站更新",{timeout:5000},async t=>{
  const h=await waitingChargerUpdate(t);
  try{
    await h.ctx.action("toggle","hello");
    await h.ctx.action("disablePlugin",{id:"hello",mode:"idle"});
    assert.equal((await h.dev({op:"versions"})).status.phase,"waiting");
    assert.equal(h.queue.busy(),true);
  }finally{await h.drain()}
  assert.equal((await h.update).value?.ok,true);
  assert.equal(read(h.live).digest,h.target.digest);
});

test("授权文件写入失败不会改变启用状态或消耗等待中的确认",{timeout:5000},async t=>{
  const h=await waitingChargerUpdate(t);
  const file=path.join(h.layout.system,"enabled.json");
  const previous=fs.readFileSync(file);
  fs.mkdirSync(file+".tmp");
  try{
    await assert.rejects(h.ctx.action("disablePlugin",{id:h.id,mode:"idle"}));
    assert.deepEqual(fs.readFileSync(file),previous);
    assert.equal(h.run("hasCharger()"),true);
    assert.equal((await h.dev({op:"versions"})).status.phase,"waiting");
  }finally{
    fs.rmdirSync(file+".tmp");
    await h.drain();
  }
  assert.equal((await h.update).value?.ok,true);
  assert.equal(h.prompts(),1);
  assert.equal(read(h.live).digest,h.target.digest);
});

test("满容量队列替换文件失败后可更新，旧编号仍去重，未下发的编号可重试",async t=>{
  const records={...persisted,requests:Array.from({length:10000},(_,i)=>["known-id-"+i,"job-"+i])};
  let file;
  const h=host(t,{prepare({src,layout}){
    fs.appendFileSync(path.join(src,"worker.py"),"\n# after failed save\n");
    file=write(layout.data("maa"),"maa-queue.json",records);
  }});
  const submit=requestId=>h.ctx.action("maaQueue",{op:"submit",requestId,payload:{daily:true}});
  const rename=fs.renameSync;
  const mock=t.mock.method(fs,"renameSync",(src,dest)=>{
    if(dest===file)throw Error("simulated file lock");
    return rename(src,dest);
  });
  try{await assert.rejects(submit("unsaved-001"),/无法保存/)}
  finally{mock.mock.restore()}
  assert.equal(h.calls.length,0);
  assert.equal(h.run("maaQueue").storageProblem(records),"");
  await h.change(h.publish());
  assert.equal((await h.dev({op:"versions"})).status.phase,"success");
  await assert.rejects(submit("known-id-0"),/重复/);
  await submit("unsaved-001");
  await h.run('maaQueue.stop("drain")');
  assert.equal(h.calls.length,1);
  await assert.rejects(submit("unsaved-001"),/重复/);
});

for(const mode of ["lock","empty","crash"]){
  test("MAA 交接完成前保留回滚与原去重记录 · "+mode,async t=>{
    const h=host(t,{prepare({src}){fs.appendFileSync(path.join(src,"worker.py"),"\n# handoff\n")}});
    const id="handoff-previous",payload={daily:true};
    const submit=()=>h.run("maaQueue").submit(payload,{requestId:id});
    await submit();
    const before=h.run("maaQueue");
    await before.stop("drain");before.resume();
    assert.equal(h.calls.length,1);
    const journal=path.join(h.layout.system,"pending-plugin-update.json");
    const marker=path.join(h.layout.system,"pending-maa-activation.json");
    const file=path.join(h.layout.data("maa"),"maa-queue.json");
    const prior=fs.readFileSync(file);
    const unlink=fs.unlinkSync,readFile=fs.readFileSync;
    let retired=false,injected=false;
    t.mock.method(fs,"unlinkSync",f=>{
      const value=unlink(f);
      if(f===journal){
        retired=true;
        assert.ok(fs.existsSync(marker));
        assert.equal(h.run("maaQueue"),before);
        if(mode!=="lock"){
          injected=true;
          fs.writeFileSync(file,JSON.stringify({history:[],pending:[],requests:[]}));
        }
      }
      return value;
    });
    t.mock.method(fs,"readFileSync",(f,...args)=>{
      if(f===file&&retired&&!injected){
        injected=true;
        throw Object.assign(Error("simulated read conflict"),{code:"EBUSY"});
      }
      return readFile(f,...args);
    });
    // Interrupt rollback before the original code directory can be restored.
    if(mode==="crash"){
      const rename=fs.renameSync;
      const m=t.mock.method(fs,"renameSync",(src,dest)=>{
        if(retired&&src===h.live)throw Error("simulated interruption");
        return rename(src,dest);
      });
      await assert.rejects(h.change(h.publish()),/保留备份/);
      m.mock.restore();
      assert.equal(fs.existsSync(marker),true);
      await h.run("developer.close();developer=createDeveloper();Promise.all([developer.recover(),developer.recover()])");
      assert.equal(fs.existsSync(marker),false);
      let calls=0;
      const restarted=createQueue({layout:h.layout,allowed:()=>true,remote:{},runner:{
        async run(){calls++;return {state:"success"}}
      }});
      await assert.rejects(restarted.submit(payload,{requestId:id}),/重复/);
      await restarted.submit(payload,{source:"定时"});
      await restarted.stop("drain");
      assert.equal(calls,1);
    }else{
      await assert.rejects(h.change(h.publish()),/队列历史/);
      assert.equal((await h.dev({op:"versions"})).status.phase,"rolledBack");
      await assert.rejects(submit(),/重复/);
      await h.ctx.runMaa("定时");
      await h.run('maaQueue.stop("drain")');
      assert.equal(h.calls.length,2);
      assert.equal(h.calls[1].digest,h.old.digest);
    }
    assert.ok(retired&&injected);
    assert.equal(read(h.live).digest,h.old.digest);
    assert.equal(fs.existsSync(marker)||fs.existsSync(journal),false);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).requests,JSON.parse(prior).requests);
  });
}

function scheduleHarness(h,now,{lookup=true}={}){
  h.ctx.testNow=now;
  h.ctx.resolveReceipt=lookup?key=>h.run("maaQueue").dailyReceipt(key):()=>null;
  return h.run('daily=require("./daily.cjs")({home,now:testNow,send(){},report(){},lookup:(_,key)=>resolveReceipt(key),run:(target,due)=>runMaa("定时",due)})');
}

for(const mode of ["update","rollback","disable","busy-update","busy-rollback"]){
  test("13-B · 同分钟任务在版本验证期间按序等待，首次重读与跨分钟放行 · "+mode,{timeout:5000},async t=>{
    const entered=Promise.withResolvers(), probe=Promise.withResolvers();
    const h=host(t,{
      prepare({src}){fs.appendFileSync(path.join(src,"worker.py"),"\n# candidate\n")},
      sample(a,old){
        if(a.digest===old.digest)return {maa:{checked:["旧版"]}};
        entered.resolve();
        return probe.promise;
      },
    });
    const target=path.join(h.live,"daily.py");
    const rows=["first","second","later"].map((id,i)=>({id,at:i===2?"22:00":"21:00",target,enabled:true}));
    const file=write(h.layout.system,"daily.json",rows);
    let seconds=55,blocked=false,posts=0;
    h.ctx.reports={async round(){posts++;return "模拟回执"},async resume(){}};
    h.run("maaReports=reports;maaQueue=createMaaQueue()");
    const timer=scheduleHarness(h,()=>new Date(2026,11,23,21,0,seconds));
    const meta=h.publish(),rollback=mode.endsWith("rollback");
    const update=h.change(meta);
    const done=rollback?assert.rejects(update,/采样失败/):update;
    await entered.promise;
    const rename=fs.renameSync;
    if(mode.startsWith("busy"))t.mock.method(fs,"renameSync",(from,to)=>{
      if(to===file&&!blocked&&JSON.parse(fs.readFileSync(from))[1].status==="正在启动"){
        blocked=true;
        throw Object.assign(Error("busy"),{code:"EBUSY"});
      }
      return rename(from,to);
    });
    const check=timer.tick();
    try{
      for(let i=0;h.run("heldSchedules.length")<2&&i<100;i++)await delay(5);
      assert.equal(h.run("heldSchedules.length"),2);
      assert.equal(blocked,mode.startsWith("busy"));
      assert.equal(h.calls.length,0);
      await timer.reload();
      timer.edit({op:"toggle",id:mode==="disable"?"first":"later"});
      seconds=65;await timer.tick();
      assert.equal(h.run("heldSchedules.length"),2);
    }finally{
      probe.resolve(rollback?{maa:{error:"mock"}}:{maa:{checked:["新版本"]}});
      await Promise.all([check,done]);
    }
    const q=h.run("maaQueue");
    await q.stop("drain");
    const state=JSON.parse(fs.readFileSync(path.join(h.layout.data("maa"),"maa-queue.json")));
    const ids=timer.list().slice(mode==="disable"?1:0,2).map(t=>t.roundId);
    assert.ok(ids.every(Boolean));
    assert.equal(new Set(ids).size,ids.length);
    assert.deepEqual(state.dailyReceipts.map(([,r])=>r.id),ids);
    assert.deepEqual(state.history.map(r=>r.id).reverse(),ids);
    assert.equal(posts,ids.length);
    assert.deepEqual(h.calls.map(c=>c.digest),ids.map(()=>rollback?h.old.digest:meta.digest));
    assert.equal(timer.list()[1].missed,undefined);
  });
}

test("13-B · 首次入队重试期间重读相同配置，原轮次仍只受理一次",async t=>{
  const h=host(t),target=path.join(h.live,"daily.py");
  write(h.layout.system,"daily.json",[{id:"busy",target,at:"21:00",enabled:true}]);
  const timer=scheduleHarness(h,()=>new Date(2026,11,23,21));
  const file=path.join(h.layout.data("maa"),"maa-queue.json");
  const rename=fs.renameSync;let blocked=false;
  t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===file&&!blocked){blocked=true;throw Object.assign(Error("locked"),{code:"EBUSY"})}
    return rename(from,to);
  });
  const check=timer.tick();
  assert.ok(blocked);
  await timer.reload();await timer.tick();await check;
  await h.run('maaQueue.stop("drain")');
  assert.equal(h.calls.length,1);
  assert.equal(timer.list()[0].roundId,h.run("maaQueue.snapshot().history[0].id"));
  assert.equal(JSON.parse(fs.readFileSync(file)).dailyReceipts.length,1);
});

test("13-C · 不可核实的补跑不得降级为普通任务，恢复后按原日期存受理编号",async t=>{
  const h=host(t),target=path.join(h.live,"daily.py"),day="2026-12-23";
  const row={id:"missed",target,at:"21:00",enabled:true,missed:day};
  const file=write(h.layout.system,"daily.json",[row]);
  const timer=scheduleHarness(h,()=>new Date(2026,11,23,21,3));
  const request={kind:"makeup",id:row.id,day,at:row.at};
  const rename=fs.renameSync;
  const lock=t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===file)throw Object.assign(Error("busy"),{code:"EBUSY"});
    return rename(from,to);
  });
  assert.throws(()=>timer.edit({op:"toggle",id:row.id}));
  await assert.rejects(h.ctx.action("maaRun",request),/未保存/);
  await assert.rejects(h.ctx.action("maaRun"),/未保存/);
  assert.equal(h.calls.length,0);
  const manual=await h.ctx.action("maaRun",{kind:"manual"});
  const queueFile=path.join(h.layout.data("maa"),"maa-queue.json");
  assert.equal(JSON.parse(fs.readFileSync(queueFile)).dailyReceipts,undefined);
  assert.equal(timer.list()[0].missed,day);
  lock.mock.restore();
  await h.ctx.action("dailyRetry");
  const accepted=await h.ctx.action("maaRun",request);
  await assert.rejects(h.ctx.action("maaRun",request));
  await h.run('maaQueue.stop("drain")');
  const state=JSON.parse(fs.readFileSync(queueFile));
  assert.equal(h.calls.length,2);
  assert.notEqual(manual.id,accepted.id);
  assert.equal(state.dailyReceipts.length,1);
  assert.equal(state.dailyReceipts[0][1].id,accepted.id);
  assert.equal(timer.list()[0].roundId,accepted.id);
  assert.equal(timer.list()[0].missed,null);
});

for(const mode of ["reload","auto","reboot","reboot-no-lookup","later","interrupted"]){
  test("已受理的定时任务从旧配置恢复，保留原轮次编号 · "+mode,async t=>{
    const h=host(t);
    let seconds=0,posts=0;
    h.ctx.fakeReports={async round(){posts++;return "模拟回执"},async resume(){}};
    h.run("maaReports=fakeReports;maaQueue=createMaaQueue()");
    const target=path.join(h.live,"daily.py");
    const rows=[{id:"daily-a",target,at:"21:00",enabled:true}];
    const file=write(h.layout.system,"daily.json",rows);
    const state=path.join(h.layout.data("maa"),"maa-queue.json");
    const now=()=>new Date(2026,11,23,21,0,seconds);
    let scheduler=scheduleHarness(h,now);
    await scheduler.tick();
    await h.run('maaQueue.stop("drain")');h.run("maaQueue.resume()");
    const id=scheduler.list()[0].roundId;
    assert.equal(id,h.run('maaQueue.snapshot().history[0].id'));
    assert.equal(h.calls.length,1);
    const prior=JSON.parse(fs.readFileSync(state));
    assert.equal(prior.dailyReceipts[0][1].id,id);
    assert.deepEqual(prior.requests,[]);
    seconds=mode==="later"?65:10;
    if(mode==="auto"){
      const readFile=fs.readFileSync;
      const locked=t.mock.method(fs,"readFileSync",(p,...args)=>{
        if(p===file)throw Object.assign(Error("busy"),{code:"EBUSY"});
        return readFile(p,...args);
      });
      assert.throws(()=>scheduler.edit({op:"toggle",id:"daily-a"}),/未保存/);
      locked.mock.restore();
    }
    fs.writeFileSync(file,JSON.stringify(rows));
    if(mode==="reload"){
      assert.throws(()=>scheduler.edit({op:"toggle",id:"daily-a"}),/未保存/);
      await h.ctx.action("dailyRetry");
    }else if(mode!=="auto"){
      if(mode==="interrupted"){
        prior.pending=prior.history.splice(0);
        fs.writeFileSync(state,JSON.stringify(prior));
      }
      scheduler.close();
      h.run("maaQueue=createMaaQueue()");
      scheduler=scheduleHarness(h,now,{lookup:mode!=="reboot-no-lookup"});
    }
    await scheduler.tick();
    await h.run('maaQueue.stop("drain")');
    assert.equal(scheduler.list()[0].roundId,id);
    assert.equal(scheduler.list()[0].last,"2026-12-23");
    assert.equal(scheduler.list()[0].missed,undefined);
    assert.equal(scheduler.list()[0].status,"已启动 21:00");
    assert.equal(h.calls.length,1);assert.equal(posts,1);
    assert.equal(h.run("maaQueue.snapshot().history.length"),1);
    if(mode==="interrupted")assert.equal(h.run("maaQueue.snapshot().history[0].status"),"未确认");
  });
}

test("同名不同任务、跨日和普通手动请求独立，手机不能使用内部触发编号",async t=>{
  const h=host(t),target=path.join(h.live,"daily.py");
  const rows=["same-a","same-b"].map(id=>({id,at:"21:00",enabled:true,target}));
  write(h.layout.system,"daily.json",rows);
  let day=23;
  const scheduler=scheduleHarness(h,()=>new Date(2026,11,day,21));
  await scheduler.tick();await scheduler.tick();
  assert.notEqual(scheduler.list()[0].roundId,scheduler.list()[1].roundId);
  day++;await scheduler.tick();
  const manual=await h.ctx.action("maaRun"),again=await h.ctx.action("maaRun");
  assert.notEqual(manual.id,again.id);
  const state=JSON.parse(fs.readFileSync(path.join(h.layout.data("maa"),"maa-queue.json")));
  assert.equal(new Set(state.dailyReceipts.map(([key])=>key)).size,4);
  await assert.rejects(h.run("maaQueue").submit({tasks:["Award"]},{source:"手机",requestId:state.dailyReceipts[0][0]}),/编号无效/);
  await h.run('maaQueue.stop("drain")');
  assert.equal(h.calls.length,6);
});

for(const mode of ["once","persistent","conflict"]){
  test("补跑入队成功后记录受阻，保留受理编号并修复当天状态 · "+mode,async t=>{
    const h=host(t),target=path.join(h.live,"daily.py");
    const prior=[{id:"missed",at:"21:00",target,enabled:true,missed:"2026-12-23"}];
    const file=write(h.layout.system,"daily.json",prior);
    const now=()=>new Date(2026,11,23,21,3);
    let scheduler=scheduleHarness(h,now);
    const rename=fs.renameSync;let hits=0;
    const fail=t.mock.method(fs,"renameSync",(src,dest)=>{
      if(dest===file&&(mode!=="once"||!hits)){
        hits++;throw Object.assign(Error("mock"),{code:mode==="once"?"EBUSY":"ENOSPC"});
      }
      return rename(src,dest);
    });
    const accepted=await h.ctx.action("maaRun");
    fail.mock.restore();
    await h.run('maaQueue.stop("drain")');
    assert.equal(accepted.ok,true);
    assert.equal(accepted.id,h.run("maaQueue.snapshot().history[0].id"));
    assert.equal(scheduler.list()[0].roundId,accepted.id);
    assert.equal(hits,1);
    if(mode!=="once")assert.match(accepted.dailyIssue,/未保存/);
    if(mode==="conflict"){
      fs.writeFileSync(file,JSON.stringify([{...prior[0],enabled:false}]));
      await scheduler.reload();
      assert.equal(scheduler.list()[0].enabled,false);
    }
    scheduler.close();
    h.run("maaQueue=createMaaQueue()");
    scheduler=scheduleHarness(h,now);
    await scheduler.tick();
    assert.equal(scheduler.list()[0].roundId,accepted.id);
    assert.equal(scheduler.list()[0].status,"手动补跑已启动 21:03");
    assert.equal(scheduler.list()[0].missed,null);
    assert.equal(h.calls.length,1);
  });
}

for(const mode of ["late","concurrent","paused","retired","expired","already-claimed"]){
  test("队列异步读回后主动交付未登记战报 · "+mode,{timeout:5000},async t=>{
    const h=host(t),dir=h.layout.data("maa");
    const row={id:"restored",source:"定时",title:"恢复轮",status:"成功",report:"战报登记失败，等待重试",
      reportTicket:{auto:true},started:Date.now()-5000,ended:Date.now()-(mode==="expired"?86400001:0)};
    const file=write(dir,"maa-queue.json",{history:[row],pending:[],requests:[]});
    const first={...row,id:"earlier",source:"电脑",title:"原待发轮"};
    write(dir,"reports.json",{auto:true,roundIds:mode==="already-claimed"?[row.id]:["previous"],
      pendingRounds:mode==="concurrent"?[first]:[]});
    const posts=[],entered=Promise.withResolvers(),release=Promise.withResolvers();
    const reports=require("../src/main/maa/maa-bark.cjs").service(h.layout,null,{
      authorized:()=>h.run("enabled(registry.maa)"),key:async()=>"mock",
      post:async m=>{
        posts.push(m.body.split(" · ")[0]);
        if(mode==="concurrent"&&posts.length===1){entered.resolve();await release.promise}
      }
    });
    const readFile=fs.readFileSync;let failures=0;
    t.mock.method(fs,"readFileSync",(f,...args)=>{
      if(f===file&&failures<2){failures++;throw Object.assign(Error("mock read"),{code:"EBUSY"})}
      return readFile(f,...args);
    });
    h.ctx.reportService=reports;
    const q=h.run("maaReports=reportService;maaQueue=createMaaQueue();scan();maaQueue");
    if(mode==="paused")h.run('paused.add("maa")');
    if(mode==="retired")h.run("maaQueue=undefined");
    if(mode==="concurrent")await entered.promise;
    for(let i=0;i<150&&q.busy();i++)await delay(5);
    assert.equal(failures,2);
    assert.equal(q.busy(),false);
    release.resolve();
    await delay(25);
    if(mode==="retired"){
      await reports.resume();
      assert.deepEqual(posts,[]);
      return;
    }
    if(mode==="paused"){
      assert.deepEqual(posts,[]);
      h.run('paused.delete("maa");scan()');await delay(20);
    }
    const expected=mode==="concurrent"?["电脑","定时"]:["expired","already-claimed"].includes(mode)?[]:["定时"];
    assert.deepEqual(posts,expected);
    if(expected.length)assert.equal(q.snapshot().history[0].report,"Bark 已接收");
    if(mode==="expired")assert.equal(q.snapshot().history[0].report,"未自动推送");
    h.run("scan()");await delay(10);
    assert.deepEqual(posts,expected);
    assert.equal(h.calls.length,0);
  });
}

test("定时回执参与更新前核对，修复原文件后新版接管同一编号",async t=>{
  const h=host(t,{prepare({src}){fs.appendFileSync(path.join(src,"worker.py"),"\n# simulated update\n")}});
  const target=path.join(h.live,"daily.py"),tasks=[{id:"stable",at:"21:00",target,enabled:true}];
  const schedule=write(h.layout.system,"daily.json",tasks),now=()=>new Date(2026,11,23,21);
  const daily=scheduleHarness(h,now);
  await daily.tick();
  await h.run('maaQueue.stop("drain")');h.run('maaQueue.resume()');
  const file=path.join(h.layout.data("maa"),"maa-queue.json"),original=fs.readFileSync(file);
  const {dailyReceipts,...lost}=JSON.parse(original);
  const meta=h.publish();
  fs.writeFileSync(file,JSON.stringify(lost));
  await assert.rejects(h.change(meta),/队列历史|请求记录/);
  assert.equal(h.calls.length,1);
  fs.writeFileSync(file,original);
  await h.change(meta);
  fs.writeFileSync(schedule,JSON.stringify(tasks));
  const fresh=scheduleHarness(h,now,{lookup:false});
  await fresh.tick();await h.run('maaQueue.stop("drain")');
  assert.equal(fresh.list()[0].roundId,dailyReceipts[0][1].id);
  assert.equal(h.calls.length,1);
});

test("同一触发等待首次写盘时合并重复请求，另一条任务保持顺序",async t=>{
  const h=host(t),target=path.join(h.live,"daily.py");
  write(h.layout.system,"daily.json",[{id:"coalesced",at:"21:00",target,enabled:true}]);
  const file=path.join(h.layout.data("maa"),"maa-queue.json");
  const rename=fs.renameSync;let failed=false;
  t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===file&&!failed){failed=true;throw Object.assign(Error("busy"),{code:"EBUSY"})}
    return rename(from,to);
  });
  const responses=[];
  const scheduler=require("../src/main/daily.cjs")({
    home:h.layout.system,now:()=>new Date(2026,11,23,21),send(){},report(){},
    async run(_,due){
      const first=h.ctx.runMaa("定时",due),second=h.ctx.runMaa("定时",due);
      const following=h.ctx.runMaa("定时");
      responses.push(...await Promise.all([first,second,following]));
      return responses[0];
    }
  });
  await scheduler.tick();await h.run('maaQueue.stop("drain")');
  assert.equal(failed,true);
  assert.equal(responses[0].id,responses[1].id);
  assert.notEqual(responses[0].id,responses[2].id);
  const saved=JSON.parse(fs.readFileSync(file));
  assert.equal(saved.dailyReceipts.length,1);
  assert.deepEqual(saved.history.map(r=>r.id),[responses[2].id,responses[0].id]);
  assert.equal(h.calls.length,2);
});

test("跨日重启修复昨日已受理的启动标记，今天的同名轮次仍正常执行",async t=>{
  const h=host(t),target=path.join(h.live,"daily.py");
  const row={id:"midnight",at:"21:00",enabled:true,target};
  const file=write(h.layout.system,"daily.json",[row]);
  const initial=scheduleHarness(h,()=>new Date(2026,11,23,21));
  await initial.tick();await h.run('maaQueue.stop("drain")');
  const firstId=initial.list()[0].roundId;
  fs.writeFileSync(file,JSON.stringify([{...row,last:"2026-12-23",status:"正在启动"}]));
  h.run("maaQueue=createMaaQueue()");
  let hour=0;
  const next=scheduleHarness(h,()=>new Date(2026,11,24,hour));
  await next.tick();
  assert.equal(next.list()[0].roundId,firstId);
  assert.equal(next.list()[0].status,"已启动 21:00");
  assert.equal(h.calls.length,1);
  hour=21;await next.tick();await h.run('maaQueue.stop("drain")');
  assert.notEqual(next.list()[0].roundId,firstId);
  assert.equal(next.list()[0].last,"2026-12-24");
  assert.equal(h.calls.length,2);
});

const dailyPath="app/data/DailyReport/2026-12-24.json";
const reportWithOne={version:1,sessions:[{stage:"1-7",startTime:"2026-12-24T12:00:00Z",
  endTime:"2026-12-24T12:01:00Z",drops:{rock:2},times:1,rounds:1,sanity:6,
  medicinesUsed:0,expiringMedicinesUsed:0,stonesUsed:0}]};
function appInstall({src,live}){
  fs.appendFileSync(path.join(src,"worker.py"),"\n# reviewed update\n");
  write(live,"app/MAA.exe","mock local application");
  write(live,dailyPath,{version:1,sessions:[]});
}

for(const when of ["backup","moved","probe","external","protected","handoff"]){
  test("更新切换后仍能读取复制结束后写入的最新数据 · "+when,async t=>{
    let previous,changed=0;
    const h=host(t,{prepare:appInstall,sample(a,old){
      if(when==="probe"&&a.digest!==old.digest&&previous){
        write(previous,dailyPath,reportWithOne);changed++;
      }
      return {maa:{checked:["测试"]}};
    }});
    const target=h.publish(),external=write(h.layout.data("maa"),"reports.json",{auto:true});
    const mkdir=fs.mkdirSync,rename=fs.renameSync,unlink=fs.unlinkSync;
    t.mock.method(fs,"unlinkSync",file=>{
      const result=unlink(file);
      if(when==="handoff"&&file===path.join(h.layout.system,"pending-plugin-update.json")&&!changed++)
        write(previous,dailyPath,reportWithOne);
      return result;
    });
    t.mock.method(fs,"mkdirSync",(dir,...args)=>{
      if(when==="backup"&&path.basename(dir)==="state"&&!changed++){
        write(h.live,dailyPath,reportWithOne);
      }
      return mkdir(dir,...args);
    });
    t.mock.method(fs,"renameSync",(from,to)=>{
      const result=rename(from,to);
      if(from===h.live&&path.basename(to)==="code"){
        previous=to;
        if(when==="moved"){write(to,dailyPath,reportWithOne);changed++}
        if(when==="external"){fs.writeFileSync(external,'{"auto":false}');changed++}
        if(when==="protected"){write(to,"worker.py","not approved");changed++}
      }
      return result;
    });
    if(when==="protected"){
      await assert.rejects(h.change(target));
      assert.equal(h.run('enabled(registry.maa)'),false);
      assert.equal(h.calls.length,0);
    }else{
      await assert.rejects(h.change(target),/运行数据|数据.*变化|数据.*改变/);
      assert.equal(read(h.live).digest,h.old.digest);
      if(when==="external")assert.equal(JSON.parse(fs.readFileSync(external)).auto,false);
      else assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.live,dailyPath))),reportWithOne);
      assert.equal((await h.dev({op:"versions"})).backups.length,0);
    }
    assert.ok(changed);
  });
}

for(const local of [false,true]){
  test("同一发布包不能重复安装，同版本号的不同代码仍可部署 · 本机应用 "+local,async t=>{
    const h=host(t,{prepare:local?appInstall:({src})=>fs.appendFileSync(path.join(src,"worker.py"),"\n# build 2\n")});
    const target=h.publish();
    await h.change(target);
    if(local)write(h.live,dailyPath,reportWithOne);
    const initial=h.run("maaQueue"),before=h.prompts();
    await assert.rejects(h.change(target),/已经是这一版本/);
    assert.equal(h.prompts(),before);
    assert.equal(h.run("maaQueue"),initial);
    const v=await h.dev({op:"versions"});
    assert.equal(v.backups.length,1);
    assert.equal(v.reports.find(r=>r.key===target.key).installed,true);
    fs.appendFileSync(path.join(h.src,"worker.py"),"\n# build 3\n");
    const newer=h.publish();
    assert.equal(target.version,newer.version);
    await h.change(newer);
    assert.equal(h.prompts(),before+1);
    if(local)assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.live,dailyPath))),reportWithOne);
  });
}

for(const mode of ["normal","queue","revoked"]){
  test("双版本复核失败后重建主进程，只在旧版复核通过后放行 · "+mode,{timeout:6000},async t=>{
    let valid=false,samples=0;
    const h=host(t,{prepare:appInstall,sample(){
      samples++;
      return valid?{maa:{checked:["旧版"]}}:{maa:{error:"模拟配置异常"}};
    }});
    const journal=path.join(h.layout.system,"pending-plugin-update.json");
    await assert.rejects(h.change(h.publish()),/恢复未通过检查/);
    assert.equal(h.calls.length,0);
    assert.equal(samples,2);
    const first=h.restart();
    await first.recovery;
    await assert.rejects(first.ctx.runMaa("电脑"),/恢复|验证/);
    await assert.rejects(first.ctx.runMaa("定时"),/恢复|验证/);
    assert.equal(first.run('enabled(registry.maa)'),false);
    assert.equal(h.calls.length,0);
    assert.equal(samples,3);
    assert.equal(JSON.parse(fs.readFileSync(journal)).phase,"verifying");
    if(mode==="queue")write(h.layout.data("maa"),"maa-queue.json",{history:[],requests:[],pending:[]});
    if(mode==="revoked")write(h.layout.system,"enabled.json",{maa:false});
    valid=true;
    const second=h.restart();
    await second.recovery;
    if(mode!=="normal"){
      await assert.rejects(second.ctx.runMaa("电脑"));
      assert.equal(h.calls.length,0);
      assert.equal(second.run('enabled(registry.maa)'),false);
      if(mode==="revoked")assert.equal(JSON.parse(fs.readFileSync(path.join(h.layout.system,"enabled.json"))).maa,false);
      if(mode==="queue")assert.ok(fs.existsSync(journal));
      return;
    }
    assert.equal(samples,4);
    assert.equal(fs.existsSync(journal),false);
    await second.ctx.runMaa("电脑");
    await second.run("maaQueue").stop("drain");
    assert.deepEqual(h.calls.map(x=>x.digest),[h.old.digest]);
  });
}

for(const mode of ["revoked","replaced","queue","closed","empty","healthy"]){
  test("重启复核等待采样时保持隔离，并在放行前重新核对 · "+mode,async t=>{
    const start=Promise.withResolvers(),finish=Promise.withResolvers();
    let restarting=false;
    const h=host(t,{prepare:appInstall,sample(){
      if(!restarting)return {maa:{error:"未通过"}};
      start.resolve();return finish.promise;
    }});
    await assert.rejects(h.change(h.publish()),/恢复未通过/);
    restarting=true;
    const restored=h.restart();
    await start.promise;
    const file=path.join(h.layout.system,"pending-plugin-update.json");
    assert.equal(restored.run("enabled(registry.maa)"),false);
    assert.equal(restored.run('business.handlers.get("maa:setStage").available()'),false);
    await assert.rejects(restored.ctx.runMaa("电脑"),/验证|恢复/);
    if(mode==="revoked")write(h.layout.system,"enabled.json",{maa:false});
    if(mode==="replaced")fs.appendFileSync(path.join(h.live,"worker.py"),"\n# changed\n");
    if(mode==="queue")write(h.layout.data("maa"),"maa-queue.json",{pending:[],history:[],requests:[]});
    if(mode==="closed")restored.run("developer.close()");
    finish.resolve(mode==="empty"?{}:{maa:{checked:[]}});
    await restored.recovery;
    assert.equal(fs.existsSync(file),mode!=="healthy");
    assert.equal(restored.run("enabled(registry.maa)"),mode==="healthy");
    assert.equal(h.calls.length,0);
  });
}

test("手动回退使用最新日报和本机程序，发布文件相同的历史版本不能再次回退",async t=>{
  const h=host(t,{prepare:appInstall});
  await h.change(h.publish());
  write(h.live,dailyPath,reportWithOne);
  const old=(await h.dev({op:"versions"})).backups[0];
  await h.change({...old,rollback:true});
  assert.equal(read(h.live).digest,h.old.digest);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.live,dailyPath))),reportWithOne);
  const count=h.prompts();
  await assert.rejects(h.change({...old,rollback:true}),/已经是这一版本/);
  assert.equal(h.prompts(),count);
  assert.equal((await h.dev({op:"versions"})).backups.length,2);
});

test("独立备份后队列被换成合法空文件，重启仍按原请求记录复核",async t=>{
  const h=host(t,{prepare({live,src,layout}){
    appInstall({live,src});
    write(layout.data("maa"),"maa-queue.json",persisted);
  }});
  const queue=path.join(h.layout.data("maa"),"maa-queue.json");
  const copy=fs.copyFileSync,readFile=fs.readFileSync;
  let backed=false,swapped=false;
  t.mock.method(fs,"copyFileSync",(from,to,...args)=>{
    const result=copy(from,to,...args);
    if(from===queue)backed=true;
    return result;
  });
  t.mock.method(fs,"readFileSync",(file,...args)=>{
    if(backed&&!swapped&&file===path.join(h.live,"manifest.json")){
      swapped=true;
      write(h.layout.data("maa"),"maa-queue.json",{history:[],pending:[],requests:[]});
    }
    return readFile(file,...args);
  });
  await assert.rejects(h.change(h.publish()),/恢复未通过/);
  assert.ok(swapped);
  const failed=h.restart();
  await failed.recovery;
  assert.equal(failed.run("enabled(registry.maa)"),false);
  write(h.layout.data("maa"),"maa-queue.json",persisted);
  const ok=h.restart();
  await ok.recovery;
  assert.equal(ok.run("enabled(registry.maa)"),true);
  await assert.rejects(ok.run("maaQueue").submit({daily:true},{requestId:"request1"}),/重复/);
  assert.equal(h.calls.length,0);
});

test("启动时两份恢复记录冲突不放行，核对原件后只复核一次",async t=>{
  let samples=0;
  const h=host(t,{prepare:appInstall,sample(){
    return ++samples<=2?{maa:{error:"模拟失败"}}:{maa:{checked:[]}};
  }});
  await assert.rejects(h.change(h.publish()),/恢复未通过/);
  const file=path.join(h.layout.system,"pending-plugin-update.json");
  const raw=fs.readFileSync(file);
  const other=write(h.layout.system,"pending-maa-activation.json",{...JSON.parse(raw),key:require("node:crypto").randomUUID()});
  const blocked=h.restart();
  assert.match(blocked.run("approvalIssue"),/更新恢复/);
  await assert.rejects(blocked.ctx.runMaa("电脑"));
  assert.equal(blocked.run("enabled(registry.maa)"),false);
  assert.deepEqual(fs.readFileSync(file),raw);
  assert.equal(samples,2);
  fs.unlinkSync(other);
  await blocked.ctx.action("retryApprovals");
  await blocked.run("developer.recover()");
  assert.equal(blocked.run("enabled(registry.maa)"),true);
  assert.equal(samples,3);
  assert.equal(h.calls.length,0);
});

for(const rollback of [true,false]){
  test("MAA 更新等待后台补发回执，接管后保持同一轮结果 · "+(rollback?"回滚":"成功"),{timeout:5500},async t=>{
    const gate=Promise.withResolvers(),release=Promise.withResolvers();
    const probe=Promise.withResolvers();
    let probes=0,posts=0;
    const h=host(t,{prepare:({src})=>fs.appendFileSync(path.join(src,"worker.py"),"\n# new build\n"),
      async sample(a,old){
        probes++;
        await probe.promise;
        return a.digest!==old.digest&&rollback?{maa:{error:"模拟失败"}}:{maa:{checked:[]}};
      }});
    const row={id:"prior",title:"模拟自选",source:"电脑",started:Date.now()-1000,ended:Date.now(),
      status:"成功",report:"等待授权后发送"};
    const dir=h.layout.data("maa");
    write(dir,"maa-queue.json",{history:[row],requests:[],pending:[]});
    const file=write(dir,"reports.json",{auto:true,pendingRounds:[row]});
    const reports=require("../src/main/maa/maa-bark.cjs").service(h.layout,null,{
      authorized:()=>h.run("enabled(registry.maa)"),key:async()=>"mock",network:async()=>null,
      post:async()=>{posts++;gate.resolve();await release.promise}
    });
    h.ctx.injected=reports;
    h.run("maaReports=injected;maaQueue=createMaaQueue();resumeReports(maaQueue)");
    await gate.promise;
    const change=h.change(h.publish());
    const outcome=change.then(()=>null,e=>e);
    await delay(25);
    const before=probes;
    release.resolve();
    await reports.resume();
    probe.resolve();
    const answer=await outcome;
    if(rollback)assert.match(answer?.message||"",/采样失败/);
    else assert.equal(answer,null);
    await reports.resume();h.run("maaQueue.syncReports()");
    const state=JSON.parse(fs.readFileSync(file));
    assert.equal(posts,1);
    assert.equal(state.roundResults[0][1],"Bark 已接收");
    assert.equal(h.run("maaQueue.snapshot().history[0].report"),"Bark 已接收");
    assert.equal(h.calls.length,0);
    assert.equal(before,0);
  });
}

for(const outcome of ["ready","failed","edited"]){
  test("回滚后重启尚在复核，两个同分钟定时轮只在恢复后按序受理 · "+outcome,{timeout:5000},async t=>{
    const entered=Promise.withResolvers(),probe=Promise.withResolvers();
    let retry=false;
    const h=host(t,{prepare:appInstall,sample(){
      if(!retry)return {maa:{error:"未通过"}};
      entered.resolve();
      return probe.promise;
    }});
    await assert.rejects(h.change(h.publish()),/恢复未通过/);
    retry=true;
    const fresh=h.restart();
    await entered.promise;
    let seconds=55;
    const timer=require("../src/main/daily.cjs")({home:h.layout.system,
      now:()=>new Date(2026,11,24,21,0,seconds),send(){},report(){},
      run:(_,due)=>fresh.ctx.runMaa("定时",due)});
    for(let i=0;i<2;i++)timer.edit({op:"add",at:"21:00",target:path.join(h.live,"daily.py")});
    const waiting=timer.tick();
    await new Promise(setImmediate);
    assert.equal(h.calls.length,0);
    const count=fresh.run("heldSchedules.length");
    if(outcome==="edited")timer.edit({op:"toggle",id:timer.list()[0].id});
    seconds=65;
    probe.resolve(outcome==="failed"?{maa:{error:"仍不可用"}}:{maa:{checked:[]}});
    await fresh.recovery;
    await waiting;
    await timer.tick();
    const queue=fresh.run("maaQueue");
    if(queue)await queue.stop("drain");
    assert.equal(count,2);
    assert.equal(fresh.run("heldSchedules.length"),0);
    assert.equal(h.calls.length,outcome==="ready"?2:outcome==="edited"?1:0);
    if(queue){
      assert.deepEqual(queue.snapshot().history.map(r=>r.id).reverse(),
        timer.list().filter(task=>task.enabled).map(task=>task.roundId));
    }
    timer.close();
  });
}

test("手机目录重建仍能读回作业最近成功样本，停用后清除旧历史",async t=>{
  const h=host(t,{id:"homework"});
  const save=h.run("d=>recordSample(registry.homework,d,false,5)");
  const project=h.run("()=>business.read('homework',id=>memory[id])");
  const missing={widgets:{board:{message:"尚未同步",snapshotMissing:true}}};
  save(missing);
  assert.equal(project().lastSuccess,undefined);
  save({widgets:{board:{at:1,rows:[{title:"模拟作业",group:"未交"}]}}});
  const stamp=project().time;
  save(missing);
  save(missing);
  assert.equal(project().lastSuccess.data.pending,1);
  assert.equal(project().lastSuccess.time,stamp);
  const catalog=require("../packages/flyos-mobile/services/catalog.cjs").createCatalog(project,new Map());
  catalog.sync([h.run("registry.homework")]);
  const device={grants:catalog.authorize(catalog.status().plugins)};
  const reading=catalog.snapshot(device).plugins[0];
  assert.equal(reading.status,"stale");
  assert.equal(reading.updatedAt,stamp);
  assert.equal(reading.data.pending,1);
  await h.ctx.action("toggle","homework");
  assert.equal(h.run("memory.homework"),undefined);
  catalog.sync([]);
  assert.equal(catalog.snapshot(device).plugins.length,0);
});

for(const id of ["ai-quota","charger-monitor"]){
  for(const mode of ["host","verified","disabled","rollback"]){
    test("原生插件迁移到当前宿主 · "+id+" "+mode,async t=>{
      const h=host(t,{id,prepare:({live,layout})=>{
        const old=id==="ai-quota"?"overview.html":"app/history.py";
        fs.appendFileSync(path.join(live,old),"\nlegacy\n");
        write(layout.data(id),"handoff.json",{since:800,cooldown:42});
      }});
      if(mode==="disabled")h.run('saveApproval("'+id+'",false);scan()');
      const info=()=>h.run('list().find(p=>p.id==="'+id+'")');
      const current=read(sources(id));
      const meta=mode==="verified"?h.publish():(await h.dev({op:"versions"})).host;
      assert.equal(meta?.digest,current.digest);
      assert.equal(info().nativeMismatch,true);
      assert.equal(info().active,false);
      assert.equal(info().sidebar,false);
      assert.equal(info().aiQuota,false);
      assert.equal(info().widgets.length,0);
      assert.ok(info().problem.includes("宿主附带版"));
      fs.appendFileSync(path.join(h.src,"mobile/public/index.html"),"\n<!-- changed -->");
      await assert.rejects(h.change(h.publish()),/宿主/);
      assert.equal(h.prompts(),0);
      if(mode==="rollback"){
        const rename=fs.renameSync;
        let failed=false;
        t.mock.method(fs,"renameSync",(from,to)=>{
          if(!failed&&to===path.join(h.layout.system,"enabled.json")&&read(h.live).digest===current.digest){
            failed=true;
            throw Error("模拟切换失败");
          }
          return rename(from,to);
        });
        await assert.rejects(h.change(meta));
        assert.ok(failed);
        assert.equal(read(h.live).digest,h.old.digest);
        assert.equal(info().active,false);
        assert.equal((await h.dev({op:"versions"})).status.phase,"rolledBack");
      }else{
        await h.change(meta);
        assert.equal(read(h.live).digest,current.digest);
        assert.equal(info().nativeMismatch,false);
        assert.equal(info().active,mode!=="disabled");
        if(id==="charger-monitor")assert.equal(info().sidebar,mode!=="disabled");
        const [old]=(await h.dev({op:"versions"})).backups;
        assert.equal(old.digest,h.old.digest);
        await assert.rejects(h.change({...old,rollback:true}),/宿主/);
      }
      assert.equal(h.prompts(),1);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.layout.data(id),"handoff.json"))),{since:800,cooldown:42});
    });
  }
}

for(const mode of ["after","now","promote","background"]){
  test("普通插件刷新在活动提示和停用中区分后台采样 · "+mode,{timeout:5000},async t=>{
    const id="homework",entered=Promise.withResolvers(),release=Promise.withResolvers();
    let samples=0,signal;
    const h=host(t,{id,sample:async(a,old,layout,requestSignal)=>{
      signal=requestSignal;
      samples++;entered.resolve();await release.promise;
      return {widgets:{board:{rows:[]}}};
    }});
    if(mode==="background"||mode==="promote")await h.run('tick("homework")');
    else await h.ctx.action("refresh",id);
    await entered.promise;
    if(mode==="promote")await h.ctx.action("refresh",id);
    const activity=await h.ctx.action("activity");
    if(mode==="background"){
      assert.equal(activity.length,0);
      assert.equal(await h.ctx.action("disablePlugin",{id,mode:"idle"}),null);
      release.resolve();
      return;
    }
    assert.equal(activity[0]?.id,id);
    assert.equal((await h.ctx.action("disablePlugin",{id,mode:"idle"}))?.id,id);
    await h.ctx.action("refresh",id);
    assert.equal(samples,1);
    const job=h.run('pending.get("homework")');
    assert.equal(signal,job.controller.signal);
    const stopped=h.ctx.action("disablePlugin",{id,mode:mode==="now"?"now":"after"});
    await delay(0);
    assert.equal(!!job.controller?.signal.aborted,mode==="now");
    assert.ok(h.run('enabled(registry.homework)'));
    release.resolve();
    await stopped;
    assert.equal((await h.ctx.action("activity")).length,0);
    assert.equal(h.run('enabled(registry.homework)'),false);
    assert.equal(h.run('memory.homework'),undefined);
  });
}

test("手动刷新失败且日志被占用仍能完成停用",{timeout:5000},async t=>{
  const id="homework",release=Promise.withResolvers();
  const h=host(t,{id,sample:async()=>{await release.promise;throw Error("mock read error")}});
  const append=fs.appendFileSync;
  let blocked=0;
  t.mock.method(fs,"appendFileSync",(file,...args)=>{
    if(path.basename(file)==="plugins.log"){blocked++;throw Error("mock write error")}
    return append(file,...args);
  });
  await h.ctx.action("refresh",id);
  const stop=h.ctx.action("disablePlugin",{id,mode:"after"});
  await delay(0);
  release.resolve();
  await stop;
  assert.equal(blocked,1);
  assert.equal((await h.ctx.action("activity")).length,0);
  assert.equal(h.run('enabled(registry.homework)'),false);
});

for(const mode of ["stop-ai","stop-source","after","promote","revoke","external","background"]){
  test("钱包采样绑定两个插件的授权和停用 · "+mode,{timeout:5000},async t=>{
    const started=Promise.withResolvers(),first=Promise.withResolvers();
    const rows=[],signals=[];
    const sample=async signal=>{
      signals.push(signal);
      started.resolve();
      if(signals.length===1)await first.promise;
      return {currency:"CNY",balance:signals.length===1?51:52,time:Date.now()};
    };
    sample.record=(_,data)=>{rows.push(data.balance);return data};
    const h=host(t,{id:"ai-quota",balance:sample});
    const id=mode==="stop-ai"?"ai-quota":"deepseek";
    const read=()=>h.run('business.read("ai-quota",key=>({digest:registry[key].digest}))');
    const permission=path.join(h.layout.system,"enabled.json");
    const original=fs.readFileSync(permission);
    const select=()=>h.ctx.action("mobileQuota",[{id:"deepseek",unit:"¥",value:77}]);
    await select();
    const result=h.ctx.action("wallet",{background:mode==="background"||mode==="promote"});
    await started.promise;
    if(mode==="promote")h.run('business.refreshSources("ai-quota")');
    const activity=await h.ctx.action("activity");
    if(mode==="background"){
      assert.equal(activity.length,0);
      await h.ctx.action("disablePlugin",{id,mode:"idle"});
    }else{
      for(const name of ["ai-quota","deepseek"]){
        assert.ok(activity.some(row=>row.id===name));
        assert.equal((await h.ctx.action("disablePlugin",{id:name,mode:"idle"})).id,name);
      }
    }
    assert.equal(signals.length,1);
    let stop;
    if(mode==="revoke"||mode==="external"){
      fs.writeFileSync(permission,"{}");
      if(mode==="revoke"){
        await h.ctx.action("retryApprovals");
        fs.writeFileSync(permission,original);
        await h.ctx.action("retryApprovals");
      }
    }else if(mode!=="background"){
      stop=h.ctx.action("disablePlugin",{id,mode:mode==="after"?"after":"now"});
      assert.ok((await h.ctx.action("wallet")).error);
      assert.equal(signals[0].aborted,mode!=="after");
    }
    first.resolve();
    const data=await result;
    await stop;
    if(mode==="after"){
      assert.deepEqual(rows,[51]);
    }else{
      assert.ok(data.error);
      assert.deepEqual(rows,[]);
    }
    assert.equal((await h.ctx.action("activity")).length,0);
    fs.writeFileSync(permission,original);
    await h.ctx.action("retryApprovals");
    await select();
    assert.equal(read().data.values[0],null);
    assert.equal((await h.ctx.action("wallet")).balance,52);
    assert.equal(read().data.values[0],52);
    assert.equal(signals.length,2);
  });
}

test("取消读取后停用保存失败也要向手机恢复原采样状态",{timeout:5000},async t=>{
  const gate=Promise.withResolvers();
  const h=host(t,{id:"homework",sample:()=>gate.promise});
  h.run('memory.homework={digest:registry.homework.digest,time:10,data:{widgets:{board:{rows:[]}}}}');
  const flags=[];
  t.mock.method(h.run("mobile"),"changed",id=>{if(id==="homework")flags.push(h.run('pending.has("homework")'))});
  const rename=fs.renameSync;
  t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===path.join(h.layout.system,"enabled.json"))throw Error("mock blocked permissions");
    return rename(from,to);
  });
  await h.ctx.action("refresh","homework");
  assert.equal(flags.at(-1),true);
  const stopped=h.ctx.action("disablePlugin",{id:"homework",mode:"now"});
  gate.resolve({widgets:{board:{rows:[{name:"must not be stored"}]}}});
  await assert.rejects(stopped,/mock blocked/);
  assert.ok(h.run("enabled(registry.homework)"));
  assert.equal(h.run("memory.homework.time"),10);
  assert.equal(flags.at(-1),false);
});

test("钱包从主进程发布成功时间，失败与过期桌面回传不能覆盖授权结果",async t=>{
  let now=Date.now(),fail=false;
  const sample=async()=>fail?{error:"mock"}:{currency:"CNY",balance:0,time:now};
  sample.record=(_,data)=>data;
  const h=host(t,{id:"ai-quota",balance:sample});
  const select=()=>h.ctx.action("mobileQuota",[{id:"deepseek",value:999,unit:"$",walletTime:now+1234}]);
  const read=()=>h.run('business.read("ai-quota",key=>({digest:registry[key].digest}))');
  await select();
  assert.equal(read().time,null);
  assert.equal((await h.ctx.action("wallet")).balance,0);
  await select();
  assert.equal(read().time,now);
  assert.equal(read().data.values[0],0);
  assert.equal(read().data.units[0],"¥");
  fail=true;
  assert.ok((await h.ctx.action("wallet")).error);
  assert.equal(read().time,now);
  assert.equal(read().data.failures[0],true);
  fail=false;
  now+=2000;
  await h.ctx.action("wallet");
  assert.equal(read().time,now);
  assert.equal(read().data.failures[0],false);
});

test("同一插件同时读取余额和周额度时，立即停用向两条读取都发出取消",{timeout:5000},async t=>{
  const signals=[],both=Promise.withResolvers();
  const wait=signal=>new Promise((_,reject)=>{
    signals.push(signal);
    signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
    if(signals.length===2)both.resolve();
  });
  const h=host(t,{id:"ai-quota",balance:wait,sample:(_,old,layout,signal)=>wait(signal)});
  const wallet=h.ctx.action("wallet");
  await h.ctx.action("refresh","deepseek");
  await both.promise;
  await h.ctx.action("disablePlugin",{id:"deepseek",mode:"now"});
  assert.ok((await wallet).error);
  assert.ok(signals.every(s=>s.aborted));
  assert.equal((await h.ctx.action("activity")).length,0);
});

test("已完成的余额快照也按两项授权隔离，新版本首次失败没有旧时间",async t=>{
  let ok=true;
  const sample=async()=>ok?{currency:"CNY",balance:51,time:Date.now()}:{error:"mock"};
  sample.record=(_,data)=>data;
  const h=host(t,{id:"ai-quota",balance:sample});
  const quota=()=>h.run('business.read("ai-quota",key=>({digest:registry[key].digest}))');
  await h.ctx.action("mobileQuota",[{id:"deepseek",unit:"¥"}]);
  await h.ctx.action("wallet");
  assert.equal(quota().data.values[0],51);
  assert.ok(quota().time);
  const dir=path.join(h.layout.plugins,"deepseek");
  const previous=read(dir);
  const manifest=JSON.parse(fs.readFileSync(path.join(dir,"manifest.json")));
  write(dir,"manifest.json",{...manifest,version:"2.0.1"});
  const next=read(dir);
  assert.notEqual(next.digest,previous.digest);
  write(h.layout.system,"enabled.json",{"ai-quota":h.old.digest,deepseek:next.digest});
  await h.ctx.action("retryApprovals");
  assert.equal(h.run("enabled(registry.deepseek)"),true);
  assert.equal(quota().data.values[0],null);
  assert.equal(quota().time,null);
  ok=false;
  assert.ok((await h.ctx.action("wallet")).error);
  assert.equal(quota().time,null);
  assert.equal(quota().data.failures[0],true);
});

for(const stop of [false,true]){
  test("自定义周额度来源结束后手机退出刷新 · "+(stop?"停用保存失败":"完成"),{timeout:5000},async t=>{
    const id="weekly-test",gate=Promise.withResolvers();
    const h=host(t,{id:"ai-quota",sample:()=>gate.promise});
    const dir=path.join(h.layout.plugins,id);
    write(dir,"manifest.json",{apiVersion:1,id,name:"模拟周额度",version:"1.0",
      widgets:[{id:"weekly",template:"progress",size:"4x1"}]});
    write(h.layout.system,"enabled.json",{"ai-quota":h.old.digest,[id]:read(dir).digest});
    h.run("readApprovals();scan()");
    assert.ok(h.run('list().find(p=>p.id==="weekly-test").quotaSource'));
    await h.ctx.action("mobileQuota",[{id,value:0}]);
    const states=[];
    t.mock.method(h.run("mobile"),"changed",key=>{
      if(key==="ai-quota")states.push(h.run('business.read("ai-quota",k=>({digest:registry[k].digest,refreshing:pending.has(k)})).refreshing'));
    });
    h.run('business.refreshSources("ai-quota")');
    const job=h.run('pending.get("weekly-test")');
    assert.ok(job.manual);
    const rename=fs.renameSync;
    t.mock.method(fs,"renameSync",(from,to)=>{
      if(to===path.join(h.layout.system,"enabled.json"))throw Error("mock blocked permissions");
      return rename(from,to);
    });
    const pending=stop?h.ctx.action("disablePlugin",{id,mode:"now"}):job.done;
    gate.resolve({widgets:{weekly:{value:0}}});
    if(stop)await assert.rejects(pending,/mock blocked/);
    else await pending;
    assert.equal(h.run('enabled(registry["weekly-test"])'),true);
    assert.deepEqual(states,[true,false]);
  });
}
