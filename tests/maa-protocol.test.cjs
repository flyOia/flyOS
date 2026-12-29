"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),vm=require("node:vm");
const {createRequire}=require("node:module");
const child=require("node:child_process");
const {createQueue}=require("../src/main/maa/queue.cjs");

// Keep the real JSON protocol, queue, persistence and child process. Only
// the emulator/MAA boundaries and the clock inside the child are simulated.
for(const mode of ["cold","warm","adb-review","heartbeat","heartbeat-auth","heartbeat-timeout","before-start","unclaimed","lost","interrupted",
                   "manager-relative","adb-relative","plugin-change",
                   "scan-before","scan-success","scan-unknown","scan-failed","scan-expired"]){
  test("日常执行器管道与阶段定位 · "+mode,{timeout:20000},async t=>{
    const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-protocol-"));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    const layout={base:home,plugins:path.join(home,"plugins"),logs:path.join(home,"logs"),data:()=>path.join(home,"data")};
    const plugin=path.join(layout.plugins,"maa"),app=path.join(plugin,"app");
    fs.mkdirSync(app,{recursive:true});fs.mkdirSync(layout.data());
    for(const file of ["worker.py","manifest.json","open.py"])
      fs.copyFileSync(path.resolve(__dirname,"../packages/maa",file),path.join(plugin,file));
    const {read}=require("../src/main/plugins.cjs"),baseline=read(plugin);
    const temp=path.join(home,"temporary files");
    fs.mkdirSync(temp);
    let work;
    const file=path.resolve(__dirname,"../src/main/maa/maa-runner.cjs");
    const load=createRequire(file),env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith("FLYOS_")));
    function spawn(bin,args,opts){
      assert.equal(bin,"python");
      assert.equal(opts.env.FLYOS_MAA_PLUGIN,plugin);
      assert.equal(opts.env.FLYOS_MAA_DATA,layout.data());
      assert.equal(opts.env.FLYOS_MAA_LOGS,layout.logs);
      work=opts.cwd;
      return child.spawn(process.platform==="win32"?"python":"python3",
        ["-B","-X","utf8",path.join(__dirname,"maa-protocol-worker.py"),args.at(-1),mode],opts);
    }
    const ctx=vm.createContext({__dirname:path.dirname(file),process:{platform:"win32",env},
      module:{exports:{}},setTimeout,clearTimeout,require:key=>key==="node:child_process"?{...child,spawn}:
        key==="node:os"?{tmpdir:()=>temp}:load(key)});
    vm.runInContext(fs.readFileSync(file,"utf8"),ctx);
    const calls=[],steps=[];
    let timedOut=false,scanChecks=0;
    const remote={reserve:()=>({release(){calls.push("release")},async request(op,verify){
      calls.push(op);
      if(op==="online")return true;
      if(op==="heartbeat"){
        if(mode==="heartbeat-timeout"||mode==="heartbeat-auth")
          throw Object.assign(Error("test-private-error"),{reason:mode==="heartbeat-auth"?"auth":"reviewTimeout"});
        return mode==="heartbeat"?"远程任务运行中":"无远程任务";
      }
      if(op==="start"){
        if(mode==="scan-before"){
          timedOut=true;
          if(!await verify())throw Object.assign(Error("blocked"),{reason:"auth"});
          throw Error("unexpected registration");
        }
        assert.ok(await verify());
        return "test-private-id";
      }
      if(op==="status"){
        if(mode==="lost"||mode==="scan-unknown")throw Error("test-private-error");
        if(mode==="scan-failed")return "失败";
        if(mode==="scan-expired")return "已过期";
        return mode==="unclaimed"?"已过期":"已回执";
      }
      throw Error("unexpected request");
    }})};
    const reports={canScanRecruitment(){
      scanChecks++;
      timedOut=true; // The host times out during this check, after registration.
      return true;
    }};
    const runner=ctx.module.exports.windows({layout,remote,reports});
    runner.shutdown=async()=>{calls.push("shutdown");return true};
    const recheck=()=>{
      if(timedOut||read(plugin).digest!==baseline.digest)return false;
      const file=path.join(layout.data(),"state.json");
      if(!fs.existsSync(file))return true;
      const {message}=JSON.parse(fs.readFileSync(file));
      return !(mode==="adb-review"&&message.includes("ADB 已就绪")||
               mode==="before-start"&&message.includes("心跳已确认"));
    };
    const q=createQueue({layout,remote,runner,allowed:()=>true,recheck,runtimeTimedOut:()=>timedOut,
      changed:()=>{const s=q.snapshot().current?.step;if(s)steps.push(s)}});
    await q.submit({daily:true});await q.stop("drain");
    const [row]=q.snapshot().history;
    const expected={
      "adb-review":/ADB 就绪后复核.*授权/,
      "plugin-change":/ADB 就绪后复核.*授权/,
      heartbeat:/心跳.*未确认/,
      "heartbeat-auth":/等待远程心跳.*授权已变化/,
      "heartbeat-timeout":/等待远程心跳.*复核超时.*未下发/,
      "before-start":/下发前复核.*授权/,
      unclaimed:/等待领取.*领取超时/,
      lost:/等待领取.*回执/,
      interrupted:/等待领取.*未返回完整结果/,
      "scan-before":/登记 LinkStart.*复核超时.*本轮未下发/,
      "scan-unknown":/未收到执行回执.*公招识别复核超时/,
      "scan-failed":/远程执行失败.*公招识别复核超时/,
      "scan-expired":/领取超时.*公招识别复核超时/
    }[mode];
    assert.equal(row.status,["lost","interrupted","scan-unknown"].includes(mode)?"未确认":expected?"失败":"成功",JSON.stringify(row));
    if(expected)assert.match(row.detail,expected);
    if(mode.startsWith("scan-")){
      const before=mode==="scan-before";
      assert.equal(scanChecks,before?0:1);
      assert.equal(calls.filter(x=>x==="status").length,before?0:1);
      if(!before){
        assert.match(row.detail,/公招识别复核超时/);
        assert.doesNotMatch(row.detail,/本轮未下发/);
        if(mode!=="scan-expired")assert.doesNotMatch(row.detail,/未下发/);
      }
    }
    assert.equal(row.closed,true);
    assert.equal(calls.filter(x=>x==="release").length,1);
    assert.equal(calls.filter(x=>x==="shutdown").length,1);
    assert.equal(calls.filter(x=>x==="start").length,["adb-review","plugin-change","before-start","heartbeat","heartbeat-auth","heartbeat-timeout"].includes(mode)?0:1);
    assert.equal(fs.existsSync(path.join(layout.data(),"launch.marker")),!["warm","adb-relative"].includes(mode));
    if(mode.endsWith("-relative")||mode==="plugin-change"){
      assert.ok(fs.existsSync(path.join(layout.data(),"tool.marker")));
      assert.equal(fs.existsSync(path.join(plugin,"tool.tmp")),mode==="plugin-change");
    }
    if(mode.endsWith("-relative")){
      assert.equal(fs.realpathSync(path.dirname(work)),fs.realpathSync(temp));
      assert.equal(fs.readFileSync(path.join(work,"tool.tmp"),"utf8"),"test");
      assert.equal(read(plugin).digest,baseline.digest);
    }else assert.equal(fs.existsSync(work),false);
    assert.ok(steps.includes("ADB 就绪后复核"));
    assert.doesNotMatch(JSON.stringify(row),/test-private/);
    const saved=JSON.parse(fs.readFileSync(path.join(layout.data(),"maa-queue.json")));
    assert.equal(saved.history[0].detail,row.detail);
  });
}

