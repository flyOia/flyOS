const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const vm = require("node:vm"), {createRequire} = require("node:module");
const {read} = require("../src/main/plugins.cjs");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const frame = "app/debug/oper/2026.12.23-12.12.16.357_raw.png";

function fixture(t,withConfig=false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "flyos-recheck-"));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const root = path.join(home, "plugins"), dir = path.join(root,"maa");
  const file = path.join(dir, frame), grants = path.join(home, "enabled.json");
  fs.mkdirSync(path.dirname(file), {recursive:true});
  for (const key of ["manifest.json","worker.py","open.py","daily.py"])
    fs.copyFileSync(path.resolve(__dirname,"../packages/maa",key), path.join(dir,key));
  if(withConfig){
    fs.mkdirSync(path.join(dir,"app/config"));
    fs.writeFileSync(path.join(dir,"app/config/gui.new.json"),JSON.stringify({
      Current:"Default",Gui:{},Configurations:{Default:{Command:"original",
        TaskQueue:[{$type:"MallTask",TaskType:"Mall",VisitFriendsLastTime:"2026/12/22 00:00:00"}]}}
    }));
  }
  const {digest, parts} = read(dir);
  fs.writeFileSync(grants, JSON.stringify({maa:digest}));
  fs.writeFileSync(path.join(home,"maa-authorized-files.json"),JSON.stringify({digest,parts}));
  const main = path.resolve(__dirname,"../src/main/main.cjs"), loader = createRequire(main);
  const mocks = {
    electron:{protocol:{registerSchemesAsPrivileged(){}},app:{
      getPath:()=>home,requestSingleInstanceLock:()=>false,quit(){}}},
    "./layout.cjs":{base:home,system:home,plugins:root,data:()=>home,logs:home},
  };
  const ctx = vm.createContext({__dirname:path.dirname(main), process:{env:{}},
    require:k=>mocks[k]??loader(k),setTimeout,clearTimeout,console});
  const run = text => vm.runInContext(text,ctx);
  run(fs.readFileSync(main,"utf8"));
  run("scan()");
  t.after(()=>run("clearTimeout(maaTimer);clearTimeout(approvalTimer)"));
  assert.ok(run("enabled(registry.maa)"));
  return {home,dir,file,grants,digest,run,check:()=>run("recheckMaa()")};
}

test("复核未变化的 MAA 不扫描其他插件、重启服务或触发战报补发", t => {
  const h = fixture(t);
  h.run("let effects=0; services={sync(){effects++}}; maaReports={resume(){effects++}}");
  const list = fs.readdirSync;
  let enumerated = 0;
  t.mock.method(fs,"readdirSync",(dir,...args)=>{
    if(dir===path.dirname(h.dir)) enumerated++;
    return list(dir,...args);
  });
  assert.ok(h.check());
  assert.ok(h.check());
  assert.equal(enumerated,0);
  assert.equal(h.run("effects"),0);
});

test("仅 MAA 的合法调试截图增删不影响授权，异常图片和相邻路径仍受保护",t=>{
  const h=fixture(t);
  fs.writeFileSync(h.file,png);
  assert.equal(read(h.dir).digest,h.digest);
  assert.ok(h.check());
  fs.writeFileSync(h.file,Buffer.concat([png,Buffer.from("extra")]));
  assert.equal(h.check(),false);
  assert.match(h.run("maaProblem()"),/PNG/);
  fs.unlinkSync(h.file);
  assert.ok(h.check());
  fs.writeFileSync(h.file+".exe",png);
  assert.equal(h.check(),false);
});

test("其他完整应用仍校验同名图片，MAA 的非法日期仍计入摘要",t=>{
  const h=fixture(t);
  const other=path.join(h.home,"other");
  fs.cpSync(h.dir,other,{recursive:true});
  const manifest=path.join(other,"manifest.json");
  fs.writeFileSync(manifest,JSON.stringify({...JSON.parse(fs.readFileSync(manifest)),id:"other"}));
  const initial=read(other).digest;
  fs.writeFileSync(path.join(other,frame),png);
  assert.notEqual(read(other).digest,initial);
  fs.writeFileSync(h.file.replace("12.23","02.30"),png);
  assert.notEqual(read(h.dir).digest,h.digest);
});

test("脚本属性读取失败没有运行文件的等待资格",t=>{
  const h=fixture(t), stat=fs.lstatSync;
  t.mock.method(fs,"lstatSync",(file,...args)=>{
    if(file===path.join(h.dir,"worker.py"))throw Object.assign(Error("private"),{code:"EBUSY",path:file});
    return stat(file,...args);
  });
  assert.equal(h.check(),false);
  assert.ok(h.run("registry.maa.invalid"));
  assert.ok(!h.run("registry.maa.runtimePending"));
  const reason=h.run("maaAudit.history()[0].reason");
  assert.match(reason,/worker\.py.*lstat.*EBUSY.*代次失效/);
  assert.doesNotMatch(reason,/private|flyos-recheck-/);
});

for (const method of ["lstatSync","readFileSync"]) {
  test("合法截图短暂占用只暂停 MAA，解锁后复核恢复 · "+method,t=>{
    const h=fixture(t);
    fs.writeFileSync(h.file,png);
    const real=fs[method];
    let once=true;
    t.mock.method(fs,method,(file,...args)=>{
      if(file===h.file&&once){once=false;throw Object.assign(Error("busy"),{code:"EBUSY"});}
      return real(file,...args);
    });
    assert.equal(h.check(),false);
    assert.equal(h.run("registry.maa.runtimePending"),true);
    assert.equal(h.run("enabled(registry.maa)"),false);
    assert.equal(h.check(),true);
    assert.equal(h.run("registry.maa.digest"),h.digest);
  });
}

for (const mode of ["protected","revoked","timeout"]) {
  test("截图属性受阻不能掩盖受保护文件变化、撤权或超时 · "+mode,t=>{
    const h=fixture(t),real=fs.lstatSync;
    fs.writeFileSync(h.file,png);
    t.mock.method(fs,"lstatSync",(file,...args)=>{
      if(file===h.file)throw Object.assign(Error("busy"),{code:"EBUSY"});
      return real(file,...args);
    });
    assert.equal(h.check(),false);
    assert.ok(h.run("registry.maa.runtimePending"));
    if(mode==="protected")fs.appendFileSync(path.join(h.dir,"worker.py"),"\n# changed");
    if(mode==="revoked")fs.writeFileSync(h.grants,"{}");
    if(mode==="timeout")h.run("maaWriteStarted.at-=4000");
    assert.equal(h.check(),false);
    assert.ok(!h.run("registry.maa.runtimePending"));
    if(mode==="protected")assert.match(h.run("maaProblem()"),/worker\.py/);
    if(mode==="timeout"){
      assert.match(h.run("maaProblem()"),/属性/);
      assert.ok(!h.run("maaProblem()").includes(h.home));
      assert.equal(h.check(),false);
      assert.ok(!h.run("registry.maa.runtimePending"));
    }
  });
}

