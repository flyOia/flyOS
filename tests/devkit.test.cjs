const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),p=require("node:path");
const {paths,initialize}=require("../src/main/profile.cjs");
const {createVersions,validate}=require("../src/main/devkit/versions.cjs");
const {diagnosis,health}=require("../src/main/devkit/center.cjs");
const {createTasks}=require("../src/main/tasks.cjs");
const {read}=require("../src/main/plugins.cjs");

function environment(t){
  const base=fs.mkdtempSync(p.join(os.tmpdir(),"flyos-dev-"));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const settings={bin:p.join(base,"core"),appData:base,userData:p.join(base,"profile"),profile:p.join(base,"daily")};
  const daily=initialize(paths(settings));
  const lab=initialize(paths({...settings,sandbox:true}));
  return {settings,daily,lab};
}
function setup(t,{id="hello",busy=()=>false,verify,confirm=async()=>true,version=1,ordinary=false}={}){
  const env=environment(t), lab=env.lab;
  const daily=ordinary?initialize(paths({...env.settings,profile:undefined})):env.daily;
  fs.mkdirSync(daily.plugins,{recursive:true});
  const src=p.join(lab.plugins,id),live=p.join(daily.plugins,id);
  const config=p.join(daily.data(id),"state.json");
  fs.writeFileSync(config,JSON.stringify({armed:true,since:100,cooldown:240,stations:[3]}));
  for(const dir of [src,live]){
    fs.mkdirSync(dir);
    const v=dir===src?2:1;
    const m={id,name:id,version:String(v),dataVersion:v===2?version:1,apiVersion:1,provider:{type:"static",data:{value:v}},
      widgets:[{id:"value",template:"metric",size:"1x1"}]};
    if(id==="maa")m.application=true;
    fs.writeFileSync(p.join(dir,"manifest.json"),JSON.stringify(m));
    fs.writeFileSync(p.join(dir,"asset.txt"),String(v));
  }
  const releases=createVersions({layout:lab,root:lab.plugins});
  const meta=releases.publish(id,src,read(src).digest,["读取模拟数据"],"调整卡片");
  const ops=[];
  let digest=read(live).digest;
  const hooks={layout:daily,root:daily.plugins,busy,verify,delay:5,enabled:a=>a.digest===digest,
    pause:async()=>ops.push("pause"),resume:async()=>ops.push("resume"),
    activate:(_,a,active)=>{if(active)digest=a.digest;ops.push(a.version)},
    confirm:async details=>{ops.push("confirm");return confirm(details)}};
  return {id,lab,live,daily,config,meta,ops,hooks,versions:createVersions(hooks)};
}

test("同一核心加载个人配置，沙盒数据与日常版隔离",t=>{
  const {settings,daily,lab}=environment(t);
  assert.notEqual(daily.plugins,lab.plugins);
  const state=p.join(daily.data("hello"),"settings.json");
  fs.writeFileSync(state,"original");
  fs.writeFileSync(p.join(lab.data("hello"),"settings.json"),"simulated");
  assert.equal(fs.readFileSync(p.join(initialize(paths(settings)).data("hello"),"settings.json"),"utf8"),"original");
  assert.throws(()=>paths({...settings,profile:lab.base}),/重叠/);
  assert.equal(paths({...settings,profile:undefined}).system,settings.userData);
});

test("确认一次，等待任务完成后重启并保留排队状态，支持手动回滚",async t=>{
  let busy=true;
  const {config,live,meta,ops,versions,id}=setup(t,{id:"charger-monitor",busy:()=>busy});
  const original=fs.readFileSync(config,"utf8");
  const result=versions.change(meta);
  await new Promise(r=>setTimeout(r,20));
  assert.deepEqual(ops,["confirm"]);
  assert.equal(versions.list(id).status.phase,"waiting");
  busy=false;
  await result;
  assert.deepEqual(ops,["confirm","pause","2","resume"]);
  assert.equal(read(live).version,"2");
  assert.equal(fs.readFileSync(config,"utf8"),original);
  fs.writeFileSync(config,"newer");
  await versions.change({...versions.list(id).backups[0],rollback:true});
  assert.equal(read(live).version,"1");
  assert.equal(fs.readFileSync(config,"utf8"),"newer");
});

