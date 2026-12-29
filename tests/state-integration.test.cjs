"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {service}=require("../src/main/maa/maa-bark.cjs");

function fixture(t,overrides={}){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-handoff-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const file=path.join(home,"reports.json");
  fs.writeFileSync(file,JSON.stringify({auto:true,roundIds:["existing"]}));
  fs.mkdirSync(path.join(home,"maa"));
  const layout={data:()=>home,plugins:home,logs:home};
  const state={granted:true,capture:"mock",closed:0,posts:0};
  const deps={authorized:()=>state.granted,key:async()=>"mock",network:async()=>({}),
    publish:async()=>({url:"local",close(){state.closed++}}),
    post:async()=>{state.posts++},render:async()=>Buffer.from("preview"),...overrides};
  const reports=service(layout,{snapshot:id=>id===state.capture?Buffer.from("image"):null},deps);
  return {layout,home,file,state,deps,reports,send:()=>reports.action({op:"screen",id:"mock"})};
}

for(const phase of ["permission","expired","renewed","accepted"]){
  test("图片链接准备期间再次检查授权与原截图 · "+phase,async t=>{
    const start=Promise.withResolvers(),finish=Promise.withResolvers();
    const h=fixture(t);
    const share=h.deps.publish;
    h.deps.publish=async(...args)=>{start.resolve();await finish.promise;return share(...args)};
    const answer=h.send();
    await start.promise;
    if(phase==="permission")h.state.granted=false;
    if(phase==="expired")h.state.capture="changed";
    if(phase==="renewed"){
      h.state.granted=false;
      h.reports.revoke?.();
      h.state.granted=true;
    }
    finish.resolve();
    if(phase==="accepted"){
      assert.match(await answer,/Bark 已接收/);
      assert.equal(h.state.posts,1);
      h.reports.revoke?.();
      assert.equal(h.state.closed,1);
    }else{
      await assert.rejects(answer,/授权|过期|更换/);
      assert.equal(h.state.posts,0);
      assert.equal(h.state.closed,1);
    }
  });
}

test("战报文件暂存时外部修改，保留新开关和防重编号",async t=>{
  const h=fixture(t);
  const write=fs.writeFileSync;
  let staged=false;
  const external=JSON.stringify({auto:false,roundIds:["new","existing"]});
  t.mock.method(fs,"writeFileSync",(file,...args)=>{
    const result=write(file,...args);
    if(!staged&&typeof file==="string"&&file.startsWith(h.file+".")){
      staged=true;
      write(h.file,external);
    }
    return result;
  });
  await assert.rejects(h.reports.action({op:"auto",value:true}));
  assert.ok(staged);
  assert.equal(fs.readFileSync(h.file,"utf8"),external);
});

test("战报文件损坏时不允许从默认状态重置推送策略",async t=>{
  const h=fixture(t),raw='{"auto":false,"roundIds":[';
  fs.writeFileSync(h.file,raw);
  await assert.rejects(h.reports.action({op:"auto",value:true}));
  assert.equal(fs.readFileSync(h.file,"utf8"),raw);
});

test("服务已明确接收，最近记录保存失败也不把原请求判为发送失败",async t=>{
  const h=fixture(t),rename=fs.renameSync;
  let faults=0;
  t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===h.file&&!faults++)throw Object.assign(Error("locked"),{code:"EBUSY"});
    return rename(from,to);
  });
  assert.match(await h.send(),/Bark 已接收/);
  assert.equal(h.state.posts,1);
  assert.equal(h.state.closed,0);
  h.reports.revoke?.();
});

test("手机缓存落后一轮时，失败回退到同授权版本最近一次有效采样",()=>{
  const plugin=require("../src/main/plugins.cjs").read(path.resolve(__dirname,"../examples/mobile-demo"));
  const {createCatalog}=require("../packages/flyos-mobile/services/catalog.cjs");
  const {id,digest}=plugin;
  let sample={digest,time:1000,data:{value:1}};
  const catalog=createCatalog(()=>sample,new Map());
  catalog.sync([plugin]);
  const grants=catalog.authorize(catalog.status().plugins);
  const snapshot=()=>catalog.snapshot({grants}).plugins[0];
  assert.equal(snapshot().data.value,1);
  sample={digest,time:3000,data:{error:true},lastSuccess:{digest,time:2000,data:{value:0,private:"secret"}}};
  catalog.update(id);
  const stale=snapshot();
  assert.equal(stale.status,"stale");
  assert.equal(stale.updatedAt,2000);
  assert.deepEqual({...stale.data},{value:0});
  for(const lastSuccess of [{digest,time:500,data:{value:2}},{digest:"other",time:3000,data:{value:3}},
      {digest,time:3000,data:{private:"secret"}}]){
    sample.lastSuccess=lastSuccess;
    catalog.update(id);
    assert.deepEqual(snapshot(),stale);
  }
});

