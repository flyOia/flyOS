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
  const remote=ctx.module.exports(settings,allowed,h.run("captureMaaGrant"));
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