test("启动检查失败自动恢复旧代码、用户数据及授权",async t=>{
  const state=setup(t,{verify:async(id,plugin)=>{
    if(plugin.version==="2"){
      fs.writeFileSync(state.config,"failed migration");
      throw Error("模拟服务故障");
    }
  }});
  const {versions,meta,live,config,id,hooks}=state;
  const original=fs.readFileSync(config,"utf8");
  await assert.rejects(versions.change(meta),/模拟服务故障/);
  assert.equal(versions.list(id).status.phase,"rolledBack");
  assert.ok(hooks.enabled(read(live)));
  assert.equal(read(live).version,"1");
  assert.equal(fs.readFileSync(config,"utf8"),original);
});

test("确认后包被替换、错误摘要或不兼容数据均中止切换",async t=>{
  const {versions,live,meta,lab,id}=setup(t,{confirm:async()=>{
    fs.writeFileSync(p.join(lab.lab,"releases",id,meta.key,"code","asset.txt"),"changed");return true;
  }});
  await assert.rejects(versions.change({...meta,digest:"other"}),/版本/);
  await assert.rejects(versions.change(meta),/版本/);
  assert.equal(read(live).version,"1");
  const incompatible=setup(t,{version:2});
  await assert.rejects(incompatible.versions.change(incompatible.meta),/不兼容/);
  assert.deepEqual(incompatible.ops,[]);
});

test("更新时异常退出，下次启动按本地事务记录恢复",t=>{
  const {daily,live,versions,id,config,hooks}=setup(t);
  const dir=p.join(daily.plugins,".versions");
  const key=require("node:crypto").randomUUID();
  const saved=p.join(dir,id,key);
  fs.mkdirSync(saved,{recursive:true});
  const {version,digest,dataVersion}=validate(live,id);
  fs.renameSync(live,p.join(saved,"code"));
  fs.unlinkSync(config);
  fs.rmdirSync(daily.data(id));
  fs.writeFileSync(p.join(daily.system,"pending-plugin-update.json"),JSON.stringify({id,key,old:{id,version,digest,dataVersion},active:true,hadData:false}));
  versions.recover();
  assert.ok(hooks.enabled(read(live)));
  assert.equal(versions.list(id).status.phase,"rolledBack");
});

test("健康判定按插件周期变化，诊断不携带原始错误或采样",()=>{
  const row={active:true,sample:{time:100,data:{token:"private"}},interval:5};
  assert.equal(health(row,20000),"数据过期");
  assert.equal(health({...row,interval:60},20000),"正常");
  assert.equal(health({...row,offline:true}),"电脑离线");
  assert.equal(health({...row,active:false,authorized:true}),"授权失效");
  assert.doesNotMatch(diagnosis({...row,id:"hello",version:"/private/home"}),/private/);
});

test("有排队任务需明确选择，收到清空回执才停用",async()=>{
  let busy=true,open;
  const done=new Promise(r=>open=r);
  const ops=[];
  const queue={busy:()=>busy,snapshot:()=>({waiting:[{}],current:{title:"模拟轮",step:"2 / 4"}}),
    async stop(mode){ops.push(mode);await done;busy=false},resume(){ops.push("resume")}};
  const api=createTasks({queue:()=>queue,pending:new Map(),plugin:id=>({digest:"v1"}),isEnabled:()=>true,
    changed(){},disable:id=>ops.push(id)});
  const row=await api.request({id:"maa",mode:"idle"});
  assert.equal(row.progress,50);assert.equal(row.waiting,1);
  const request=api.request({id:"maa",mode:"after"});
  assert.deepEqual(ops,["drain"]);
  open();await request;
  assert.deepEqual(ops,["drain","maa","resume"]);
});