// Use the production request handler with a mock transport and emulator.
// The heartbeat / dashboard can still be waiting for an older boot probe
// when the worker has already confirmed sys.boot_completed.
test("下发前不复用启动中的旧探测，重新确认 ADB 后才登记一次", async t=>{
  const home=fixture(t).home;
  const file=path.resolve(__dirname,"../src/main/maa/maa-remote.cjs"),load=createRequire(file);
  const stale=Promise.withResolvers();
  let handler,calls=0;
  const ctx=vm.createContext({module:{exports:{}},Buffer,process:{env:{ProgramFiles:home}},
    require:key=>key==="node:http"?{createServer:fn=>{handler=fn;return {on(){},listen(){}}}}:
      key==="./maa-records.cjs"?{begin:()=>null}:load(key),
    next:()=>++calls===1?stale.promise:Promise.resolve("ready")});
  vm.runInContext(fs.readFileSync(file,"utf8")+"\ninspect=next",ctx);
  const cfg={user:"mock",device:"mock",port:0};
  const api=ctx.module.exports(cfg,()=>true,()=>()=>"allow");
  async function poll(){
    const req=Object.assign(require("node:stream").Readable.from([Buffer.from(JSON.stringify(cfg))]),
      {method:"POST",url:"/maa/getTask",headers:{}});
    let tasks;
    await handler(req,{writeHead(){},end:s=>{tasks=JSON.parse(s).tasks}});
    return tasks;
  }
  await poll();
  await api();
  const lease=api.reserve();
  let checks=0;
  const start=lease.request("start",()=>{checks++;return true});
  stale.resolve("boot");
  const id=await start;
  assert.equal(calls,2);
  assert.equal(checks,1);
  assert.deepEqual(await poll(),[{id,type:"LinkStart"}]);
  assert.deepEqual(await poll(),[]);
  lease.release();
});

function mockRemote(h,allowed,begin=()=>null){
  const file=path.resolve(__dirname,"../src/main/maa/maa-remote.cjs"),load=createRequire(file);
  let handler;
  const ctx=vm.createContext({module:{exports:{}},Buffer,process:{env:{ProgramFiles:h.home}},
    require:key=>key==="node:http"?{createServer:fn=>{handler=fn;return {on(){},listen(){}}}}:
      key==="./maa-records.cjs"?{begin}:load(key)});
  vm.runInContext(fs.readFileSync(file,"utf8")+'\nprobe=async()=>{vm="ready"}',ctx);
  const settings={user:"test",device:"demo",port:0};
  const remote=ctx.module.exports(settings,allowed,h.run("captureMaaGrant"),h.run("globalThis.withMaaReview"));
  async function exchange(url,extra={}){
    const req=Object.assign(require("node:stream").Readable.from([Buffer.from(JSON.stringify({...settings,...extra}))]),
      {method:"POST",url,headers:{}});
    let status,reply;
    await handler(req,{writeHead(code){status=code},end:s=>{reply=JSON.parse(s)}});
    return {status,reply};
  }
  const poll=async()=>(await exchange("/maa/getTask")).reply.tasks;
  const report=async(task,payload)=>(await exchange("/maa/reportStatus",{task,status:"SUCCESS",payload})).status;
  return {remote,poll,report,ctx};
}

async function beginHeartbeat(lease,ctx){
  const entered=Promise.withResolvers();
  ctx.setTimeout=resume=>entered.resolve(resume);
  const result=lease.request("heartbeat");
  const wake=await Promise.race([entered.promise,result.then(()=>assert.fail("心跳提前结束"))]);
  return {result,wake};
}

// Move both host and HTTP clocks; never depend on a CI machine's timer precision.
for(const type of ["HeartBeat","LinkStart"]){
  for(const mode of ["early","late","repeat","grant","late-grant","expired"]){
    test("复核完成时间和远程领取时间分开计算 · "+type+" "+mode,{timeout:5000},async t=>{
      const h=fixture(t);
      const {remote,poll,report,ctx}=mockRemote(h,h.run("currentMaaGrant"));
      h.run("api=>{maaRemote=api}")(remote);
      const advance=simulatedClock(t,h,ctx);
      await poll();
      const lease=remote.reserve();
      t.after(()=>lease.release());
      const beat=type==="HeartBeat"?await beginHeartbeat(lease,ctx):null;
      if(!beat)await lease.request("start",h.check);
      const [{id}]=(await remote()).history;

      async function interrupt(at,until,grant=false){
        advance(at);
        let lock;
        if(grant){
          const read=fs.readFileSync;
          lock=t.mock.method(fs,"readFileSync",(file,...args)=>{
            if(file===h.grants)throw Object.assign(Error("busy"),{code:"EBUSY"});
            return read(file,...args);
          });
        }else fs.writeFileSync(h.file,png.subarray(0,25));
        assert.deepEqual(await poll(),[]);
        assert.ok(!h.run("currentMaaGrant()"));
        advance(until);
        if(lock)lock.mock.restore();else fs.writeFileSync(h.file,png);
        h.check();
        assert.ok(h.check());
      }
      await interrupt(20,mode.startsWith("late")?3220:200,mode.endsWith("grant"));
      if(mode==="repeat")await interrupt(2900,3780);
      advance(mode==="expired"?8001:4100);
      const tasks=await poll();
      const ok=!mode.startsWith("late")&&mode!=="expired";
      assert.deepEqual(tasks,ok?[{id,type}]:[]);
      assert.deepEqual(await poll(),[]);
      if(ok&&beat)assert.equal(await report(id,false),200);
      if(beat){
        beat.wake();
        if(mode.startsWith("late"))await assert.rejects(beat.result,{reason:"reviewTimeout"});
        else assert.equal(await beat.result,ok?"无远程任务":"已过期");
      }else assert.equal(await lease.request("status"),ok?"已下发":mode==="expired"?"已过期":"复核超时");
    });
  }
}

