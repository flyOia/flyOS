const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { read } = require('../src/main/plugins.cjs');
const auth = require('../src/main/maa/maa-auth.cjs');
const { kind } = require('../src/main/maa/maa-state.cjs');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const frame='app/debug/oper/2026.12.23-12.12.16.357_raw.png';
function setup(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'flyos-approval-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const dir=path.join(home,'maa');
  function write(k,data){
    const file=path.join(dir,k);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,data);
  }
  for(const name of ['manifest.json','worker.py','open.py'])
    write(name,fs.readFileSync(path.resolve(__dirname,'../packages/maa',name)));
  const config=(value='original',date='2026/12/22 00:00:00')=>write('app/config/gui.new.json',
    JSON.stringify({Current:'Default',Gui:{},Configurations:{Default:{Command:value,
      TaskQueue:[{$type:'MallTask',TaskType:'Mall',VisitFriendsLastTime:date}]}}}));
  config();
  return {home,dir,write,config,a:read(dir)};
}

test('MAA v2 连续启动、跨日、截图、日志轮转和缓存更新保持授权',t=>{
  const {dir,write,config,a}=setup(t);
  for(let day=23;day<=24;day++){
    const k=frame.replace('.23-','.'+day+'-');
    write(k,png);
    assert.ok(auth.unchanged(a,path.normalize(k)));
    write('app/debug/gui.bak.log','rotated');
    write('app/debug/gui.log','ready');
    write('app/cache/etag.json','{}');
    write('app/data/DailyReport/2026-12-'+day+'.json','{"version":1,"sessions":[]}');
    config('original','2026/12/'+day+' 00:00:00');
    assert.equal(read(dir).digest,a.digest);
    fs.unlinkSync(path.join(dir,k));
    assert.equal(read(dir).digest,a.digest);
  }
  config('replaced');
  assert.notEqual(read(dir).digest,a.digest);
});

test('MAA 不接受伪图、截断、CRC 错误、尾随内容、过大图片或异常路径',t=>{
  const {dir,write,a}=setup(t);
  for(const invalid of [Buffer.alloc(0),Buffer.alloc(8388609),png.subarray(0,26),
    Buffer.concat([png,Buffer.from('extra')]),Buffer.from(png).fill(0,16,19).fill(2,19,20)]){
    write(frame,invalid);
    assert.ok(!auth.unchanged(a,path.normalize(frame)));
    assert.throws(()=>read(dir),/调试 PNG/);
  }
  write(frame,png);
  for(const other of [frame.replace('12.23','02.30'),frame.replace('-12','-24'),
    frame.replace('oper','unknown'),frame+'.exe','app/debug/oper/check.py']){
    assert.equal(kind(other),'');
    write(other,png);
    assert.notEqual(read(dir).digest,a.digest);
    fs.unlinkSync(path.join(dir,other));
  }
  fs.linkSync(path.join(dir,frame),path.join(dir,'different'));
  assert.throws(()=>read(dir),/硬链接/);
});

test('保护文件变化留存首次变更时间与任务状态，重新授权不会清空诊断',t=>{
  const {dir,home,write,a}=setup(t);
  const log=auth.audit(home);
  write('worker.py','changed');
  const b=read(dir);
  b.problem=auth.reason(b,a.digest,a);
  assert.match(b.problem,/worker.py/);
  log.observe(b,a.digest,a,true,1000);
  log.observe(b,a.digest,a,false,2000);
  log.observe({...b,problem:''},b.digest,b,false);
  const entries=auth.audit(home).history();
  assert.equal(entries.length,1);
  assert.deepEqual(entries[0].diff,[{file:'worker.py',change:'修改',rule:'受保护文件'}]);
  assert.equal(entries[0].at,1000);
  assert.equal(entries[0].busy,true);
});

test('MAA 的运行文件特例不影响其他完整应用',t=>{
  const {dir,home,write}=setup(t);
  const m=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json')));
  write('manifest.json',JSON.stringify({...m,id:'hello'}));
  const before=readCopy();
  write(frame,png);
  assert.notEqual(readCopy(),before);
  function readCopy(){
    const copy=fs.mkdtempSync(path.join(home,'other-'));
    fs.cpSync(dir,copy,{recursive:true});
    return read(copy).digest;
  }
});

test('新配置备份仅在受保护字段与主配置相符时可轮转',t=>{
  const {dir,a,write}=setup(t);
  const file='app/config/gui.new.json',target=file+'.bak';
  const raw=fs.readFileSync(path.join(dir,file),"utf8");
  write(target,raw.replace("2026/12/22","2026/12/23"));
  assert.equal(read(dir).digest,a.digest);
  write(target,raw.replace("original","changed"));
  assert.notEqual(read(dir).digest,a.digest);
  write(target,"{");
  assert.throws(()=>read(dir),/JSON/);
  fs.unlinkSync(path.join(dir,target));
  assert.equal(read(dir).digest,a.digest);
});