for(const mode of ["overlap","junction","unwritable","spawn","cleanup"]){
  test("临时工作目录失败隔离与下轮恢复 · "+mode,{timeout:20000},async t=>{
    const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-round-"));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true,maxRetries:4,retryDelay:100}));
    const layout={base:home,plugins:path.join(home,"plugins"),logs:path.join(home,"logs"),data:()=>path.join(home,"data")};
    const plugin=path.join(layout.plugins,"maa"),temp=path.join(home,"test tmp");
    fs.mkdirSync(path.join(plugin,"app"),{recursive:true});
    fs.mkdirSync(layout.data());fs.mkdirSync(temp);
    fs.copyFileSync(path.resolve(__dirname,"../packages/maa/worker.py"),path.join(plugin,"worker.py"));
    const alias=path.join(home,"linked");
    if(mode==="junction")fs.symlinkSync(plugin,alias,process.platform==="win32"?"junction":"dir");
    let first=true,releases=0,workers=0,shutdowns=0,starts=0,leased=false;
    const directories=[];
    const fault=()=>{throw Object.assign(Error("private-test-directory"),{code:"EACCES"})};
    const file=path.resolve(__dirname,"../src/main/maa/maa-runner.cjs"),load=createRequire(file);
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith("FLYOS_")));
    const mocks={
      "node:os":{tmpdir:()=>first&&mode==="overlap"?plugin:first&&mode==="junction"?alias:temp},
      "node:fs":{...fs,mkdtempSync(prefix){
        if(first&&mode==="unwritable")fault();
        const next=fs.mkdtempSync(prefix);directories.push(next);return next;
      },rmdirSync(dir){
        if(first&&mode==="cleanup")fault();
        return fs.rmdirSync(dir);
      }},
      "node:child_process":{...child,spawn(bin,args,opts){
        workers++;
        if(first&&mode==="spawn")fault();
        return child.spawn(process.platform==="win32"?"python":"python3",
          ["-B","-X","utf8",path.join(__dirname,"maa-protocol-worker.py"),args.at(-1),"warm"],opts);
      }},
    };
    const ctx=vm.createContext({__dirname:path.dirname(file),process:{platform:"win32",env},
      module:{exports:{}},setTimeout,clearTimeout,require:key=>mocks[key]??load(key)});
    vm.runInContext(fs.readFileSync(file,"utf8"),ctx);
    const remote={reserve(){
      assert.equal(leased,false);leased=true;
      return {release(){releases++;leased=false},async request(op,verify){
        if(op==="online")return true;
        if(op==="heartbeat")return "无远程任务";
        if(op==="start"){assert.ok(await verify());starts++;return "mock-id"}
        if(op==="status")return "已回执";
        throw Error("unexpected request");
      }};
    }};
    const runner=ctx.module.exports.windows({layout,remote});
    runner.shutdown=async()=>{shutdowns++;return true};
    const q=createQueue({layout,remote,runner,allowed:()=>true});
    await q.submit({daily:true});await q.stop("drain");
    const [row]=q.snapshot().history;
    const prepare=["overlap","junction","unwritable"].includes(mode);
    const ran=Number(mode==="cleanup");
    assert.equal(row.status,ran?"成功":"失败");
    if(prepare)assert.match(row.detail,/临时目录.*本轮未下发/);
    assert.doesNotMatch(row.detail,/private-test-directory|flyos-round-/);
    assert.deepEqual([workers,starts,shutdowns,releases],[prepare?0:1,ran,ran,1]);
    assert.equal(directories.length,prepare?0:1);
    if(!prepare)assert.equal(fs.existsSync(directories[0]),mode==="cleanup");
    first=false;q.resume();
    await q.submit({daily:true});await q.stop("drain");
    assert.equal(q.snapshot().history[0].status,"成功");
    assert.deepEqual([starts,shutdowns,releases,leased],[ran+1,ran+1,2,false]);
    assert.equal(new Set(directories).size,directories.length);
    assert.ok(!fs.existsSync(directories.at(-1)));
    assert.deepEqual(fs.readdirSync(plugin).sort(),["app","worker.py"]);
  });
}