// Pause the worker at the point after ADB is ready where MAA has not
// yet picked up the preflight heartbeat. No sockets or wall-clock sleeps.
for(const mode of ["date","during-poll","busy","changed","script","timeout","regrant","released","expired"]){
  test("日常心跳在配置复核期间只属于原请求 · "+mode,{timeout:4000},async t=>{
    const h=fixture(t,true),cfg=path.join(h.dir,"app/config/gui.new.json");
    const {remote,poll,report,ctx}=mockRemote(h,h.run("currentMaaGrant"));
    h.run("api=>{maaRemote=api}")(remote);
    await poll();
    const lease=remote.reserve();
    t.after(()=>lease.release());
    const {result:heartbeat,wake}=await beginHeartbeat(lease,ctx);
    const {id,time}=(await remote()).history[0];
    const original=fs.readFileSync(cfg,"utf8");
    fs.writeFileSync(cfg,original.slice(0,-2));
    if(mode!=="during-poll")assert.equal(h.check(),false);
    assert.deepEqual(await poll(),[]);
    assert.ok(h.run("registry.maa.runtimePending&&!currentMaaGrant()"));
    if(mode==="timeout")h.run("maaWriteStarted.at-=4000");
    if(mode==="released")lease.release();
    if(mode==="regrant"){
      fs.writeFileSync(h.grants,"{}");assert.equal(h.check(),false);
      fs.writeFileSync(h.grants,JSON.stringify({maa:h.digest}));
    }
    if(mode==="script"){
      const f=path.join(h.dir,"worker.py"), prior=fs.readFileSync(f);
      fs.appendFileSync(f,"# changed");assert.equal(h.check(),false);
      fs.writeFileSync(f,prior);
    }
    fs.writeFileSync(cfg,mode==="changed"?original.replace("original","changed"):original.replace("2026/12/22","2026/12/23"));
    if(mode==="changed"||mode==="timeout"){
      assert.equal(h.check(),false);
      fs.writeFileSync(cfg,original);
    }
    assert.ok(h.check());
    if(mode==="expired")vm.runInContext("Date.now=()=>"+(time+8001),ctx);
    const tasks=await poll();
    if(["date","during-poll","busy"].includes(mode)){
      assert.deepEqual(tasks,[{id,type:"HeartBeat"}]);
      assert.equal((await remote()).history[0].time,time);
      assert.deepEqual(await poll(),[]);
      assert.equal(await report(id,mode==="busy"),200);
      wake();
      assert.equal(await heartbeat,mode==="busy"?"远程任务运行中":"无远程任务");
      if(mode!=="busy"){
        // A later LinkStart has its own review. Its clock starts afresh.
        h.run("Date.now=()=>"+(time+4000));
        vm.runInContext("Date.now=()=>"+(time+4000),ctx);
        const start=await lease.request("start",h.check);
        assert.deepEqual(await poll(),[{id:start,type:"LinkStart"}]);
      }
    }else{
      assert.deepEqual(tasks,[]);
      assert.equal(await report(id,false),404);
      wake();
      if(mode==="expired")assert.equal(await heartbeat,"已过期");
      else await assert.rejects(heartbeat,{reason:mode==="timeout"?"reviewTimeout":"auth"});
      if(mode!=="expired")await assert.rejects(lease.request("start",h.check));
    }
    assert.deepEqual(await poll(),[]);
  });
}

for(const mode of ["restore","revoke","release"]){
  test("已领取的心跳允许原请求收尾，失效后的回执不能交给下一轮 · "+mode,async t=>{
    const h=fixture(t,true),cfg=path.join(h.dir,"app/config/gui.new.json");
    const {remote,poll,report,ctx}=mockRemote(h,h.run("currentMaaGrant"));
    h.run("api=>{maaRemote=api}")(remote);
    await poll();
    const lease=remote.reserve();
    t.after(()=>lease.release());
    const {result:beat,wake}=await beginHeartbeat(lease,ctx);
    const [{id,type}]=await poll();
    assert.equal(type,"HeartBeat");
    const original=fs.readFileSync(cfg,"utf8");
    fs.writeFileSync(cfg,original.slice(0,-2));
    assert.equal(h.check(),false);
    if(mode==="release")lease.release();
    if(mode==="revoke"){
      fs.writeFileSync(h.grants,"{}");assert.equal(h.check(),false);
      fs.writeFileSync(h.grants,JSON.stringify({maa:h.digest}));
    }
    fs.writeFileSync(cfg,original);
    assert.ok(h.check());
    assert.deepEqual(await poll(),[]);
    if(mode==="restore"){
      assert.equal(await report(id,false),200);
      wake();
      assert.equal(await beat,"无远程任务");
    }else{
      assert.equal(await report(id,false),404);
      wake();
      await assert.rejects(beat,{reason:"auth"});
      lease.release();
      await remote({type:"HeartBeat"});
      const [fresh]=await poll();
      assert.equal(fresh.type,"HeartBeat");
      assert.notEqual(fresh.id,id);
      assert.equal(await report(fresh.id,false),200);
    }
  });
}

test("保留队列启动位置时，不恢复看板发起的查询或取图",async t=>{
  const h=fixture(t,true),cfg=path.join(h.dir,"app/config/gui.new.json");
  const {remote,poll}=mockRemote(h,h.run("currentMaaGrant"));
  h.run("api=>{maaRemote=api}")(remote);
  await poll();
  const lease=remote.reserve(),raw=fs.readFileSync(cfg,"utf8");
  t.after(()=>lease.release());
  await remote({type:"HeartBeat"});
  await remote({type:"CaptureImageNow"});
  fs.writeFileSync(cfg,raw.slice(0,-2));assert.equal(h.check(),false);
  fs.writeFileSync(cfg,raw);assert.ok(h.check());
  assert.deepEqual(await poll(),[]);
  assert.deepEqual(Array.from((await remote()).history,t=>t.state),["已取消","已取消"]);
});

for(const type of ["HeartBeat","CaptureImageNow","StopTask"]){
  for(const mode of ["ready","config","frame","script","revoked","timeout"]){
    test("看板指令在文件通知前轮询也须复核原授权 · "+type+" "+mode,async t=>{
      const h=fixture(t,true),{remote,poll,report,ctx}=mockRemote(h,h.run("currentMaaGrant"));
      h.run("api=>{maaRemote=api}")(remote);
      const advance=simulatedClock(t,h,ctx);
      await poll();
      const [task]=(await remote({type})).history;
      const {id}=task;
      if(mode!=="ready"){
        const frameWrite=mode==="frame"||mode==="timeout";
        const file=frameWrite?h.file:mode==="revoked"?h.grants:
          path.join(h.dir,mode==="script"?"worker.py":"app/config/gui.new.json");
        const original=frameWrite?png:fs.readFileSync(file);
        const changed={revoked:"{}",script:"# changed",config:original.subarray(0,-2)};
        // No scan or file notification between the write and the first poll.
        fs.writeFileSync(file,frameWrite?png.subarray(0,25):changed[mode]);
        assert.deepEqual(await poll(),[]);
        assert.equal(task.state,frameWrite?"等待领取":"已取消");
        assert.equal(await report(id,false),404);
        advance(mode==="timeout"?3200:200);
        fs.writeFileSync(file,original);
        if(mode==="timeout"){
          assert.deepEqual(await poll(),[]);
          assert.equal(task.state,"已取消");
        }
        if(mode!=="frame")assert.ok(h.check());
      }
      const delivered=mode==="ready"||mode==="frame";
      assert.deepEqual(await poll(),delivered?[{id,type}]:[]);
      assert.equal(task.state,delivered?"已下发":"已取消");
      assert.deepEqual(await poll(),[]);
      assert.equal(await report(id,png.toString("base64")),delivered?200:404);
      assert.equal(!!remote.snapshot(id),delivered&&type==="CaptureImageNow");
    });
  }
}

for(const mode of ["deny","timeout"]){
  test("看板指令复核明确失败时无需等待撤销通知 · "+mode,async t=>{
    const h=fixture(t),{remote,poll}=mockRemote(h,h.run("currentMaaGrant"));
    await poll();
    const [task]=(await remote({type:"StopTask"})).history;
    if(mode==="timeout"){
      fs.writeFileSync(h.file,png.subarray(0,25));
      assert.deepEqual(await poll(),[]);
      h.run("maaWriteStarted.at-=4000");
    }else fs.appendFileSync(path.join(h.dir,"worker.py"),"# changed");
    assert.deepEqual(await poll(),[]);
    assert.equal(task.state,"已取消");
  });
}