test('主进程复核贯穿冷启动、手动和定时队列、战报与再次启动',async t=>{
  const vm=require('node:vm');
  const {createRequire}=require('node:module');
  const {home,dir,write,a}=setup(t);
  const root=path.join(home,"plugins");
  fs.mkdirSync(root);
  fs.renameSync(dir,path.join(root,"maa"));
  fs.writeFileSync(path.join(home,"maa-authorized-files.json"),JSON.stringify({digest:a.digest,parts:a.parts}));
  fs.writeFileSync(path.join(home,"enabled.json"),JSON.stringify({maa:a.digest}));
  const main=path.resolve(__dirname,"../src/main/main.cjs");
  const loader=createRequire(main);
  const layout={base:home,system:home,plugins:root,data:()=>home,logs:home};
  const bind=()=>{
    const overrides={
      electron:{protocol:{registerSchemesAsPrivileged(){}},app:{getPath:()=>home,requestSingleInstanceLock:()=>false,quit(){}}},
      "./layout.cjs":layout
    };
    const context=vm.createContext({__dirname:path.dirname(main),process:{env:{}},require:key=>overrides[key]??loader(key),
      clearTimeout,setTimeout,AbortController,console});
    const exec=code=>vm.runInContext(code,context,{filename:main});
    exec(fs.readFileSync(main,"utf8"));
    exec('scan()');
    return exec;
  };
  const exec=bind();
  assert.equal(exec('enabled(registry.maa)'),true);
  const reports=[];
  const {createQueue}=loader("./maa/queue.cjs");
  const body=async (round,options)=>{
    options.claim();
    const k=frame.replace('.357_raw',reports.length?'.358_raw':'.357_raw');
    const target=path.join(root,"maa",k);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,png);
    const cache=path.join(root,"maa/app/cache");
    fs.mkdirSync(path.join(cache,"version"),{recursive:true});
    fs.writeFileSync(path.join(cache,"announcement.md"),"### 公告\n第 "+(reports.length+1)+" 轮");
    fs.writeFileSync(path.join(cache,"version/summary.json"),JSON.stringify(Object.fromEntries(
      ["alpha","beta","stable"].map(channel=>[channel,{version:"v6.23."+(5+reports.length),
        detail:"https://api.maa.plus/MaaAssistantArknights/api/version/"+channel+".json"}]))));
    return {state:await options.confirm()?"success":"failed"};
  };
  const queue=createQueue({layout,remote:{},reports:{round:async (row,authorized)=>{
    reports.push([row.source,row.status,authorized]);
    return "已确认";
  }},runner:{run:body,shutdown:async()=>true},recheck:exec("recheckMaa"),
    digest:exec("()=>registry.maa.digest"),allowed:exec("()=>enabled(registry.maa)")});
  exec("q=>{maaQueue=q}")(queue);
  await exec('runMaa("电脑")');
  await exec('runMaa("定时")');
  await queue.stop("drain");
  assert.deepEqual(reports,[["电脑","成功",true],["定时","成功",true]]);
  const reboot=bind();
  assert.equal(reboot("recheckMaa()"),true);
  fs.appendFileSync(path.join(root,"maa/worker.py"),"\n# modified");
  assert.equal(reboot("recheckMaa()"),false);
  assert.equal(auth.audit(home).history()[0].diff[0].file,"worker.py");
});

// Keep the real registry, approval, timer entry point and queue. Replace only
// Electron and the native executor; no installed app or remote command runs.
function queueFixture(t, run){
  const vm=require("node:vm");
  const {createRequire}=require("node:module");
  const {home,dir,a}=setup(t);
  const plugins=path.join(home,"plugins"), live=path.join(plugins,"maa");
  fs.mkdirSync(plugins);
  fs.renameSync(dir,live);
  fs.writeFileSync(path.join(home,"maa-authorized-files.json"),JSON.stringify({digest:a.digest,parts:a.parts}));
  fs.writeFileSync(path.join(home,"enabled.json"),JSON.stringify({maa:a.digest}));
  const main=path.resolve(__dirname,"../src/main/main.cjs"),loader=createRequire(main);
  const {createQueue}=loader("./maa/queue.cjs");
  const overrides={
    electron:{protocol:{registerSchemesAsPrivileged(){}},app:{getPath:()=>home,requestSingleInstanceLock:()=>false,quit(){}}},
    "./layout.cjs":{base:home,system:home,plugins,data:()=>home,logs:home},
    "./maa/queue.cjs":{createQueue:options=>createQueue({...options,remote:{},runner:{run,shutdown:async()=>true}})}
  };
  const ctx=vm.createContext({__dirname:path.dirname(main),process:{env:{}},clearTimeout,setTimeout,console,
    require:key=>overrides[key]??loader(key)});
  const exec=code=>vm.runInContext(code,ctx,{filename:main});
  exec(fs.readFileSync(main,"utf8"));
  const queue=exec("scan();maaQueue=createMaaQueue()");
  t.after(()=>exec("clearTimeout(maaTimer)"));
  const file=path.join(live,frame);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  async function waiting(){
    for(let n=0;n<100;n++){
      if(queue.snapshot().current?.step?.includes("完成写入"))return;
      await new Promise(r=>setTimeout(r,10));
    }
    assert.fail("队列没有等待截图写完");
  }
  return {queue,ctx,exec,live,file,waiting,partial:()=>fs.writeFileSync(file,png.subarray(0,25)),
    complete:()=>fs.appendFileSync(file,png.subarray(25))};
}

