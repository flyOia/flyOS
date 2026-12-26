"use strict";

const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path"),vm=require("node:vm");
const {createRequire}=require("node:module");
const {randomUUID}=require("node:crypto");
const {initialize,paths}=require("../src/main/profile.cjs");
const {read}=require("../src/main/plugins.cjs");
const {copyCode,sources}=require("../src/main/devkit/fixtures.cjs");
const main=path.resolve(__dirname,"../src/main/main.cjs"),loader=createRequire(main);
const load=file=>JSON.parse(fs.readFileSync(file,"utf8"));
const save=(file,value)=>fs.writeFileSync(file,JSON.stringify(value));

function setup(t,{failures=0,raw,sandbox=false,missing=false,undo=true}={}){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-grant-read-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const layout=initialize(paths({bin:home,profile:path.join(home,"daily"),userData:path.join(home,"user"),
    appData:home,sandbox}));
  const file=path.join(layout.system,"enabled.json");
  const baseline=path.join(layout.system,"maa-authorized-files.json");
  const journal=path.join(layout.system,"pending-plugin-update.json");
  const installed={};
  for(const id of ["maa","ai-quota","hello"]){
    const dest=path.join(layout.plugins,id);
    copyCode(read(sources(id)),dest);
    installed[id]=read(dest);
  }
  const grants={maa:installed.maa.digest,"ai-quota":false,hello:false};
  if(!missing){
    if(raw===undefined)save(file,grants);
    else fs.writeFileSync(file,raw);
    save(baseline,{digest:installed.maa.digest,parts:installed.maa.parts});
    if(undo)save(baseline+".previous",null);
  }
  let count=0,prompts=0,remoteStarts=0,runs=0;
  const timers=new Set();
  const io={...fs,readFileSync(target,...args){
    if(target===file&&++count<=failures)throw Object.assign(Error("simulated file lock"),{code:"EBUSY"});
    return fs.readFileSync(target,...args);
  }};
  const modules={"fs":io,"node:fs":io,"./layout.cjs":layout,
    "./maa/maa-remote.cjs":()=>{remoteStarts++;return {}},
    "./maa/maa-bark.cjs":{service:()=>({async resume(){}})},
    "./maa/queue.cjs":{createQueue:options=>loader("./maa/queue.cjs").createQueue({...options,runner:{
      async run(){runs++;return {state:"success"}}
    }})},
    "./plugins.cjs":{...loader("./plugins.cjs"),sample:async()=>({})},
    electron:{app:{getPath:()=>layout.system,setPath(){},commandLine:{appendSwitch(){}},
      requestSingleInstanceLock:()=>false,quit(){}},protocol:{registerSchemesAsPrivileged(){}},
      dialog:{showMessageBox:async()=>{prompts++;return {response:1}}}}};
  const ctx=vm.createContext({__dirname:path.dirname(main),process:{env:{}},AbortController,Buffer,console,
    require:key=>modules[key]??loader(key),
    setTimeout(fn,ms){const timer={fn,ms};timers.add(timer);return timer},
    clearTimeout(timer){timers.delete(timer)}});
  const run=source=>vm.runInContext(source,ctx,{filename:main});
  run(fs.readFileSync(main,"utf8"));
  const start=()=>run("developer=createDeveloper();developer.recover();setupPlugins();scan()");
  const active=()=>Array.from(run("list().filter(p=>p.active).map(p=>p.id)"));
  function flushTimers(){
    let attempts=0;
    while(timers.size){
      assert.ok(++attempts<=5,"authorization retries must be bounded");
      const timer=timers.values().next().value;
      timers.delete(timer);
      timer.fn();
    }
    return attempts;
  }
  return {run,start,active,ctx,layout,file,grants,installed,journal,baseline,flushTimers,
    runs:()=>runs,remoteStarts:()=>remoteStarts,
    attempts:()=>count,prompts:()=>prompts,lock(reads=Infinity){failures=count+reads},unlock(){failures=0}};
}

for(const undo of [false,true]){
  test("首次读取 enabled.json 短暂占用保留停用偏好与 MAA 基线 · undo="+undo,async t=>{
    const h=setup(t,{failures:1,undo});
    h.start();
    assert.ok(h.attempts()>1);
    assert.deepEqual(h.active(),["maa"]);
    assert.deepEqual(load(h.file),h.grants);
    assert.equal(load(h.baseline).digest,h.grants.maa);
    assert.ok(await h.ctx.action("toggle","hello"));
    assert.deepEqual(load(h.file),{...h.grants,hello:h.installed.hello.digest});
    assert.equal(h.run("enabled(registry['ai-quota'])"),false);
    assert.equal(h.flushTimers(),0);
  });
}