// Keep the real remote reservation from before ADB becomes ready. A short
// config rewrite must not grant access, nor cancel a still-valid reservation.
for(const mode of ["date","combined","command","script","timeout","regrant","registered"]){
  test("启动期间配置短写后核对原远程请求 · "+mode,async t=>{
    const h=fixture(t,true),cfg=path.join(h.dir,"app/config/gui.new.json");
    const {remote,poll}=mockRemote(h,h.run("currentMaaGrant"));
    h.run("api=>{maaRemote=api}")(remote);
    await poll();
    const lease=remote.reserve(),original=fs.readFileSync(cfg,"utf8"),script=path.join(h.dir,"worker.py");
    t.after(()=>lease.release());
    if(mode==="registered")await lease.request("start");
    let release;
    if(mode==="combined"){
      const dir=path.join(h.dir,"app","session"),list=fs.readdirSync;
      fs.mkdirSync(dir);
      const lock=t.mock.method(fs,"readdirSync",(p,...args)=>{
        if(p===dir)throw Object.assign(Error("busy"),{code:"EBUSY"});
        return list(p,...args);
      });
      assert.equal(h.check(),false);
      release=()=>lock.mock.restore();
    }
    fs.writeFileSync(cfg,original.slice(0,-2));
    assert.equal(h.check(),false);
    assert.ok(h.run("registry.maa.runtimePending&&!currentMaaGrant()&&!registry.maa.digest"));
    assert.deepEqual(await poll(),[]);
    assert.throws(()=>remote.reserve(),/不可用/);
    if(mode!=="registered")await assert.rejects(lease.request("start",h.check),{reason:"auth"});
    if(mode==="script"){
      const before=fs.readFileSync(script);
      fs.appendFileSync(script,"# protected change");
      assert.equal(h.check(),false);
      assert.ok(!h.run("registry.maa.runtimePending"));
      fs.writeFileSync(script,before);
    }
    if(mode==="regrant"){
      fs.writeFileSync(h.grants,"{}");h.check();
      fs.writeFileSync(h.grants,JSON.stringify({maa:h.digest}));
    }
    if(mode==="timeout")h.run("maaWriteStarted.at-=4000");
    release?.();
    fs.writeFileSync(cfg,mode==="command"?original.replace("original","edited"):original.replace("2026/12/22","2026/12/23"));
    const ok=h.check();
    if(mode==="timeout"||mode==="command"){
      assert.equal(ok,false);
      fs.writeFileSync(cfg,original);assert.ok(h.check());
    }else assert.ok(ok);
    if(mode==="date"||mode==="combined"){
      assert.ok(await lease.request("online"));
      const id=await lease.request("start",h.check);
      assert.deepEqual(await poll(),[{id,type:"LinkStart"}]);
    }else if(mode==="registered"){
      assert.equal(await lease.request("status"),"授权失效");
    }else await assert.rejects(lease.request("online"),{reason:"auth"});
    assert.deepEqual(await poll(),[]);
  });
}

for(const mode of ["date","revoked","expired","released","grant-busy","registered-grant-busy"]){
  test("配置写入与远程探测或授权读取交叠 · "+mode,async t=>{
    const h=fixture(t,true),file=path.join(h.dir,"app/config/gui.new.json");
    const {remote,poll,ctx}=mockRemote(h,h.run("currentMaaGrant"));
    h.run("api=>{maaRemote=api}")(remote);
    await poll();
    const lease=remote.reserve(),gate=Promise.withResolvers(),entered=Promise.withResolvers();
    t.after(()=>lease.release());
    const registered=mode==="registered-grant-busy";
    let start;
    if(registered)await lease.request("start");
    else{
      ctx.wait=()=>{entered.resolve();return gate.promise};
      vm.runInContext('probe=async()=>{await wait();vm="ready"}',ctx);
      start=lease.request("start",h.check);
      await entered.promise;
    }
    const raw=fs.readFileSync(file,"utf8"),readFile=fs.readFileSync;
    const busy=mode.endsWith("grant-busy")&&t.mock.method(fs,"readFileSync",(f,...args)=>{
      if(f===h.grants)throw Object.assign(Error(),{code:"EBUSY"});
      return readFile(f,...args);
    });
    fs.writeFileSync(file,raw.slice(0,-2));
    assert.equal(h.check(),false);
    assert.ok(h.run("registry.maa.runtimePending"));
    if(busy)busy.mock.restore();
    if(mode==="expired")h.run("maaWriteStarted.at-=4000");
    if(mode==="released")lease.release();
    if(mode==="revoked"){
      fs.writeFileSync(h.grants,"{}");h.check();
      fs.writeFileSync(h.grants,JSON.stringify({maa:h.digest}));
    }
    fs.writeFileSync(file,raw.replace("2026/12/22","2026/12/23"));
    h.check();assert.ok(h.check());
    gate.resolve();
    if(registered){
      assert.deepEqual(await poll(),[]);
      assert.equal(await lease.request("status"),"授权失效");
    }else if(mode==="date"||mode==="grant-busy"){
      const id=await start;
      assert.deepEqual(await poll(),[{id,type:"LinkStart"}]);
    }else await assert.rejects(start,{reason:"auth"});
    assert.deepEqual(await poll(),[]);
  });
}