for(const mode of ["complete","expire","changed"]){
  test("公告仅写入半个汉字时定时轮有限等待，不重发任务 · "+mode,async t=>{
    let calls=0;
    const f=queueFixture(t,async()=>{calls++;return {state:"success"}});
    const file=path.join(f.live,"app/cache/announcement.md");
    fs.mkdirSync(path.dirname(file),{recursive:true});
    const raw=Buffer.from("### 更新公告\n新版本");
    fs.writeFileSync(file,raw.subarray(0,5));
    const {id}=await f.ctx.runMaa("定时");
    await f.waiting();
    assert.equal(calls,0);
    assert.equal(f.queue.snapshot().current.id,id);
    await assert.rejects(f.ctx.runMaa("电脑"),/授权无效/);
    if(mode==="expire")f.exec("maaWriteStarted.at-=4000");
    if(mode==="changed")fs.appendFileSync(path.join(f.live,"worker.py"),"\n# changed");
    if(mode!=="expire")fs.writeFileSync(file,raw);
    await f.queue.stop("drain");
    fs.writeFileSync(file,raw);
    f.exec("recheckMaa()");
    f.queue.resume();
    assert.equal(calls,Number(mode==="complete"));
    const [row]=f.queue.snapshot().history;
    assert.equal(row.id,id);
    assert.equal(row.status,mode==="complete"?"成功":"失败");
  });
}

test("跨轮写图时定时轮等待原位置，补全后按序且各执行一次",async t=>{
  const gate=Promise.withResolvers(),starts=[];
  const f=queueFixture(t,async(_,{claim})=>{
    claim();
    starts.push(f.queue.snapshot().current.id);
    if(starts.length===1){await gate.promise;f.partial();}
    return {state:"success"};
  });
  const first=await f.ctx.runMaa("电脑");
  const second=await f.ctx.runMaa("定时");
  const third=await f.ctx.runMaa("定时");
  gate.resolve();
  await f.waiting();
  assert.deepEqual(starts,[first.id]);
  assert.equal(f.queue.snapshot().current.id,second.id);
  assert.deepEqual(f.queue.snapshot().waiting.map(r=>r.id),[third.id]);
  assert.ok(!f.exec("enabled(registry.maa)"));
  f.complete();
  await f.queue.stop("drain");
  assert.deepEqual(starts,[first.id,second.id,third.id]);
  assert.ok(f.queue.snapshot().history.every(r=>r.status==="成功"));
  assert.ok(f.exec("enabled(registry.maa)"));
});

test("写入期间到点仍占位，停止等待不下发，残缺和危险文件不能借机取得授权",async t=>{
  let calls=0;
  const f=queueFixture(t,async()=>{calls++;return {state:"success"}});
  f.partial();
  const {id}=await f.ctx.runMaa("定时");
  await f.waiting();
  await assert.rejects(f.ctx.runMaa("电脑"),/授权无效/);
  await assert.rejects(f.ctx.action("maaQueue",{op:"cancel",id:"different"}));
  await f.ctx.action("maaQueue",{op:"cancel",id});
  await f.queue.stop("drain");
  assert.equal(f.queue.snapshot().history[0].status,"已停止");
  f.queue.resume();
  await f.ctx.runMaa("定时");
  await f.waiting();
  fs.appendFileSync(path.join(f.live,"worker.py"),"\n# modified\n");
  f.complete();
  await f.queue.stop("drain");
  assert.equal(f.queue.snapshot().history[0].status,"失败");
  assert.equal(calls,0);
  assert.equal(f.exec("enabled(registry.maa)"),false);
});

