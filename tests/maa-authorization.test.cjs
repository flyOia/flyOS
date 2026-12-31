const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { read } = require('../src/main/plugins.cjs');
const auth = require('../src/main/maa/maa-auth.cjs');
const { kind } = require('../src/main/maa/maa-state.cjs');
const { createQueue } = require('../src/main/maa/queue.cjs');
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
function queueFixture(t, run, reports){
  const vm=require("node:vm");
  const {createRequire}=require("node:module");
  const {home,dir,a}=setup(t);
  const plugins=path.join(home,"plugins"), live=path.join(plugins,"maa");
  fs.mkdirSync(plugins);
  fs.renameSync(dir,live);
  fs.writeFileSync(path.join(home,"maa-authorized-files.json"),JSON.stringify({digest:a.digest,parts:a.parts}));
  fs.writeFileSync(path.join(home,"enabled.json"),JSON.stringify({maa:a.digest}));
  const main=path.resolve(__dirname,"../src/main/main.cjs"),loader=createRequire(main);
  const overrides={
    electron:{protocol:{registerSchemesAsPrivileged(){}},app:{getPath:()=>home,requestSingleInstanceLock:()=>false,quit(){}}},
    "./layout.cjs":{base:home,system:home,plugins,data:()=>home,logs:home},
    "./maa/queue.cjs":{createQueue:options=>createQueue({...options,remote:{},reports,runner:{run,shutdown:async()=>true}})}
  };
  const ctx=vm.createContext({__dirname:path.dirname(main),process:{env:{}},Date,clearTimeout,setTimeout,console,
    require:key=>overrides[key]??loader(key)});
  const exec=code=>vm.runInContext(code,ctx,{filename:main});
  exec(fs.readFileSync(main,"utf8"));
  const queue=exec("scan();maaQueue=createMaaQueue()");
  t.after(()=>exec("clearTimeout(maaTimer);clearTimeout(approvalTimer);clearTimeout(pluginScanTimer)"));
  const file=path.join(live,frame);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  async function waiting(){
    for(let n=0;n<100;n++){
      if(queue.snapshot().current?.step?.includes("等待 MAA"))return;
      await new Promise(r=>setTimeout(r,10));
    }
    assert.fail("队列没有等待 MAA 复核");
  }
  return {queue,ctx,exec,home,live,file,waiting,partial:()=>fs.writeFileSync(file,png.subarray(0,25)),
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

const gui="app/config/gui.new.json";
const fileReadSteps=["lstat","readFile","lstat-after"];
function blockFileRead(t,file,step,code,hold=false){
  const method=step==="readFile"?"readFileSync":"lstatSync",read=fs[method];
  const target=step==="lstat-after"?2:1;
  let calls=0,failures=0;
  const lock=t.mock.method(fs,method,(f,...args)=>{
    if(f===file && (++calls===target || hold)){
      failures++;
      throw Object.assign(Error("private-message"),{code,path:"private-path",syscall:"private-call"});
    }
    return read(f,...args);
  });
  return ()=>{lock.mock.restore();assert.ok(failures>0,step+" did not run");};
}

// Pause after the worker takes this round, before it confirms at ADB ready.
async function claimedDaily(t,source,reports){
  const entered=Promise.withResolvers(),ready=Promise.withResolvers();
  let runs=0,sent=0;
  const h=queueFixture(t,async(_,{claim,confirm})=>{
    runs++;claim();entered.resolve();await ready.promise;
    if(!await confirm())return {state:"failed",stage:"adbReady",reason:"auth"};
    sent++;return {state:"success"};
  },reports);
  const generation=h.exec("maaGeneration"),{id}=await h.ctx.runMaa(source);
  await entered.promise;
  async function finish(ok){
    ready.resolve();
    await h.queue.stop("drain");
    const rows=h.queue.snapshot().history;
    assert.deepEqual([runs,sent,rows.length,rows[0].id,rows[0].status],[1,Number(ok),1,id,ok?"成功":"失败"]);
    assert.equal(h.exec("maaGeneration")===generation,ok);
    assert.doesNotMatch(JSON.stringify(rows)+h.exec("JSON.stringify(maaAudit.history())"),/private-|flyos-approval-/);
    return rows[0];
  }
  return {...h,check:()=>h.exec("recheckMaa()"),config:path.join(h.live,gui),generation,ready,finish};
}

function watchMaa(t,h){
  let changed;
  t.mock.method(fs,"watch",(dir,options,listener)=>{
    assert.equal(dir,path.dirname(h.live));
    assert.ok(options.recursive);
    changed=listener;
    return {on(){}};
  });
  h.exec("watchPlugins()");
  return name=>changed("change",name && path.join("maa",name));
}

for(const mode of ["EIO","EBUSY","更新暂停"]){
  test("无文件名事件后监听读到一次性故障 · "+mode,async t=>{
    t.mock.timers.enable({apis:["setTimeout"]});
    const h=await claimedDaily(t,"电脑"),changed=watchMaa(t,h);
    fs.writeFileSync(h.file,png);
    changed();
    assert.ok(h.exec("checkingMaa && !enabled(registry.maa) && allowed.maa"));
    if(mode==="更新暂停")h.exec('paused.add("maa")');
    const unlock=blockFileRead(t,h.file,"readFile",mode==="EBUSY"?mode:"EIO");
    changed(frame);
    unlock();
    const retired=h.exec("maaGeneration")!==h.generation;
    t.mock.timers.tick(500);
    await h.finish(mode==="EBUSY");
    assert.equal(retired,mode==="EIO");
    const entries=auth.audit(h.home).history();
    assert.equal(entries.length,Number(mode==="EIO"));
    if(entries.length)assert.match(entries[0].reason,/readFile.*EIO.*原授权代次失效/);
  });
}

for(const edit of [true,false]){
  test("授权重读前监听已完整读出配置变更，20 毫秒后恢复 · "+(edit?"命令":"访问日期"),async t=>{
    t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.now()});
    const h=await claimedDaily(t,"定时"),changed=watchMaa(t,h);
    const release=blockFileRead(t,path.join(h.home,"enabled.json"),"readFile","EBUSY",true);
    assert.equal(h.check(),false);
    const original=fs.readFileSync(h.config,"utf8");
    fs.writeFileSync(h.config,edit?original.replace("original","private-command"):original.replace("2026/12/22","2026/12/23"));
    changed(gui);
    const revoked=h.exec("maaGeneration")!==h.generation;
    t.mock.timers.tick(20);
    fs.writeFileSync(h.config,original);
    release();
    t.mock.timers.tick(60);
    assert.ok(h.exec("enabled(registry.maa)"));
    await h.finish(!edit);
    assert.equal(revoked,edit);
    const entries=auth.audit(h.home).history();
    assert.equal(entries.length,Number(edit));
    if(edit){
      assert.equal(entries[0].diff[0].file,gui);
      assert.match(entries[0].reason,/受保护配置变化.*原授权代次失效/);
      assert.doesNotMatch(entries[0].reason,/lstat|readFile/);
    }
  });
}

for(const failures of [0,1,2]){
  test("监听与整包复核连续看到同一命令变更只记一次 · 读后占用 "+failures+" 次",async t=>{
    const h=await claimedDaily(t,"电脑"),changed=watchMaa(t,h);
    const original=fs.readFileSync(h.config,"utf8"),stat=fs.lstatSync;
    fs.writeFileSync(h.config,original.replace("original","private-command"));
    let calls=0,blocked=0;
    const lock=t.mock.method(fs,"lstatSync",(file,...args)=>{
      if(file===h.config && ++calls%2===0 && blocked<failures){
        blocked++;
        throw Object.assign(Error("private-message"),{code:"EBUSY"});
      }
      return stat(file,...args);
    });
    changed(gui);
    lock.mock.restore();
    assert.equal(blocked,failures);
    assert.ok(!h.exec("enabled(registry.maa)"));
    assert.equal(h.check(),false);
    fs.writeFileSync(h.config,original);
    assert.ok(h.check());
    await h.finish(false);
    const entries=auth.audit(h.home).history();
    assert.equal(entries.length,1);
    assert.equal(entries[0].diff[0].file,gui);
    assert.match(entries[0].reason,/受保护配置变化/);
    if(failures)assert.match(entries[0].reason,/读取后.*EBUSY/);
  });
}