test("联调 · 两轮 MAA 与充电站排队同时运行，确认后等待收尾，切换与失败恢复均保留最初排队状态",async t=>{
  const {createCharger}=require("../src/main/charger.cjs");
  const {createQueue}=require("../src/main/maa/queue.cjs");
  const gate=Promise.withResolvers();
  const events=[];
  let fail=false,charge,queue;
  const {daily,hooks,meta,id,config}=setup(t,{id:"charger-monitor"});
  const spawnMonitor=()=>createCharger({root:daily.plugins,sandbox:true,trusted:()=>true,refresh:()=>{}});
  charge=spawnMonitor();
  const first=await charge.snapshot();
  await charge.reserve({stations:[0],armed:true,revision:first.revision});
  const waiting=await charge.snapshot();
  const original=fs.readFileSync(config,"utf8");
  queue=createQueue({layout:daily,sandbox:true,allowed:()=>true,
    runner:{
      async run(round,{claim}){
        events.push(round.daily?"定时":"手机");
        claim();await gate.promise;
        return {state:"success"};
      },
      async shutdown(){events.push("收尾");return true;}
    }});
  await queue.submit({tasks:["Fight"],fight:{stage:"1-7",times:6}},{source:"手机",requestId:"test-10001"});
  await queue.submit({daily:true},{source:"定时"});
  const versions=createVersions({...hooks,busy:()=>queue.busy(),
    confirm:async()=>{events.push("确认");return true},
    async pause(){events.push("停监控");await charge.pause()},
    async resume(){events.push("启监控");charge=spawnMonitor();await charge.sync()},
    async verify(){
      const current=await charge.snapshot();
      assert.deepEqual([current.armed,current.selected,current.since,current.revision],[true,[0],waiting.since,waiting.revision]);
      assert.equal(fs.readFileSync(config,"utf8"),original);
      if(fail){
        fail=false;
        fs.writeFileSync(config,"broken");
        throw Error("故障演练");
      }
    }
  });
  const result=versions.change(meta);
  await new Promise(r=>setTimeout(r,10));
  assert.equal(versions.list(id).status.phase,"waiting");
  assert.deepEqual(events,["手机","确认"]);
  gate.resolve();await result;
  assert.deepEqual(events,["手机","确认","定时","收尾","停监控","启监控"]);
  assert.ok(queue.snapshot().history.every(r=>r.status==="成功"));
  fail=true;
  await assert.rejects(versions.change({...versions.list(id).backups[0],rollback:true}),/故障演练/);
  assert.equal(versions.list(id).status.phase,"rolledBack");
  assert.equal((await charge.snapshot()).since,waiting.since);
  assert.equal(fs.readFileSync(config,"utf8"),original);
});

test("沙盒发布拒绝私有数据，不为未知路径生成备份",t=>{
  const {lab,id,versions}=setup(t);
  const service=createVersions({layout:lab,root:lab.plugins});
  const source=p.join(lab.plugins,id);
  fs.writeFileSync(p.join(source,"config.json"),"{}");
  assert.throws(()=>service.publish(id,source,read(source).digest,[],""),/私有文件/);
  assert.throws(()=>versions.list("../hello"),/编号/);
});

test("MAA 升级与回退都保留独立安装的程序、适配器及运行数据",async t=>{
  const {daily,lab}=environment(t),id="maa";
  const dirs=[p.join(lab.plugins,id),p.join(daily.plugins,id)];
  for(const [i,dir] of dirs.entries()){
    fs.mkdirSync(dir);
    for(const file of ["manifest.json","worker.py","open.py"])
      fs.copyFileSync(p.join("packages/maa",file),p.join(dir,file));
    if(i===0)fs.appendFileSync(p.join(dir,"worker.py"),"\n# tested build");
  }
  const [source,live]=dirs;
  fs.mkdirSync(p.join(live,"app/debug"),{recursive:true});
  fs.writeFileSync(p.join(live,"app/MAA.exe"),"sample file");
  fs.writeFileSync(p.join(live,"MaaControl.exe"),"test adapter");
  fs.writeFileSync(p.join(live,"app/debug/gui.log"),"first");
  let approved=read(live).digest;
  const v=createVersions({root:daily.plugins,layout:daily,busy:()=>false,
    confirm:async()=>true,pause:async()=>{},resume:async()=>{},
    activate:(_,a)=>{approved=a.digest},enabled:a=>approved===a.digest});
  const release=createVersions({root:lab.plugins,layout:lab}).publish(id,source,read(source).digest,[],"");
  await v.change(release);
  assert.equal(read(live).digest,approved);
  assert.equal(fs.readFileSync(p.join(live,"MaaControl.exe"),"utf8"),"test adapter");
  assert.equal(fs.readFileSync(p.join(live,"app/MAA.exe"),"utf8"),"sample file");
  fs.writeFileSync(p.join(live,"app/debug/gui.log"),"second");
  await v.change({...v.list(id).backups[0],rollback:true});
  assert.equal(fs.readFileSync(p.join(live,"app/debug/gui.log"),"utf8"),"second");
  assert.equal(read(live).digest,approved);
});