test("宿主先于队列判定截图复核超时，仍显示真实原因且不下发",async t=>{
  let launches=0;
  const f=queueFixture(t,async()=>{launches++;return {state:"success"}});
  f.partial();
  await f.ctx.runMaa("定时");
  await f.waiting();
  // The host timer starts before the queued round starts its own wait.
  assert.equal(f.exec("maaWriteStarted.at-=4000;recheckMaa()"),false);
  await f.queue.stop("drain");
  const [row]=f.queue.snapshot().history;
  assert.equal(row.status,"失败");
  assert.match(row.detail,/复核超时/);
  f.complete();
  assert.ok(f.exec("recheckMaa()"));
  assert.equal(launches,0);
  assert.equal(f.queue.busy(),false);
});

test("截图一直不完整会限时失败，晚到的数据不会重发这一轮",async t=>{
  let calls=0;
  const f=queueFixture(t,async()=>{calls++;return {state:"success"}});
  f.partial();
  await f.ctx.runMaa("定时");
  await f.waiting();
  await f.queue.stop("drain");
  const [round]=f.queue.snapshot().history;
  assert.equal(round.status,"失败");
  assert.match(round.detail,/复核超时/);
  f.complete();
  assert.ok(f.exec("recheckMaa()"));
  assert.equal(f.queue.busy(),false);
  assert.equal(calls,0);
});

test("执行器首次下发前复核遇到半张图，只重新校验，不重启执行器",async t=>{
  let launches=0,dispatches=0;
  const f=queueFixture(t,async(_,{confirm})=>{
    launches++;
    f.partial();
    if(!await confirm())return {state:"failed"};
    dispatches++;
    return {state:"success"};
  });
  await f.ctx.runMaa("定时");
  await f.waiting();
  assert.equal(dispatches,0);
  f.complete();
  await f.queue.stop("drain");
  assert.equal(launches,1);
  assert.equal(dispatches,1);
  assert.equal(f.queue.snapshot().history[0].status,"成功");
});

test("仅商城任务的好友访问日期允许缺省、初值和有效日期等价",t=>{
  const {dir,write,a}=setup(t),file="app/config/gui.new.json";
  const data=JSON.parse(fs.readFileSync(path.join(dir,file)));
  const task=data.Configurations.Default.TaskQueue[0],put=()=>write(file,JSON.stringify(data));
  delete task.VisitFriendsLastTime;put();
  assert.equal(read(dir).digest,a.digest);
  for(const value of ["0001/01/01 00:00:00","2024/02/29 00:00:00"]){
    task.VisitFriendsLastTime=value;put();
    assert.equal(read(dir).digest,a.digest);
  }
  for(const value of [null,false,{},"2026/02/29 00:00:00","0001/01/01 10:00:00","cmd"]){
    task.VisitFriendsLastTime=value;put();
    assert.throws(()=>read(dir),/JSON/);
  }
  task.TaskType="Fight";put();
  const other=read(dir);
  task.VisitFriendsLastTime="2026/12/23 00:00:00";put();
  assert.notEqual(read(dir).digest,other.digest);
});
for(const changed of [false,true]){
  test("定时等待已授权配置写完，完整复核前拒绝手动下发 · "+(changed?"命令被修改":"仅访问日期"),async t=>{
    let runs=0;
    const h=queueFixture(t,async()=>{runs++;return {state:"success"}});
    const file=path.join(h.live,"app/config/gui.new.json");
    let data=fs.readFileSync(file,"utf8").replace("2026/12/22","2026/12/23");
    if(changed)data=data.replace("original","new-command");
    fs.writeFileSync(file,data.slice(0,-2));
    await h.ctx.runMaa("定时");await h.waiting();
    assert.equal(h.exec("enabled(registry.maa)"),false);
    await assert.rejects(h.ctx.runMaa("电脑"),/授权/);
    assert.equal(runs,0);
    fs.writeFileSync(file,data);
    await h.queue.stop("drain");
    assert.equal(runs,changed?0:1);
    assert.equal(h.queue.snapshot().history[0].status,changed?"失败":"成功");
    assert.equal(h.exec("maaAudit.history().length"),changed?1:0);
  });
}
test("授权历史读取受阻时保留原件，解锁后追加旧条目",t=>{
  const {home,a}=setup(t),file=path.join(home,"maa-authorization-history.json");
  const append=(log,reason)=>log.observe({...a,problem:reason},"old",{digest:"old",parts:{}},false);
  append(auth.audit(home),"first");
  const prior=fs.readFileSync(file),readFile=fs.readFileSync;
  const mock=t.mock.method(fs,"readFileSync",(f,...args)=>{
    if(f===file)throw Object.assign(Error(),{code:"EBUSY"});
    return readFile(f,...args);
  });
  const audit=auth.audit(home);append(audit,"second");
  assert.deepEqual(readFile(file),prior);
  mock.mock.restore();append(audit,"second");
  assert.deepEqual(auth.audit(home).history().map(x=>x.reason),["second","first"]);
});