for(const mode of ["撤权","换版","超时"]){
  test("等待中的监听比较依据不得跨代次复用 · "+mode,async t=>{
    t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.now()});
    const h=await claimedDaily(t,"电脑"),changed=watchMaa(t,h);
    const grants=path.join(h.home,"enabled.json"),original=fs.readFileSync(grants);
    h.partial();
    assert.equal(h.check(),false);
    assert.ok(h.exec("registry.maa.runtimePending && !registry.maa.parts && !registry.maa.digest"));
    assert.ok(h.exec("maaWatchBaseline && !approved(maaWatchBaseline) && !enabled(registry.maa)"));
    if(mode==="撤权")fs.writeFileSync(grants,"{}");
    if(mode==="换版"){
      h.complete();
      fs.writeFileSync(h.config,fs.readFileSync(h.config,"utf8").replace("original","private-command"));
      fs.writeFileSync(grants,JSON.stringify({maa:read(h.live).digest}));
      h.partial();
    }
    if(mode==="超时")h.exec("maaWriteStarted.at-=3200");
    assert.equal(h.check(),false);
    assert.notEqual(h.exec("maaGeneration"),h.generation);
    assert.ok(!h.exec("maaWatchBaseline"));
    if(mode==="换版"){
      const epoch=h.exec("maaGeneration");
      changed(gui);
      assert.equal(h.exec("maaGeneration"),epoch);
      assert.ok(h.exec("registry.maa.runtimePending && !enabled(registry.maa)"));
    }
    if(mode==="撤权")fs.writeFileSync(grants,original);
    h.complete();
    assert.ok(h.check());
    assert.ok(h.exec("maaWatchBaseline.generation===maaGeneration && maaWatchBaseline.grant===allowed.maa"));
    await h.finish(false);
  });
}

for(const [code,append] of [["EIO",false],["EBUSY",false],["EIO",true]]){
  test("监听读通后整包复核才首次读后受阻，补入同一条历史 · "+code+(append?" 并发追加":""),async t=>{
    t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.now()});
    const h=await claimedDaily(t,"电脑"),changed=watchMaa(t,h);
    const original=fs.readFileSync(h.config,"utf8"),stat=fs.lstatSync;
    fs.writeFileSync(h.config,original.replace("original","private-command"));
    let calls=0,initial;
    const lock=t.mock.method(fs,"lstatSync",(file,...args)=>{
      // Both stats of the watch probe succeeded. Only fail the reread.
      if(file===h.config && ++calls===4){
        initial=auth.audit(h.home).history();
        t.mock.timers.tick(10);
        if(append)auth.audit(h.home).observe({invalid:true,problem:"其他记录"},"other",null,false);
        throw Object.assign(Error("private-message"),{code,path:"private-path"});
      }
      return stat(file,...args);
    });
    changed(gui);
    lock.mock.restore();
    assert.equal(initial.length,1);
    assert.doesNotMatch(initial[0].reason,/lstat/);
    const unlock=blockFileRead(t,h.config,"lstat-after","EINTR");
    assert.equal(h.check(),false);
    unlock();
    assert.equal(h.check(),false);
    fs.writeFileSync(h.config,original);
    assert.ok(h.check());
    await h.finish(false);
    const entries=auth.audit(h.home).history();
    assert.equal(entries.length,append?2:1);
    if(append)assert.equal(entries[0].reason,"其他记录");
    const entry=entries.at(-1);
    assert.match(entry.reason,new RegExp("受保护配置变化.*读取后.*lstat.*"+code+".*原授权代次失效"));
    assert.doesNotMatch(entry.reason,/EINTR|private-/);
    assert.deepEqual({...entry,reason:initial[0].reason},initial[0]);
  });
}

test("监听配置变更合并复核记录时保留另一次编辑和脚本变化",async t=>{
  const h=await claimedDaily(t,"电脑"),changed=watchMaa(t,h);
  const script=path.join(h.live,"worker.py"),original=fs.readFileSync(h.config,"utf8");
  const worker=fs.readFileSync(script);
  fs.writeFileSync(h.config,original.replace("original","private-command-1"));
  const unlock=blockFileRead(t,h.config,"lstat-after","EBUSY");
  changed(gui);
  unlock();
  fs.writeFileSync(h.config,original.replace("original","private-command-2"));
  assert.equal(h.check(),false);
  fs.appendFileSync(script,"\n# changed");
  assert.equal(h.check(),false);
  fs.writeFileSync(h.config,original);
  fs.writeFileSync(script,worker);
  assert.ok(h.check());
  await h.finish(false);
  const entries=auth.audit(h.home).history();
  assert.equal(entries.length,3);
  assert.ok(entries[0].diff.some(d=>d.file==="worker.py"));
  assert.equal(entries[1].diff[0].file,gui);
  assert.match(entries[2].reason,/受保护配置变化.*EBUSY/);
  assert.doesNotMatch(JSON.stringify(entries),/[a-f0-9]{64}/);
});

for(const [name,step,code] of [
  [frame,"lstat","EIO"],[frame,"readFile","EIO"],[frame,"lstat-after","EIO"],
  [frame,"readFile","EBUSY"],[frame,"lstat","ENOENT"],[gui,"readFile","EACCES"],
]){
  test("监听回调先读到一次性故障，整包恢复后核对原轮 · "+[name,step,code].join(" "),async t=>{
    const h=await claimedDaily(t,"电脑");
    const changed=watchMaa(t,h);
    if(name===frame)fs.writeFileSync(h.file,png);
    const unlock=blockFileRead(t,path.join(h.live,name),step,code);
    changed(name);
    unlock();
    assert.ok(h.exec("enabled(registry.maa)"));
    await h.finish(code!=="EIO");
    const history=auth.audit(h.home).history();
    if(code!=="EIO")return assert.equal(history.length,0);
    assert.equal(history.length,1);
    const [entry]=history;
    assert.equal(entry.busy,true);
    assert.equal(entry.diff[0].file,name);
    assert.match(entry.reason,step==="readFile"?/运行文件内容 readFile/:step==="lstat-after"?/读取后.*lstat/:/读取文件属性 lstat/);
    assert.match(entry.reason,/EIO.*原授权代次失效/);
  });
}

for(const [name,step,code,mode="扫描"] of [
  [frame,"readFile","EIO"],[gui,"readFile","EIO"],[frame,"lstat-after","EIO"],
  [frame,"readFile","EBUSY"],[frame,"readFile","EIO","更新暂停"],[frame,"readFile","EIO","交付前"],
]){
  test("授权重试期间监听先报错，恢复后核对原代次 · "+[name,step,code,mode].join(" "),async t=>{
    t.mock.timers.enable({apis:["setTimeout"]});
    const h=await claimedDaily(t,"定时"),changed=watchMaa(t,h);
    const release=blockFileRead(t,path.join(h.home,"enabled.json"),"readFile","EBUSY",true);
    const paused=mode==="更新暂停";
    assert.equal(mode==="交付前"?h.exec("currentMaaGrant()"):h.check(),false);
    assert.ok(h.exec("!allowed.maa && approvalTimer && interruptedGrant"));
    if(paused)h.exec('paused.add("maa")');
    if(name===frame)fs.writeFileSync(h.file,png);
    const unlock=blockFileRead(t,path.join(h.live,name),step,code);
    changed(name);
    unlock();
    const retired=h.exec("maaGeneration")!==h.generation;
    const pending=h.exec("!!(interruptedGrant || maaWriteStarted)");
    assert.ok(!h.exec("enabled(registry.maa)"));
    release();
    if(paused)h.exec("scan()");
    assert.equal(h.check(),!paused);
    await h.finish(code!=="EIO");
    const rejected=code==="EIO"&&!paused;
    assert.equal(retired,rejected);
    assert.equal(pending,!rejected);
    const entries=auth.audit(h.home).history();
    assert.equal(entries.length,Number(rejected));
    if(rejected){
      assert.equal(entries[0].diff[0].file,name);
      assert.equal(entries[0].busy,true);
      assert.match(entries[0].reason,/EIO.*原授权代次失效/);
    }
  });
}

for(const parent of ["app","app/debug","app/debug/oper"])for(const code of ["EIO","EBUSY"]){
  test("监听截图时中间目录的属性读取故障 · "+parent+" "+code,async t=>{
    const h=await claimedDaily(t,"电脑"),changed=watchMaa(t,h);
    fs.writeFileSync(h.file,png);
    const unlock=blockFileRead(t,path.join(h.live,parent),"lstat",code);
    changed(frame);
    unlock();
    assert.ok(h.exec("enabled(registry.maa)"));
    await h.finish(code==="EBUSY");
    const entries=auth.audit(h.home).history();
    if(code==="EBUSY")return assert.equal(entries.length,0);
    assert.equal(entries.length,1);
    assert.equal(entries[0].diff[0].file,parent);
    assert.match(entries[0].reason,/lstat.*EIO.*原授权代次失效/);
  });
}

