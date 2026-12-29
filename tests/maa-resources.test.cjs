"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),crypto=require("node:crypto");
const {read}=require("../src/main/plugins.cjs");
const {runtimeSeal}=require("../src/main/plugin-update.cjs");
const items=require("../src/main/maa/maa-items.cjs"),auth=require("../src/main/maa/maa-auth.cjs");
const index="app/resource/item_index.json",icon="app/resource/template/items/30012.png";
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
const item=(name,extra={})=>JSON.stringify({"30012":{name,icon:"30012.png",description:null,usage:"演示",classifyType:"MATERIAL",sortId:1,...extra}});
function blob(name,body){
  return {path:name.slice(4),mode:"100644",type:"blob",size:Buffer.byteLength(body),
    sha:crypto.createHash("sha1").update("blob "+Buffer.byteLength(body)+"\0").update(body).digest("hex")};
}
const document=(body=item("新版"))=>({sha:"a".repeat(40),truncated:false,tree:[blob(index,body),blob(icon,png)]});
function setup(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-verified-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,"maa");
  const write=(key,body)=>{
    const file=path.join(dir,key);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,body);return file;
  };
  for(const k of ["manifest.json","worker.py","open.py"])
    write(k,fs.readFileSync(path.join(__dirname,"../packages/maa",k)));
  write(index,item("旧版"));
  const original=read(dir,{maaPolicy:{mode:"smart",resources:true}});
  const current=(online=false)=>read(dir,{maaPolicy:original.maaPolicy,verifyOnline:online});
  const review=()=>auth.review(()=>current(true),{grant:original.digest,baseline:original});
  return {dir,write,current,original,review};
}
test("可信物品索引和图标按完整路径及原字节核对，仍保护更新备份",t=>{
  t.mock.method(items,"verify",items.verifier(items.inventory(document())).verify);
  const {dir,write,original,current}=setup(t);
  const seal=runtimeSeal(original),standard=read(dir),strict=read(dir,{maaPolicy:{mode:"strict"}});
  write(index,item("新版"));write(icon,png);
  assert.equal(current().digest,original.digest);
  assert.equal(current().digest,original.digest);
  assert.notEqual(runtimeSeal(current()),seal);
  assert.notEqual(read(dir).digest,standard.digest);
  assert.notEqual(read(dir,{maaPolicy:{mode:"strict"}}).digest,strict.digest);
  assert.equal(auth.unchanged(original,path.normalize(index)),false);
  for(const other of ["app/resource/template/items/30013.png","app/resource/tasks.json","app/resource/battle_data.json",
    "app/resource/stages.json","app/resource/tasks/custom.json","app/resource/logic.dll","app/resource/template/items/a.js"]){
    const file=write(other,png);
    assert.notEqual(current().digest,original.digest,other);
    fs.unlinkSync(file);
  }
  fs.unlinkSync(path.join(dir,index));
  assert.match(auth.reason(current(),original.digest,original),/item_index.*已删除/);
});
test("未知来源、额外指令字段、伪图和清单自批均不得获豁免",t=>{
  const {write,current,original,dir}=setup(t);
  for(const altered of [item("非官方"),item("新版",{command:"test"}),item("新版",{icon:"../item.png"}) ,"{}"]){
    const d=document(altered===item("非官方")?undefined:altered);
    const mock=t.mock.method(items,"verify",items.verifier(items.inventory(d)).verify);
    write(index,altered);
    assert.match(auth.reason(current(),original.digest,original),/item_index.*官方资源/);
    mock.mock.restore();
  }
  write(index,item("旧版"));write(icon,Buffer.concat([png,Buffer.from("extra")]));
  assert.notEqual(current().digest,original.digest);
  const m=JSON.parse(fs.readFileSync(path.join(dir,"manifest.json")));
  write("manifest.json",JSON.stringify({...m,runtimeFiles:[index]}));
  assert.throws(()=>current(),/runtimeFiles/);
});
test("清单必须完整，非普通文件和重复路径拒绝，规则受严格模式限制",t=>{
  for(const mutate of [d=>d.truncated=true,d=>d.tree.push(d.tree[0]),d=>d.tree[0].mode="120000",
    d=>d.tree[0].size=1e7,d=>d.tree[0].sha="wrong",d=>d.tree.shift()]){
    const d=document();mutate(d);assert.throws(()=>items.inventory(d));
  }
  const {dir,write}=setup(t);
  assert.throws(()=>read(dir,{maaPolicy:{mode:"strict",resources:true}}),/规则无效/);
  const file=write(icon,png);
  fs.linkSync(file,path.join(dir,"second"));
  assert.throws(()=>read(dir,{maaPolicy:{mode:"smart",resources:true}}),/硬链接/);
});
for(const scenario of ["match","offline","script"]){
  test("资源清单更新期间执行暂停，同一清单只请求一次 · "+scenario,async t=>{
    const gate=Promise.withResolvers();
    let count=0;
    const verify=items.verifier(null,()=>{count++;return gate.promise}).verify;
    t.mock.method(items,"verify",verify);
    const {review,write,original}=setup(t);
    write(index,item("新版"));write(icon,png);
    assert.ok(review().plugin.runtimePending);
    assert.ok(review().plugin.runtimePending);
    if(scenario==="script"){
      write("worker.py","changed");
      assert.match(review().plugin.problem,/worker.py/);
    }
    if(scenario==="offline")gate.reject(Error("offline"));else gate.resolve(items.inventory(document()));
    await new Promise(setImmediate);
    const after=review().plugin;
    if(scenario==="match")assert.equal(after.digest,original.digest);
    else assert.match(after.problem,scenario==="offline"?/官方资源/:/worker.py/);
    assert.equal(count,1);
  });
}
test("发布清单只访问固定的官方元数据地址，拒绝重定向和过大响应",async t=>{
  const expected="https://api.github.com/repos/MaaAssistantArknights/MaaResource/git/trees/main?recursive=1";
  let signal;
  const fake=t.mock.method(globalThis,"fetch",async (url,opt)=>{
    assert.equal(url,expected);
    assert.equal(opt.redirect,"error");assert.equal(opt.credentials,"omit");signal=opt.signal;
    return {url,ok:true,body:[Buffer.from(JSON.stringify(document()))]};
  });
  assert.equal((await items.download()).revision,"a".repeat(40));
  assert.ok(signal instanceof AbortSignal);
  fake.mock.mockImplementation(async()=>({ok:true,url:"https://example.invalid/",body:[]}));
  await assert.rejects(items.download());
  fake.mock.mockImplementation(async()=>({ok:true,url:expected,body:[Buffer.alloc(6*1024*1024+1)]}));
  await assert.rejects(items.download());
});