// No loopback server, real account or native application is involved.
for(const mode of ["ready","partial","revoked","edited","reauthorized","expired","user","unclaimed","late-revoke","early-revoke","timer","late-frame","late-restored","directory","directory-expired","directory-changed"]){
  test("领取 LinkStart 时按原授权复核且不重复下发 · "+mode,async t=>{
    const h=fixture(t);
    const {remote,poll,ctx}=mockRemote(h,h.run("()=>enabled(registry.maa)"));
    await poll();
    const lease=remote.reserve(), id=await lease.request("start");
    if(mode==="user")await lease.request("stop");
    if(mode==="timer"||mode==="early-revoke")remote.revoke(mode==="timer");
    if(mode==="late-revoke"){
      assert.deepEqual(await poll(),[{id,type:"LinkStart"}]);
      remote.revoke();
    }
    if(mode==="unclaimed"){
      vm.runInContext("Date.now=()=>"+(Date.now()+9000),ctx);
    }
    if(mode==="revoked")fs.writeFileSync(h.grants,"{}");
    if(mode==="edited")fs.appendFileSync(path.join(h.dir,"worker.py"),"\n# changed");
    if(mode==="reauthorized"){
      fs.writeFileSync(h.grants,"{}");
      assert.equal(h.check(),false);
      fs.writeFileSync(h.grants,JSON.stringify({maa:h.digest}));
      assert.equal(h.check(),true);
    }
    if(mode==="late-frame"||mode==="late-restored"){
      // No getTask between the first incomplete read and its late recovery.
      h.run("api=>{maaRemote=api}")(remote);
      fs.writeFileSync(h.file,png.subarray(0,25));
      assert.equal(h.check(),false);
      h.run("maaWriteStarted.at-=4000");
      fs.writeFileSync(h.file,png);
      if(mode==="late-restored"){h.check();assert.ok(h.check());}
    }
    if(mode.startsWith("directory")){
      h.run("api=>{maaRemote=api}")(remote);
      const dir=path.join(h.dir,"app","temporary");
      fs.mkdirSync(dir);
      const list=fs.readdirSync;
      const lock=t.mock.method(fs,"readdirSync",(current,...args)=>{
        if(current===dir)throw Object.assign(Error("private"),{code:"ENOENT"});
        return list(current,...args);
      });
      assert.deepEqual(await poll(),[]);
      assert.equal(await lease.request("status"),"等待领取");
      if(mode==="directory-expired")h.run("maaWriteStarted.at-=4000");
      if(mode==="directory-changed")fs.writeFileSync(path.join(dir,"new.py"),"# modified");
      lock.mock.restore();
    }
    if(mode==="partial"||mode==="expired"){
      fs.writeFileSync(h.file,png.subarray(0,25));
      assert.deepEqual(await poll(),[]);
      if(mode==="expired"){
        h.run("maaWriteStarted.at-=4000");
        assert.deepEqual(await poll(),[]);
      }
      fs.writeFileSync(h.file,png);
    }
    assert.deepEqual(await poll(),["ready","partial","directory"].includes(mode)?[{id,type:"LinkStart"}]:[]);
    assert.deepEqual(await poll(),[]);
    const expected={ready:"已下发",partial:"已下发",directory:"已下发","directory-expired":"复核超时",
      "late-revoke":"已下发",expired:"复核超时","late-frame":"复核超时","late-restored":"复核超时",
      user:"已取消",timer:"复核超时",unclaimed:"已过期"};
    assert.equal(await lease.request("status"),expected[mode]||"授权失效");
    lease.release();
  });
}
function simulatedClock(t,h,ctx) {
  const start=Date.now();
  let now=start;
  const clock=()=>now;
  t.mock.method(Date,"now",clock);
  h.run("fn=>{Date.now=fn}")(clock);
  vm.runInContext("fn=>{Date.now=fn}",ctx)(clock);
  return ms=>{now=start+ms};
}

for(const type of ["HeartBeat","LinkStart"]){
  const modes=["grant-early","grant-late","grant-unseen","grant-overlap","revoke","revoke-fast",
    "final-read","final-late","slow-scan","slow-read"];
  if(type==="LinkStart")modes.push("slow-log");
  for(const mode of modes){
    test("旧任务交付前按首次受阻、最后授权及实际时间复核 · "+type+" "+mode,{timeout:5000},async t=>{
      const h=fixture(t);
      const {remote,poll,report,ctx}=mockRemote(h,h.run("currentMaaGrant"),()=>{
        if(mode==="slow-log")at(8040);
        return null;
      });
      h.run("api=>{maaRemote=api}")(remote);
      const at=simulatedClock(t,h,ctx);
      await poll();
      const lease=remote.reserve();
      t.after(()=>lease.release());
      const beat=type==="HeartBeat"?await beginHeartbeat(lease,ctx):null;
      if(!beat)await lease.request("start",h.check);
      const [{id}]=(await remote()).history;

      const read=fs.readFileSync,list=fs.readdirSync;
      const busy=()=>{throw Object.assign(Error("test file busy"),{code:"EBUSY"})};
      let expected;
      if(mode.startsWith("grant-")){
        at(500);
        const lock=t.mock.method(fs,"readFileSync",(f,...args)=>f===h.grants?busy():read(f,...args));
        assert.equal(h.check(),false);
        at(1500);
        if(mode==="grant-overlap")fs.writeFileSync(h.file,png.subarray(0,25));
        if(mode!=="grant-unseen")assert.deepEqual(await poll(),[]);
        lock.mock.restore();
        at(mode==="grant-early"?3600:4010);
        if(mode==="grant-overlap")fs.writeFileSync(h.file,png);
        h.check();assert.ok(h.check());
        expected=mode==="grant-early"?"allow":"timeout";
      }else{
        const slow=mode.startsWith("slow");
        at(slow?7990:500);
        let scanning=false;
        const scan=t.mock.method(fs,"readdirSync",(f,...args)=>{
          if(f===h.dir){
            scanning=true;
            if(mode.startsWith("revoke"))fs.writeFileSync(h.grants,"{}");
            if(mode==="slow-scan")at(8040);
          }
          return list(f,...args);
        });
        const last=t.mock.method(fs,"readFileSync",(f,...args)=>{
          if(f===h.grants&&scanning){
            if(mode.startsWith("final-"))return busy();
            if(mode==="slow-read")at(8040);
          }
          return read(f,...args);
        });
        const blocked=await poll();
        last.mock.restore();scan.mock.restore();
        assert.ok(scanning);
        assert.deepEqual(blocked,[]);
        if(mode.startsWith("revoke"))fs.writeFileSync(h.grants,JSON.stringify({maa:h.digest}));
        if(!slow){
          at(mode==="final-late"?3900:750);
          h.check();assert.ok(h.check());
        }
        expected=slow?"expired":mode==="final-read"?"allow":mode==="final-late"?"timeout":"deny";
      }
      if(expected!=="expired")at(mode==="revoke-fast"?1100:4200);
      const tasks=await poll();
      assert.deepEqual(tasks,expected==="allow"?[{id,type}]:[]);
      assert.deepEqual(await poll(),[]);
      if(beat){
        if(expected==="allow")assert.equal(await report(id,false),200);
        beat.wake();
        if(expected==="timeout"||expected==="deny")
          await assert.rejects(beat.result,{reason:expected==="timeout"?"reviewTimeout":"auth"});
        else assert.equal(await beat.result,expected==="expired"?"已过期":"无远程任务");
      }else assert.equal(await lease.request("status"),
        {allow:"已下发",deny:"授权失效",timeout:"复核超时",expired:"已过期"}[expected]);
    });
  }
}

for(const first of ["timeout","revoke"]){
  test("心跳先回执，执行器恢复后仍取原预约首次失效原因 · "+first,async t=>{
    const h=fixture(t);
    const {remote,poll,report,ctx}=mockRemote(h,h.run("currentMaaGrant"));
    h.run("api=>{maaRemote=api}")(remote);
    const at=simulatedClock(t,h,ctx);
    await poll();
    const lease=remote.reserve();
    t.after(()=>lease.release());
    const beat=await beginHeartbeat(lease,ctx);
    const [{id}]=await poll();
    assert.equal(await report(id,false),200);
    if(first==="revoke"){
      fs.writeFileSync(h.grants,"{}");assert.equal(h.check(),false);
      fs.writeFileSync(h.grants,JSON.stringify({maa:h.digest}));assert.ok(h.check());
    }
    fs.writeFileSync(h.file,png.subarray(0,25));assert.equal(h.check(),false);
    at(3500);
    fs.writeFileSync(h.file,png);assert.equal(h.check(),false);
    assert.ok(h.check());
    fs.writeFileSync(h.grants,"{}");assert.equal(h.check(),false);
    beat.wake();
    await assert.rejects(beat.result,{reason:first==="timeout"?"reviewTimeout":"auth"});
    assert.deepEqual(await poll(),[]);
  });
}

