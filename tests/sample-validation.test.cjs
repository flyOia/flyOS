"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {execFileSync}=require("node:child_process");
const {dayLoot}=require("../src/main/maa/maa-records.cjs");
const plugins=require("../src/main/plugins.cjs");

function temp(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-metrics-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function python(dir,script){
  const env={...process.env,APPDATA:dir,HOME:dir,USERPROFILE:dir,PYTHONOPTIMIZE:""};
  for(const key of Object.keys(env))if(key.startsWith("FLYOS_"))delete env[key];
  return execFileSync(process.platform==="win32"?"python":"python3",
    ["-B","-X","utf8",path.join(__dirname,script)],{env,cwd:dir,windowsHide:true,timeout:15000});
}

test("FlClash 真实采样入口在隔离数据库区分异常、未配置和零用量",t=>{
  python(temp(t),"sample-quota.py");
});

test("FlClash 兼容旧版失败提示，连续失败保留同一版本最后成功的时间",t=>{
  const vm=require("node:vm"),home=temp(t);
  const file=path.resolve(__dirname,"../src/main/main.cjs"),load=require("node:module").createRequire(file);
  const mocks={electron:{app:{getPath:()=>home,requestSingleInstanceLock:()=>false,quit(){}},
    protocol:{registerSchemesAsPrivileged(){}}},"./layout.cjs":{base:home,system:home,plugins:home,logs:home,data:()=>home}};
  let now=10;
  const ctx=vm.createContext({__dirname:path.dirname(file),require:k=>mocks[k]??load(k),clearTimeout,setTimeout,
    console,process:{env:{}},Date:class extends Date {static now(){return now}}});
  vm.runInContext(fs.readFileSync(file,"utf8"),ctx);
  function record(quota,digest="one"){
    now+=10;
    ctx.recordSample({id:"flclash",digest},{widgets:{quota}},false);
    return vm.runInContext("memory.flclash",ctx);
  }
  const zero=record({used:0,total:42,value:0});
  assert.equal(zero.data.error,undefined);
  for(const q of [{note:"暂时无法读取订阅信息"},{used:-1,total:42,value:0},{},{used:1,total:10,value:101}]){
    const latest=record(q);
    assert.ok(latest.data.error);
    assert.equal(latest.lastSuccess.time,zero.time);
    assert.equal(latest.lastSuccess.data.widgets.quota.used,0);
  }
  assert.equal(record({note:"当前配置未提供额度"}).data.error,undefined);
  assert.equal(record({used:1,total:10,value:10}).lastSuccess,undefined);
  assert.equal(record({note:"暂时无法读取订阅信息"},"different").lastSuccess,undefined);
});

const date="2026-12-23";
const session={stage:"1-7",times:2,sanity:12,rounds:2,medicinesUsed:1,expiringMedicinesUsed:0,
  stonesUsed:0,drops:{"30012":3},startTime:"2026-12-23T12:00:00+08:00",endTime:"2026-12-23T12:01:00+08:00"};
function report(t){
  const dir=temp(t),file=path.join(dir,"data/DailyReport",date+".json");
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const write=rows=>fs.writeFileSync(file,JSON.stringify({version:1,sessions:rows}));
  return {dir,file,write,read:()=>dayLoot(dir,date,false)};
}

test("日报缺失、已读空表、读取失败和恢复分别呈现",t=>{
  const h=report(t);
  assert.equal(h.read().reportStatus,"absent");
  h.write([]);
  assert.equal(h.read().reportStatus,"empty");
  h.write([session]);
  assert.equal(h.read().count,2);
  const read=fs.readFileSync;
  const fault=t.mock.method(fs,"readFileSync",(file,...args)=>{
    if(file===h.file)throw Object.assign(Error("locked"),{code:"EBUSY"});
    return read(file,...args);
  });
  const broken=h.read();
  assert.equal(broken.reportStatus,"unavailable");
  assert.equal(broken.unconfirmed,true);
  fault.mock.restore();
  assert.equal(h.read().count,2);
});

for(const [name,patch] of Object.entries({times:{times:-1},cost:{sanity:1.1},drop:{drops:{rock:-1}},
    medicine:{medicinesUsed:true},counter:{stonesUsed:2147483648},time:{endTime:"2026-12-23T08:00:00+08:00"}})){
  test("日报中任一会话异常不产生部分合计 · "+name,t=>{
    const h=report(t);
    h.write([session,{...session,...patch}]);
    const result=h.read();
    assert.equal(result.reportStatus,"invalid");
    assert.equal(result.unconfirmed,true);
    assert.deepEqual(result.items,[]);
  });
}
test("日报拒绝重复字段、截断和错误版本",t=>{
  const h=report(t);
  for(const raw of ['{"sessions":[],"sessions":[]}','{"sessions":[','{"version":2,"sessions":[]}']){
    fs.writeFileSync(h.file,raw);
    assert.equal(h.read().reportStatus,"invalid");
  }
});

test("指定关卡回调中数值异常时整轮未确认，不返回可累计的部分结果",t=>{
  python(temp(t),"sample-callbacks.py");
});

test("FlClash 历史用量、健康状态和恢复只采用成功样本",async t=>{
  const {createBusiness}=require("../src/main/business.cjs");
  const {createCatalog}=require("../packages/flyos-mobile/services/catalog.cjs");
  const {createCenter}=require("../src/main/devkit/center.cjs");
  const root=temp(t),plugin=plugins.read(path.resolve(__dirname,"../packages/flclash"));
  const api=createBusiness({root,sandbox:true,enabled:()=>true,trusted:()=>false,changed(){}});
  let sample,clock=Date.now()-1000;
  const catalog=createCatalog(id=>api.read(id,()=>sample),api.handlers);
  const center=createCenter({layout:{system:root,lab:root},root,registry:()=>({flclash:plugin}),
    memory:()=>sample,enabled:()=>true,approved:()=>true,interval:()=>30,failures:()=>""});
  const device={grants:[{id:"flclash",digest:plugin.digest,actions:[]}]};
  catalog.sync([plugin]);
  async function load(quota){
    const data=await api.sample(plugin,async()=>({widgets:{quota}}));
    sample={time:++clock,data,digest:plugin.digest,
      lastSuccess:data.error?(sample?.data.error?sample.lastSuccess:sample):undefined};
    catalog.update("flclash");
    const phone=catalog.snapshot(device).plugins[0];
    const health=(await center.command({op:"list"})).items[0];
    return {phone,health};
  }
  const failed={note:"暂时无法读取订阅信息",detail:"private"};
  const first=await load(failed);
  assert.equal(first.phone.status,"error");
  assert.equal(first.phone.updatedAt,null);
  assert.equal(first.health.health,"插件异常");
  assert.equal(first.health.time,undefined);
  const zero=await load({used:0,total:42,value:0});
  assert.equal(zero.phone.data.used,0);
  for(const q of [failed,{status:"error",note:"private"},{}]){
    const stale=await load(q);
    assert.equal(stale.phone.status,"stale");
    assert.equal(stale.phone.data.used,0);
    assert.equal(stale.phone.updatedAt,zero.phone.updatedAt);
    assert.equal(stale.health.time,zero.phone.updatedAt);
    assert.equal(stale.health.health,"插件异常");
    assert.ok(!JSON.stringify(stale).includes("private"));
  }
  const empty=await load({note:"当前配置未提供额度"});
  assert.equal(empty.phone.status,"ready");
  assert.equal(empty.phone.data.used,null);
  const restored=await load({status:"ready",used:5,total:10,value:50});
  assert.equal(restored.phone.data.used,5);
  assert.equal(restored.health.health,"正常");
  center.close();
});

for(const period of ["week","month"]){
  test("按游戏日拆分 GUI 和自选来源，排除未确认与损坏回执 · "+period,t=>{
    const {statistics}=require("../src/main/maa/maa-records.cjs");
    const home=temp(t),layout={plugins:home,data:()=>home};
    const dir=path.join(home,"maa","app","data","DailyReport");
    fs.mkdirSync(dir,{recursive:true});
    const noon=+new Date(2026,11,23,12);
    const when=delta=>new Date(noon+delta).toISOString();
    const daily={daily:true,started:noon,ended:noon+90000,status:"未确认"};
    const custom={started:noon,ended:noon+1000,status:"成功",stats:{stage:"1-7",count:4,sanity:24,medicine:0,stones:0,drops:{"30012":5}}};
    const history=[daily,custom,{...custom,status:"失败"},{...custom,status:"未确认"},
      {...custom,stats:{...custom.stats,medicine:-1}}];
    const file=path.join(dir,date+".json");
    fs.writeFileSync(file,JSON.stringify({version:1,sessions:[
      {...session,startTime:when(2000),endTime:when(50000)},
      {...session,startTime:when(120000),endTime:when(180000)}
    ]}));
    const compute=()=>statistics(layout,history,period,0,false,noon);
    let reads=0,blocked=false;
    const read=fs.readFileSync;
    t.mock.method(fs,"readFileSync",(f,...args)=>{
      if(f===file){
        reads++;
        if(blocked)throw Object.assign(Error("busy"),{code:"EBUSY"});
      }
      return read(f,...args);
    });
    const stats=compute();
    assert.equal(reads,1);
    assert.deepEqual([stats.guiCount,stats.customCount,stats.count,stats.sanity,stats.medicine],[2,4,6,36,1]);
    assert.deepEqual(stats.drops,[{name:"30012",qty:8}]);
    assert.equal(stats.excludedSessions,1);
    assert.equal(stats.invalidRuns,1);
    assert.deepEqual(stats.incompleteDays,[]);
    blocked=true;
    const partial=compute();
    assert.deepEqual(partial.incompleteDays,[date]);
    assert.equal(partial.count,4);
    blocked=false;
    assert.deepEqual(compute(),stats);
    assert.equal(reads,3);
  });
}

test("跨凌晨四点时只按相应游戏日读取，损坏文件与没有记录分开",t=>{
  const {statistics}=require("../src/main/maa/maa-records.cjs");
  const home=temp(t),layout={plugins:home,data:()=>home};
  const dir=path.join(home,"maa","app","data","DailyReport");
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,"2026-11-30.json"),JSON.stringify({sessions:[session]}));
  fs.writeFileSync(path.join(dir,"2026-12-01.json"),"{");
  const month=h=>statistics(layout,[],"month",0,false,+new Date(2026,11,1,h));
  assert.equal(month(3).guiCount,2);
  assert.deepEqual(month(3).incompleteDays,[]);
  assert.equal(month(4).guiCount,0);
  assert.deepEqual(month(4).incompleteDays,["2026-12-01"]);
});