for(const [edit,code] of [[true,"EBUSY"],[true,"ENOENT"],[false,"EBUSY"]]){
  test("监听配置读后复查时恢复原件 · "+(edit?"命令":"访问日期")+" "+code,async t=>{
    const h=await claimedDaily(t,"电脑"),changed=watchMaa(t,h);
    const original=fs.readFileSync(h.config,"utf8"),stat=fs.lstatSync;
    fs.writeFileSync(h.config,edit?original.replace("original","private-command"):original.replace("2026/12/22","2026/12/23"));
    let calls=0;
    const fault=t.mock.method(fs,"lstatSync",(file,...args)=>{
      if(file===h.config && ++calls===2){
        fs.writeFileSync(file,original);
        throw Object.assign(Error("private-message"),{code,path:"private-path"});
      }
      return stat(file,...args);
    });
    changed(gui);
    fault.mock.restore();
    assert.ok(calls>=2);
    assert.ok(h.exec("enabled(registry.maa)"));
    await h.finish(!edit);
    const entries=auth.audit(h.home).history();
    if(!edit)return assert.equal(entries.length,0);
    assert.equal(entries.length,1);
    assert.equal(entries[0].diff[0].file,gui);
    assert.match(entries[0].reason,/受保护配置变化/);
    assert.match(entries[0].reason,new RegExp("读取后.*lstat.*"+code+".*原授权代次失效"));
  });
}

const notice="app/cache/announcement.md",report="app/data/DailyReport/2026-12-29.json";
for(const source of ["电脑","定时"])for(const [name,bytes] of [
  [frame,png],[notice,"### 更新公告\n新版本"],[report,'{"version":1,"sessions":[]}'],
]){
  for(const [step,code] of [["lstat","EACCES"],["readFile","EBUSY"],["lstat-after","EINTR"]]){
    test("启动期间运行文件读取受阻，恢复后保留审计且只下发一次 · "+[source,name,step].join(" "),async t=>{
      const h=await claimedDaily(t,source),file=path.join(h.live,name);
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.writeFileSync(file,bytes);
      const unlock=blockFileRead(t,file,step,code);
      assert.equal(h.check(),false);
      unlock();
      assert.ok(h.exec("registry.maa.runtimePending && !registry.maa.invalid && !registry.maa.keepReservation"));
      assert.ok(!h.exec("enabled(registry.maa)||registry.maa.digest||appCache.has(maaKey)"));
      assert.equal(h.exec("maaGeneration"),h.generation);
      if(source==="电脑")assert.ok(h.check());
      await h.finish(true);
      const history=auth.audit(h.home).history();
      assert.equal(history.length,1);
      const [entry]=history;
      assert.equal(entry.busy,true);
      assert.equal(entry.diff[0].file,name);
      assert.equal(entry.diff[0].change,"等待复核");
      assert.match(entry.reason,step==="readFile"?/运行文件内容 readFile/:step==="lstat-after"?/读取后.*lstat/:/读取文件属性 lstat/);
      assert.match(entry.reason,new RegExp(code+".*等待复核.*保留原授权代次"));
      assert.doesNotMatch(entry.reason,/配置|PNG 无效|公告格式|JSON 不完整/);
    });
  }
}

for(const [mode,step,code] of [
  ["timeout","readFile","EPERM"],["revoke","lstat","ENOENT"],["hard","readFile","EIO"],
  ["unknown","lstat-after","private-code"],["script","lstat-after","EAGAIN"],["script","readFile","EIO"],
]){
  test("运行文件读取故障不能恢复失效的原轮 · "+[mode,step,code].join(" "),async t=>{
    const h=await claimedDaily(t,step==="readFile"?"定时":"电脑");
    fs.writeFileSync(h.file,png);
    const script=path.join(h.live,"worker.py"),original=fs.readFileSync(script);
    if(mode==="script")fs.appendFileSync(script,"# changed");
    const unlock=blockFileRead(t,h.file,step,code);
    assert.equal(h.check(),false);
    unlock();
    const waiting=mode==="timeout"||mode==="revoke";
    assert.equal(h.exec("!!registry.maa.runtimePending"),waiting);
    const reason=h.exec("maaAudit.history()[0].reason");
    assert.ok(reason.includes(frame));
    assert.ok(reason.includes(mode==="unknown"?"UNKNOWN":code));
    assert.doesNotMatch(reason,/PNG 无效|private-/);
    if(!waiting)assert.match(reason,/原授权代次失效/);
    if(mode==="script"){
      assert.match(reason,/worker\.py.*文件内容变化/);
      fs.writeFileSync(script,original);
    }
    if(mode==="revoke"){
      const file=path.join(h.home,"enabled.json"),grant=fs.readFileSync(file);
      fs.writeFileSync(file,"{}");
      assert.equal(h.check(),false);
      fs.writeFileSync(file,grant);
    }
    if(mode==="timeout"){
      const first=h.exec("maaWriteStarted.at");
      const second=blockFileRead(t,h.file,"lstat","EINTR");
      assert.equal(h.check(),false);
      second();
      assert.equal(h.exec("maaWriteStarted.at"),first);
      const entries=auth.audit(h.home).history();
      assert.equal(entries.length,2);
      assert.match(entries[0].reason,/lstat.*EINTR.*等待复核/);
      assert.match(entries[1].reason,/readFile.*EPERM.*等待复核/);
      assert.ok(entries.every(entry=>entry.at===first));
      h.exec("maaWriteStarted.at-=3200");
      assert.equal(h.check(),false);
      assert.match(h.exec("maaAudit.history()[0].reason"),/readFile.*EPERM.*复核超时.*原授权代次失效/);
    }
    assert.ok(h.check());
    const row=await h.finish(false);
    if(mode==="timeout")assert.match(row.detail,/ADB 就绪后复核.*复核超时/);
    else assert.doesNotMatch(row.detail,/复核超时/);
  });
}

test("空闲时运行文件读取受阻，复核超时才保存诊断",t=>{
  const h=queueFixture(t,()=>assert.fail("空闲复核不应执行任务"));
  fs.writeFileSync(h.file,png);
  const unlock=blockFileRead(t,h.file,"readFile","EBUSY");
  assert.equal(h.exec("recheckMaa()"),false);
  unlock();
  assert.match(h.exec("registry.maa.problem"),/readFile.*EBUSY.*等待复核/);
  assert.equal(h.exec("maaAudit.history().length"),0);
  assert.equal(h.exec("maaWriteStarted.at-=3200;recheckMaa()"),false);
  const [entry]=auth.audit(h.home).history();
  assert.equal(entry.busy,false);
  assert.match(entry.reason,/readFile.*EBUSY.*复核超时.*代次失效/);
});

test("复核时分别识别新错误码、操作和路径，同一故障不重复记录",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.now()});
  const h=await claimedDaily(t,"电脑"),start=Date.now();
  fs.writeFileSync(h.file,png);
  for(const [file,op,code] of [[h.config,"readFile","EACCES"],[h.config,"readFile","EBUSY"],
      [h.config,"lstat","EBUSY"],[h.file,"lstat","EBUSY"]]){
    const unlock=blockFileRead(t,file,op,code,true);
    assert.equal(h.check(),false);
    assert.equal(h.check(),false);
    unlock();
    assert.equal(h.exec("maaWriteStarted.at"),start);
    t.mock.timers.tick(100);
  }
  assert.ok(h.check());
  await h.finish(true);
  const entries=auth.audit(h.home).history().reverse();
  assert.deepEqual(entries.map(entry=>entry.diff[0].file),[gui,gui,gui,frame]);
  assert.match(entries[0].reason,/readFile.*EACCES/);
  assert.match(entries[1].reason,/readFile.*EBUSY/);
  assert.match(entries[2].reason,/lstat.*EBUSY/);
  assert.ok(entries.every(entry=>entry.busy && entry.at===start));
});

test("多处受保护文件变化时，审计保留首项变化和读取故障",t=>{
  const {a,dir,home,write}=setup(t);
  write(frame,png);
  write("worker.py","# changed");
  for(let i=0;i<3;i++)write("app/other"+i+"-".repeat(50)+".py","# added");
  const unlock=blockFileRead(t,path.join(dir,frame),"readFile","EIO");
  const {plugin,wait}=auth.review(()=>read(dir),{grant:a.digest,baseline:a,busy:true});
  unlock();
  assert.equal(wait,null);
  auth.audit(home).observe(plugin,a.digest,a,true);
  const [entry]=auth.audit(home).history();
  assert.ok(entry.reason.includes(frame));
  assert.match(entry.reason,/worker\.py.*文件内容变化.*readFile.*EIO.*代次失效/);
});