test("官方物品索引在时限后才写完，原授权失效后才重新核验",t=>{
  t.mock.method(items,"verify",items.verifier(items.inventory(document())).verify);
  const {write,review,original,current}=setup(t);
  write(index,item("新版").slice(0,-1));
  const {wait}=review();
  assert.ok(wait);
  write(index,item("新版"));
  const check=(prior,ms)=>auth.review(current,{grant:original.digest,baseline:original,wait:prior,now:()=>wait.at+ms});
  assert.equal(check(wait,auth.waitLimit-1).plugin.digest,original.digest);
  const late=check(wait,auth.waitLimit);
  assert.equal(late.plugin.digest,undefined);
  assert.ok(late.plugin.runtimeTimedOut);
  assert.equal(check(late.wait,auth.waitLimit+300).plugin.digest,original.digest);
});

test("分段写物品索引期间暂停，完成后复核，受保护文件变更优先阻断",t=>{
  t.mock.method(items,"verify",items.verifier(items.inventory(document())).verify);
  const {write,review,original,current}=setup(t);
  write(index,item("新版").slice(0,-1));
  const pending=review();
  assert.ok(pending.plugin.runtimePending);
  const expired=auth.review(current,{grant:original.digest,baseline:original,wait:pending.wait,now:()=>pending.wait.at+3201});
  assert.ok(expired.plugin.invalid);
  write(index,item("新版"));
  assert.equal(review().plugin.digest,original.digest);
  write(index,"{");write("app/resource/tasks.json","{}");
  assert.match(review().plugin.problem,/tasks.json/);
});