for(const mode of ["preparing","unclaimed","late","cached"]){
  test("同一 MAA 重新启用时旧截图和远程指令不可继续 · "+mode,async()=>{
    const file=path.resolve(__dirname,"../src/main/maa/maa-remote.cjs");
    const vm=require("node:vm"),load=require("node:module").createRequire(file);
    let handler;
    const wait=Promise.withResolvers();
    const ctx=vm.createContext({module:{},Buffer,process:{env:{ProgramFiles:os.tmpdir()}},wait:wait.promise,
      require:key=>key==="node:http"?{createServer:fn=>{handler=fn;return {listen(){},on(){}}}}:load(key)});
    vm.runInContext(fs.readFileSync(file,"utf8")+'\nprobe=async()=>{await wait;vm="ready"}',ctx);
    const settings={user:"demo",device:"fake",port:0};
    const api=ctx.module.exports(settings,()=>true,()=>()=>"allow");
    async function invoke(task){
      const data=task?{...settings,task,status:"SUCCESS",payload:"iVBORw0KGgo="}:settings;
      const body=require("node:stream").Readable.from([Buffer.from(JSON.stringify(data))]);
      Object.assign(body,{method:"POST",url:task?"/maa/reportStatus":"/maa/getTask",headers:{}});
      let reply,code;
      await handler(body,{writeHead:n=>code=n,end:s=>reply=JSON.parse(s)});
      return {tasks:reply.tasks,code};
    }
    await invoke();
    const send=api({type:"CaptureImageNow"});
    if(mode==="preparing")api.revoke?.();
    wait.resolve();
    if(mode==="preparing")return assert.rejects(send,/授权/);
    const id=(await send).history[0].id;
    if(mode!=="unclaimed")assert.equal((await invoke()).tasks[0].id,id);
    if(mode==="cached"){
      assert.equal((await invoke(id)).code,200);
      assert.ok(api.snapshot(id));
    }
    api.revoke?.();
    if(mode==="late")assert.equal((await invoke(id)).code,404);
    assert.equal((await invoke()).tasks.length,0);
    assert.equal(api.snapshot(id),null);
    const fresh=await api({type:"CaptureImageNow"});
    assert.equal((await invoke()).tasks[0].id,fresh.history[0].id);
  });
}

test("充电站同秒结束并重新排队，旧轮询不通知、不消耗新冷却",()=>{
  const env={...process.env,PYTHONOPTIMIZE:""};
  for(const key of Object.keys(env))if(key.startsWith("FLYOS_"))delete env[key];
  require("node:child_process").execFileSync(process.platform==="win32"?"python":"python3",
    ["-B","-X","utf8",path.join(__dirname,"charger-handoff.py")],{env,windowsHide:true,timeout:15000});
});

test("图片发送后停用，关闭链接并保留已接收结论，迟到的读取不改回执",async t=>{
  const h=fixture(t);
  let read;
  const share=h.deps.publish;
  h.deps.publish=(net,buf,ttl,callback)=>{read=callback;return share()};
  await h.send();
  h.reports.revoke();
  read();
  const {bark}=await h.reports.action({op:"summary"});
  assert.match(bark.last.status,/Bark 已接收.*关闭/);
  assert.equal(h.state.closed,1);
  assert.equal(h.state.posts,1);
});

test("同毫秒再次发送同一张截图，旧链接的取图不能改写最近回执",async t=>{
  const reads=[],now=Date.now();
  t.mock.method(Date,"now",()=>now);
  const h=fixture(t,{publish:async(net,buf,ttl,read)=>{
    reads.push(read);
    return {url:"https://mock.invalid/"+reads.length,close(){}};
  }});
  await h.send();await h.send();
  const status=async()=>(await h.reports.action({op:"summary"})).bark.last.status;
  reads[0]();
  assert.equal(await status(),"Bark 已接收 · 等待取图");
  reads[1]();
  assert.equal(await status(),"图片已被读取");
  h.reports.revoke();
  assert.equal(h.state.posts,2);
});