test("短写不单独记入审计，叠加读取错误时保留操作且不放宽配置复核",async t=>{
  const h=await claimedDaily(t,"电脑");
  const file=path.join(h.live,notice),config=fs.readFileSync(h.config);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,"### ");
  assert.equal(h.check(),false);
  assert.equal(h.exec("maaAudit.history().length"),0);
  fs.writeFileSync(h.file,png);
  fs.writeFileSync(h.config,"{");
  const unlock=blockFileRead(t,h.file,"readFile","EBUSY");
  assert.equal(h.check(),false);
  unlock();
  assert.ok(h.exec("registry.maa.runtimePending && registry.maa.invalid && registry.maa.keepReservation"));
  assert.match(h.exec("maaAudit.history()[0].reason"),/readFile.*EBUSY.*等待复核/);
  fs.writeFileSync(h.config,config);
  fs.writeFileSync(file,"### 更新");
  await h.finish(true);
});

test("运行文件和配置同时受阻时，不可重试的错误优先于等待",t=>{
  const {a,dir,write}=setup(t);
  write(notice,"### 更新");
  write(frame,png);
  for(const blocked of [frame,notice]){
    const release=[blockFileRead(t,path.join(dir,gui),"lstat","EBUSY"),
      ...[frame,notice].map(name=>blockFileRead(t,path.join(dir,name),"readFile",name===blocked?"EIO":"EPERM"))];
    const {plugin,wait}=auth.review(()=>read(dir,{maaParts:a.parts}),{grant:a.digest,baseline:a});
    for(const unlock of release.reverse())unlock();
    assert.equal(wait,null);
    assert.ok(plugin.invalid&&!plugin.keepReservation&&!plugin.digest);
    assert.ok(plugin.problem.includes(blocked));
    assert.match(plugin.problem,/readFile.*EIO.*原授权代次失效/);
  }
});

test("目录和运行文件同时受阻也要报告已读出的脚本修改，不误报被遮挡的文件已删除",t=>{
  const {a,dir,write}=setup(t);
  write(frame,png);
  write("worker.py","# changed");
  const release=blockDirectory(t,path.join(dir,"app/config"),"EACCES");
  const unlock=blockFileRead(t,path.join(dir,frame),"readFile","EBUSY");
  const {plugin,wait}=auth.review(()=>read(dir),{grant:a.digest,baseline:a});
  unlock();release();
  assert.equal(wait,null);
  assert.match(plugin.problem,/worker\.py.*文件内容变化.*readdir.*EACCES.*原授权代次失效/);
  assert.doesNotMatch(plugin.problem,/已删除/);
});

test("运行文件的读取故障不能绕过规则，真实内容错误不报告为 I/O",t=>{
  const {dir,write,a}=setup(t);
  const choices=[{mode:"strict"},{mode:"custom",rules:["daily"]}].map(maaPolicy=>read(dir,{maaPolicy}));
  write(frame,png);
  for(const baseline of choices)for(const step of fileReadSteps){
    const unlock=blockFileRead(t,path.join(dir,frame),step,"EBUSY");
    const {plugin,wait}=auth.review(()=>read(dir,{maaPolicy:baseline.maaPolicy}),{grant:baseline.digest,baseline});
    unlock();
    assert.equal(wait,null);
    assert.ok(plugin.invalid&&!plugin.digest);
  }
  fs.unlinkSync(path.join(dir,frame));
  for(const [name,content,match] of [[frame,"bad",/PNG 无效/],[notice,"bad",/公告格式/],[report,"{}",/JSON 不完整/]]){
    write(name,content);
    const {plugin,wait}=auth.review(()=>read(dir),{grant:a.digest,baseline:a});
    assert.equal(wait,null);
    assert.match(plugin.problem,match);
    assert.doesNotMatch(plugin.problem,/readFile|lstat|UNKNOWN/);
    fs.unlinkSync(path.join(dir,name));
  }
});

for(const source of ["电脑","定时"])for(const step of fileReadSteps){
  for(const code of ["EBUSY","EACCES","EPERM","EAGAIN","EINTR"]){
    test("已授权配置暂不可读，原轮完整复核后只下发一次 · "+[source,step,code].join(" "),async t=>{
      const h=await claimedDaily(t,source);
      const unlock=blockFileRead(t,h.config,step,code);
      assert.equal(h.check(),false);
      unlock();
      assert.ok(h.exec("registry.maa.runtimePending && registry.maa.invalid && registry.maa.keepReservation"));
      assert.ok(!h.exec("enabled(registry.maa)||registry.maa.digest||appCache.has(maaKey)"));
      assert.equal(h.exec("maaGeneration"),h.generation);
      const [entry]=h.exec("maaAudit.history()");
      assert.equal(entry.diff[0].file,gui);
      assert.equal(entry.busy,true);
      assert.match(entry.reason,step==="readFile"?/readFile/:step==="lstat-after"?/读取后.*lstat/:/读取文件属性 lstat/);
      assert.match(entry.reason,new RegExp(code+".*等待复核.*保留原授权代次"));
      assert.doesNotMatch(entry.reason,/JSON/);
      assert.ok(h.check());
      await h.finish(true);
    });
  }
}

test("配置持续受阻时原轮等待，拒绝新的电脑和手机请求",async t=>{
  const h=await claimedDaily(t,"定时");
  const unlock=blockFileRead(t,h.config,"readFile","EACCES",true);
  h.ready.resolve();await h.waiting();
  await assert.rejects(h.ctx.runMaa("电脑"),/授权/);
  await assert.rejects(h.queue.submit({daily:true},{source:"手机",requestId:"blocked"}),/授权/);
  assert.ok(!h.exec("enabled(registry.maa)||appCache.has(maaKey)"));
  unlock();
  assert.ok(h.check());
  await h.finish(true);
});

test("更换配置读取操作和错误码仍从首次受阻计时，晚到的成功检查不能恢复原轮",async t=>{
  const h=await claimedDaily(t,"电脑");
  const read=blockFileRead(t,h.config,"readFile","EBUSY");
  assert.equal(h.check(),false);
  read();
  const start=h.exec("maaWriteStarted.at");
  const stat=blockFileRead(t,h.config,"lstat","EAGAIN");
  assert.equal(h.check(),false);
  stat();
  assert.equal(h.exec("maaWriteStarted.at"),start);
  h.exec("maaWriteStarted.at-=3200");
  assert.equal(h.check(),false);
  assert.match(h.exec("maaAudit.history()[0].reason"),/readFile.*EBUSY.*复核超时/);
  assert.ok(h.check());
  assert.match((await h.finish(false)).detail,/ADB 就绪后复核.*复核超时/);
});

for(const [mode,step,problem] of [
  ["script","lstat",/worker\.py/],["observed","lstat-after",/受保护配置变化/],
  ["command","readFile",/受保护配置变化/],["revoke","readFile"],["delete","readFile",/删除/],
  ["link","readFile",/硬链接/],
]){
  test("配置读取受阻时已失效的请求不能随原件恢复 · "+mode,async t=>{
    const h=await claimedDaily(t,step==="readFile"?"电脑":"定时");
    const target=mode==="script"?path.join(h.live,"worker.py"):mode==="revoke"?path.join(h.home,"enabled.json"):h.config;
    const original=fs.readFileSync(target,"utf8"),link=path.join(h.home,"linked.json");
    function change(){
      if(mode==="link")fs.linkSync(target,link);
      else if(mode==="delete")fs.unlinkSync(target);
      else if(mode==="revoke")fs.writeFileSync(target,"{}");
      else if(mode==="script")fs.appendFileSync(target,"# modified");
      else fs.writeFileSync(target,original.replace("original","private-command"));
    }
    // Either observe the change during the blocked scan, or only on recovery.
    const simultaneous=mode==="script"||mode==="observed";
    if(simultaneous)change();
    const unlock=blockFileRead(t,h.config,step,"EBUSY");
    assert.equal(h.check(),false);
    unlock();
    if(!simultaneous){
      assert.ok(h.exec("registry.maa.runtimePending"));
      change();
      assert.equal(h.check(),false);
    }
    assert.ok(!h.exec("registry.maa.runtimePending||registry.maa.keepReservation"));
    assert.notEqual(h.exec("maaGeneration"),h.generation);
    if(problem)assert.match(h.exec("registry.maa.problem"),problem);
    if(mode==="link")fs.unlinkSync(link);
    else fs.writeFileSync(target,original);
    assert.ok(h.check());
    await h.finish(false);
  });
}