for(const mode of ["live","prechecked","ordered","cancel","revoke","changed","offline","retired","late","mixed","duplicate"]){
  test("手动日常仅在当前请求内等待官方核验 · "+mode,async t=>{
    const {dir,write,current,original}=setup(t);
    const gate=Promise.withResolvers();
    const api=items.verifier(null,()=>gate.promise);
    const real=items.verify;
    items.verify=api.verify;
    t.after(()=>{items.verify=real});
    const layout={data:()=>path.dirname(dir),logs:path.dirname(dir),plugins:path.dirname(dir)};
    let epoch=0,active=true,ok=true,waiting=false,checkAt=null,confirmed=0,verifying=false;
    const recheck=()=>{
      const status=auth.review(()=>current(true),{grant:original.digest,baseline:original,wait:checkAt});
      checkAt=status.wait;
      waiting=!!status.plugin.runtimePending;
      verifying=!!status.plugin.verifyingItems;
      ok=status.plugin.digest===original.digest;
      return ok;
    };
    const runs=[];
    const queue=require("../src/main/maa/queue.cjs").createQueue({layout,remote:{},allowed:()=>ok,
      recheck,itemReview:()=>verifying?api.verify.pending():null,digest:()=>original.digest,generation:()=>epoch,isCurrent:()=>active,runtimePending:()=>waiting,
      runner:{async run(_body,ctx){
        runs.push(queue.snapshot().current.source);ctx.claim();return {state:"success"};
      },async shutdown(){confirmed++;return true}}});
    write(index,item("新版"));
    if(mode==="prechecked")assert.equal(recheck(),false);
    if(mode==="mixed")write("app/cache/announcement.md","#");
    const result=queue.submit({daily:true},{source:"电脑",requestId:"foreground-1"});
    const good=["live","prechecked","ordered","duplicate"].includes(mode);
    const completion=good?result:assert.rejects(result,/授权|复核|核验|停止|取消|超时/);
    assert.equal(fs.existsSync(path.join(layout.data(),"maa-queue.json")),false);
    if(mode==="duplicate")await assert.rejects(queue.submit({daily:true},{requestId:"foreground-1"}));
    const next=mode==="ordered"?queue.submit({daily:true},{source:"定时"}):null;
    if(mode==="revoke")epoch++;
    if(mode==="changed")write("worker.py","# replacement");
    if(mode==="retired")active=false;
    if(mode==="late"){
      const prior=Date.now();
      t.mock.method(Date,"now",()=>prior+5000);
    }
    if(mode==="cancel")await queue.stop("now");
    if(mode==="offline")gate.reject(Error("offline"));
    else gate.resolve(items.inventory(document()));
    await completion;
    if(next)await next;
    await queue.stop("drain");
    assert.deepEqual(runs,!good?[]:next?["电脑","定时"]:["电脑"]);
    assert.equal(confirmed,Number(good));
    if(!good)assert.equal(fs.existsSync(path.join(layout.data(),"maa-queue.json")),false);
    if(good){
      const state=JSON.parse(fs.readFileSync(path.join(layout.data(),"maa-queue.json")));
      assert.deepEqual(state.requests,[["foreground-1",(await result).id]]);
    }
  });
}