test("启动授权持续不可读时暂停授权和恢复，读回有效数据后允许操作",async t=>{
  const h=setup(t,{failures:Infinity});
  const old=fs.readFileSync(h.file),original=fs.readFileSync(h.baseline);
  const hello=h.installed.hello;
  save(h.journal,{id:"hello",key:randomUUID(),active:false,hadData:false,
    old:{id:"hello",digest:hello.digest,version:hello.version,dataVersion:1}});
  h.start();
  assert.equal(h.flushTimers(),4);
  assert.deepEqual(h.active(),[]);
  assert.ok(h.run("list().every(a=>a.approvalUnavailable)"));
  assert.match(h.run("errors.join(' ')"),/enabled\.json/);
  assert.equal((await h.ctx.action("developer",{op:"list"})).items[0].health,"授权暂不可读");
  for(const [op,arg] of [["toggle","hello"],["toggle","ai-quota"],["import"],["revokeMaa"],
    ["disablePlugin",{id:"maa",mode:"idle"}],["developer",{op:"change",id:"hello"}],["retryApprovals"]]){
    await assert.rejects(h.ctx.action(op,arg),/enabled\.json/);
  }
  assert.throws(()=>h.run('saveApproval("hello",undefined)'),/enabled\.json/);
  assert.equal(h.prompts(),0);
  assert.equal(h.flushTimers(),0);
  assert.deepEqual(fs.readFileSync(h.file),old);
  assert.deepEqual(fs.readFileSync(h.baseline),original);
  assert.equal(load(h.baseline+".previous"),null);
  assert.equal(fs.existsSync(h.journal),true);
  assert.equal(h.run("maaAudit.history().length"),0);
  h.unlock();
  await h.ctx.action("retryApprovals");
  assert.deepEqual(h.active(),["maa"]);
  assert.equal(h.run("approvalIssue"),"");
  assert.deepEqual(load(h.file),h.grants);
  assert.equal(fs.existsSync(h.journal),false);
  assert.equal(fs.existsSync(h.baseline+".previous"),false);
  assert.ok(await h.ctx.action("toggle","hello"));
  assert.deepEqual(load(h.file),{...h.grants,hello:hello.digest});
});

test("授权恢复后按原摘要修复诊断基线，临时占用期间不提前消耗副本",t=>{
  const h=setup(t,{failures:4});
  const previous=load(h.baseline);
  save(h.baseline+".previous",previous);
  save(h.baseline,{digest:"a".repeat(64),parts:{}});
  h.start();
  assert.deepEqual(h.active(),[]);
  assert.deepEqual(load(h.baseline+".previous"),previous);
  assert.equal(load(h.baseline).digest,"a".repeat(64));
  assert.ok(h.flushTimers()>0);
  assert.deepEqual(load(h.baseline),previous);
  assert.deepEqual(h.active(),["maa"]);
});

test("授权内容不完整、有歧义或值类型不符时不采用任何部分，修复后重新加载",async t=>{
  for(const raw of ["{","null","[]",'{"ai-quota":true}','{"maa":"bad"}',
    '{"ai-quota":false,"ai-\\u0071uota":false}','{"hello":{},"ai-quota":false}']){
    const h=setup(t,{raw});
    h.start();
    h.flushTimers();
    assert.deepEqual(h.active(),[]);
    await assert.rejects(h.ctx.action("toggle","hello"),/enabled\.json/);
    assert.equal(fs.readFileSync(h.file,"utf8"),raw);
    assert.equal(load(h.baseline+".previous"),null);
    save(h.file,h.grants);
    h.run("scan()");
    assert.deepEqual(h.active(),["maa"]);
    assert.equal(load(h.baseline).digest,h.grants.maa);
  }
});

test("授权未读回时沙盒不会自行写入新插件授权",async t=>{
  const h=setup(t,{sandbox:true,failures:Infinity});
  h.start();
  assert.deepEqual(h.active(),[]);
  assert.deepEqual(load(h.file),h.grants);
  assert.equal(fs.existsSync(path.join(h.layout.plugins,"homework")),false);
  h.unlock();
  await h.ctx.action("retryApprovals");
  assert.equal(load(h.file)["ai-quota"],false);
  assert.equal(load(h.file).maa,h.grants.maa);
  assert.equal(h.run("enabled(registry.homework)"),true);
});