for(const maaPolicy of [{mode:"smart"},{mode:"custom",rules:["config"]}]){
  test("读后属性受阻也必须比对已解析的主配置和独立备份 · "+maaPolicy.mode,t=>{
    const {dir,write}=setup(t),raw=fs.readFileSync(path.join(dir,gui),"utf8");
    const files=["app/config/gui.json",gui].flatMap(k=>[k,k+".bak"]);
    for(const k of files)write(k,k.endsWith(".bak")?raw.replace("original","backup"):raw);
    const baseline=read(dir,{maaPolicy});
    for(const k of files){
      assert.ok(Object.hasOwn(baseline.parts,k));
      const file=path.join(dir,k),before=fs.readFileSync(file,"utf8");
      for(const changed of [false,true]){
        if(changed)write(k,before.replace(/original|backup/,"private-command"));
        const unlock=blockFileRead(t,file,"lstat-after","EBUSY");
        const {plugin}=auth.review(()=>read(dir,{maaPolicy,maaParts:baseline.parts}),{grant:baseline.digest,baseline});
        unlock();
        assert.equal(!!plugin.keepReservation,!changed,k);
        assert.equal(!!plugin.runtimePending,!changed,k);
        assert.equal(plugin.digest,undefined);
        assert.ok(plugin.problem.includes(k));
        assert.doesNotMatch(plugin.problem,/private-|JSON/);
        if(changed)assert.match(plugin.problem,/受保护配置变化/);
        write(k,before);
      }
    }
  });
}

test("多份配置同时受阻时，每份都要匹配原授权基线",t=>{
  const {dir,write}=setup(t),other="app/config/gui.json";
  const raw=fs.readFileSync(path.join(dir,gui),"utf8");
  write(other,raw);
  const baseline=read(dir);
  for(const mode of ["unchanged","wrong-part","changed"]){
    const parts=mode==="wrong-part"?{...baseline.parts,[gui]:"0".repeat(64)}:baseline.parts;
    if(mode==="changed")write(gui,raw.replace("original","private-command"));
    const first=blockFileRead(t,path.join(dir,other),"lstat","EPERM");
    const second=blockFileRead(t,path.join(dir,gui),"lstat-after","EINTR");
    const {plugin}=auth.review(()=>read(dir,{maaParts:parts}),{grant:baseline.digest,baseline:{...baseline,parts}});
    second();first();
    assert.equal(!!plugin.runtimePending,mode==="unchanged",mode);
    assert.equal(!!plugin.keepReservation,mode==="unchanged",mode);
    if(mode==="changed")assert.match(plugin.problem,/gui\.new\.json.*受保护配置变化/);
    else assert.match(plugin.problem,/gui\.json.*lstat.*EPERM/);
  }
});

for(const step of fileReadSteps){
  test("配置读取等待仅限已授权、允许且基线一致的配置 · "+step,t=>{
    const {dir,write,a}=setup(t);
    const strict=read(dir,{maaPolicy:{mode:"strict"}});
    const custom=read(dir,{maaPolicy:{mode:"custom",rules:["daily"]}});
    function denied(baseline,grant,code="EBUSY",key=gui){
      const unlock=blockFileRead(t,path.join(dir,key),step,code);
      const {plugin,wait}=auth.review(()=>read(dir,{maaPolicy:baseline?.maaPolicy,maaParts:baseline?.parts}),{grant,baseline});
      unlock();
      assert.equal(wait,null);
      assert.ok(!plugin.runtimePending&&!plugin.keepReservation&&!plugin.digest);
      assert.match(plugin.problem,/lstat|readFile/);
      assert.doesNotMatch(plugin.problem,/private-|JSON/);
    }
    for(const baseline of [strict,custom])denied(baseline,baseline.digest);
    denied(a,undefined);
    denied(undefined,a.digest);
    denied({...a,digest:"different"},a.digest);
    for(const bad of [null,{},42,"invalid","0".repeat(64)]){
      denied({...a,parts:{...a.parts,[gui]:bad}},a.digest);
    }
    for(const code of ["ENOENT","EIO","private-code"])denied(a,a.digest,code);
    write(gui+".bak",fs.readFileSync(path.join(dir,gui)));
    denied(a,a.digest,"EBUSY",gui+".bak");
    if(step==="lstat"){
      write("app/config/unlisted.json","{}");
      denied(a,a.digest,"EBUSY","app/config/unlisted.json");
    }
  });
}

test("结构损坏只报告 JSON 错误，短写未比对其余文件时不能保留授权",t=>{
  const {dir,write,a}=setup(t);
  for(const [contents,parts] of [['{"private-value":true}',a.parts],['{',undefined],['{',{[gui]:null}]]){
    write(gui,contents);
    const {plugin,wait}=auth.review(()=>read(dir,{maaParts:parts}),{grant:a.digest,baseline:a});
    assert.equal(wait,null);
    assert.match(plugin.problem,/JSON/);
    assert.doesNotMatch(plugin.problem,/private-|readFile|lstat/);
  }
});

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

function blockDirectory(t,dir,code){
  const list=fs.readdirSync;
  const fault=t.mock.method(fs,"readdirSync",(current,...args)=>{
    if(current===dir)throw Object.assign(Error("private-message"),{code,path:"private-root",syscall:"scandir"});
    return list(current,...args);
  });
  return ()=>fault.mock.restore();
}

test("授权文件重试耗尽时结束目录复核，恢复后旧轮仍不得下发",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.now()});
  const h=await claimedDaily(t,"电脑");
  const dir=path.join(h.live,"app","session");
  fs.mkdirSync(dir);
  const unlockDir=blockDirectory(t,dir,"EPERM");
  const unlockGrant=blockFileRead(t,path.join(h.home,"enabled.json"),"readFile","EBUSY",true);
  assert.equal(h.check(),false);
  const start=h.exec("maaWriteStarted.at");
  for(const [index,ms] of [80,240,600,1200].entries()){
    assert.equal(h.exec("approvalAttempts"),index+1);
    assert.ok(h.exec("approvalTimer && !allowed.maa && !enabled(registry.maa)"));
    assert.equal(h.exec("maaGeneration"),h.generation);
    t.mock.timers.tick(ms);
  }
  assert.ok(Date.now()-start<auth.waitLimit);
  assert.ok(h.exec("!approvalTimer && approvalState==='unknown' && !enabled(registry.maa)"));
  assert.notEqual(h.exec("maaGeneration"),h.generation);
  assert.equal(h.check(),false);
  assert.ok(!h.exec("approvalTimer"));
  unlockGrant();
  unlockDir();
  assert.ok(h.check());
  const row=await h.finish(false);
  assert.match(row.detail,/ADB 就绪后复核.*授权已变化/);
  assert.doesNotMatch(row.detail,/复核超时/);
  const entries=auth.audit(h.home).history();
  assert.equal(entries.length,2);
  const [last,first]=entries;
  assert.match(first.reason,/readdir.*EPERM.*等待复核.*保留原授权代次/);
  assert.equal(last.busy,true);
  assert.equal(last.at,start);
  assert.equal(last.diff[0].file,"app/session");
  assert.match(last.reason,/readdir.*EPERM.*enabled\.json.*重试耗尽.*4 次.*原授权代次失效/);
});

function countBlockedGrants(t,h){
  const grants=path.join(h.home,"enabled.json"),read=fs.readFileSync;
  let reads=0;
  const fault=t.mock.method(fs,"readFileSync",(file,...args)=>{
    if(file===grants){
      reads++;
      throw Object.assign(Error("private-message"),{code:"EBUSY"});
    }
    return read(file,...args);
  });
  return {reads:()=>reads,release:()=>fault.mock.restore()};
}

for(const mode of ["仅授权","持续目录","末次目录错误","立即取消","等待后取消","始终空闲"]){
  test("授权重试从空闲开始，耗尽保留定时轮等待状态 · "+mode,async t=>{
    t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.now()});
    const h=queueFixture(t,()=>assert.fail("授权未恢复不得下发"));
    const start=Date.now(),grants=countBlockedGrants(t,h),dir=path.join(h.live,"app/session");
    fs.mkdirSync(dir);
    const list=fs.readdirSync;
    let code=mode.includes("目录")?"EPERM":null;
    t.mock.method(fs,"readdirSync",(name,...args)=>{
      if(code && name===dir)throw Object.assign(Error("private-message"),{code});
      return list(name,...args);
    });
    assert.equal(h.exec("recheckMaa()"),false);
    assert.ok(h.exec("approvalTimer && interruptedGrant && !maaQueue.busy()"));
    const scheduled=mode!=="始终空闲";
    const result=scheduled && assert.rejects(h.ctx.runMaa("定时"),/授权未能恢复|正在停用/);
    assert.equal(h.queue.busy(),scheduled);
    if(mode==="立即取消")await h.queue.stop("now");
    t.mock.timers.tick(80);
    if(mode==="等待后取消"){
      await h.queue.stop("now");
      assert.equal(h.queue.busy(),false);
    }
    for(const ms of [240,600])t.mock.timers.tick(ms);
    if(mode==="末次目录错误")code="EIO";
    t.mock.timers.tick(1200);
    if(result)await result;
    grants.release();
    code=null;
    assert.ok(h.exec("recheckMaa()"));
    const entries=auth.audit(h.home).history();
    assert.match(entries[0].reason,/重试耗尽.*原授权代次失效/);
    assert.equal(entries[0].busy,scheduled);
    assert.equal(entries[0].at,start);
    if(mode==="末次目录错误")assert.ok(entries.some(e=>e.reason.includes("EIO")));
    assert.equal(h.queue.snapshot().history.length,0);
  });
}

