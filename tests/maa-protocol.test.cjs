"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),vm=require("node:vm");
const {createRequire}=require("node:module");
const child=require("node:child_process");
const {createQueue}=require("../src/main/maa/queue.cjs");

// Keep the real JSON protocol, queue, persistence and child process. Only
// the emulator/MAA boundaries and the clock inside the child are simulated.
for(const mode of ["cold","warm","adb-review","heartbeat","before-start","unclaimed","lost","interrupted",
                   "scan-before","scan-success","scan-unknown","scan-failed","scan-expired"]){
  test("日常执行器管道与阶段定位 · "+mode,{timeout:20000},async t=>{
    const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-protocol-"));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    const layout={base:home,plugins:path.join(home,"plugins"),logs:path.join(home,"logs"),data:()=>path.join(home,"data")};
    const plugin=path.join(layout.plugins,"maa"),app=path.join(plugin,"app");
    fs.mkdirSync(app,{recursive:true});fs.mkdirSync(layout.data());
    fs.copyFileSync(path.resolve(__dirname,"../packages/maa/worker.py"),path.join(plugin,"worker.py"));
    const file=path.resolve(__dirname,"../src/main/maa/maa-runner.cjs");
    const load=createRequire(file),env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith("FLYOS_")));
    function spawn(bin,args,opts){
      assert.equal(bin,"python");
      return child.spawn(process.platform==="win32"?"python":"python3",
        ["-B","-X","utf8",path.join(__dirname,"maa-protocol-worker.py"),args.at(-1),mode],opts);
    }
    const ctx=vm.createContext({__dirname:path.dirname(file),process:{platform:"win32",env},
      module:{exports:{}},setTimeout,clearTimeout,require:key=>key==="node:child_process"?{...child,spawn}:load(key)});
    vm.runInContext(fs.readFileSync(file,"utf8"),ctx);
    const calls=[],steps=[];
    let timedOut=false,scanChecks=0;
    const remote={reserve:()=>({release(){calls.push("release")},async request(op,verify){
      calls.push(op);
      if(op==="online")return true;
      if(op==="heartbeat")return mode==="heartbeat"?"远程任务运行中":"无远程任务";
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
      if(timedOut)return false;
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
      heartbeat:/心跳.*未确认/,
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
    assert.equal(calls.filter(x=>x==="start").length,["adb-review","before-start","heartbeat"].includes(mode)?0:1);
    assert.equal(fs.existsSync(path.join(app,"launch.marker")),mode!=="warm");
    assert.ok(steps.includes("ADB 就绪后复核"));
    assert.doesNotMatch(JSON.stringify(row),/test-private/);
    const saved=JSON.parse(fs.readFileSync(path.join(layout.data(),"maa-queue.json")));
    assert.equal(saved.history[0].detail,row.detail);
  });
}