test("真实宿主更新流程不会让历史授权重新启用停用的插件",async t=>{
  const vm=require("node:vm"),{createRequire}=require("node:module");
  const {daily,id,meta}=setup(t);
  // Deliberately leave an obsolete approval matching the target, not the
  // installed copy. Merely changing versions must not reactivate the plugin.
  const permissions=p.join(daily.system,"enabled.json");
  fs.writeFileSync(permissions,JSON.stringify({[id]:meta.digest}));
  const main=p.resolve(__dirname,"../src/main/main.cjs"),fromMain=createRequire(main);
  let approvals=0;
  const injected={
    electron:{app:{getPath:()=>daily.system,setPath(){},commandLine:{appendSwitch(){}},requestSingleInstanceLock:()=>false,quit(){}},
      protocol:{registerSchemesAsPrivileged(){}},
      dialog:{showMessageBox:async()=>{approvals++;return {response:1}}}},
    "./layout.cjs":daily,
  };
  const context=vm.createContext({__dirname:p.dirname(main),process:{env:{}},clearTimeout,setTimeout,
    require:key=>injected[key]??fromMain(key)});
  const exec=code=>vm.runInContext(code,context,{filename:main});
  exec(fs.readFileSync(main,"utf8"));
  exec("developer=createDeveloper();scan()");
  assert.equal(exec("enabled(registry.hello)"),false);
  await context.action("developer",{...meta,op:"change"});
  assert.equal(exec("registry.hello.digest"),meta.digest);
  assert.equal(exec("enabled(registry.hello)"),false);
  assert.equal(JSON.parse(fs.readFileSync(permissions))[id],false);
  const old=(await context.action("developer",{id,op:"versions"})).backups[0];
  await context.action("developer",{...old,op:"change",rollback:true});
  assert.equal(exec("enabled(registry.hello)"),false);
  assert.equal(approvals,2);
  exec("developer.close()");
});