test("授权耗尽唤醒确认后，战报交接不得再次自动读取授权",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.now()});
  const reports=[];
  const h=await claimedDaily(t,"定时",{round:async(row,authorized)=>{reports.push(authorized);return "等待授权后发送"}});
  const grants=countBlockedGrants(t,h);
  assert.equal(h.check(),false);
  h.ready.resolve();
  await new Promise(setImmediate);
  for(const ms of [80,240,600,1200])t.mock.timers.tick(ms);
  assert.ok(h.exec("!approvalTimer && !enabled(registry.maa)"));
  const count=grants.reads();
  await h.finish(false);
  grants.release();
  assert.deepEqual(reports,[false]);
  assert.equal(grants.reads(),count);
});

for(const confirming of [false,true])for(const watching of [false,true]){
  test("授权耗尽后目录仍被占用，真实计时器不再读取授权或切换代次 · "+
      (confirming?"确认等待":"已领取")+(watching?" + 监听":""),{timeout:15000},async t=>{
    const h=await claimedDaily(t,"定时"),settled=Promise.withResolvers();
    const dir=path.join(h.live,"app","session");
    fs.mkdirSync(dir);
    const unlockDir=blockDirectory(t,dir,"EPERM");
    const grants=countBlockedGrants(t,h),complete=h.queue.approvalSettled;
    t.mock.method(h.queue,"approvalSettled",ok=>{
      // Capture before the awakened worker's microtask can reread enabled.json.
      if(!ok)settled.resolve({count:grants.reads(),retired:h.exec("maaGeneration")});
      complete(ok);
    });
    assert.equal(h.check(),false);
    let watched=false;
    if(watching){
      const changed=watchMaa(t,h);
      const timer=setTimeout(()=>{watched=true;changed()},1870);
      t.after(()=>clearTimeout(timer));
    }
    if(confirming){
      h.ready.resolve();
      await new Promise(setImmediate);
      assert.match(h.queue.snapshot().current.step,/等待重新读取插件授权/);
    }
    const {count,retired}=await settled.promise;
    assert.equal(watched,watching);
    assert.equal(h.exec("approvalAttempts"),4);
    assert.notEqual(retired,h.generation);
    // Cover all three ordinary MAA retries (300, 850 and 1800 ms) after the
    // final approval callback, even if the four approval timers fired late.
    await new Promise(resolve=>setTimeout(resolve,3650));
    grants.release();
    unlockDir();
    const extra=grants.reads()-count;
    assert.ok(h.check());
    await h.finish(false);
    assert.deepEqual([extra,h.exec("maaGeneration")===retired],[0,true]);
    assert.equal(auth.audit(h.home).history().length,2);
  });
}

for(const first of [gui,frame])for(const recover of [false,true]){
  test("授权首次受阻的故障不遮挡末次目录错误 · "+first+(recover?" 恢复":" 耗尽"),async t=>{
    t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.now()});
    const h=await claimedDaily(t,"定时"),dir=path.join(h.live,"app","session");
    fs.mkdirSync(dir);
    if(first===frame)fs.writeFileSync(h.file,png);
    const start=Date.now(),release=blockFileRead(t,path.join(h.home,"enabled.json"),"readFile","EBUSY",true);
    const unlockFirst=blockFileRead(t,path.join(h.live,first),"readFile",first===gui?"EACCES":"EBUSY");
    assert.equal(h.check(),false);
    unlockFirst();
    for(const ms of [80,240,600])t.mock.timers.tick(ms);
    if(recover)release();
    const unlock=blockDirectory(t,dir,"EPERM");
    t.mock.timers.tick(1200);
    unlock();
    if(!recover)release();
    assert.ok(h.check());
    await h.finish(recover);
    const entries=auth.audit(h.home).history();
    assert.equal(entries.at(-1).diff[0].file,first);
    assert.ok(entries.some(entry=>entry.diff[0].file==="app/session" && /readdir.*EPERM.*等待复核/.test(entry.reason)));
    assert.equal(entries.filter(entry=>entry.reason.includes("重试耗尽")).length,Number(!recover));
    assert.ok(entries.every(entry=>entry.busy && entry.at===start));
  });
}

for(const at of [0,1,2,3,4]){
  test("授权重试间目录永久错误作废旧轮，耗尽仍记首次时间 · "+at,async t=>{
    t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.now()});
    const h=await claimedDaily(t,"电脑"),dir=path.join(h.live,"app","session");
    fs.mkdirSync(dir);
    const start=Date.now(),release=blockFileRead(t,path.join(h.home,"enabled.json"),"readFile","EBUSY",true);
    let retired;
    for(const [i,ms] of [0,80,240,600,1200].entries()){
      const unlock=i===at&&blockDirectory(t,dir,"EIO");
      if(!i)assert.equal(h.check(),false);
      else t.mock.timers.tick(ms);
      if(unlock)unlock();
      assert.equal(h.exec("maaGeneration")===h.generation,i<at);
      if(i===at)retired=h.exec("maaGeneration");
      if(i>=at){
        assert.equal(h.exec("maaGeneration"),retired);
        assert.ok(!h.exec("interruptedGrant || enabled(registry.maa)"));
      }
    }
    release();
    assert.ok(h.check());
    await h.finish(false);
    const entries=auth.audit(h.home).history();
    assert.equal(entries.length,2);
    assert.match(entries[1].reason,/readdir.*EIO.*原授权代次失效/);
    assert.match(entries[0].reason,/enabled\.json.*重试耗尽.*原授权代次失效/);
    assert.equal(entries[0].at,start);
    assert.equal(entries[0].busy,true);
  });
}

for(const [recover,code] of [[false,"EPERM"],[true,"EPERM"],[false,"EIO"]]){
  test("最后一次授权重试才遇到目录故障 · "+(recover?"授权恢复":"耗尽")+" "+code,async t=>{
    t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.now()});
    const h=await claimedDaily(t,"电脑"),dir=path.join(h.live,"app","session");
    fs.mkdirSync(dir);
    const release=blockFileRead(t,path.join(h.home,"enabled.json"),"readFile","EBUSY",true);
    assert.equal(h.check(),false);
    for(const ms of [80,240,600])t.mock.timers.tick(ms);
    assert.equal(h.exec("approvalAttempts"),4);
    assert.ok(h.exec("approvalTimer && interruptedGrant"));
    assert.equal(h.exec("maaAudit.history().length"),0);
    if(recover)release();
    const unlock=blockDirectory(t,dir,code);
    t.mock.timers.tick(1200);
    unlock();
    if(!recover)release();
    assert.ok(h.exec("!enabled(registry.maa) && !approvalTimer && !interruptedGrant"));
    assert.equal(h.exec("!!(registry.maa.runtimePending || maaWriteStarted)"),recover);
    assert.equal(h.exec("maaGeneration")===h.generation,recover);
    assert.ok(h.check());
    await h.finish(recover);
    const entries=auth.audit(h.home).history();
    const fault=entries.find(entry=>entry.diff[0].file==="app/session");
    assert.match(fault.reason,new RegExp("readdir.*"+code));
    assert.equal(entries[0].busy,true);
    assert.match(entries[0].reason,recover?/等待复核.*保留原授权代次/:/重试耗尽.*原授权代次失效/);
  });
}

for(const mode of ["恢复","超时","目录读取失败","撤权后重新启用"]){
  test("授权文件同时被占用时仍保留本轮目录复核记录 · "+mode,async t=>{
    const h=await claimedDaily(t,mode==="恢复"?"定时":"电脑");
    const dir=path.join(h.live,"app","session");
    fs.mkdirSync(dir);
    const unlockDir=blockDirectory(t,dir,mode==="目录读取失败"?"EIO":"EPERM");
    const unlockGrant=blockFileRead(t,path.join(h.home,"enabled.json"),"readFile","EBUSY",true);
    assert.equal(h.check(),false);
    assert.ok(h.exec("approvalState==='unknown' && !allowed.maa && !enabled(registry.maa)"));
    if(mode==="超时"){
      h.exec("maaWriteStarted.at-=4000");
      assert.equal(h.check(),false);
    }
    unlockGrant();
    unlockDir();
    if(mode==="撤权后重新启用"){
      const grants=path.join(h.home,"enabled.json"),original=fs.readFileSync(grants);
      fs.writeFileSync(grants,"{}");
      assert.equal(h.check(),false);
      fs.writeFileSync(grants,original);
    }
    assert.ok(h.check());
    const row=await h.finish(mode==="恢复");
    const entries=auth.audit(h.home).history();
    assert.equal(entries.length,mode==="超时"?2:1);
    const [last]=entries;
    assert.equal(last.busy,true);
    assert.equal(last.diff[0].file,"app/session");
    assert.match(last.reason,mode==="超时"?/readdir.*EPERM.*复核超时.*代次失效/:
      mode==="目录读取失败"?/readdir.*EIO.*代次失效/:/readdir.*EPERM.*等待复核/);
    if(mode==="超时")assert.match(row.detail,/ADB 就绪后复核.*超时/);
  });
}