test("已发布的取图地址每次访问都检查当前授权",async t=>{
  const http=require("node:http");
  let handle,granted=true,reads=0;
  const server={on(){},once(){},listen(_port,_ip,ready){ready()},address(){return {port:8080}},close(){}};
  t.mock.method(http,"createServer",(_,fn)=>{handle=fn;return server});
  const {publish}=require("../src/main/maa/maa-bark.cjs");
  const link=await publish({ip:"192.168.2.10",prefix:24},Buffer.from("image"),5000,()=>reads++,()=>granted);
  t.after(()=>link.close());
  function get(){
    let status;
    handle({url:new URL(link.url).pathname,method:"GET",socket:{remoteAddress:"192.168.2.15"}},
      {writeHead:code=>status=code,end:(_,finish)=>finish?.()});
    return status;
  }
  assert.equal(get(),200);
  granted=false;
  assert.equal(get(),404);
  assert.equal(reads,1);
});

test("旧版待发战报在准备期间关闭再开启，旧轮不得继承新开关",async t=>{
  const h=fixture(t);
  const start=Math.floor(Date.now()/1000)-1,now=new Date(start*1000);
  const pad=n=>String(n).padStart(2,"0");
  const stamp=pad(now.getMonth()+1)+"-"+pad(now.getDate())+" "+
    [now.getHours(),now.getMinutes(),now.getSeconds()].map(pad).join(":")+" ";
  fs.writeFileSync(path.join(h.home,"maa","daily.log"),
    ["已读取勾选 · 模拟","已收到 MAA 远程回执","队列已结束 · 模拟器已关闭"].map(s=>stamp+s).join("\n"));
  fs.writeFileSync(path.join(h.home,"state.json"),JSON.stringify({started:start,active:false,message:"队列已结束 · 模拟器已关闭"}));
  fs.writeFileSync(path.join(h.home,"flyos.layout.json"),"{}");
  const prior=process.env.FLYOS_ROOT;
  process.env.FLYOS_ROOT=h.home;
  t.after(()=>{if(prior===undefined)delete process.env.FLYOS_ROOT;else process.env.FLYOS_ROOT=prior});
  let toggled=0;
  h.deps.key=async()=>{
    for(const value of [false,true])await h.reports.action({op:"auto",value});
    toggled++;
    return "mock";
  };
  await h.reports.finish(start);
  assert.equal(toggled,1);
  assert.equal(h.state.posts,0);
  assert.equal(h.state.closed,1);
  await h.reports.resume();
  assert.equal(h.state.posts,0);
});

test("主进程在推送前重读授权，即使内存版本还没刷新也不能发送",async t=>{
  const h=fixture(t),home=h.home;
  const file=path.resolve(__dirname,"../src/main/main.cjs"),load=require("node:module").createRequire(file);
  const permissions=path.join(home,"enabled.json"),digest="a".repeat(64);
  fs.writeFileSync(permissions,JSON.stringify({maa:digest}));
  const vm=require("node:vm");
  const mocks={electron:{app:{getPath:()=>home,requestSingleInstanceLock:()=>false,quit(){}},
    protocol:{registerSchemesAsPrivileged(){}}},"./layout.cjs":{base:home,system:home,plugins:home,logs:home,data:()=>home}};
  const ctx=vm.createContext({__dirname:path.dirname(file),require:k=>mocks[k]??load(k),clearTimeout,setTimeout,
    console,process:{env:{}},reports:h.reports,digest});
  vm.runInContext(fs.readFileSync(file,"utf8"),ctx);
  vm.runInContext('registry={maa:{id:"maa",digest}};maaReports=reports',ctx);
  t.after(()=>vm.runInContext("quitting=true; clearTimeout(maaTimer); clearTimeout(approvalTimer)",ctx));
  h.deps.authorized=ctx.currentMaaGrant;
  assert.equal(h.deps.authorized(),true);
  h.deps.key=async()=>{fs.writeFileSync(permissions,"{}");return "mock"};
  await assert.rejects(ctx.action("maaReports",{op:"screen",id:"mock"}),/授权/);
  assert.equal(h.state.posts,0);
  assert.equal(h.state.closed,1);
  assert.equal(fs.readFileSync(permissions,"utf8"),"{}");
  assert.equal(vm.runInContext("enabled(registry.maa)",ctx),false);
  // Replacing the file with the same grant cannot silently revive the old one.
  fs.writeFileSync(permissions,JSON.stringify({maa:digest}));
  assert.equal(h.deps.authorized(),false);
  assert.equal(h.state.posts,0);
});