test("开发者中心的六份手机预览复用桌面模拟数据，交接报告排除原始采样",async t=>{
  const {lab}=environment(t);
  const {createCenter}=require("../src/main/devkit/center.cjs");
  const {createBusiness}=require("../src/main/business.cjs");
  const {installFixtures}=require("../src/main/devkit/fixtures.cjs");
  const allowed={},registry={};
  installFixtures(lab.plugins,allowed);
  for(const id of Object.keys(allowed))registry[id]=read(p.join(lab.plugins,id));
  const center=createCenter({layout:lab,root:lab.plugins,registry:()=>registry,enabled:()=>true,
    approved:()=>true,interval:a=>a.interval,failures:()=>"",audit:{history:()=>[]},
    memory:id=>({data:id==="flclash"?{widgets:{quota:{value:0,used:0,total:100,token:"private-key"}}}:
      {value:0,token:"private-key"},time:Date.now(),ms:5}),
    business:createBusiness({root:lab.plugins,sandbox:true,enabled:()=>true,trusted:()=>true})});
  t.after(()=>center.close());
  for(const id of ["maa","ai-quota","dorm-ddns","charger-monitor","homework","flclash"]){
    const result=await center.command({op:"inspect",id});
    assert.equal(result.health,"正常");
    assert.match(result.reading,/0/);
    assert.doesNotMatch(result.diagnostic+result.reading,/private-key/);
    assert.ok(result.handoff.includes(id));
    const original=fs.readFileSync(p.resolve(__dirname,"../docs/handoffs",id+".md"),"utf8").trim();
    assert.ok(result.handoff.length<=3600);
    assert.doesNotMatch(result.handoff+result.diagnostic,/private-key/);
    if(id==="maa"){
      assert.match(result.handoff,/插件目录为 packages\/maa\//);
      assert.match(result.handoff,/\*\*验证\*\*/);
      assert.match(result.handoff,/遗留问题/);
      assert.match(result.handoff,/待验证和下一步/);
      assert.match(result.handoff,/docs\/handoffs\/maa\.md/);
      assert.ok(result.handoffShortened);
      assert.equal(await center.command({op:"handoff",id}),original);
      await assert.rejects(center.command({op:"handoff",id:"../maa"}),/找不到/);
      await assert.rejects(center.command({op:"handoff",id:"unknown-plugin"}),/找不到/);
    }else if(original.length<=3600){
      assert.equal(result.handoff,original);
      assert.ok(!result.handoffShortened);
    }
    const {data,mobile,widget}=result.preview;
    assert.ok(center.html(new URL(mobile.widget).pathname.slice(1)));
    if(id==="maa")assert.equal(data.widgets.queue.value,mobile.data.progress);
    if(id==="ai-quota"){
      assert.deepEqual(data.rows.map(r=>r.value),mobile.data.values);
      assert.deepEqual(data.rows.map(r=>r.currency||"%"),mobile.data.units);
      assert.deepEqual(mobile.data.units,["%","¥"]);
    }
    if(id==="charger-monitor"){
      assert.equal(widget.key,"availability");
      assert.deepEqual(data.widgets.availability.items.map(r=>r.idle),mobile.data.idle);
    }
    if(id==="homework")assert.equal(data.widgets.pending.value,mobile.data.pending);
    if(id==="flclash")assert.equal(data.widgets.quota.count,mobile.data.connections);
    if(id==="dorm-ddns")assert.equal(data.widgets.summary.last_success,mobile.data.lastSuccess);
  }
});

test("个人配置的 Mobile 回滚恢复设备与请求记录，旧服务可用原 Cookie 登录",async t=>{
  const {createDevices,sessionCookie}=require("../packages/flyos-mobile/services/devices.cjs");
  const {daily,id,hooks,meta}=setup(t,{id:"flyos-mobile"});
  const dir=p.join(daily.system,id),store=p.join(dir,"devices.json");
  const devices=createDevices(dir);
  devices.configure("https://mobile.example.invalid",17880);
  devices.issue([]);
  const token=new URL(devices.pairing().url).hash.slice("#pair=".length);
  const {device,key}=devices.pair(token,"临时测试设备");
  devices.reserve(device,"already-used");
  const old=fs.readFileSync(store);
  let restored=false;
  const versions=createVersions({...hooks,verify:async(_,a)=>{
    if(a.version==="2"){
      fs.writeFileSync(store,"failed migration");
      fs.writeFileSync(p.join(dir,"obsolete.db"),"new");
      throw Error("配对服务故障");
    }
    const reopened=createDevices(dir);
    const prior=reopened.authenticate(sessionCookie(key));
    assert.equal(prior.id,device.id);
    assert.equal(reopened.reserve(prior,"already-used"),false);
    restored=true;
  }});
  await assert.rejects(versions.change(meta),/配对服务故障/);
  assert.equal(versions.list(id).status.phase,"rolledBack");
  assert.ok(restored);
  assert.deepEqual(fs.readFileSync(store),old);
  assert.deepEqual(fs.readdirSync(dir),["devices.json"]);
});

for(const interrupted of [false,true]){
  test("普通模式 MAA 恢复实际队列和战报，保留共享目录内其他数据 · "+(interrupted?"下次启动":"即时回滚"),async t=>{
    const {createQueue}=require("../src/main/maa/queue.cjs");
    const {daily,id,hooks,meta}=setup(t,{id:"maa",ordinary:true});
    const file=name=>p.join(daily.system,name);
    assert.equal(daily.data(id),daily.system);
    const initial={history:[{id:"prior",title:"完整日常",status:"成功"}],pending:[],requests:[["request-old","prior"]]};
    fs.writeFileSync(file("maa-queue.json"),JSON.stringify(initial));
    fs.writeFileSync(file("reports.json"),'{"auto":false}');
    fs.writeFileSync(file("desktop.json"),"original");
    fs.mkdirSync(file("core"));
    fs.writeFileSync(file("core/sample"),"previous");
    let changed=false;
    const versions=createVersions({...hooks,
      async pause(){
        if(interrupted&&changed)throw Error("模拟异常退出");
      },
      async verify(_,a){
        if(a.version!=="2")return {maa:{checked:[]}};
        changed=true;
        fs.writeFileSync(file("maa-queue.json"),"migrated");
        fs.writeFileSync(file("reports.json"),"broken");
        fs.writeFileSync(file("core/sample"),"updated");
        fs.writeFileSync(file("depot-history.json"),"created");
        fs.writeFileSync(file("desktop.json"),"unrelated edit");
        throw Error("模拟迁移失败");
      }});
    await assert.rejects(versions.change(meta),interrupted?/保留备份/:/模拟迁移失败/);
    if(interrupted){
      assert.equal(fs.readFileSync(file("maa-queue.json"),"utf8"),"migrated");
      let probes=0;
      const fresh=createVersions({...hooks,async verify(_,plugin,active){
        probes++;
        assert.equal(plugin.version,"1");
        assert.equal(active,true);
        assert.deepEqual(JSON.parse(fs.readFileSync(file("maa-queue.json"))),initial);
        return {maa:{checked:[]}};
      }});
      await Promise.all([fresh.recover(),fresh.recover()]);
      assert.equal(probes,1);
      assert.equal(fresh.list(id).status.phase,"rolledBack");
    }else assert.equal(versions.list(id).status.phase,"rolledBack");
    assert.deepEqual(JSON.parse(fs.readFileSync(file("maa-queue.json"))),initial);
    assert.deepEqual(JSON.parse(fs.readFileSync(file("reports.json"))),{auto:false});
    assert.equal(fs.readFileSync(file("core/sample"),"utf8"),"previous");
    assert.equal(fs.existsSync(file("depot-history.json")),false);
    assert.equal(fs.readFileSync(file("desktop.json"),"utf8"),"unrelated edit");
    const queue=createQueue({layout:daily,sandbox:true,allowed:()=>true});
    assert.equal(queue.snapshot().history[0].id,"prior");
    await assert.rejects(queue.submit({daily:true},{requestId:"request-old"}),/重复请求/);
  });
}

test("主进程允许已授权充电站仅更新手机界面并直接回退，拒绝更换原生服务",async t=>{
  const {daily,lab}=environment(t),id="charger-monitor";
  const live=p.join(daily.plugins,id),source=p.join(lab.plugins,id);
  fs.cpSync(p.resolve(__dirname,"../packages",id),live,{recursive:true});
  fs.cpSync(live,source,{recursive:true});
  const old=read(live);
  const permissions=p.join(daily.system,"enabled.json");
  fs.writeFileSync(permissions,JSON.stringify({[id]:old.digest}));
  const main=p.resolve(__dirname,"../src/main/main.cjs");
  const fromMain=require("node:module").createRequire(main),vm=require("node:vm");
  const approvals=[];
  const injected={
    electron:{app:{getPath:()=>daily.system,setPath(){},commandLine:{appendSwitch(){}},requestSingleInstanceLock:()=>false,quit(){}},
      protocol:{registerSchemesAsPrivileged(){}},
      dialog:{showMessageBox:async(_,options)=>{approvals.push(options.detail);return {response:1}}}},
    "./layout.cjs":daily,
  };
  const context=vm.createContext({__dirname:p.dirname(main),process:{env:{}},clearTimeout,setTimeout,
    require:key=>injected[key]??fromMain(key)});
  const exec=code=>vm.runInContext(code,context,{filename:main});
  exec(fs.readFileSync(main,"utf8"));
  exec("developer=createDeveloper();scan()");
  t.after(()=>exec("developer.close()"));
  assert.equal(exec("hasCharger()"),true);
  const labService=createVersions({layout:lab,root:lab.plugins});
  const build=()=>labService.publish(id,source,read(source).digest,[],"临时验证");
  const change=meta=>context.action("developer",{...meta,op:"change"});
  fs.appendFileSync(p.join(source,"mobile/public/index.html"),"\n<!-- interface revision -->");
  const next=build();
  assert.notEqual(next.digest,old.digest);
  assert.equal(read(source).nativeDigest,old.nativeDigest);
  await change(next);
  assert.equal(exec("hasCharger()"),true);
  assert.equal(JSON.parse(fs.readFileSync(permissions))[id],next.digest);
  assert.ok(approvals[0].includes(next.digest));
  const [backup]=(await context.action("developer",{id,op:"versions"})).backups;
  await change({...backup,rollback:true});
  assert.equal(read(live).digest,old.digest);
  assert.equal(JSON.parse(fs.readFileSync(permissions))[id],old.digest);
  assert.equal(exec("hasCharger()"),true);
  assert.ok(approvals[1].includes(old.digest));
  fs.appendFileSync(p.join(source,"app/host.py"),"\n# incompatible change\n");
  await assert.rejects(change(build()),/原生服务与宿主不兼容/);
  assert.equal(approvals.length,2);
  assert.equal(read(live).digest,old.digest);
  fs.appendFileSync(p.join(live,"mobile/public/index.html"),"\n<!-- unapproved -->");
  exec("scan()");
  assert.equal(exec("hasCharger()"),false);
});

test("交接摘要优先保留要点，历史按整段取舍，链接和多行列表不截断",()=>{
  const {summarizeHandoff}=require("../src/main/devkit/center.cjs");
  const essential=["# 示例","- 插件目录为 packages/demo/，主要入口有 app.py。",
    "- **最近变更** 新增入口","- **验证** 两轮通过","- **遗留问题** 仍需联调","- **待验证和下一步** 核对实际操作"];
  const recent="- **最近一轮** 通过 [查看记录](../review.md)";
  const huge="- 历史核对 [超长说明](https://example.invalid/"+"a".repeat(3600)+")";
  const multi="- 另一段历史\r\n  这是同一项的后续说明"+"字".repeat(3490);
  const text=[essential[0],recent,huge,multi,...essential.slice(1),"- 简短历史"].join("\r\n");
  const view=summarizeHandoff("demo",text);
  assert.ok(view.handoffShortened);
  assert.ok(view.handoff.length<=3600);
  for(const block of [...essential,recent,"- 简短历史"])assert.ok(view.handoff.includes(block),block);
  assert.ok(view.handoff.indexOf(essential.at(-1))<view.handoff.indexOf(recent));
  assert.doesNotMatch(view.handoff,/超长说明|另一段历史|后续说明/);
  assert.match(view.handoff,/省略.*docs\/handoffs\/demo\.md/);
});
test("短交接和长度边界不改写原文，超长单段仍可找到原文",()=>{
  const {summarizeHandoff}=require("../src/main/devkit/center.cjs");
  assert.match(summarizeHandoff("demo","").handoff,/暂无交接记录/);
  for(const text of ["# 简短说明\r\n\r\n[原始链接](./hello.md)", "字".repeat(3600)]){
    const view=summarizeHandoff("demo",text);
    assert.equal(view.handoff,text);
    assert.ok(!view.handoffShortened);
  }
  const view=summarizeHandoff("demo","🙌".repeat(1900));
  assert.ok(view.handoffShortened);
  assert.match(view.handoff,/省略.*docs\/handoffs\/demo\.md/);
  assert.doesNotMatch(view.handoff,/🙌/);
});

test("开发者中心列表和复制诊断使用同一时刻的业务状态",async t=>{
  const {lab}=environment(t);
  const {createCenter}=require("../src/main/devkit/center.cjs");
  const {sources}=require("../src/main/devkit/fixtures.cjs");
  const registry={},data={};
  for(const id of ["homework","charger-monitor","dorm-ddns","flyos-mobile"])registry[id]=read(sources(id));
  let now=Date.now();
  t.mock.method(Date,"now",()=>now);
  const center=createCenter({layout:lab,root:lab.plugins,registry:()=>registry,enabled:()=>true,
    approved:()=>true,interval:()=>30,failures:()=>"",memory:id=>data[id],audit:{history:()=>[]},
    business:require("../src/main/business.cjs").createBusiness({root:lab.plugins,sandbox:true,enabled:()=>true,trusted:()=>true})});
  t.after(()=>center.close());
  const latest=async id=>(await center.command({op:"list"})).items.find(r=>r.id===id);
  data.homework={time:now,ms:5,data:{widgets:{board:{rows:[]}}}};
  assert.equal((await latest("homework")).health,"正常");
  now+=61000;
  assert.match((await latest("homework")).diagnostic,/数据过期/);
  for(const [id,widgets,status] of [
    ["charger-monitor",{availability:{loginRequired:true}},"授权失效"],
    ["charger-monitor",{availability:{stateUnavailable:true}},"插件异常"],
    ["charger-monitor",{availability:{failed:true}},"插件异常"],
    ["homework",{board:{stale:true}},"数据过期"],
    ["homework",{board:{snapshotMissing:true}},"等待采样"],
    ["dorm-ddns",{summary:{subdomains_expired:true}},"数据过期"],
    ["dorm-ddns",{summary:{root_message:"根记录冲突，暂停"}},"插件异常"],
    ["dorm-ddns",{summary:{root_message:"阿里云请求失败"}},"插件异常"],
    ["dorm-ddns",{summary:{root_message:"已新增 A 记录"}},"正常"],
    ["dorm-ddns",{summary:{root_message:"已同步"},subdomains:{available:false,last_error:"do-not-export"}},"插件异常"],
    ["dorm-ddns",{summary:{root_message:"已同步"},subdomains:{available:true,last_error:"do-not-export"}},"插件异常"],
    ["dorm-ddns",{summary:{root_message:"已同步"},subdomains:{available:true,last_error:null}},"正常"]
  ]){
    data[id]={time:now,ms:10,data:{widgets,token:"do-not-export"}};
    const row=await latest(id),detail=await center.command({op:"inspect",id});
    assert.equal(row.health,status);
    assert.equal(row.diagnostic,detail.diagnostic);
    assert.ok(row.diagnostic.includes(status));
    assert.doesNotMatch(row.diagnostic,/do-not-export/);
  }
  const {mobileBridge}=require("../src/main/mobile.cjs");
  const status={devices:[],error:"本机端口已被占用，请更换端口"};
  t.mock.method(require("../packages/flyos-mobile/services/server.cjs"),"createMobile",()=>({
    sync(){},command:()=>status,close(){}
  }));
  const bridge=mobileBridge({home:lab.plugins});
  t.after(bridge.close);
  assert.equal(bridge.sync(registry,Boolean),null);
  for(const error of [status.error,"do-not-export",undefined]){
    status.error=error;
    data["flyos-mobile"]={time:now,data:bridge.summary()};
    const row=await latest("flyos-mobile");
    assert.equal(row.health,error?"插件异常":"正常");
    assert.doesNotMatch(row.diagnostic,/do-not-export/);
  }
  data.homework={time:now,ms:99,data:{error:"timeout do-not-export"}};
  const failed=await latest("homework");
  assert.match(failed.diagnostic,/插件异常[\s\S]*99 ms[\s\S]*超时/);
  assert.doesNotMatch(failed.diagnostic,/do-not-export/);
  for(const [id,entry] of [["charger-monitor","app/host.py"],["flyos-mobile","services/server.cjs"]]){
    const detail=await center.command({op:"inspect",id});
    assert.ok(detail.manifest.entry.includes(entry));
    assert.ok(detail.manifest.permissions.some(p=>p.includes("宿主")));
    assert.ok(!detail.manifest.permissions.includes("本地静态数据"));
  }
});

test("沙盒预览按页面内容刷新，公共手机样式通知使用它的插件",async t=>{
  const {lab}=environment(t);
  const {createCenter}=require("../src/main/devkit/center.cjs");
  const {source,sources}=require("../src/main/devkit/fixtures.cjs");
  const registry={homework:read(sources("homework")),hello:read(sources("hello")),
    "charger-monitor":read(sources("charger-monitor"))};
  let now=Date.now();
  t.mock.method(Date,"now",()=>now);
  // The installed copy may predate the first mobile preview in the source tree.
  registry.homework.all=registry.homework.all.filter(f=>f!==p.join("mobile","manifest.json"));
  const events=new Map();
  t.mock.method(fs,"watch",(dir,options,change)=>{events.set(dir,change);return {on(){},close(){}}});
  const center=createCenter({layout:lab,root:lab.plugins,registry:()=>registry,enabled:()=>true,
    approved:()=>true,interval:()=>30,failures:()=>"",memory:()=>null,
    business:require("../src/main/business.cjs").createBusiness({root:lab.plugins,sandbox:true,enabled:()=>true,trusted:()=>true})});
  t.after(()=>center.close());
  const list=()=>center.command({op:"list"});
  const show=async()=>(await center.command({op:"inspect",id:"homework",key:"board"})).preview;
  await list();
  const a=await show(),again=await show();
  assert.equal(a.widget.html,again.widget.html);
  assert.equal(a.mobile.widget,again.mobile.widget);
  const readFile=fs.readFileSync;
  t.mock.method(fs,"readFileSync",(file,...args)=>{
    const raw=readFile(file,...args);
    return file===p.join(sources("flyos-mobile"),"ui/card.css")?raw+"\n/* synthetic */":raw;
  });
  events.get(source)("change",p.join("flyos-mobile","ui","card.css"));
  const {items}=await list();
  assert.ok(items.find(r=>r.id==="homework").revision?.number);
  assert.equal(items.find(r=>r.id==="hello").revision,undefined);
  const b=await show();
  assert.equal(b.widget.html,a.widget.html);
  assert.notEqual(b.mobile.widget,a.mobile.widget);
  assert.equal(center.html(new URL(a.mobile.widget).pathname.slice(1)),undefined);
  assert.ok(center.html(new URL(a.widget.html).pathname.slice(1)));
  const station=async()=>(await center.command({op:"inspect",id:"charger-monitor"})).preview;
  const before=await station();
  now+=1600;
  events.get(source)("change",p.join("charger-monitor","ui","station-trend.css"));
  const after=await station();
  assert.deepEqual(after.mobile,before.mobile);
  assert.deepEqual(after.data,before.data);
  await show();
  assert.ok((await station()).mobile.data.now>before.mobile.data.now);
});