// The first complete read may be the check at ADB ready, several seconds
// after the watcher paused the plugin. No intervening timer is guaranteed.
for(const kind of ["frame","notice","log","config"]){
  test("首次完整复核必须在原时限内返回 · "+kind,t=>{
    const {a,dir,write}=setup(t);
    const review=(ms,wait)=>auth.review(()=>read(dir,{maaParts:a.parts}),{grant:a.digest,baseline:a,now:()=>ms,wait});
    const name={frame,notice:"app/cache/announcement.md",log:"app/debug/gui.log",config:"app/config/gui.new.json"}[kind];
    const file=path.join(dir,name);
    const data={frame:png,notice:Buffer.from("### 更新公告\n新版"),log:Buffer.from("test"),
      config:fs.readFileSync(path.join(dir,"app/config/gui.new.json"))}[kind];
    write(name,kind==="log"?data:data.subarray(0,kind==="config"?-1:kind==="frame"?25:5));
    const stat=fs.lstatSync;
    const lock=kind==="log"&&t.mock.method(fs,"lstatSync",(f,...args)=>{
      if(f===file)throw Object.assign(Error("private-message"),{code:"EBUSY",path:f});
      return stat(f,...args);
    });
    const first=review(0);
    assert.ok(first.plugin.runtimePending);
    if(lock)lock.mock.restore();
    write(name,data);
    assert.equal(review(auth.waitLimit-1,first.wait).plugin.digest,a.digest);
    const late=review(auth.waitLimit,first.wait);
    assert.equal(late.plugin.digest,undefined);
    assert.ok(late.plugin.runtimeTimedOut);
    assert.ok(late.retry>0);
    assert.ok(late.plugin.problem.includes(name));
    assert.match(late.plugin.problem,/复核超时.*代次失效/);
    assert.doesNotMatch(late.plugin.problem,/private-|flyos-approval-/);
    assert.equal(review(auth.waitLimit+late.retry,late.wait).plugin.digest,a.digest);
    write("worker.py","# protected change");
    const edited=review(auth.waitLimit,first.wait);
    assert.match(edited.plugin.problem,/worker\.py/);
    assert.ok(!edited.plugin.runtimeTimedOut);
  });
}

for(const mode of ["late","overlap","twice","revoke-first","edit-first"]){
  test("ADB 就绪前的复核原因只属于当时的授权 · "+mode,async t=>{
    const entered=Promise.withResolvers(),resume=Promise.withResolvers();
    let runs=0,sent=0;
    const h=queueFixture(t,async(_,{claim,confirm})=>{
      runs++;claim();entered.resolve();await resume.promise;
      if(!await confirm())return {state:"failed",stage:"adbReady",reason:"auth"};
      sent++;
      return {state:"success"};
    });
    const check=()=>h.exec("recheckMaa()");
    const {id}=await h.ctx.runMaa("电脑");
    await entered.promise;
    const queued=await h.ctx.runMaa("定时");
    const timedOut=!mode.endsWith("-first");
    if(!timedOut){
      const file=mode==="revoke-first"?path.join(h.home,"enabled.json"):path.join(h.live,"worker.py");
      const original=fs.readFileSync(file);
      fs.writeFileSync(file,mode==="revoke-first"?"{}":"# changed");
      assert.equal(check(),false);
      fs.writeFileSync(file,original);
      assert.ok(check());
    }else{
      h.partial();
      assert.equal(check(),false);
      const started=h.exec("maaWriteStarted.at");
      if(mode==="twice")h.exec("maaWriteStarted.at-=4000; recheckMaa()");
      h.complete();
      if(mode==="overlap"){
        const readFile=fs.readFileSync;
        const lock=t.mock.method(fs,"readFileSync",(file,...args)=>{
          if(file===path.join(h.home,"enabled.json"))throw Object.assign(Error(),{code:"EBUSY"});
          return readFile(file,...args);
        });
        assert.equal(check(),false);
        lock.mock.restore();
      }
      if(mode!=="twice"){
        assert.equal(h.exec("maaWriteStarted?.at"),started);
        h.exec("maaWriteStarted.at-=4000");
        assert.equal(check(),false);
      }
      assert.ok(check());
    }
    let release;
    if(mode==="twice"||!timedOut){
      const dir=path.join(h.live,"app","session");
      fs.mkdirSync(dir);
      release=blockDirectory(t,dir,"EBUSY");
      assert.equal(check(),false);
      h.exec("maaWriteStarted.at-=4000");
      assert.equal(check(),false);
      if(mode==="twice"){release();assert.ok(check());}
    }
    resume.resolve();
    await h.queue.stop("drain");
    if(!timedOut)release();
    assert.deepEqual([runs,sent],[1,0]);
    const rows=h.queue.snapshot().history;
    assert.deepEqual(rows.map(row=>row.id),[queued.id,id]);
    assert.match(rows[1].detail,/ADB 就绪后复核/);
    for(const row of rows){
      assert.equal(row.status,"失败");
      assert.equal(row.detail.includes("复核超时"),timedOut,row.detail);
      if(!timedOut)assert.match(row.detail,/授权已变化/);
    }
    assert.ok(check());
    h.queue.resume();
    await h.ctx.runMaa("电脑");await h.queue.stop("drain");
    assert.deepEqual([runs,sent],[2,1]);
    assert.equal(h.queue.snapshot().history[0].status,"成功");
  });
}

// Reach the last 200 ms without making the test depend on the machine's
// timer granularity. The registry and the queue still perform real scans.
for(const mode of ["watch","silent","last-check","timeout","delayed","slow","script","regrant","cancel"]){
  test("ADB 就绪后的目录复核遵守原截止时间 · "+mode,{timeout:5000},async t=>{
    const silent=mode==="silent"||mode==="last-check";
    const start=Date.now();
    t.mock.timers.enable({apis:["setTimeout","Date"],now:start});
    let extra=0,workers=0,sent=0,release;
    t.mock.method(performance,"now",()=>Date.now()-start+extra);
    const advance=async ms=>{
      t.mock.timers.tick(ms);
      await new Promise(resolve=>setImmediate(resolve));
    };
    const h=queueFixture(t,async(_,{claim,confirm,signal})=>{
      workers++;claim();
      fs.mkdirSync(dir);
      release=blockDirectory(t,dir,"EBUSY");
      if(!await confirm())return signal.aborted?{state:"stopped"}:{state:"failed",reason:"auth",stage:"adbReady"};
      sent++;
      return {state:"success"};
    });
    const dir=path.join(h.live,"app","session");
    const grant=h.exec("allowed.maa");
    const {id}=await h.ctx.runMaa(silent?"定时":"电脑");
    await advance(0);
    for(const ms of [100,200,400,800,1500])await advance(ms);
    assert.equal(h.queue.snapshot().current?.id,id);
    assert.deepEqual([workers,sent],[1,0]);
    if(mode==="timeout"){
      await advance(auth.waitLimit-3000);
      release();
      h.exec("recheckMaa()");
    }else if(mode==="cancel"){
      await h.ctx.action("maaQueue",{op:"cancel",id});
      release();
    }else{
      await advance(90);
      if(mode==="last-check")await advance(50);
      if(mode==="regrant"){
        await h.ctx.action("revokeMaa");
        fs.writeFileSync(path.join(h.home,"enabled.json"),JSON.stringify({maa:grant}));
      }
      release();
      if(!silent){
        // Even after a successful watcher scan the worker must check again.
        assert.equal(h.exec("recheckMaa()"),true);
        if(mode==="script")fs.appendFileSync(path.join(h.live,"worker.py"),"# changed");
        if(mode==="delayed")extra=120;
        if(mode==="slow"){
          const list=fs.readdirSync;
          t.mock.method(fs,"readdirSync",(file,...args)=>{
            if(file===dir)extra=120;
            return list(file,...args);
          });
        }
        await advance(0);
        if(mode==="watch")assert.equal(sent,1);
      }
    }
    await advance(mode==="last-check"?10:60);
    await advance(150);
    await h.queue.stop("drain");
    const [row]=h.queue.snapshot().history;
    const ok=mode==="watch"||silent;
    assert.deepEqual([row.id,workers,sent],[id,1,Number(ok)]);
    assert.equal(row.status,ok?"成功":mode==="cancel"?"已停止":"失败");
    if(["timeout","delayed","slow"].includes(mode))assert.match(row.detail,/ADB 就绪后复核.*超时.*未下发/);
    if(["script","regrant"].includes(mode))assert.match(row.detail,/授权已变化/);
  });
}

