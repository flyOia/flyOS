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
  t.after(()=>run("clearTimeout(maaTimer)"));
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

function mockRemote(h,allowed){
  const file=path.resolve(__dirname,"../src/main/maa/maa-remote.cjs"),load=createRequire(file);
  let handler;
  const ctx=vm.createContext({module:{exports:{}},Buffer,process:{env:{ProgramFiles:h.home}},
    require:key=>key==="node:http"?{createServer:fn=>{handler=fn;return {on(){},listen(){}}}}:
      key==="./maa-records.cjs"?{begin:()=>null}:load(key)});
  vm.runInContext(fs.readFileSync(file,"utf8")+'\nprobe=async()=>{vm="ready"}',ctx);
  const settings={user:"test",device:"demo",port:0};
  const remote=ctx.module.exports(settings,allowed,h.run("captureMaaGrant"));
  async function poll(){
    const req=Object.assign(require("node:stream").Readable.from([Buffer.from(JSON.stringify(settings))]),
      {method:"POST",url:"/maa/getTask",headers:{}});
    let reply;
    await handler(req,{writeHead(){},end:s=>{reply=JSON.parse(s)}});
    return reply.tasks;
  }
  return {remote,poll,ctx};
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