test("单独启动沿用原入口，不预留队列或创建执行目录",async()=>{
  const file=path.resolve(__dirname,"../src/main/maa/maa-runner.cjs"),load=createRequire(file);
  const layout={base:"mock",plugins:path.resolve("plugins"),data:()=>"mock-data",logs:"mock-logs"};
  const plugin=path.join(layout.plugins,"maa");
  let opened=0,launched=0;
  const mocks={
    "node:os":{tmpdir(){assert.fail("standalone launch requested a queue directory")}},
    "node:child_process":{execFile(bin,args,opts,done){
      assert.equal(bin,"python");
      assert.equal(args.at(-1),path.join(plugin,"open.py"));
      assert.equal(opts.cwd,plugin);
      assert.equal(opts.env.FLYOS_MAA_PLUGIN,plugin);
      opened++;done(null,{});
    }},
    "./maa-remote.cjs":{launch:async()=>{launched++},shutdown:()=>assert.fail("unexpected shutdown")},
  };
  const ctx=vm.createContext({__dirname:path.dirname(file),process:{platform:"win32",env:{}},
    module:{exports:{}},require:key=>mocks[key]??load(key)});
  vm.runInContext(fs.readFileSync(file,"utf8"),ctx);
  const runner=ctx.module.exports.windows({layout,remote:{reserve(){assert.fail("unexpected queue reservation")}}});
  await runner.launch("vm");await runner.launch("maa");
  assert.deepEqual([opened,launched],[1,1]);
});