// Reproduce the watcher firing between the worker's claim and ADB ready.
// The directory existed in the parent listing and can vanish before readdir.
for(const source of ["电脑","定时"]){
  for(const code of ["ENOENT","EBUSY","EPERM","EACCES"]){
    test("MuMu 启动期间临时目录消失，原轮复核后仅下发一次 · "+source+code,async t=>{
      let runs=0,sent=0,during;
      const h=queueFixture(t,async(_,{claim,confirm})=>{
        runs++;claim();
        const dir=path.join(h.live,"app","logs","instance");
        fs.mkdirSync(dir,{recursive:true});
        const restore=blockDirectory(t,dir,code);
        h.exec("recheckMaa()");
        during=h.exec("[!!enabled(registry.maa),!!registry.maa.runtimePending,registry.maa.digest,maaGeneration]");
        restore();
        fs.rmdirSync(dir);
        if(source==="电脑")h.exec("recheckMaa()");
        if(!await confirm())return {state:"failed",reason:"auth",stage:"adbReady"};
        sent++;
        return {state:"success"};
      });
      const generation=h.exec("maaGeneration");
      const {id}=await h.ctx.runMaa(source);
      await h.queue.stop("drain");
      const [row]=h.queue.snapshot().history;
      assert.deepEqual([runs,sent,row.id,row.status],[1,1,id,"成功"]);
      assert.deepEqual([...during],[false,true,undefined,generation]);
      assert.equal(h.exec("maaGeneration"),generation);
      assert.equal(h.exec("registry.maa.digest===allowed.maa"),true);
      const history=h.exec("maaAudit.history()");
      assert.equal(history.length,1);
      assert.equal(history[0].busy,true);
      assert.equal(history[0].diff[0].file,"app/logs/instance");
      assert.match(history[0].reason,new RegExp("readdir.*"+code+".*代次"));
      assert.doesNotMatch(JSON.stringify(history)+JSON.stringify(row),/private-|flyos-approval-/);
    });
  }
}

for(const mode of ["recover","timeout","late","overlap","overlap-ok","overlap-script","cancel","regrant","script","hidden","hard"]){
  test("目录重读只保留原授权与时限，不恢复已失效的任务 · "+mode,async t=>{
    let runs=0,sent=0;
    const entered=Promise.withResolvers(),resume=Promise.withResolvers();
    const h=queueFixture(t,async(_,{claim,confirm,signal})=>{
      runs++;claim();
      entered.resolve();await resume.promise;
      if(!await confirm())return signal.aborted?{state:"stopped"}:{state:"failed",reason:"auth",stage:"adbReady"};
      sent++;
      return {state:"success"};
    });
    const grant=h.exec("allowed.maa"),epoch=h.exec("maaGeneration");
    const {id}=await h.ctx.runMaa("电脑");
    await entered.promise;
    const dir=path.join(h.live,"app","instance");
    fs.mkdirSync(dir);
    const restore=blockDirectory(t,dir,mode==="hard"?"EINVAL":"EBUSY");
    const script=path.join(h.live,"worker.py"),original=fs.readFileSync(script);
    if(mode==="script")fs.appendFileSync(script,"# changed");
    if(mode==="hidden")fs.writeFileSync(path.join(dir,"extra.py"),"# changed");
    assert.equal(h.exec("recheckMaa()"),false);
    const deferred=!["script","hard"].includes(mode);
    assert.equal(h.exec("!!registry.maa.runtimePending"),deferred);
    assert.equal(h.exec("!!enabled(registry.maa)"),false);
    if(deferred){
      await assert.rejects(h.ctx.runMaa("电脑"),/授权/);
      await assert.rejects(h.queue.submit({daily:true},{source:"手机",requestId:"phone-blocked"}),/授权/);
    }
    if(mode==="regrant"){
      await h.ctx.action("revokeMaa");
      fs.writeFileSync(path.join(h.home,"enabled.json"),JSON.stringify({maa:grant}));
      h.exec("recheckMaa()");
    }
    if(mode.startsWith("overlap")){
      // A second, independent approval read error must not restart the clock.
      const list=fs.readFileSync;
      const lock=t.mock.method(fs,"readFileSync",(file,...args)=>{
        if(file===path.join(h.home,"enabled.json"))throw Object.assign(Error(),{code:"EBUSY"});
        return list(file,...args);
      });
      if(mode==="overlap")h.exec("maaWriteStarted.at-=4000");
      if(mode==="overlap-script")fs.appendFileSync(script,"# permission changed");
      assert.equal(h.exec("recheckMaa()"),false);
      assert.equal(h.exec("!!enabled(registry.maa)"),false);
      if(mode==="overlap-script")fs.writeFileSync(script,original);
      lock.mock.restore();
    }
    if(mode==="timeout"||mode==="late")h.exec("maaWriteStarted.at-=4000");
    if(mode==="timeout")assert.equal(h.exec("recheckMaa()"),false);
    if(mode==="cancel")await h.ctx.action("maaQueue",{op:"cancel",id});
    if(mode==="recover"){
      resume.resolve();await h.waiting();
      assert.deepEqual([runs,sent],[1,0]);
    }
    restore();
    if(mode==="timeout")assert.equal(h.exec("recheckMaa()"),true);
    if(mode==="script")fs.writeFileSync(script,original);
    resume.resolve();
    await h.queue.stop("drain");
    const [row]=h.queue.snapshot().history;
    assert.equal(row.id,id);
    const proceeds=mode==="recover"||mode==="overlap-ok";
    assert.equal(row.status,proceeds?"成功":mode==="cancel"?"已停止":"失败");
    if(mode==="timeout"||mode==="late"){
      assert.match(row.detail,/ADB 就绪后复核.*复核超时/);
      assert.match(h.exec("maaAudit.history()[0].reason"),/超时.*代次/);
    }
    if(mode==="hidden")fs.unlinkSync(path.join(dir,"extra.py"));
    assert.equal(h.exec("recheckMaa()"),true);
    h.queue.resume();
    assert.equal(h.exec("maaGeneration")===epoch,proceeds||mode==="cancel");
    assert.deepEqual([runs,sent,h.queue.snapshot().history.length],[1,Number(proceeds),1]);
  });
}

test("目录短暂失读不产生可用插件，不豁免基线文件、插件根目录或其他插件",t=>{
  const {dir,home,a}=setup(t);
  const review=()=>auth.review(()=>read(dir),{grant:a.digest,baseline:a});
  for(const relative of [".","app","app/config","mobile","app/session"]){
    const target=path.join(dir,relative);
    fs.mkdirSync(target,{recursive:true});
    const restore=blockDirectory(t,target,"EBUSY");
    assert.throws(()=>read(dir));
    const {plugin,wait}=review();
    assert.equal(plugin.digest,undefined);
    assert.equal(!!plugin.runtimePending,relative==="app/session");
    assert.equal(!!wait,relative==="app/session");
    assert.match(plugin.problem,/readdir.*EBUSY/);
    restore();
  }
  const other=path.join(home,"other");
  fs.cpSync(dir,other,{recursive:true});
  const file=path.join(other,"manifest.json");
  fs.writeFileSync(file,JSON.stringify({...JSON.parse(fs.readFileSync(file)),id:"other"}));
  const release=blockDirectory(t,path.join(other,"app","session"),"EPERM");
  assert.throws(()=>read(other),e=>!auth.isRuntimePending(e)&&e.code==="EPERM");
  release();
});

test("目录占用更换路径和错误码也沿用第一次的截止时间，重读后暴露新增文件",t=>{
  const {dir,a}=setup(t);
  const review=(time,wait)=>auth.review(()=>read(dir),{grant:a.digest,baseline:a,now:()=>time,wait});
  let wait;
  for(const [name,code,at] of [["first","EBUSY",0],["next","EPERM",auth.waitLimit-1]]){
    const target=path.join(dir,"app",name);
    fs.mkdirSync(target);
    const restore=blockDirectory(t,target,code);
    const result=review(at,wait);
    assert.equal(result.retry,Math.min(300,auth.waitLimit-at));
    assert.equal(result.wait.at,0);
    wait=result.wait;
    restore();
  }
  fs.writeFileSync(path.join(dir,"app","next","new.py"),"# changed");
  const result=review(auth.waitLimit-1,wait);
  assert.notEqual(result.plugin.digest,a.digest);
  assert.match(result.plugin.problem,/new\.py/);
  assert.equal(result.wait,null);
});