// Exercise both readers of enabled.json: a final check may fail inside the
// remote handler itself or while resuming reports during publication.
for(const type of ["HeartBeat","LinkStart"]){
  for(const mode of ["retry-revoked","retry-replaced","retry-ok","scan-timeout","scan-ok","report-busy","report-revoked"]){
    test("授权复查与普通扫描、战报恢复交叠 · "+type+" "+mode,{timeout:5000},async t=>{
      const h=fixture(t);
      const {remote,poll,report,ctx}=mockRemote(h,h.run("currentMaaGrant"));
      h.run("api=>{maaRemote=api}")(remote);
      const at=simulatedClock(t,h,ctx);
      await poll();
      const lease=remote.reserve();
      t.after(()=>lease.release());
      const beat=type==="HeartBeat"?await beginHeartbeat(lease,ctx):null;
      if(!beat)await lease.request("start",h.check);
      const [{id}]=(await remote()).history;
      const epoch=h.run("maaGeneration"), original=fs.readFileSync;
      let retry, blocked=false, failures=0;
      h.run("fn=>{setTimeout=fn}")((fn,ms)=>{
        if(ms===80)retry=fn;
        return {fn,ms};
      });
      t.mock.method(fs,"readFileSync",(f,...args)=>{
        if(f===h.grants&&blocked){
          failures++;
          throw Object.assign(Error("busy"),{code:"EBUSY"});
        }
        return original(f,...args);
      });
      const originalGrant=JSON.stringify({maa:h.digest});
      const disable=()=>fs.writeFileSync(h.grants,JSON.stringify({maa:false}));
      if(mode.startsWith("report-")){
        fs.writeFileSync(h.file,png.subarray(0,25));
        assert.deepEqual(await poll(),[]);
        fs.writeFileSync(h.file,png);
        h.run("resume=>{maaQueue={busy:()=>true}; maaReports={resume}}")(()=>{
          blocked=failures===0;
          h.run("currentMaaGrant()");
          blocked=false;
        });
      }else{
        // Fail the disk check *after* a successful package scan.
        const list=fs.readdirSync;
        const mark=t.mock.method(fs,"readdirSync",(dir,...args)=>{
          if(dir===h.dir)blocked=true;
          return list(dir,...args);
        });
        at(10);
        assert.deepEqual(await poll(),[]);
        mark.mock.restore();
      }
      if(mode.startsWith("report-")){
        at(10);
        assert.deepEqual(await poll(),[]);
      }
      assert.equal(failures,1);
      assert.equal(typeof retry,"function");
      if(mode.startsWith("scan-")){
        const list=fs.readdirSync;
        const slow=t.mock.method(fs,"readdirSync",(dir,...args)=>{
          if(dir===h.dir)at(1500);
          return list(dir,...args);
        });
        at(75);
        h.run("scan()");
        slow.mock.restore();
        assert.equal(h.run("currentMaaGrant()"),false);
        at(mode==="scan-timeout"?3400:3000);
        blocked=false;
        h.check();
      }else{
        blocked=false;
        if(mode.endsWith("revoked"))disable();
        const script=path.join(h.dir,"worker.py");
        const prior=original(script);
        if(mode==="retry-replaced"){
          fs.appendFileSync(script,"\n# replacement");
          fs.writeFileSync(h.grants,JSON.stringify({maa:read(h.dir).digest}));
        }
        at(90);retry();
        if(mode==="retry-replaced"){
          assert.ok(h.run("enabled(registry.maa)"));
          assert.notEqual(h.run("allowed.maa"),h.digest);
          fs.writeFileSync(script,prior);
        }
        fs.writeFileSync(h.grants,originalGrant);
        at(140);
      }
      assert.ok(h.check());
      const timeout=mode==="scan-timeout", rejected=mode.endsWith("revoked")||mode==="retry-replaced"||timeout;
      const tasks=await poll();
      assert.deepEqual(tasks,rejected?[]:[{id,type}]);
      assert.deepEqual(await poll(),[]);
      assert.equal(h.run("maaGeneration")===epoch,!rejected);
      if(beat){
        if(!rejected)assert.equal(await report(id,false),200);
        beat.wake();
        if(rejected)await assert.rejects(beat.result,{reason:timeout?"reviewTimeout":"auth"});
        else assert.equal(await beat.result,"无远程任务");
      }else assert.equal(await lease.request("status"),timeout?"复核超时":rejected?"授权失效":"已下发");
    });
  }
}

// The read at the start of a retry may succeed while the report-side
// authorization read at the end of that same scan is still blocked.
for(const mode of ["intermittent","deadline","exhausted"]){
  test("战报复查反复受阻时沿用首次时限和重试次数 · "+mode,{timeout:5000},async t=>{
    const h=fixture(t);
    const {remote,poll,ctx}=mockRemote(h,h.run("currentMaaGrant"));
    h.run("api=>{maaRemote=api}")(remote);
    const at=simulatedClock(t,h,ctx);
    await poll();
    const lease=remote.reserve();
    t.after(()=>lease.release());
    const id=await lease.request("start",h.check);
    const read=fs.readFileSync, timers=[];
    let reporting=false,blocked=true;
    h.run("fn=>{setTimeout=fn}")((fn,ms)=>{
      const timer={fn,ms};timers.push(timer);return timer;
    });
    t.mock.method(fs,"readFileSync",(f,...args)=>{
      if(reporting&&blocked&&f===h.grants)throw Object.assign(Error("busy"),{code:"EBUSY"});
      return read(f,...args);
    });
    h.run("resume=>{maaQueue={busy:()=>true};maaReports={resume}}")(()=>{
      reporting=true;
      try{h.run("currentMaaGrant()")}finally{reporting=false}
    });
    function retry(){
      const timer=timers.shift();
      assert.ok(timer,"读取受阻后应安排复核");
      timer.fn();
    }
    at(10);h.run("scan()");
    at(1400);retry();
    if(mode==="exhausted"){
      for(let i=0;i<3;i++)retry();
      assert.equal(timers.length,0);
    }
    blocked=false;
    at(mode==="deadline"?3400:2000);
    h.check();assert.ok(h.check());
    assert.deepEqual(await poll(),mode==="intermittent"?[{id,type:"LinkStart"}]:[]);
    assert.equal(await lease.request("status"),{intermittent:"已下发",deadline:"复核超时",exhausted:"授权失效"}[mode]);
    assert.deepEqual(await poll(),[]);
  });
}