test("初次读取失败后文件消失不会被误判成新安装",async t=>{
  const h=setup(t,{failures:1,undo:false});
  fs.unlinkSync(h.file);
  h.start();h.flushTimers();
  assert.deepEqual(h.active(),[]);
  await assert.rejects(h.ctx.action("toggle","hello"),/enabled\.json/);
  assert.equal(fs.existsSync(h.file),false);
  save(h.file,h.grants);
  await h.ctx.action("retryApprovals");
  assert.deepEqual(h.active(),["maa"]);
});

test("首次初始化前出现已有授权文件时不覆盖原记录",t=>{
  const h=setup(t,{missing:true});
  save(h.file,h.grants);
  h.start();
  assert.deepEqual(load(h.file),h.grants);
  assert.deepEqual(h.active(),["maa"]);
});

test("有暂存授权、基线副本或更新日志时不能把授权文件缺失当成新安装",t=>{
  const h=setup(t,{missing:true});
  const permissions=require("../src/main/permissions.cjs");
  assert.equal(permissions.read(fs,h.file,true),null);
  for(const artifact of [h.file+".tmp",h.baseline+".previous",h.journal]){
    save(artifact,null);
    assert.throws(()=>permissions.read(fs,h.file,true),/enabled\.json/);
    assert.equal(fs.existsSync(h.file),false);
    fs.unlinkSync(artifact);
  }
});

test("从加载到初始化之间授权文件变化时重新确认已有授权",t=>{
  const h=setup(t);
  const changed={...h.grants,maa:false};
  save(h.file,changed);
  h.start();
  assert.deepEqual(h.active(),[]);
  assert.deepEqual(load(h.file),changed);
});

test("应用就绪时授权再次被占用，旧读数不会启动队列或触发恢复",async t=>{
  const h=setup(t);
  assert.equal(h.run("allowed.maa"),h.grants.maa);
  h.lock();
  h.run("maaRuntimeReady=true");
  h.start();
  assert.equal(h.flushTimers(),4);
  assert.deepEqual(h.active(),[]);
  assert.equal(h.run("maaQueue"),undefined);
  assert.equal(h.run("registry.maa && list().find(a=>a.id==='maa').canRevoke"),false);
  assert.equal(fs.existsSync(h.baseline+".previous"),true);
  assert.deepEqual(load(h.file),h.grants);
  h.unlock();
  await h.ctx.action("retryApprovals");
  assert.deepEqual(h.active(),["maa"]);
  const queue=h.run("maaQueue");
  assert.ok(queue);
  h.run("scan()");
  assert.equal(h.run("maaQueue"),queue);
  assert.equal(fs.existsSync(h.baseline+".previous"),false);
});

test("启用其他插件前再次核对磁盘，文件损坏、丢失或已撤权时不覆盖",async t=>{
  const h=setup(t);
  h.start();
  const original=fs.readFileSync(h.baseline);
  for(const changed of ["{",null,JSON.stringify({...h.grants,maa:false})]){
    if(changed===null)fs.unlinkSync(h.file);
    else fs.writeFileSync(h.file,changed);
    await assert.rejects(h.ctx.action("toggle","hello"),/enabled\.json/);
    assert.equal(h.run("enabled(registry.hello)"),false);
    assert.equal(fs.existsSync(h.file)?fs.readFileSync(h.file,"utf8"):null,changed);
    assert.deepEqual(fs.readFileSync(h.baseline),original);
  }
  // Reformatting or reordering the same map is harmless.
  save(h.file,Object.fromEntries(Object.entries(h.grants).reverse()));
  assert.ok(await h.ctx.action("toggle","hello"));
  assert.deepEqual(load(h.file),{...h.grants,hello:h.installed.hello.digest});
});