test("替换发生在日报读取中时不使用旧文件，重读恢复到新内容",t=>{
  const h=report(t);
  h.write([session]);
  const read=fs.readFileSync;
  const fault=t.mock.method(fs,"readFileSync",(file,...args)=>{
    const raw=read(file,...args);
    if(file===h.file)h.write([]);
    return raw;
  });
  const result=h.read();
  assert.equal(result.reportStatus,"unavailable");
  assert.equal(result.count,null);
  assert.deepEqual(result.items,[]);
  fault.mock.restore();
  const zero=h.read();
  assert.equal(zero.reportStatus,"empty");
  assert.equal(zero.count,0);
});

test("会话作战零次却有掉落时不把物品计入总数",t=>{
  const h=report(t);
  h.write([{...session,times:0,rounds:0,sanity:0,medicinesUsed:0}]);
  const result=h.read();
  assert.equal(result.reportStatus,"invalid");
  assert.deepEqual(result.items,[]);
});

test("立即停用可取消正在读取的本机 HTTP 采样",async t=>{
  const controller=new AbortController();
  let request;
  t.mock.method(globalThis,"fetch",async(url,options)=>{
    request=options.signal;
    return new Promise((resolve,reject)=>{
      request.addEventListener("abort",()=>reject(request.reason),{once:true});
    });
  });
  const pending=plugins.sample({provider:{type:"http",url:"http://127.0.0.1:8787/sample"}},controller.signal);
  assert.equal(request.aborted,false);
  controller.abort();
  assert.equal(request.aborted,true);
  await assert.rejects(pending,{name:"AbortError"});
});