test("战报授权重试耗尽后重复扫描只结算一次，完整恢复后开始新周期",t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.now()});
  const h=fixture(t),read=fs.readFileSync;
  h.run("clock=>{Date.now=clock}")(()=>Date.now());
  let reporting=false,blocked=true;
  t.mock.method(fs,"readFileSync",(file,...args)=>{
    if(reporting&&blocked&&file===h.grants)throw Object.assign(Error("private-message"),{code:"EBUSY"});
    return read(file,...args);
  });
  h.run("resume=>{maaQueue={busy:()=>true};maaReports={resume}}")(()=>{
    reporting=true;
    try{h.run("currentMaaGrant()")}finally{reporting=false}
  });
  for(let cycle=1;cycle<=2;cycle++){
    const start=Date.now(),original=h.run("maaGeneration");
    blocked=true;
    h.run("scan()");
    for(const ms of [80,240,600,1200]){
      assert.ok(h.run("approvalTimer && !enabled(registry.maa)"));
      t.mock.timers.tick(ms);
    }
    const retired=h.run("maaGeneration");
    assert.notEqual(retired,original);
    for(let i=0;i<3;i++)h.run("scan()");
    const history=h.run("maaAudit.history()");
    assert.equal(history.length,cycle);
    assert.match(history[0].reason,/enabled\.json.*重试耗尽.*原授权代次失效/);
    assert.equal(history[0].at,start);
    assert.equal(h.run("maaGeneration"),retired);
    assert.ok(h.run("!approvalTimer && !interruptedGrant && !enabled(registry.maa)"));
    blocked=false;
    h.run("scan()");
    assert.ok(h.run("enabled(registry.maa) && approvalAttempts===0"));
    assert.equal(h.run("maaGeneration"),retired);
  }
});

async function waitingClaim(t,type){
  const h=fixture(t,true);
  const {remote,poll,report,ctx}=mockRemote(h,h.run("currentMaaGrant"));
  h.run("api=>{maaRemote=api}")(remote);
  const at=simulatedClock(t,h,ctx);
  await poll();
  const lease=remote.reserve();
  t.after(()=>lease.release());
  const beat=type==="HeartBeat"?await beginHeartbeat(lease,ctx):null;
  if(!beat)await lease.request("start",h.check);
  const [{id}]=(await remote()).history;
  async function verify(tasks,expected){
    const ok=expected==="allow";
    assert.deepEqual(tasks,ok?[{id,type}]:[]);
    assert.deepEqual(await poll(),[]);
    if(beat){
      if(ok)assert.equal(await report(id,false),200);
      // If the heartbeat is still pending, let its own bounded retry loop
      // finish instead of leaving a failed assertion waiting for a timer.
      ctx.setTimeout=fn=>queueMicrotask(fn);
      beat.wake();
      if(ok)assert.equal(await beat.result,"无远程任务");
      else await assert.rejects(beat.result,{reason:expected});
    }else{
      assert.equal(await lease.request("status"),
        {allow:"已下发",auth:"授权失效",reviewTimeout:"复核超时"}[expected]);
    }
  }
  return {h,at,remote,lease,poll,verify};
}

for(const fault of ["目录","截图","目录与截图"])for(const edit of [true,false]){
  test("授权重试与整包复核交叠时监听配置，核对 LinkStart 领取 · "+fault+(edit?" 命令":" 访问日期"),async t=>{
    t.mock.timers.enable({apis:["setTimeout"]});
    const {h,at,poll,verify}=await waitingClaim(t,"LinkStart");
    const relative="app/config/gui.new.json",config=path.join(h.dir,relative);
    const original=fs.readFileSync(config,"utf8"),epoch=h.run("maaGeneration");
    const session=path.join(h.dir,"app/session"),read=fs.readFileSync,list=fs.readdirSync;
    fs.mkdirSync(session);
    fs.writeFileSync(h.file,png);
    let changed,blocked=true;
    t.mock.method(fs,"watch",(_dir,_options,fn)=>{changed=fn;return {on(){}}});
    h.run("watchPlugins()");
    t.mock.method(fs,"readFileSync",(file,...args)=>{
      if(blocked && (file===h.grants || file===h.file && fault.includes("截图")))
        throw Object.assign(Error("private-message"),{code:"EBUSY"});
      return read(file,...args);
    });
    t.mock.method(fs,"readdirSync",(dir,...args)=>{
      if(blocked && dir===session && fault.includes("目录"))
        throw Object.assign(Error("private-message"),{code:"EPERM"});
      return list(dir,...args);
    });
    assert.equal(h.check(),false);
    assert.ok(h.run("approvalTimer && interruptedGrant && registry.maa.runtimePending"));
    assert.ok(!h.run("enabled(registry.maa) || registry.maa.parts || registry.maa.digest || appCache.has(maaKey)"));
    fs.writeFileSync(config,edit?original.replace("original","private-command"):original.replace("2026/12/22","2026/12/23"));
    changed("change",path.join("maa",relative));
    const retired=h.run("maaGeneration")!==epoch;
    assert.ok(!h.run("enabled(registry.maa)"));
    at(20);t.mock.timers.tick(20);
    fs.writeFileSync(config,original);
    blocked=false;
    at(80);t.mock.timers.tick(60);
    assert.ok(h.run("enabled(registry.maa)"));
    await verify(await poll(),edit?"auth":"allow");
    assert.equal(retired,edit);
    const entries=h.run("maaAudit.history()").filter(e=>e.diff[0].file===relative);
    assert.equal(entries.length,Number(edit));
    if(edit)assert.match(entries[0].reason,/受保护配置变化.*原授权代次失效/);
    assert.doesNotMatch(JSON.stringify(entries),/private-|flyos-recheck-/);
  });
}

for(const [type,mode,expected] of [
  ["HeartBeat","recover","allow"],["HeartBeat","timeout","reviewTimeout"],
  ["HeartBeat","command","auth"],["LinkStart","recover","auth"],
]){
  test("配置读取受阻只保留原预约的心跳，不恢复已登记的启动指令 · "+type+" "+mode,{timeout:5000},async t=>{
    const {h,at,poll,verify,lease}=await waitingClaim(t,type);
    const file=path.join(h.dir,"app/config/gui.new.json"),raw=fs.readFileSync(file,"utf8");
    if(mode==="command")fs.writeFileSync(file,raw.replace("original","changed"));
    const stat=fs.lstatSync;
    let calls=0;
    const lock=t.mock.method(fs,"lstatSync",(f,...args)=>{
      if(f===file&&++calls===2)throw Object.assign(Error("private-message"),{code:"EBUSY"});
      return stat(f,...args);
    });
    at(10);
    assert.deepEqual(await poll(),[]);
    lock.mock.restore();
    assert.equal(calls,2);
    assert.equal(!!h.run("registry.maa.runtimePending"),mode!=="command");
    fs.writeFileSync(file,raw);
    at(mode==="timeout"?3210:200);
    if(mode==="timeout")assert.equal(h.check(),false);
    assert.ok(h.check());
    await verify(await poll(),expected);
    if(expected==="allow"){
      const id=await lease.request("start",h.check);
      assert.deepEqual(await poll(),[{id,type:"LinkStart"}]);
      assert.deepEqual(await poll(),[]);
    }
  });
}