function startRuntime(h){
  const remote=path.join(h.layout.data("maa"),"remote.json");
  save(remote,{user:"mock",device:"local",port:19009});
  h.run("maaRuntimeReady=true");
  h.start();
  return remote;
}
for(const mode of ["recover","edited","timeout","disabled"]){
  test("定时到点时授权仍在启动重试，等待期间遵守最后选择 · "+mode,async t=>{
    const h=setup(t,{failures:Infinity});startRuntime(h);
    let due=true;
    const scheduled=h.ctx.runMaa("定时",()=>due);
    assert.equal(h.runs(),0);
    assert.equal(h.remoteStarts(),0);
    await assert.rejects(h.ctx.runMaa("电脑"),/enabled\.json/);
    if(mode==="edited")due=false;
    if(mode==="disabled")save(h.file,{...h.grants,maa:false});
    if(mode!=="timeout")h.unlock();
    h.flushTimers();
    if(mode==="recover")await scheduled;
    else await assert.rejects(scheduled,/授权|任务已更改/);
    if(mode==="timeout"){
      h.unlock();
      await h.ctx.action("retryApprovals");
    }
    await h.run('maaQueue.stop("drain")');
    assert.equal(h.runs(),Number(mode==="recover"));
    assert.equal(h.remoteStarts(),1);
  });
}
test("读取远程配置遇到占用，恢复前不启动服务，恢复后只启动一次",async t=>{
  const h=setup(t);
  const read=fs.readFileSync;let fail=true;
  t.mock.method(fs,"readFileSync",(file,...args)=>{
    if(fail&&String(file).endsWith("remote.json"))throw Object.assign(Error(),{code:"EBUSY"});
    return read(file,...args);
  });
  startRuntime(h);
  assert.equal(h.remoteStarts(),0);
  assert.equal(h.run("maaQueue"),undefined);
  const timer=h.ctx.runMaa("定时");
  fail=false;
  assert.equal(h.flushTimers(),1);
  await timer;
  await h.run('maaQueue.stop("drain")');
  h.run("scan();scan()");
  assert.equal(h.remoteStarts(),1);
  assert.equal(h.runs(),1);
});
for(const explicit of [true,false]){
  test("运行中撤销磁盘授权后首次下发前复核 · 手动读取="+explicit,async t=>{
    const h=setup(t);startRuntime(h);
    save(h.file,{...h.grants,maa:false});
    if(explicit)await h.ctx.action("retryApprovals");
    await assert.rejects(h.ctx.runMaa("定时"),/授权/);
    assert.equal(h.runs(),0);
    assert.equal(h.run("enabled(registry.maa)"),false);
    assert.equal(load(h.file).maa,false);
  });
}

test("远程配置损坏时中止版本切换，修复配置后重开队列可用",async t=>{
  const h=setup(t);
  const remote=path.join(h.layout.data("maa"),"remote.json");
  save(remote,{port:99999,user:"mock",device:"local"});
  h.run("maaRuntimeReady=true");h.start();h.flushTimers();
  assert.equal(h.remoteStarts(),0);
  const lab=initialize(paths({bin:h.layout.base,userData:h.layout.system,
    appData:path.dirname(h.layout.lab),sandbox:true}));
  const source=path.join(lab.plugins,"maa");
  copyCode(read(sources("maa")),source);
  fs.appendFileSync(path.join(source,"worker.py"),"\n# new version\n");
  const versions=loader("./devkit/versions.cjs").createVersions({layout:lab,root:lab.plugins});
  const meta=versions.publish("maa",source,read(source).digest,[],"只读配置检查");
  await assert.rejects(h.ctx.action("developer",{op:"change",id:"maa",key:meta.key,digest:meta.digest}),/remote\.json/);
  assert.equal(read(path.join(h.layout.plugins,"maa")).digest,h.grants.maa);
  assert.equal(fs.existsSync(h.journal),false);
  save(remote,{port:19009,user:"mock",device:"local"});
  await h.ctx.action("maaQueue",{op:"status"});
  await h.ctx.runMaa("定时");
  await h.run('maaQueue.stop("drain")');
  assert.equal(h.runs(),1);
  assert.equal(h.remoteStarts(),1);
});