for(const timing of ["on-click","just-finished","disk-revoked"]){
  test("主进程手动日常核对真实加载器和磁盘授权 · "+timing,async t=>{
    const {dir,original,write}=setup(t),home=path.dirname(dir);
    const loader=require("node:module").createRequire(path.resolve(__dirname,"../src/main/main.cjs"));
    const vm=require("node:vm"),main=loader.resolve("./main.cjs");
    const {createQueue}=loader("./maa/queue.cjs");
    const gate=Promise.withResolvers(),oldVerify=items.verify;
    items.verify=items.verifier(null,()=>gate.promise).verify;
    t.after(()=>{items.verify=oldVerify});
    const store=path.join(home,"enabled.json");
    fs.writeFileSync(store,JSON.stringify({maa:original.digest}));
    fs.writeFileSync(path.join(home,"maa-authorized-files.json"),JSON.stringify({
      digest:original.digest,parts:original.parts,maaPolicy:original.maaPolicy}));
    let executions=0;
    const overrides={
      electron:{protocol:{registerSchemesAsPrivileged(){}},app:{getPath:()=>home,requestSingleInstanceLock:()=>false,quit(){}}},
      "./layout.cjs":{base:home,system:home,plugins:home,data:()=>home,logs:home},
      "./maa/queue.cjs":{createQueue:options=>createQueue({...options,remote:{},runner:{
        async run(){executions++;return {state:"success"}}
      }})}
    };
    const ctx=vm.createContext({__dirname:path.dirname(main),process:{env:{}},clearTimeout,setTimeout,console,
      require:k=>overrides[k]??loader(k)});
    const run=s=>vm.runInContext(s,ctx);
    run(fs.readFileSync(main,"utf8"));
    const queue=run("scan();maaQueue=createMaaQueue()");
    t.after(()=>run("clearTimeout(maaTimer)"));
    assert.equal(run("enabled(registry.maa)"),true);
    write(index,item("新版"));
    if(timing==="just-finished"){
      assert.equal(run("recheckMaa()"),false);
      assert.ok(run("registry.maa.verifyingItems"));
      gate.resolve(items.inventory(document()));
      await new Promise(setImmediate);
    }
    const request=ctx.runMaa("电脑");
    if(timing==="disk-revoked")fs.writeFileSync(store,"{}");
    gate.resolve(items.inventory(document()));
    if(timing==="disk-revoked")await assert.rejects(request,/授权/);
    else assert.ok((await request).ok);
    await queue.stop("drain");
    assert.equal(executions,timing==="disk-revoked"?0:1);
  });
}

// Some Windows writes leave consecutive revisions with the same file ID,
// size and timestamps. The byte change must still reach the verifier.
for(const enabled of [true,false]){
  test("同一时间戳等长改写必须重读物品内容 · 豁免="+enabled,async t=>{
    const {dir,write,current,review,original}=setup(t);
    const file=path.join(dir,index);
    const grant=enabled?original:read(dir);
    const before=fs.lstatSync(file,{bigint:true});
    const lstat=fs.lstatSync,fstat=fs.fstatSync;
    t.mock.method(fs,"lstatSync",(f,options)=>f===file&&options?.bigint?before:lstat(f,options));
    t.mock.method(fs,"fstatSync",(fd,options)=>{
      const now=fstat(fd,options);
      return options?.bigint&&now.ino===before.ino&&now.dev===before.dev?before:now;
    });
    let calls=0;
    const gate=Promise.withResolvers(),real=items.verify;
    items.verify=items.verifier(null,()=>{calls++;return gate.promise}).verify;
    t.after(()=>{items.verify=real});
    write(index,item("新版"));
    assert.equal(BigInt(Buffer.byteLength(item("新版"))),before.size);
    if(enabled){
      assert.equal(review().plugin.runtimePending,true);
      assert.equal(calls,1);
      gate.reject(Error("offline"));
      await new Promise(setImmediate);
      assert.notEqual(current(true).digest,grant.digest);
    }else{
      assert.notEqual(read(dir).digest,grant.digest);
      assert.equal(calls,0);
    }
  });
}