// The file recovery, report resumption, and final read are one synchronous
// authorization decision. There is no successful handoff between these reads.
for(const type of ["HeartBeat","LinkStart"]){
  const sources=type==="HeartBeat"?["frame","config"]:["frame"];
  for(const source of sources)for(const pathToRead of ["scan","poll","handoff"]){
    for(const late of [false,true]){
      test("运行文件恢复交叠授权读取 · "+[type,source,pathToRead,late?"late":"on-time"].join(" "),{timeout:5000},async t=>{
        const {h,at,poll,verify}=await waitingClaim(t,type);
        const file=source==="config"?path.join(h.dir,"app/config/gui.new.json"):h.file;
        const bytes=source==="config"?fs.readFileSync(file):png;
        fs.writeFileSync(file,bytes.subarray(0,bytes.length-2));
        at(10);
        assert.equal(h.check(),false);
        const since=h.run("maaWriteStarted.at");
        fs.writeFileSync(file,bytes);
        const read=fs.readFileSync, list=fs.readdirSync;
        let busy=false,failures=0;
        const lock=t.mock.method(fs,"readFileSync",(f,...args)=>{
          if(busy&&f===h.grants){
            failures++;
            throw Object.assign(Error("test lock"),{code:"EBUSY"});
          }
          return read(f,...args);
        });
        const scan=t.mock.method(fs,"readdirSync",(dir,...args)=>{
          if(pathToRead==="handoff"&&dir===h.dir)busy=true;
          return list(dir,...args);
        });
        if(pathToRead!=="handoff"){
          h.run("resume=>{maaQueue={busy:()=>true};maaReports={resume}}")(()=>{
            busy=true;
            h.run("currentMaaGrant()");
            busy=false;
          });
        }
        at(3050);
        if(pathToRead==="scan")h.run("scan()");
        else assert.deepEqual(await poll(),[]);
        scan.mock.restore();lock.mock.restore();
        assert.equal(failures,1);
        const retained=h.run("maaWriteStarted?.at");
        at(late?3370:3140);
        h.check();assert.ok(h.check());
        at(4200);
        await verify(await poll(),late?"reviewTimeout":"allow");
        assert.equal(retained,since);
      });
    }
  }
}

for(const type of ["HeartBeat","LinkStart"])for(const mode of ["missing","not-directory","late"]){
  test("授权重读期间原插件目录不再存在 · "+type+" "+mode,{timeout:5000},async t=>{
    const {h,at,remote,lease,poll,verify}=await waitingClaim(t,type);
    const epoch=h.run("maaGeneration"),read=fs.readFileSync;
    const lock=t.mock.method(fs,"readFileSync",(f,...args)=>{
      if(f===h.grants)throw Object.assign(Error("busy"),{code:"EBUSY"});
      return read(f,...args);
    });
    at(10);assert.equal(h.run("currentMaaGrant()"),false);
    const aside=path.join(h.home,"aside");
    fs.renameSync(h.dir,aside);
    if(mode==="not-directory")fs.writeFileSync(h.dir,"placeholder");
    at(40);h.run("scan()");
    const retired=h.run("maaGeneration")!==epoch;
    if(mode==="not-directory")fs.unlinkSync(h.dir);
    fs.renameSync(aside,h.dir);
    lock.mock.restore();
    at(mode==="late"?3400:80);
    assert.ok(h.check());
    await verify(await poll(),"auth");
    assert.equal(retired,true);
    lease.release();
    const next=remote.reserve();
    t.after(()=>next.release());
    const nextId=await next.request("start",h.check);
    assert.deepEqual(await poll(),[{id:nextId,type:"LinkStart"}]);
    assert.deepEqual(await poll(),[]);
  });
}

for(const type of ["HeartBeat","LinkStart"]){
  for(const elapsed of [3199,3200]){
    test("领取前最后一次授权读取也计入原时限 · "+type+" "+elapsed,{timeout:5000},async t=>{
      const {h,at,poll,verify}=await waitingClaim(t,type);
      fs.writeFileSync(h.file,png.subarray(0,25));
      assert.equal(h.check(),false);
      fs.writeFileSync(h.file,png);
      at(3000);
      const read=fs.readFileSync, list=fs.readdirSync;
      let scanning=false;
      const scan=t.mock.method(fs,"readdirSync",(f,...args)=>{
        if(f===h.dir)scanning=true;
        return list(f,...args);
      });
      const delay=t.mock.method(fs,"readFileSync",(f,...args)=>{
        if(f===h.grants&&scanning)at(elapsed);
        return read(f,...args);
      });
      const tasks=await poll();
      scan.mock.restore();delay.mock.restore();
      await verify(tasks,elapsed>=3200?"reviewTimeout":"allow");
      if(elapsed>=3200)assert.match(h.run("maaAudit.history()[0].reason"),/复核超时.*代次失效/);
    });
  }
}

for(const type of ["HeartBeat","LinkStart"]){
  for(const mode of ["report","recheck","slow-grant","blocked-again","services"]){
    test("按最后一次有效授权和整包校验完成时间结算 · "+type+" "+mode,{timeout:5000},async t=>{
      const {h,at,poll,verify}=await waitingClaim(t,type);
      const epoch=h.run("maaGeneration");
      fs.writeFileSync(h.file,png.subarray(0,25));
      assert.equal(h.check(),false);
      const since=h.run("maaWriteStarted.at");
      fs.writeFileSync(h.file,png);
      const file=path.join(h.home,"reports.json"),read=fs.readFileSync;
      fs.writeFileSync(file,JSON.stringify({auto:false}));
      let resumed, inside=false, delayed=false, reads=0;
      if(mode==="services"){
        // There is no report read in this control. Service synchronization
        // happens after the package scan and cannot extend its duration.
        h.run("sync=>{services={sync,state(){}}}")(()=>{delayed=true;at(3330)});
      }else{
        const reports=require("../src/main/maa/maa-bark.cjs").service(h.run("layout"),null,{
          authorized:h.run("currentMaaGrant"),
          post:()=>assert.fail("unexpected post")
        });
        t.after(()=>reports.revoke());
        t.mock.method(fs,"readFileSync",(f,...args)=>{
          if(inside && f===h.grants){
            reads++;
            if(mode==="slow-grant")at(3200);
            if(mode==="blocked-again"&&delayed)throw Object.assign(Error("busy"),{code:"EBUSY"});
          }
          if(inside && f===file&&!delayed){
            assert.equal(reads,1);
            delayed=true;at(3330);
          }
          return read(f,...args);
        });
        h.run("resume=>{maaQueue={busy:()=>true};maaReports={resume}}")(()=>{
          if(resumed)return resumed;
          inside=true;
          try{
            resumed=reports.resume();
            if(mode==="blocked-again")assert.equal(h.run("currentMaaGrant()"),false);
            return resumed;
          }finally{inside=false}
        });
      }
      at(3000);
      if(mode==="recheck")h.check();
      else h.run("scan()");
      await resumed;
      assert.ok(delayed);
      if(mode==="blocked-again"){
        assert.equal(reads,2);
        assert.equal(h.run("maaWriteStarted?.at"),since,"授权再次受阻时须保留首次时刻");
        at(3460);h.check();assert.ok(h.check());
      }
      const timedOut=mode==="slow-grant"||mode==="blocked-again";
      at(4100);
      await verify(await poll(),timedOut?"reviewTimeout":"allow");
      assert.equal(h.run("maaGeneration")===epoch,!timedOut);
    });
  }
}