for(const mode of ["normal","once","twice","timeout","edit","revoked","new-version"]){
  test("运行中定时复核授权短暂不可读，恢复前不下发，恢复后核对原任务与版本 · "+mode,async t=>{
    const h=setup(t);startRuntime(h);
    let seconds=0;
    const alerts=[],target=path.join(h.layout.plugins,"maa","daily.py");
    const timer=loader("./daily.cjs")({home:h.layout.system,send(){},
      report:(_,text)=>alerts.push(text),now:()=>new Date(2026,11,23,21,0,seconds),
      run:(_,due)=>h.ctx.runMaa("定时",due)});
    timer.edit({op:"add",at:"21:00",target});
    const queue=h.run("maaQueue");
    h.lock(mode==="normal"?0:mode==="once"?1:mode==="timeout"?Infinity:2);
    const first=timer.tick();
    if(!["normal","once"].includes(mode)){
      assert.equal(h.runs(),0);
      assert.ok(queue.busy());
      assert.equal(queue.snapshot().waiting.length,0);
      assert.equal(fs.existsSync(path.join(h.layout.data("maa"),"maa-queue.json")),false);
      await assert.rejects(h.ctx.runMaa("电脑"),/授权/);
      if(mode==="edit")timer.edit({op:"toggle",id:timer.list()[0].id});
      if(mode==="revoked")save(h.file,{...h.grants,maa:false});
      if(mode==="new-version"){
        const dir=path.dirname(target);
        fs.appendFileSync(path.join(dir,"worker.py"),"\n# different version\n");
        save(h.file,{...h.grants,maa:read(dir).digest});
      }
      assert.equal(h.flushTimers(),mode==="timeout"?4:1);
    }
    await first;
    if(mode==="timeout"){
      h.unlock();await h.ctx.action("retryApprovals");
    }
    seconds=10;await timer.tick();
    await queue.stop("drain");
    const expected=Number(["normal","once","twice"].includes(mode));
    assert.equal(h.runs(),expected);
    assert.equal(queue.snapshot().history.length,expected);
    assert.equal(alerts.length,1-expected);
    assert.equal(timer.list()[0].last,"2026-12-23");
    assert.equal(load(h.file)["ai-quota"],false);
  });
}
test("授权恢复后定时轮保持触发顺序，等待期间不消耗旧编号",async t=>{
  const h=setup(t);startRuntime(h);
  const q=h.run("maaQueue");
  h.lock();
  const submit=requestId=>q.submit({daily:true},{source:"定时",requestId});
  const a=submit("first-timer"),b=submit("later-timer");
  await assert.rejects(submit("first-timer"),/重复/);
  // Re-checking the first slot can itself cause a nested successful scan.
  // It must not release the second slot ahead of the first.
  const readFile=fs.readFileSync;let count=0;
  t.mock.method(fs,"readFileSync",(f,...args)=>{
    if(f===h.file&&++count===2)throw Object.assign(Error("second conflict"),{code:"EBUSY"});
    return readFile(f,...args);
  });
  h.unlock();h.flushTimers();
  const ids=(await Promise.all([a,b])).map(x=>x.id);
  await q.stop("drain");
  const saved=load(path.join(h.layout.data("maa"),"maa-queue.json"));
  assert.deepEqual(saved.requests,[["first-timer",ids[0]],["later-timer",ids[1]]]);
  assert.deepEqual(saved.history.map(row=>row.id),ids.reverse());
  assert.equal(h.runs(),2);
});

for(const timing of ["queued","saving"]){
  test("授权停用后重新启用同版，旧定时轮不能跨越已确认的撤权 · "+timing,{timeout:5000},async t=>{
    const h=setup(t);startRuntime(h);
    const q=h.run("maaQueue");
    const file=path.join(h.layout.data("maa"),"maa-queue.json");
    let fault=false;
    if(timing==="saving"){
      const rename=fs.renameSync;
      t.mock.method(fs,"renameSync",(from,to)=>{
        if(!fault&&to===file){
          fault=true;
          throw Object.assign(Error("busy"),{code:"EBUSY"});
        }
        return rename(from,to);
      });
    }
    const submitted=h.ctx.runMaa("定时");
    const outcome=submitted.then(a=>a,err=>err);
    save(h.file,{...h.grants,maa:false});
    assert.equal(h.run("recheckMaa()"),false);
    save(h.file,h.grants);
    assert.equal(h.run("recheckMaa()"),true);
    const result=await outcome;
    await q.stop("drain");q.resume();
    assert.equal(h.runs(),0);
    if(timing==="saving"){
      assert.ok(fault);
      assert.match(result.message,/授权/);
    }else{
      assert.ok(result.id);
      assert.equal(q.snapshot().history[0].status,"失败");
    }
    await h.ctx.runMaa("定时");
    await q.stop("drain");
    assert.equal(h.runs(),1);
  });
}
