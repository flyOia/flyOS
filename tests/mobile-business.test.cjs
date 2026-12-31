const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");
const { createBusiness, projection } = require("../src/main/business.cjs");
const { demoStations } = require("../src/main/charger.cjs");
const { read } = require("../src/main/plugins.cjs");
const { plan, sandboxCatalog } = require("../src/main/maa/maa-plan.cjs");
const { createCatalog } = require("../packages/flyos-mobile/services/catalog.cjs");
const { createDevices } = require("../packages/flyos-mobile/services/devices.cjs");
const { readMobile } = require("../packages/flyos-mobile/services/manifest.cjs");
const { quickActions, actionSummary } = require("../packages/flyos-mobile/ui/app.js");
const fixtures = require("../src/main/devkit/fixtures.cjs");

const ids = ["ai-quota","charger-monitor","dorm-ddns","flclash","homework","maa"];
const plugin = id => read(path.resolve(__dirname, "../packages", id));
function temporary(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "flyos-business-"));
  t.after(() => fs.rmSync(base, {recursive:true,force:true}));
  return base;
}

test("Mobile v1 的六个业务页面共用受信 UI，仅公布清单声明的标量和扁平数组", async t => {
  const business = createBusiness({root:temporary(t), sandbox:true, enabled:()=>true, trusted:()=>true, changed(){},
    wallet:()=>({value:26.8,unit:"¥",at:123}),
    queue:()=>({snapshot:()=>({...sandboxCatalog,sandbox:true,current:{title:"1-7",step:"执行中"}})})});
  const plugins = ids.map(plugin);
  const inputs = Object.fromEntries(plugins.map(p=>[p.id, {digest:p.digest,time:123,data:fixtures.sample(p.id)}]));
  inputs.codex = { data:{ value:0 } };
  inputs.deepseek = { data:{ widgets:{ weekly:{value:26.8}, balance:{value:"private"} } } };
  inputs["charger-monitor"].data = await business.sample(plugin("charger-monitor"));
  const catalog = createCatalog(id=>business.read(id, key=>inputs[key]),business.handlers);
  assert.equal(business.read("ai-quota", key=>inputs[key]).data, undefined);
  business.quota([{id:"codex",value:0}, {id:"deepseek",value:26.8,unit:"¥",details:"private"}]);
  catalog.sync(plugins);
  assert.deepEqual(catalog.status().issues, []);
  const grants = catalog.authorize(catalog.status().plugins);
  const mobile = catalog.snapshot({grants}).plugins;
  assert.equal(mobile.length,6);
  for (const p of plugins) {
    const m = readMobile(p);
    const page = m.files.get(m.page).toString();
    assert.ok(m.widget && m.page);
    assert.ok(!page.includes("{{fly:ui}}"));
    const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scripts.length, 2);
    for (const [, script] of scripts) new vm.Script(script);
    const item = mobile.find(row=>row.id===p.id);
    assert.equal(item.status,"ready");
    assert.deepEqual(Object.keys(item.data).sort(), [...m.fields].sort());
    assert.doesNotMatch(JSON.stringify(item.data), /private|widgets|cookie|token|secret|authorization/i);
  }
  const data = id=>mobile.find(p=>p.id===id).data;
  assert.deepEqual(data("ai-quota").values,[0,26.8]);
  assert.deepEqual(data("ai-quota").units,["%","¥"]);
  assert.equal(data("dorm-ddns").issues,0);
  assert.equal(data("homework").pending,2);
  assert.equal(data("flclash").percent,24);
  assert.equal(data("maa").current,"1-7");
  assert.equal(data("charger-monitor").idle[0],0);
  assert.equal(data("charger-monitor").idle[2],null);
  assert.equal(data("charger-monitor").hourly.length,72);
});

test("手机摘要剔除 IP、密钥、站点设备标识、作业链接和 MAA 运行日志", () => {
  const station = demoStations();
  station.items[0].device = "private";
  const samples = {
    homework:{widgets:{board:{rows:[{status:"private",title:"阅读",group:"已完成",url:"private"}]}}},
    flclash:{widgets:{quota:{used:0,total:100,count:0,profile:"private",detail:[{addr:"private"}]}}},
    "dorm-ddns":{widgets:{summary:{root_message:"private",domain:"private",ip:"private"}}},
    "charger-monitor":station,
    maa:{history:[{title:"访问",status:"成功",detail:"private",id:"private"}],config:"private"},
  };
  for (const [id,sample] of Object.entries(samples))
    assert.doesNotMatch(JSON.stringify(projection(id,sample)), /private/);
  assert.equal(projection("homework",samples.homework).pending,0);
  assert.equal(projection("homework",{}).pending,null);
  assert.equal(projection("flclash",samples.flclash).connections,0);
});

test("充电站桌面和手机共用同一版本，重复请求、重启及停用均不得二次操作",async t=>{
  const base=temporary(t);
  const root=path.join(base,"plugins");
  let active=true;
  const refreshes=[];
  const create=()=>createBusiness({root,sandbox:true,enabled:()=>active,trusted:()=>active,refresh:key=>refreshes.push(key)});
  const desktop=create(), id="charger-monitor";
  const sample=async engine=>(await engine.sample({id})).widgets.availability;
  const initial=await sample(desktop);
  const reserve=desktop.handlers.get(id+":reserve");
  const start={armed:true,stations:[1],revision:initial.revision};
  for(const change of [{stations:[1,1]},{stations:[]},{stations:["x"]},{stations:[88]},
    {revision:"bad"},{armed:1},{script:"test"}])
    await assert.rejects(reserve({payload:{...start,...change}}));
  const sent = await Promise.allSettled([reserve({payload:start}), desktop.reserve(start)]);
  assert.equal(sent.filter(x=>x.status==="fulfilled").length,1);
  assert.equal(refreshes.length,1);
  const running=await sample(desktop);
  assert.equal(running.armed,true);
  assert.deepEqual(running.selected,[1]);
  await desktop.pause(id);
  const restarted=create();
  const again=await sample(restarted);
  assert.equal(again.since,running.since);
  assert.equal(again.revision,running.revision);
  assert.deepEqual(again.selected,[1]);
  await assert.rejects(restarted.reserve(start));
  const stop={armed:false,revision:again.revision};
  assert.equal((await restarted.reserve(stop)).outcome,"applied");
  assert.equal((await sample(restarted)).armed,false);
  await assert.rejects(restarted.reserve(stop));
  active=false;
  assert.throws(()=>reserve({payload:start}));
  assert.deepEqual(fs.readdirSync(path.join(base,"data/plugins",id)),["sandbox-queue.json"]);
});

test("MAA 的单独启动和入队权限互斥，拒绝传入额外命令或未确认关卡", async t=>{
  const submitted=[];
  const queue={submit:async (payload,meta)=>{
    const result=plan(payload,sandboxCatalog,true);
    submitted.push({result,meta});
    return {ok:true};
  }};
  const business=createBusiness({sandbox:true,root:temporary(t),enabled:()=>true,
    trusted:()=>true,changed(){},queue:()=>queue});
  const launch=business.handlers.get("maa:launch"), stage=business.handlers.get("maa:setStage");
  const game={payload:{launch:"vm"}}, job={payload:{tasks:["Fight"],fight:{stage:"1-7",times:2}},
    deviceId:"phone",requestId:"task-0001"};
  await assert.rejects(stage(game));
  await assert.rejects(launch(job));
  await assert.rejects(launch({payload:{launch:"script"}}));
  await assert.rejects(stage({payload:{tasks:["Fight"],fight:{stage:"unknown"}}}));
  await assert.rejects(stage({payload:{...job.payload,command:"run"}}));
  assert.equal((await launch(game)).outcome,"launch");
  assert.equal((await stage(job)).outcome,"queued");
  assert.equal(submitted.length,2);
  assert.deepEqual(submitted[1].meta,{source:"手机",requestId:"task-0001",deviceId:"phone"});
  assert.equal(submitted[1].result.steps[1].params.stone,0);
});

test("快捷菜单按当前权限和状态选择操作，确认页明确列出资源上限", () => {
  const plugin={id:"charger-monitor",actions:["reserve"],status:"ready",data:projection("charger-monitor",demoStations())};
  assert.equal(quickActions(plugin)[0].payload.armed,true);
  assert.deepEqual(quickActions({...plugin,actions:[]}),[]);
  assert.deepEqual(quickActions({...plugin,status:"stale"}),[]);
  plugin.data.stateUnavailable=true;
  assert.deepEqual(quickActions(plugin),[]);
  plugin.data.armed=true;
  assert.equal(quickActions(plugin)[0].payload.armed,false);
  const maa={id:"maa",actions:["launch"],status:"ready",data:{current:"1-7"}};
  assert.deepEqual(quickActions(maa),[]);
  assert.match(actionSummary(maa,"setStage",{tasks:["Fight"],fight:{stage:"1-7",times:6}}),/药剂上限 0 · 源石上限 0/);
});

test("沙盒限制手机端口，加载旧配置时也校验", t=>{
  const base=temporary(t), devices=createDevices(base,true);
  assert.equal(devices.config.port,27880);
  assert.throws(()=>devices.configure("https://board.example",17880));
  devices.configure("https://board.example",27979);
  assert.equal(createDevices(base,true).config.port,27979);
  createDevices(base).configure("https://board.example",17880);
  assert.throws(()=>createDevices(base,true));
});

for (const [group, title] of Object.entries({
  queue:"选站过滤、冷却防重和登录拒绝", access:"授权按设备和范围恢复",
  ordering:"乱序授权响应不覆盖新状态", forecast:"预测样本和间隔", recovery:"冷却不可读时保留状态",
})) {
  test("充电站"+title,t=>{
    const base=temporary(t);
    const python=process.platform==="win32"?"python":"python3";
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith("FLYOS_")));
    const started=Date.now();
    const child=spawnSync(python,["-B","-X","utf8",path.join(__dirname,"mobile-charger.py"),group],{
      env:{...env,PYTHONOPTIMIZE:"",FLYOS_ROOT:base,FLYOS_CHARGER_DATA:base},
      timeout:30000,encoding:"utf8",windowsHide:true,
    });
    const stages=(child.stderr||"").split(/\r?\n/).filter(line=>line.startsWith("[charger] "));
    const checkpoints=stages.filter(line=>!line.startsWith("[charger] replace-busy "));
    if(stages.at(-1)?.startsWith("[charger] replace-busy "))checkpoints.push(stages.at(-1));
    t.diagnostic(group+" total_ms="+(Date.now()-started)+" "+(checkpoints.join(" ")||"waiting for imports"));
    if(child.error)throw child.error;
    assert.equal(child.status,0,child.stderr);
    assert.ok(stages.some(line=>line.startsWith("[charger] "+group+" ")));
    assert.match(stages.at(-1),/^\[charger\] done elapsed_ms=\d+ retries=\d+$/);
  });
}

test("仅沙盒允许复核手机服务后重载，日常服务维持固定授权", t => {
  const { mobileBridge } = require("../src/main/mobile.cjs");
  const host = plugin("flyos-mobile"), home = temporary(t);
  const day = mobileBridge({home});
  assert.throws(() => day.reload(), /沙盒/);
  const lab = mobileBridge({home,business:{sandbox:true}});
  t.after(lab.close);
  const registry = {[host.id]:host};
  assert.equal(lab.sync(registry,Boolean),null);
  const file = require.resolve("../packages/flyos-mobile/services/server.cjs");
  const initial = require.cache[file];
  assert.throws(() => lab.reload("stale"), /复核/);
  assert.equal(require.cache[file],initial);
  lab.reload(host.digest);
  assert.equal(require.cache[file],undefined);
  assert.equal(lab.sync(registry,Boolean),null);
  assert.notEqual(require.cache[file],initial);
  assert.equal(lab.command({op:"status"}).port,27880);
});

function card(id, globals = {}) {
  const mobile = readMobile(plugin(id)), html = mobile.files.get(mobile.widget).toString();
  const elements = {}, sent = [];
  const parent = {postMessage:msg=>sent.push(msg)};
  const window = {addEventListener(type,fn){ this[type]=fn; }};
  function node(tag) {
    return {
      tag,children:[],style:{},checked:false,disabled:false,hidden:false,
      set id(k){elements[k]=this},
      get selectedIndex(){return Math.max(0,this.children.findIndex(n=>String(n.value)===String(this.value)))},
      get selectedOptions(){return [this.children[this.selectedIndex]]},
      get valueAsNumber(){return Number(this.value)},
      validity:{valid:true},
      setAttribute(k,v){this[k]=v},
      append(...items){this.children.push(...items)},
      replaceChildren(...items){this.children=items},
    };
  }
  for (const [,tag,id] of html.matchAll(/<(\w+) [^>]*?id="(\w+)"/g)) elements[id]=node(tag);
  const document={body:node("body"), createElement:node, getElementById:id=>elements[id]};
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([,code])=>code).join("\n");
  vm.runInNewContext(script,{document,parent,window,Date,setTimeout,clearTimeout,ResizeObserver:class{observe(){}},
    crypto:{randomUUID:()=>"request-example"},...globals});
  const send = (data, detail = false, options = {})=>window.message({source:parent,data:{
    type:"fly:data",data,detail,actions:mobile.actions,online:true,status:"ready",...options,
  }});
  return { send, elements, sent };
}

function maaInput(e, key, value) {
  const field = e[key];
  if (typeof value === "boolean") field.checked = value;
  else field.value = String(value);
  // An input event reaches the control before it bubbles up to the form.
  const event = {target:field};
  field.oninput?.(event);
  e.start.oninput(event);
}

test("六张业务卡片均可无窗口切换详情，断线禁止操作，选关范围只取当前输入", () => {
  for (const id of ids) {
    const { send,elements:e,sent } = card(id);
    const input=id==="maa"?{...sandboxCatalog,sandbox:true}:id==="charger-monitor"?demoStations():fixtures.sample(id);
    const data=projection(id,input);
    send(null);
    assert.equal(e.content.hidden,true);
    send(data);
    assert.equal(e.content.hidden,false);
    send(data,true);
    if (id==="maa") {
      maaInput(e,"Fight",true);
      maaInput(e,"stage","1-7");
      maaInput(e,"times",true);
      maaInput(e,"timesCount",6);
      assert.equal(e.run.disabled,false);
      e.run.onclick();
      assert.deepEqual(JSON.parse(JSON.stringify(sent[0].payload)),{tasks:["Fight"],fight:{stage:"1-7",times:6,series:1}});
      send(data,true,{online:false,actions:[]});
      assert.equal(e.run.disabled,true);
      assert.equal(e.vm.disabled,true);
    } else if(id==="charger-monitor") {
      send({...data,stateUnavailable:true},true);
      assert.equal(e.reserve.disabled,true);
      assert.match(e.warning.textContent,/暂时无法读取/);
      e.reserve.onclick();
      assert.equal(sent.length,0);
      send({...data,stateUnavailable:true,armed:true},true);
      assert.equal(e.reserve.disabled,false);
      send(data,true);
      e.reserve.onclick();
      assert.equal(sent[0].payload.armed,true);
      assert.equal(sent[0].payload.stations.length,3);
      send(data,true,{online:false,actions:[]});
      assert.equal(e.reserve.disabled,true);
    } else assert.equal(sent.length,0);
  }
});

test("MAA 手机按勾选顺序预览和提交，重勾排到末尾，刷新与重复事件不改顺序", () => {
  const {send,elements:e,sent} = card("maa");
  const data = projection("maa",sandboxCatalog);
  const input = (key,value) => maaInput(e,key,value);
  send(data,true);
  assert.equal(e.run.disabled,true);
  for (const task of ["Award","Mall","Fight","Recruit","Infrast"]) input(task,true);
  assert.equal(e.run.disabled,true);
  input("stage","1-7");
  assert.equal(e.preview.textContent,"唤醒游戏 → 领取奖励 → 信用购物 → 1-7 → 公开招募 → 基建换班");
  input("Mall",false);
  assert.equal(e.preview.textContent,"唤醒游戏 → 领取奖励 → 1-7 → 公开招募 → 基建换班");
  input("Mall",true);
  input("Award",true);
  input("target",true);
  assert.equal(e.run.disabled,true);
  input("material","30012");
  input("quantity",7);
  for (let i=0;i<3;i++) send({...data,waitingCount:i},true);
  const order = ["Award","Fight","Recruit","Infrast","Mall"];
  assert.equal(e.preview.textContent,"唤醒游戏 → 领取奖励 → 1-7 → 公开招募 → 基建换班 → 信用购物");
  assert.match(e.limits.textContent,/药剂最多 0 · 源石最多 0 .*固源岩 × 7/);
  assert.equal(e.run.disabled,false);
  e.run.onclick();
  send(data,true);
  e.run.onclick();
  assert.equal(sent.length,1);
  assert.equal(sent[0].action,"setStage");
  const payload = structuredClone(sent[0].payload);
  assert.deepEqual(payload,{tasks:order,fight:{stage:"1-7",series:1,material:{id:"30012",count:7}}});
  const summary = actionSummary({data},"setStage",payload);
  assert.equal(summary.split("\n")[0],"领取奖励 → 刷理智 → 公开招募 → 基建换班 → 信用购物");
  assert.match(summary,/关卡 1-7 · 次数不限\n药剂上限 0 · 源石上限 0\n代理倍率 1 倍\n指定材料 固源岩 × 7/);
  const {steps,title} = plan(payload,sandboxCatalog,true);
  assert.deepEqual(steps.map(step=>step.type),["StartUp",...order]);
  assert.equal(e.preview.textContent,"唤醒游戏 → "+title);
  assert.deepEqual(steps[2].params.drops,{"30012":7});
  assert.deepEqual([steps[2].params.medicine,steps[2].params.stone],[0,0]);
  send(null,true,{type:"fly:receipt",requestId:sent[0].requestId,ok:true});
  input("Fight",false);
  assert.equal(e.fight.hidden,true);
  assert.equal(e.limits.textContent,"");
  e.run.onclick();
  assert.deepEqual(structuredClone(sent[1].payload),{tasks:["Award","Recruit","Infrast","Mall"]});
});

test("MAA 手机只校验和提交生效倍率，开关保留自动和固定选择，资源上限独立", () => {
  const {send,elements:e,sent} = card("maa");
  const data = projection("maa",sandboxCatalog);
  const input = (key,value) => maaInput(e,key,value);
  send(data,true);
  input("Fight",true);
  input("stage","1-7");
  input("times",true);
  input("timesCount",3);
  assert.equal(e.useSeries.checked,false);
  assert.equal(e.series.disabled,true);
  assert.deepEqual(e.series.children.map(option=>Number(option.value)),[0,1,2,3,4,5,6,7,8,9,10]);
  const submit = (series,times,medicine=0,stone=0) => {
    const label = series === 0 ? "自动" : series+" 倍";
    assert.ok(e.limits.textContent.includes("代理倍率 "+label));
    assert.equal(e.run.disabled,false);
    const before = sent.length;
    e.run.onclick();
    assert.equal(sent.length,before+1);
    const {payload,requestId} = sent[before];
    assert.equal(payload.fight.series,series);
    assert.ok(actionSummary({data},"setStage",payload).includes("代理倍率 "+label));
    const {title,steps} = plan(payload,sandboxCatalog,true);
    assert.equal(e.preview.textContent,"唤醒游戏 → "+title);
    const {params} = steps[1];
    assert.deepEqual([params.series,params.times,params.medicine,params.stone],[series,times,medicine,stone]);
    send(null,true,{type:"fly:receipt",requestId,ok:true});
  };
  submit(1,3);
  input("useSeries",true);
  assert.equal(e.series.disabled,false);
  input("series",10);
  assert.equal(e.run.disabled,true);
  e.run.onclick();
  assert.equal(sent.length,1);
  input("useSeries",false);
  send(data,true);
  assert.equal(e.series.disabled,true);
  submit(1,3);
  input("useSeries",true);
  assert.equal(e.series.value,"10");
  assert.equal(e.run.disabled,true);
  input("timesCount",10);
  input("medicine",true);
  input("medicineCount",2);
  input("stone",true);
  input("stoneCount",1);
  submit(10,10,2,1);
  input("medicine",false);
  input("stone",false);
  input("series",0);
  input("timesCount",1);
  submit(0,1);
  input("useSeries",false);
  submit(1,1);
  input("useSeries",true);
  assert.equal(e.series.value,"0");
  input("times",false);
  submit(0,undefined);
  for (let series=1;series<=10;series++) {
    input("series",series);
    submit(series,undefined);
  }
});

// Exercise the actual Python worker protocol with a stub HTTP server and
// simulated station samples. Profiles and the notice sink all live under base.
function monitorFixture(t, mode, failStart = 0) {
  const { paths, initialize } = require("../src/main/profile.cjs");
  const childProcess = require("node:child_process");
  const spawn = childProcess.spawn;
  const id = "charger-monitor", base = temporary(t);
  const bin = path.join(base,"app");
  fs.mkdirSync(bin);
  if (mode === "managed") fs.writeFileSync(path.join(bin,"flyos.layout.json"),"{}");
  const settings = {bin,appData:path.join(base,"appData"),userData:path.join(base,"userData"),
    profile:mode === "personal" ? path.join(base,"personal") : undefined};
  const layout = initialize(paths(settings));
  const lab = initialize(paths({...settings,profile:undefined,sandbox:true}));
  const data = path.join(layout.dataDir,id), inbox = path.join(layout.system,"inbox");
  const config = path.join(data,"config.json");
  const polls = path.join(base,"polls.txt");
  const fallback = path.join(base,"other-appdata");
  fs.mkdirSync(data,{recursive:true});
  fs.writeFileSync(config,JSON.stringify({
    watch:[{id:"a",match:"A"},{id:"b",match:"B"}],
    stage2:{enabled:true,headers:{Authorization:"Bearer demo"}},
    armed:true,armed_since:125,armed_stations:["b"],armed_cooldown_seconds:900,
    notify:{channels:[]},poll_seconds:3600,
  }));
  let started = 0;
  t.mock.method(childProcess,"spawn", (file, args, options) => {
    assert.equal(file,"python");
    assert.equal(path.basename(args.at(-1)),"host.py");
    assert.equal(options.env.FLYOS_CHARGER_DATA,data);
    assert.equal(options.env.FLYOS_CHARGER_INBOX,inbox);
    started++;
    const journal = path.join(layout.system,"pending-plugin-update.json");
    if (failStart === started) assert.ok(fs.existsSync(journal));
    const interpreter = process.platform==="win32" ? "python" : "python3";
    return spawn(interpreter,["-B","-u","-X","utf8",path.resolve(__dirname,"mobile-charger.py"),"--worker"],{
      ...options,env:{...options.env,APPDATA:fallback,FLYOS_PROFILE_DIR:"",PYTHONOPTIMIZE:"",
        TEST_BASE:base,TEST_INBOX:inbox,TEST_POLLS:polls,
        TEST_JOURNAL:journal,TEST_FAIL_START:failStart === started ? "1" : "0"},
    });
  });
  let active = true;
  const business = createBusiness({root:layout.plugins,inbox,sandbox:false,
    enabled:()=>active,trusted:()=>active,refresh(){}});
  t.after(()=>business.close());
  const notices=()=>fs.existsSync(inbox) ? fs.readdirSync(inbox).filter(f=>f.endsWith(".json")) : [];
  const readings=()=>fs.existsSync(polls) ? fs.readFileSync(polls,"utf8").trim().split(/\r?\n/).length : 0;
  async function waitFor(check){
    for(let i=0;i<300;i++){
      if(check())return;
      await new Promise(r=>setTimeout(r,10));
    }
    assert.fail("充电站未按预期轮询");
  }
  return { layout,lab,id,config,notices,readings,business,waitFor,inbox,fallback,
    starts:()=>started, disable:()=>{active=false;} };
}

for (const mode of ["normal","managed","personal"]) {
  test("充电站仅向当前实例的收件箱写入模拟通知 · "+mode, async t=>{
    const {business,inbox,notices,readings,waitFor,fallback,disable,starts}=monitorFixture(t,mode);
    await business.activateCharger();  // no probe, no implicit start
    assert.equal(starts(),0);
    await business.sync({probe:true});
    await business.sync();
    assert.equal(starts(),1);
    assert.equal(readings(),0);
    assert.equal(notices().length,0);
    await business.activateCharger();
    await waitFor(()=>notices().length===1);
    const notification=JSON.parse(fs.readFileSync(path.join(inbox,notices()[0])));
    assert.match(notification.title,/B/);
    assert.equal(readings(),1);
    assert.equal(fs.existsSync(fallback),false);
    disable();
    await business.sync({probe:true});
    await business.activateCharger();
    assert.equal(starts(),1);
  });
}

for (const failure of ["验证","启动监控线程"])
test("充电站更新"+failure+"失败后仅恢复的版本启动轮询，保留选站、开始时间和通知冷却",async t=>{
  const {createVersions}=require("../src/main/devkit/versions.cjs");
  const activationFailure = failure==="启动监控线程";
  const {business,layout,lab,id,notices,readings,waitFor,config}=monitorFixture(t,"personal",activationFailure?1:0);
  const live=path.join(layout.plugins,id),source=path.join(lab.plugins,id);
  for (const dir of [live,source]) {
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,"manifest.json"),JSON.stringify({
      id,apiVersion:1,name:id,version:dir===live?"1":"2",widgets:[{id:"watch",template:"metric",size:"1x1"}],
    }));
  }
  const published=createVersions({layout:lab,root:lab.plugins}).publish(id,source,read(source).digest,[],"");
  let digest=read(live).digest, fail=true;
  const commits=[];
  const versions=createVersions({
    root:layout.plugins,layout,confirm:async()=>true,busy:()=>false,enabled:plugin=>plugin.digest===digest,
    activate:(_id,plugin)=>{digest=plugin.digest;},
    pause:async key=>business.pause(key),
    async resume(key,options){
      assert.equal(key,id);
      assert.equal(options.probe,true);
      await business.sync(options);
    },
    async verify(key,plugin){
      await business.sync({probe:true});
      await business.sync();  // Simulate a regular scan during verification.
      const cfg=JSON.parse(fs.readFileSync(config));
      assert.equal(cfg.armed_since,125);
      assert.deepEqual(cfg.armed_stations,["b"]);
      if (fail) {
        assert.equal(readings(),0);
        assert.equal(notices().length,0);
        if(plugin.version==="2")throw Error("模拟探测失败");
      }
    },
    async committed(key){
      assert.equal(key,id);
      commits.push(read(live).version);
      await business.activateCharger();
    },
  });
  await assert.rejects(versions.change(published),activationFailure?/操作未确认/:/模拟探测失败/);
  assert.equal(read(live).version,"1");
  assert.equal(read(live).digest,digest);
  assert.equal(fs.existsSync(path.join(layout.system,"pending-plugin-update.json")),false);
  assert.equal(versions.list(id).status.phase,"rolledBack");
  assert.deepEqual(commits,["1"]);
  await waitFor(()=>notices().length===1);
  assert.equal(readings(),1);
  fail=false;
  await versions.change(published);
  await waitFor(()=>readings()===2);
  assert.deepEqual(commits,["1","2"]);
  const after=(await business.sample({id})).widgets.availability;
  assert.equal(after.armed,true);
  assert.equal(after.since,125);
  assert.deepEqual(after.selected,[1]);
  await business.pause(id);
  assert.equal(notices().length,1);
});

test("充电站工作线程的启动和放行回执丢失时，先查询同一进程状态，不重发操作",async t=>{
  const cp=require("node:child_process");
  const {EventEmitter}=require("node:events"),{PassThrough}=require("node:stream");
  const {createInterface}=require("node:readline");
  const base=temporary(t),id="charger-monitor",data=path.join(base,"data/plugins",id);
  fs.mkdirSync(data,{recursive:true});
  fs.writeFileSync(path.join(data,"config.json"),"{}");
  const calls=[];
  let released=false,children=0;
  const later=global.setTimeout;
  t.mock.method(global,"setTimeout",(fn,ms,...args)=>later(fn,ms===14000?25:ms,...args));
  t.mock.method(cp,"spawn",()=>{
    children++;
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
    createInterface({input:child.stdin}).on("line",line=>{
      const {op,id}=JSON.parse(line);
      calls.push(op);
      if(op==="activate")return;
      if(op==="release"){released=true;return;}
      const data=op==="lifecycle"?{running:true,released}:true;
      child.stdout.write(JSON.stringify({id,ok:true,data})+"\n");
    });
    child.stdin.on("end",()=>{child.stdout.end(); child.emit("close",0);});
    return child;
  });
  const service=createBusiness({root:path.join(base,"plugins"),inbox:path.join(base,"inbox"),
    enabled:()=>true,trusted:()=>true,refresh(){}});
  t.after(()=>service.close());
  await service.sync({probe:true});
  await service.sync();
  assert.deepEqual(calls,["ready","activate","lifecycle"]);
  await service.activateCharger();
  await service.sync();
  assert.deepEqual(calls,["ready","activate","lifecycle","release","lifecycle"]);
  assert.equal(children,1);
});

test("作业采样区分首次缺失、有效空表和坏快照，失败保留手机最后读数",async t=>{
  const base=temporary(t),live=path.join(base,"plugins/homework");
  fs.cpSync(plugin("homework").dir,live,{recursive:true});
  const hw=read(live), data=path.join(base,"data/plugins/homework");
  fs.mkdirSync(data,{recursive:true});
  const file=path.join(data,"snapshot.json");
  const business=createBusiness({root:path.dirname(live),sandbox:true,enabled:()=>true,trusted:()=>true,changed(){}});
  let source;
  const catalog=createCatalog(id=>business.read(id,()=>source),business.handlers);
  async function get(time,rows){
    if(rows!==undefined)fs.writeFileSync(file,typeof rows==="string"?rows:JSON.stringify({at:Date.now()/1000,rows}));
    source={digest:hw.digest,data:await require("../src/main/plugins.cjs").sample(hw),time};
    catalog.sync([hw]);
    const grants=catalog.authorize(catalog.status().plugins);
    return catalog.snapshot({grants}).plugins[0];
  }
  assert.equal((await get(1000)).data?.pending??null,null);
  const ok=await get(2000,[{title:"测试",status:"未交",course:"课程",due:1234}]);
  assert.equal(ok.data.pending,1);
  for(const bad of ['{"rows":[','{}','{"at":1,"rows":[null]}','{"at":1,"rows":[],"rows":[]}']){
    const result=await get(3000,bad);
    assert.equal(result.status,"stale");
    assert.equal(result.updatedAt,2000);
    assert.deepEqual(result.data,ok.data);
  }
  const empty=await get(4000,[]);
  assert.equal(empty.status,"ready");
  assert.equal(empty.data.pending,0);
  assert.equal(empty.updatedAt,4000);
});
for(const total of [500,501,650]){
  test("手机作业优先保留最近截止的待交项 · "+total,()=>{
    const done={course:"完成",group:"已完成",title:"旧题",due:1000};
    const pending={course:"待交",group:"未交",title:"临近截止",due:2000};
    const rows=[...Array(total-1).fill(done),pending];
    const data=projection("homework",{widgets:{board:{at:100,rows}}});
    assert.equal(data.pending,1);
    assert.equal(data.groups.length,500);
    assert.equal(data.partial,total>500);
    const {send,elements}=card("homework");
    send(data);
    assert.equal(elements.assignments.children[0].children[1]?.textContent,"临近截止");
    send(data,true);
    assert.equal(elements.assignments.children[0].children[1]?.textContent,"临近截止");
  });
}
test("超过上限的待交清单按截止时间保留，其他分组提示只展示部分",()=>{
  const rows=Array.from({length:501},(_,i)=>({group:"未交",title:String(i),course:"课程",due:2000-i}));
  rows.push({group:"已完成",title:"完成",course:"样例",due:500});
  const data=projection("homework",{widgets:{board:{at:100,rows}}});
  assert.equal(data.pending,501);
  assert.equal(data.titles[0],"500");
  const {send,elements}=card("homework");
  send(data,true);
  elements.groups.children[2].onclick();
  assert.match(elements.assignments.children[0].textContent,/部分/);
});

test("作业已同步后快照暂时消失保留读数和原成功时间，恢复或空表能替换",async t=>{
  const base=temporary(t),live=path.join(base,"plugins/homework");
  fs.cpSync(plugin("homework").dir,live,{recursive:true});
  const hw=read(live),file=path.join(base,"data/plugins/homework/snapshot.json");
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const business=createBusiness({root:path.dirname(live),sandbox:true,enabled:()=>true,trusted:()=>true,changed(){}});
  let source;
  const catalog=createCatalog(id=>business.read(id,()=>source),business.handlers);
  const sample=require("../src/main/plugins.cjs").sample;
  async function update(time,rows){
    if(rows)fs.writeFileSync(file,JSON.stringify({at:Date.now()/1000,rows}));
    source={digest:hw.digest,time,data:await sample(hw)};
    catalog.sync([hw]);
    return catalog.snapshot({grants:catalog.authorize(catalog.status().plugins)}).plugins[0];
  }
  const first=await update(1000);
  assert.equal(first.status,"waiting");
  assert.equal(first.updatedAt,null);
  assert.equal(first.data,null);
  const task={title:"模拟作业",course:"公开课",status:"未交",due:12345};
  const good=await update(2000,[task]);
  fs.renameSync(file,file+".hold");
  for(const at of [3000,4000]){
    const absent=await update(at);
    assert.equal(absent.status,"stale");
    assert.equal(absent.updatedAt,2000);
    assert.deepEqual(absent.data,good.data);
    assert.match(absent.error,/历史/);
  }
  fs.renameSync(file+".hold",file);
  assert.equal((await update(5000)).status,"ready");
  const cleared=await update(6000,[]);
  assert.equal(cleared.data.pending,0);
  assert.deepEqual(cleared.data.titles,[]);
  fs.renameSync(file,file+".hold");
  const noFile=await update(7000);
  assert.equal(noFile.updatedAt,6000);
  assert.equal(noFile.data.pending,0);
  catalog.sync([]);
  assert.equal((await update(8000)).data,null);
});

test("作业快照缺失时只取同一摘要的有效历史，兼容旧版未同步采样",t=>{
  const hw=plugin("homework");
  const business=createBusiness({root:temporary(t),sandbox:true,enabled:()=>true,trusted:()=>true,changed(){}});
  const data={widgets:{board:{at:1,rows:[{title:"模拟作业",group:"未交"}]}}};
  const absent={widgets:{board:{message:"尚未同步"},pending:{value:"—"}}};
  const input={digest:hw.digest,time:3000,data:absent};
  const catalog=createCatalog(id=>business.read(id,()=>input),business.handlers);
  const snap=()=>{
    catalog.sync([hw]);
    return catalog.snapshot({grants:catalog.authorize(catalog.status().plugins)}).plugins[0];
  };
  input.lastSuccess={digest:"other",time:2500,data};
  assert.equal(snap().data,null);
  input.lastSuccess={digest:hw.digest,time:2000,data};
  const row=snap();
  assert.equal(row.status,"stale");
  assert.equal(row.updatedAt,2000);
  assert.equal(row.data.pending,1);
  input.lastSuccess={digest:hw.digest,time:2800,data:absent};
  assert.equal(snap().updatedAt,2000);
  catalog.sync([]);
  input.digest="new";
  catalog.sync([{...hw,digest:"new"}]);
  const after=catalog.snapshot({grants:catalog.authorize(catalog.status().plugins)}).plugins[0];
  assert.equal(after.data,null);
  assert.equal(after.updatedAt,null);
});

for(const total of [3,500,501]){
  for(const expired of [false,true]){
    test("手机首页与详情优先保留"+(expired?"已截止":"今日仅日期")+"作业 · "+total,()=>{
      const now=new Date(), day=require("../src/main/agenda-model.mjs").dayKey(now);
      const later=new Date(now.getFullYear(),now.getMonth(),now.getDate()+4,9).getTime()/1000;
      const rows=Array.from({length:total-1},(_,i)=>({group:"未交",title:"之后"+i,due:later+i}));
      rows.push({title:"优先",course:"样例课",group:"未交",time:"private",
        ...(expired?{overdue:true}:{dueDay:day})});
      const data=projection("homework",{widgets:{board:{at:100,rows}}});
      assert.equal(data.pending,total);
      assert.equal(data.partial,total>500);
      assert.equal(data.groups.length,Math.min(500,total));
      assert.equal(data.titles[0],"优先");
      assert.equal(data.courses[0],"样例课");
      assert.equal(data.deadlines[0],null);
      assert.equal(data.deadlineHints[0],expired?"已截止":day);
      assert.equal(data.titles[1],"之后0");
      assert.ok(!JSON.stringify(data).includes("private"));
      const {send,elements}=card("homework");
      for(const detail of [false,true]){
        send(data,detail);
        const items=elements.assignments.children;
        assert.equal(items.length,detail?Math.min(total,500):2);
        assert.equal(items[0].children[1].textContent,"优先");
        assert.equal(items[0].children[2].textContent,expired?"已截止，请复核":day+" 截止");
        assert.equal(items[1].children[1].textContent,"之后0");
      }
    });
  }
}
test("作业采样用原快照时点恢复倒计时，去掉误记成截止的发布时间",async t=>{
  const base=temporary(t),live=path.join(base,"plugins/homework");
  fs.cpSync(plugin("homework").dir,live,{recursive:true});
  const file=path.join(base,"data/plugins/homework/snapshot.json");
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const at=new Date(2026,11,27,9).getTime()/1000;
  const raw=JSON.stringify({at,rows:[
    {title:"倒计时",status:"未交",time:"发布时间 2026-12-01 08:00，剩余 3 天",due:null},
    {title:"截止",status:"未交",time:"2026-12-10 18:00 发布，已截止",due:new Date(2026,11,10,18).getTime()/1000},
    {title:"已交",status:"已提交",time:"2026-12-10 18:00 发布，已截止",due:null},
    {title:"已同步",status:"未交",time:"剩余 1 天",due:at+86420},
    {title:"独立截止",status:"未交",time:"2026-12-10 18:00 发布",due:at+12345},
  ]});
  fs.writeFileSync(file,raw);
  const data=await require("../src/main/plugins.cjs").sample(read(live));
  const rows=Object.fromEntries(data.widgets.board.rows.map(r=>[r.title,r]));
  assert.equal(rows["倒计时"].due,at+259200);
  assert.equal(rows["截止"].due,null);
  assert.equal(rows["截止"].overdue,true);
  assert.ok(!rows["已交"].overdue);
  assert.equal(rows["已同步"].due,at+86420);
  assert.equal(rows["独立截止"].due,at+12345);
  assert.equal(fs.readFileSync(file,"utf8"),raw);
});

test("带逗号的倒计时按快照跨日，日历、手机首页与详情沿用相同截止顺序",async t=>{
  const base=temporary(t),live=path.join(base,"plugins/homework");
  fs.cpSync(plugin("homework").dir,live,{recursive:true});
  const file=path.join(base,"data/plugins/homework/snapshot.json");
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const start=new Date(2026,11,28,23,30),at=start.getTime()/1000;
  const time="剩余 1 天，2 小时 30 分钟";
  const due=new Date(2026,11,30,2).getTime()/1000;
  const raw=JSON.stringify({at,rows:[
    {title:"跨日",status:"未交",time,due:null},
    {title:"较早",status:"未交",due:new Date(2026,11,30,1).getTime()/1000},
    {title:"已有准确值",status:"未交",time,due:due-12},
    {title:"已有完整倒计时",status:"未交",time,due},
  ]});
  fs.writeFileSync(file,raw);
  const data=await require("../src/main/plugins.cjs").sample(read(live));
  const {homeworkRows,entriesFor}=require("../src/main/agenda-model.mjs");
  const items=homeworkRows(data.widgets.board,start);
  const item=items.find(r=>r.title==="跨日");
  assert.deepEqual([item.day,item.at,item.status],["2026-12-30","02:00","待提交"]);
  assert.equal(entriesFor("2026-12-29",[],items,[],"2026-12-28").length,0);
  assert.equal(entriesFor("2026-12-30",[],items,[],"2026-12-28").length,4);
  const summary=projection("homework",data);
  assert.deepEqual(summary.titles,["较早","已有准确值","跨日","已有完整倒计时"]);
  assert.deepEqual(summary.deadlines,[due-3600,due-12,due,due]);
  assert.ok(!JSON.stringify(summary).includes(time));
  const {send,elements}=card("homework");
  for(const detail of [false,true]){
    send(summary,detail);
    const titles=elements.assignments.children.map(row=>row.children[1].textContent);
    assert.deepEqual(titles,summary.titles.slice(0,detail?4:2));
  }
  assert.equal(fs.readFileSync(file,"utf8"),raw);
});

test("手机刷新余额走钱包入口，普通采样和失败不会改写余额时间",t=>{
  let now=Date.now(),wallets=0;
  const refreshes=[],first=now;
  let snapshot={value:50,unit:"¥",at:now};
  t.mock.method(Date,"now",()=>now);
  const business=createBusiness({root:temporary(t),sandbox:true,enabled:()=>true,trusted:()=>true,changed(){},
    refresh:id=>refreshes.push(id),refreshWallet:()=>wallets++,wallet:()=>snapshot});
  const balance={id:"deepseek",unit:"¥",value:999,walletTime:now+1234};
  const read=()=>business.read("ai-quota",id=>({digest:id,time:now,refreshFailed:id==="deepseek",data:{error:"mock"}}));
  business.quota([balance]);
  now+=70000;
  business.refreshSources("ai-quota");
  assert.equal(wallets,1);
  assert.deepEqual(refreshes,[]);
  assert.equal(read().time,first);
  assert.equal(read().data.values[0],50);
  assert.deepEqual(read().data.failures,[false]);
  snapshot={failed:true,at:first};
  assert.equal(read().time,first);
  assert.deepEqual(read().data.failures,[true]);
  snapshot={value:50,unit:"¥",at:now};
  assert.equal(read().time,now);
  assert.ok(!JSON.stringify(read().data).includes("walletTime"));
  business.quota([{id:"deepseek",manual:true,value:10},{id:"codex",value:0}]);
  business.refreshSources("ai-quota");
  assert.equal(wallets,1);
  assert.deepEqual(refreshes,["codex"]);
});

test("混合额度只沿用成功时间，手动来源不随重发或其他来源失败变新",t=>{
  let now=Date.now();
  t.mock.method(Date,"now",()=>now);
  const business=createBusiness({root:temporary(t),sandbox:true,enabled:()=>true,trusted:()=>true,changed(){}});
  const manual={id:"deepseek",manual:true,value:50};
  const rows=[manual,{id:"codex",failed:true}];
  const first=now;
  const read=()=>business.read("ai-quota",id=>({digest:id,time:now,data:{error:"mock"},lastSuccess:{time:first-20}}));
  business.quota(rows);
  now+=70000;
  business.quota(rows);
  assert.equal(read().time,first);
  assert.deepEqual(read().data.failures,[false,true]);
  business.quota([{...manual,value:0},rows[1]]);
  assert.equal(read().time,now);
  business.quota([{id:"deepseek",unit:"¥",walletTime:now+60000,failed:true},rows[1]]);
  assert.equal(read().time,first-20);
  business.quota([{id:"deepseek",unit:"¥",failed:true}]);
  assert.equal(read().time,null);
});

test("充电站逐站核对采样时间，过期后清除等候预测和满位标记，保留历史",()=>{
  const {send,elements:e,sent}=card("charger-monitor");
  const row={idle:0,total:8,forecast:{low:5,high:10,confidence:"中",days:8}};
  const data=projection("charger-monitor",{now:10000,items:[
    {...row,label:"东侧",ts:9580,trend:[[[9580,0]]]},
    {...row,label:"西侧",ts:10000,trend:[[[10000,0]]]},
  ]});
  const reading=i=>e.stations.children[i].children.at(-1);
  send(data,true);
  assert.equal(reading(0).textContent,"0 / 8 空闲");
  assert.equal(reading(0).className,"warn");
  assert.match(e.forecast.textContent,/预计等候 5–10 分钟/);
  send({...data,now:10001},true);
  assert.equal(reading(0).textContent,"已过期");
  assert.equal(e.forecast.textContent,"");
  assert.notEqual(reading(0).className,"warn");
  assert.match(e.bucket.textContent,/平均 0 个空位/);
  e.pick.value="1";e.pick.onchange();
  assert.equal(reading(1).textContent,"0 / 8 空闲");
  assert.match(e.forecast.textContent,/预计等候 5–10 分钟/);
  e.pick.value="0";e.pick.onchange();
  assert.equal(e.forecast.textContent,"");
  assert.deepEqual(sent,[]);
});

test("充电站刷新失败时提示历史回退，七分钟后冻结的快照不再显示空位或预测",t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1800000000000});
  const {send,elements:e,sent}=card("charger-monitor");
  const data=projection("charger-monitor",demoStations());
  const stale={status:"stale",updatedAt:Date.now()};
  const reading=()=>e.stations.children[0].children.at(-1);
  send(data,true,stale);
  assert.equal(e.warning.textContent,"站点刷新失败，保留最近采样");
  t.mock.timers.tick(420000);
  assert.equal(reading().textContent,"0 / 10 空闲");
  assert.match(e.forecast.textContent,/预计等候 8–18 分钟/);
  assert.equal(e.reserve.disabled,true);
  t.mock.timers.tick(1);
  assert.equal(reading().textContent,"已过期");
  assert.notEqual(reading().className,"warn");
  assert.equal(e.forecast.textContent,"");
  send(data,true,stale);
  assert.equal(reading().textContent,"已过期");
  e.pick.value="1";e.pick.onchange();
  e.pick.value="0";e.pick.onchange();
  assert.equal(e.forecast.textContent,"");
  send({...data,loginRequired:true},true,stale);
  assert.match(e.warning.textContent,/授权失效/);
  send({...data,stateUnavailable:true,loginRequired:true},true,stale);
  assert.match(e.warning.textContent,/暂时无法读取/);
  send({...data,failed:true},true,{updatedAt:stale.updatedAt});
  assert.match(e.warning.textContent,/刷新失败/);
  assert.equal(reading().textContent,"已过期");
  const freshData=projection("charger-monitor",demoStations());
  send(freshData,true,{updatedAt:Date.now()});
  assert.equal(e.warning.textContent,"");
  assert.equal(reading().textContent,"0 / 10 空闲");
  assert.match(e.forecast.textContent,/预计等候 8–18 分钟/);
  assert.deepEqual(sent,[]);
});

test("充电站按单站初始采样年龄计时，过期后进入刷新中或就绪断线均不恢复预测",t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1800000000000});
  const charger=plugin("charger-monitor");
  const baseNow=Math.floor(Date.now()/1000);
  const makeSample=(nowSec,ts0,ts1)=>({
    now:nowSec,
    items:[
      {label:"东侧",idle:0,total:8,ts:ts0,trend:[[[ts0,0]]],forecast:{low:5,high:10,confidence:"中",days:8}},
      {label:"西侧",idle:0,total:10,ts:ts1,trend:[[[ts1,0]]],forecast:{low:6,high:12,confidence:"高",days:9}},
    ],
  });
  let currentSample={digest:charger.digest,time:Date.now(),data:projection("charger-monitor",makeSample(baseNow,baseNow-360,baseNow))};
  const catalog=createCatalog(()=>currentSample,new Map());
  catalog.sync([charger]);
  const device={id:"dev-1",name:"手机",grants:[{id:charger.id,digest:charger.digest,actions:[]}]};
  const {send,elements:e,sent}=card("charger-monitor");
  const reading=i=>e.stations.children[i].children.at(-1);
  const push=(online=true)=>{
    catalog.update(charger.id);
    const snap=catalog.snapshot(device).plugins[0];
    send(snap.data,true,{status:snap.status,updatedAt:snap.updatedAt,error:snap.error,online});
    return snap;
  };

  // 快照时东侧已过去 360 秒，西侧刚采样；60 秒时仍有效，61 秒刷新失败进入 stale 时东侧应立即过期。
  push();
  assert.equal(reading(0).textContent,"0 / 8 空闲");
  assert.match(e.forecast.textContent,/预计等候 5–10 分钟/);
  t.mock.timers.tick(60000);
  assert.equal(reading(0).textContent,"0 / 8 空闲");
  assert.match(e.forecast.textContent,/预计等候 5–10 分钟/);
  t.mock.timers.tick(1000);
  currentSample={digest:charger.digest,time:Date.now(),refreshFailed:true,data:{error:"timeout"}};
  assert.equal(push().status,"stale");
  assert.equal(e.warning.textContent,"站点刷新失败，保留最近采样");
  assert.equal(reading(0).textContent,"已过期");
  assert.notEqual(reading(0).className,"warn");
  assert.equal(e.forecast.textContent,"");
  assert.match(e.bucket.textContent,/平均 0 个空位/);
  assert.equal(reading(1).textContent,"0 / 10 空闲");

  // 东侧已过期后进入 refreshing，不得重新露出过期空位与等候预测；历史柱状图继续保留。
  currentSample={digest:charger.digest,time:Date.now(),refreshing:true,data:{error:"timeout"}};
  assert.equal(push().status,"refreshing");
  assert.equal(reading(0).textContent,"已过期");
  assert.equal(e.forecast.textContent,"");
  assert.match(e.bucket.textContent,/平均 0 个空位/);
  assert.equal(reading(1).textContent,"0 / 10 空闲");

  // 西侧在 420 秒整点后由链式定时器自动过期，刷新中同样不恢复。
  t.mock.timers.tick(359001);
  assert.equal(reading(1).textContent,"已过期");
  e.pick.value="1";e.pick.onchange();
  assert.equal(e.forecast.textContent,"");
  assert.match(e.bucket.textContent,/平均 0 个空位/);

  // 刷新成功后恢复有效读数与预测；随后在 ready 状态断线且无新推送 900 秒，同样必须自动过期。
  const nextNow=Math.floor(Date.now()/1000);
  currentSample={digest:charger.digest,time:Date.now(),data:projection("charger-monitor",makeSample(nextNow,nextNow,nextNow))};
  assert.equal(push(true).status,"ready");
  assert.equal(reading(1).textContent,"0 / 10 空闲");
  assert.match(e.forecast.textContent,/预计等候 6–12 分钟/);
  assert.equal(push(false).status,"ready");
  t.mock.timers.tick(900000);
  assert.equal(reading(0).textContent,"已过期");
  assert.equal(reading(1).textContent,"已过期");
  assert.notEqual(reading(1).className,"warn");
  assert.equal(e.forecast.textContent,"");
  assert.match(e.bucket.textContent,/平均 0 个空位/);
  assert.deepEqual(sent,[]);
});

test("充电站手机端兼容双端时钟偏差、慢快照同采样不续命及缺 measured 异常输入",t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1800000000000});
  const charger=plugin("charger-monitor");
  const make=(nowSec,ts)=>projection("charger-monitor",{
    now:nowSec,
    items:[{label:"北门",idle:0,total:10,ts,trend:[[[ts,0]]],forecast:{low:5,high:10,confidence:"中",days:8}}],
  });

  // 1a. 电脑时钟比手机快 600 秒：刚采样进入 ready 后断线 900 秒，按手机本地时钟在 420 秒后失效。
  {
    const {send,elements:e}=card("charger-monitor");
    const hostSec=Math.floor(Date.now()/1000)+600;
    const d=make(hostSec,hostSec);
    send(d,true,{status:"ready",online:true,updatedAt:hostSec*1000});
    assert.equal(e.stations.children[0].children.at(-1).textContent,"0 / 10 空闲");
    assert.match(e.forecast.textContent,/预计等候 5–10 分钟/);
    send(d,true,{status:"ready",online:false,updatedAt:hostSec*1000});
    t.mock.timers.tick(420000);
    assert.equal(e.stations.children[0].children.at(-1).textContent,"0 / 10 空闲");
    t.mock.timers.tick(1);
    assert.equal(e.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(e.forecast.textContent,"");
    t.mock.timers.tick(479999);
    assert.equal(e.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(e.forecast.textContent,"");
  }

  // 1b. 电脑时钟比手机慢 600 秒：新采样不会立即误判过期，420 秒后仍正常失效。
  {
    const {send,elements:e}=card("charger-monitor");
    const hostSec=Math.floor(Date.now()/1000)-600;
    const d=make(hostSec,hostSec);
    send(d,true,{status:"ready",online:true,updatedAt:hostSec*1000});
    assert.equal(e.stations.children[0].children.at(-1).textContent,"0 / 10 空闲");
    assert.match(e.forecast.textContent,/预计等候 5–10 分钟/);
    t.mock.timers.tick(420001);
    assert.equal(e.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(e.forecast.textContent,"");
  }

  // 2. 初始采样年龄 360 秒：第 59 秒开始生成、第 61 秒完成的同 measured 快照，及无 updatedAt 重发均不得续命。
  {
    const startSec=Math.floor(Date.now()/1000);
    const ts=startSec-360;
    let currentSample={digest:charger.digest,time:Date.now(),data:make(startSec,ts)};
    const catalog=createCatalog(()=>currentSample,new Map());
    catalog.sync([charger]);
    const device={id:"dev-skew",name:"手机",grants:[{id:charger.id,digest:charger.digest,actions:[]}]};
    const {send,elements:e}=card("charger-monitor");
    const push=()=>{
      catalog.update(charger.id);
      const snap=catalog.snapshot(device).plugins[0];
      send(snap.data,true,{status:snap.status,updatedAt:snap.updatedAt,error:snap.error,online:true});
      return snap;
    };
    push();
    assert.equal(e.stations.children[0].children.at(-1).textContent,"0 / 10 空闲");
    t.mock.timers.tick(61000);
    assert.equal(e.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(e.forecast.textContent,"");
    currentSample={digest:charger.digest,time:Date.now(),data:make(startSec+59,ts)};
    push();
    assert.equal(e.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(e.forecast.textContent,"");
    send(make(startSec,ts),true,{status:"ready",online:true});
    assert.equal(e.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(e.forecast.textContent,"");
  }

  // 3. 缺少 measured 字段的异常快照不会抛错，且立即清除旧预测；重发原快照或 A->B->A 均不得续命。
  {
    const {send,elements:e}=card("charger-monitor");
    const nowSec=Math.floor(Date.now()/1000);
    const tsA=nowSec-360, dA=make(nowSec,tsA);
    send(dA,true,{status:"ready",online:true,updatedAt:Date.now()});
    assert.match(e.forecast.textContent,/预计等候 5–10 分钟/);
    t.mock.timers.tick(61000);
    assert.equal(e.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(e.forecast.textContent,"");
    const broken={...dA};
    delete broken.measured;
    assert.doesNotThrow(()=>send(broken,true,{status:"ready",online:true,updatedAt:Date.now()}));
    assert.equal(e.stations.children[0].children.at(-1).textContent,"待采样");
    assert.equal(e.forecast.textContent,"");
    send(dA,true,{status:"ready",online:true,updatedAt:Date.now()});
    assert.equal(e.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(e.forecast.textContent,"");
    const nowB=Math.floor(Date.now()/1000);
    send(make(nowB,nowB),true,{status:"ready",online:true,updatedAt:Date.now()});
    assert.equal(e.stations.children[0].children.at(-1).textContent,"0 / 10 空闲");
    send(dA,true,{status:"ready",online:true,updatedAt:Date.now()});
    assert.equal(e.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(e.forecast.textContent,"");
  }

  // 4. 切换详情 / 重连重建 iframe 或 900 秒后首次打开（含 ready/stale/refreshing 及双端 ±600s 偏差）均准确判断过期。
  {
    const startMs=Date.now(), startSec=Math.floor(startMs/1000);
    const d360=make(startSec,startSec-360);
    t.mock.timers.tick(61000);
    const detail=card("charger-monitor");
    detail.send(d360,true,{status:"stale",online:true,updatedAt:startMs});
    assert.equal(detail.elements.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(detail.elements.forecast.textContent,"");
    detail.send(d360,true,{status:"refreshing",online:true,updatedAt:startMs});
    assert.equal(detail.elements.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(detail.elements.forecast.textContent,"");

    // 同步时钟下 ready 快照在 61 秒及 900 秒后重建 iframe，配合外壳 state.now 不得复活。
    const readyRebuilt=card("charger-monitor");
    readyRebuilt.send(d360,true,{status:"ready",online:true,updatedAt:startMs,now:Date.now()});
    assert.equal(readyRebuilt.elements.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(readyRebuilt.elements.forecast.textContent,"");

    const d0=make(startSec,startSec);
    t.mock.timers.tick(839000);
    for(const status of ["ready","stale","refreshing"]){
      const freshOpen=card("charger-monitor");
      freshOpen.send(d0,true,{status,online:true,updatedAt:startMs,now:Date.now()});
      assert.equal(freshOpen.elements.stations.children[0].children.at(-1).textContent,"已过期");
      assert.equal(freshOpen.elements.forecast.textContent,"");
    }

    // 手机比电脑慢 600 秒：61 秒及 900 秒后重建 iframe（stale/refreshing/ready）须立即过期。
    const fastHostStart=Date.now()+600000, fastHostSec=Math.floor(fastHostStart/1000);
    const fast360=make(fastHostSec,fastHostSec-360);
    for(const status of ["stale","refreshing","ready"]){
      const skewBehind=card("charger-monitor");
      skewBehind.send(fast360,true,{status,online:true,updatedAt:fastHostStart,now:fastHostStart+61000});
      assert.equal(skewBehind.elements.stations.children[0].children.at(-1).textContent,"已过期");
      assert.equal(skewBehind.elements.forecast.textContent,"");
    }

    // 手机比电脑快 600 秒：新采样仅过 1 秒进入 stale，配合 state.now 仍有效并在剩余 419 秒后过期。
    const slowHostStart=Date.now()-600000, slowHostSec=Math.floor(slowHostStart/1000);
    const slowFresh=make(slowHostSec,slowHostSec);
    const skewAhead=card("charger-monitor");
    skewAhead.send(slowFresh,true,{status:"stale",online:true,updatedAt:slowHostStart,now:slowHostStart+1000});
    assert.equal(skewAhead.elements.stations.children[0].children.at(-1).textContent,"0 / 10 空闲");
    assert.match(skewAhead.elements.forecast.textContent,/预计等候 5–10 分钟/);
    t.mock.timers.tick(419001);
    assert.equal(skewAhead.elements.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(skewAhead.elements.forecast.textContent,"");

    // 手机慢 600 秒后系统时间恢复同步（保持同一 iframe）：即使校时前插有高估时间的 refreshing 推送，新校时后新采样仍立即有效、旧采样仍过期。
    {
      const phoneSynced=card("charger-monitor");
      const pcStart=Date.now()+600000, pcSec=Math.floor(pcStart/1000);
      const oldExpired=make(pcSec,pcSec-360);
      phoneSynced.send(make(pcSec,pcSec),true,{status:"ready",online:true,updatedAt:pcStart,now:pcStart});
      assert.equal(phoneSynced.elements.stations.children[0].children.at(-1).textContent,"0 / 10 空闲");
      // 模拟手机时间向前跳 600 秒追平电脑（+61 秒后），且校时前先收到一条按旧偏差高估 +600s 的 refreshing 推送。
      t.mock.timers.tick(661000);
      const syncedNow=Date.now(), syncedSec=Math.floor(syncedNow/1000);
      phoneSynced.send(make(pcSec,pcSec),true,{status:"refreshing",online:true,updatedAt:pcStart,now:syncedNow+600000});
      // 外壳经响应头/心跳重新校时后传入真实 state.now=syncedNow，新采样立即恢复有效而旧采样仍过期。
      phoneSynced.send(make(syncedSec,syncedSec),true,{status:"ready",online:true,updatedAt:syncedNow,now:syncedNow});
      assert.equal(phoneSynced.elements.stations.children[0].children.at(-1).textContent,"0 / 10 空闲");
      assert.match(phoneSynced.elements.forecast.textContent,/预计等候 5–10 分钟/);
      phoneSynced.send(oldExpired,true,{status:"ready",online:true,updatedAt:pcStart,now:syncedNow});
      assert.equal(phoneSynced.elements.stations.children[0].children.at(-1).textContent,"已过期");
      assert.equal(phoneSynced.elements.forecast.textContent,"");
    }

    // 手机快 600 秒打开 stale 后将系统时间向后回拨 600 秒，且无新业务推送：跨站到期定时重绘与切换趋势站点均不得复活过期预测。
    {
      let wall=Date.now()+600000, mono=1000;
      const FakeDate=class extends Date{
        constructor(...args){ super(...(args.length?args:[wall])); }
        static now(){ return wall; }
      };
      const rolled=card("charger-monitor",{Date:FakeDate,performance:{now:()=>mono}});
      const hostMs=wall-600000, hostSec=Math.floor(hostMs/1000);
      // 快照在 400 秒前冻结（当时两站分别仅过去 400s 与 16s），打开时宿主当前时钟 state.now 已过 400s（总龄 800s 与 416s）。
      const snapSec=hostSec-400, snapMs=hostMs-400000;
      const twoStations=projection("charger-monitor",{
        now:snapSec,
        items:[
          {label:"老站",idle:0,total:10,ts:snapSec-400,trend:[[[snapSec-400,0]]],forecast:{low:8,high:18,confidence:"中",days:8}},
          {label:"临期站",idle:0,total:10,ts:snapSec-16,trend:[[[snapSec-16,0]]],forecast:{low:5,high:10,confidence:"中",days:8}},
        ],
      });
      rolled.send(twoStations,true,{status:"stale",online:true,updatedAt:snapMs,now:hostMs});
      assert.equal(rolled.elements.stations.children[0].children.at(-1).textContent,"已过期");
      assert.equal(rolled.elements.stations.children[1].children.at(-1).textContent,"0 / 10 空闲");
      assert.equal(rolled.elements.forecast.textContent,"");
      // 模拟手机壁钟向后回拨 600 秒，单调时钟稳定推进 4001ms 触发第二站到期定时器（无新 state 推送）。
      wall-=600000;
      mono+=4001;
      t.mock.timers.tick(4001);
      assert.equal(rolled.elements.stations.children[0].children.at(-1).textContent,"已过期");
      assert.equal(rolled.elements.stations.children[1].children.at(-1).textContent,"已过期");
      assert.equal(rolled.elements.forecast.textContent,"");
      // 切换趋势站点同样基于单调时钟判断，绝不复活 800 秒过期站点的预测。
      rolled.elements.pick.value="1"; rolled.elements.pick.onchange();
      assert.equal(rolled.elements.forecast.textContent,"");
      rolled.elements.pick.value="0"; rolled.elements.pick.onchange();
      assert.equal(rolled.elements.forecast.textContent,"");
    }

    // 旧外壳（无 state.now）下手机快 600 秒首次打开 stale，随后收到较新 ready 采样时应恢复有效，不被首条 stale 污染。
    {
      const legacy=card("charger-monitor");
      const host0=Date.now()-600000, sec0=Math.floor(host0/1000);
      legacy.send(make(sec0,sec0),true,{status:"stale",online:true,updatedAt:host0});
      t.mock.timers.tick(2000);
      const host2=host0+2000, sec2=Math.floor(host2/1000);
      legacy.send(make(sec2,sec2),true,{status:"ready",online:true,updatedAt:host2});
      assert.equal(legacy.elements.stations.children[0].children.at(-1).textContent,"0 / 10 空闲");
      assert.match(legacy.elements.forecast.textContent,/预计等候 5–10 分钟/);
    }
  }

  // 5. 同 revision 下站点列表为空/无效/缩短/替换均禁用并拦截新排队（保留结束排队）；缺少 total/waitHigh 清空预测。
  {
    const {send,elements:e,sent}=card("charger-monitor");
    const nowSec=Math.floor(Date.now()/1000);
    const two=projection("charger-monitor",{
      now:nowSec,
      revision:"rev-1",
      armed:false,
      items:[
        {label:"东门",idle:0,total:10,ts:nowSec,trend:[[[nowSec,0]]],forecast:{low:5,high:10,confidence:"中",days:8}},
        {label:"西门",idle:2,total:10,ts:nowSec,trend:[[[nowSec,2]]]},
      ],
    });
    for(const mutated of [
      {...two,names:null},
      {...two,names:[]},
      {...two,names:["东门"]},
      {...two,names:["新站"]},
      {...two,names:[null,"西门"]},
      {...two,names:["","西门"]},
      {...two,names:[" ","西门"]},
      {...two,names:[false,"西门"]},
    ]){
      const c=card("charger-monitor");
      c.send(two,true,{status:"ready",online:true,updatedAt:Date.now(),actions:["reserve"]});
      assert.equal(c.elements.reserve.disabled,false);
      assert.doesNotThrow(()=>c.send(mutated,true,{status:"ready",online:true,updatedAt:Date.now(),actions:["reserve"]}));
      assert.equal(c.elements.reserve.disabled,true);
      c.elements.reserve.onclick();
      assert.deepEqual(c.sent,[]);
      // 已排队状态下仍允许结束排队。
      c.send({...mutated,armed:true},true,{status:"ready",online:true,updatedAt:Date.now(),actions:["reserve"]});
      assert.equal(c.elements.reserve.disabled,false);
      c.elements.reserve.onclick();
      assert.equal(c.sent.length,1);
      assert.equal(c.sent[0].payload.armed,false);
    }

    // 仅删除 total 或传入 total:[null] 而保留 waitLow/waitHigh 时，列表显示已过期且预测立即清空。
    const d={...make(nowSec,nowSec),revision:"rev-2",armed:false};
    send(d,true,{status:"ready",online:true,updatedAt:Date.now(),actions:["reserve"]});
    assert.match(e.forecast.textContent,/预计等候 5–10 分钟/);
    const noTotal={...d};
    delete noTotal.total;
    send(noTotal,true,{status:"ready",online:true,updatedAt:Date.now()});
    assert.equal(e.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(e.forecast.textContent,"");
    send(d,true,{status:"ready",online:true,updatedAt:Date.now()});
    assert.match(e.forecast.textContent,/预计等候 5–10 分钟/);
    send({...d,total:[null]},true,{status:"ready",online:true,updatedAt:Date.now()});
    assert.equal(e.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(e.forecast.textContent,"");
    const noWaitHigh={...d};
    delete noWaitHigh.waitHigh;
    send(noWaitHigh,true,{status:"ready",online:true,updatedAt:Date.now()});
    assert.doesNotMatch(e.stations.children[0].children.at(-1).textContent,/undefined/);
    assert.equal(e.forecast.textContent,"");
    assert.deepEqual(sent,[]);
  }

  // 6. 同一 iframe 内历经 400+ 新站点采样，以及异常时间戳（0/-1/合成纪元/远未来/溢出/单次超前）均不得复活预测或污染后续采样。
  {
    const {send,elements:e}=card("charger-monitor");
    const startMs=Date.now(), startSec=Math.floor(startMs/1000);
    const dA=make(startSec,startSec-360);
    send(dA,true,{status:"ready",online:true,updatedAt:startMs,now:startMs});
    assert.match(e.forecast.textContent,/预计等候 5–10 分钟/);
    t.mock.timers.tick(61000);
    assert.equal(e.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(e.forecast.textContent,"");
    for(const badNow of [0,-1,10000,Number.MAX_VALUE]){
      send({...dA,now:badNow},true,{status:"ready",online:true,updatedAt:startMs});
      assert.equal(e.stations.children[0].children.at(-1).textContent,"已过期");
      assert.equal(e.forecast.textContent,"");
      assert.doesNotMatch(e.bucket.textContent,/Invalid Date/);
    }
    const curSec=Math.floor(Date.now()/1000);
    for(const badMeasured of [curSec+86400,Number.MAX_VALUE,-1,0]){
      send({...make(curSec,curSec),measured:[badMeasured]},true,{status:"ready",online:true,updatedAt:Date.now(),now:Date.now()});
      assert.equal(e.forecast.textContent,"");
    }
    // 单次超前 3600 秒或 MAX_VALUE 的 d.now 不污染已校准时钟，后续正常采样立即有效。
    send({...make(curSec+3600,curSec)},true,{status:"ready",online:true,updatedAt:Date.now(),now:Date.now()});
    assert.equal(e.forecast.textContent,"");
    send({...make(curSec+3600,curSec)},true,{status:"ready",online:true});
    send({...make(Number.MAX_VALUE,curSec)},true,{status:"ready",online:true});
    assert.doesNotMatch(e.bucket.textContent,/Invalid Date/);
    send(make(curSec,curSec),true,{status:"ready",online:true,updatedAt:Date.now(),now:Date.now()});
    assert.equal(e.stations.children[0].children.at(-1).textContent,"0 / 10 空闲");
    assert.match(e.forecast.textContent,/预计等候 5–10 分钟/);

    for(let round=0;round<4;round++){
      const sec=Math.floor(Date.now()/1000)+round;
      const items=Array.from({length:100},(_,idx)=>({
        label:"站-"+round+"-"+idx,idle:0,total:10,ts:sec,
        trend:[[[sec,0]]],forecast:{low:5,high:10,confidence:"中",days:8},
      }));
      send(projection("charger-monitor",{now:sec,items}),true,{status:"ready",online:true,updatedAt:sec*1000,now:sec*1000});
    }
    send(dA,true,{status:"ready",online:true,updatedAt:startMs,now:Date.now()});
    assert.equal(e.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(e.forecast.textContent,"");

    // 合成纪元相隔超过 86400 秒（3 天）同样准确过期。
    const syn=card("charger-monitor");
    syn.send(make(10000,10000),true,{status:"stale",online:true,updatedAt:10000*1000,now:(10000+3*86400)*1000});
    assert.equal(syn.elements.stations.children[0].children.at(-1).textContent,"已过期");
    assert.equal(syn.elements.forecast.textContent,"");
  }
});

test("充电站同步保留选中时段，换站或数据失效时回到最近可用时段",()=>{
  const {send,elements:e,sent}=card("charger-monitor");
  const data=projection("charger-monitor",demoStations());
  send(data,true);
  e.bars.children[4].onclick();
  const selected=e.bucket.textContent;
  send({...data},true);
  assert.equal(e.bucket.textContent,selected);
  send({...data,now:data.now+3600},true);
  assert.equal(e.bars.children[3]["aria-pressed"],"true");
  const hourly=data.hourly.slice();
  hourly[3]=null;
  send({...data,hourly,now:data.now+3600},true);
  assert.equal(e.bucket.textContent,e.bars.children[23]["aria-label"]);
  e.bars.children[5].onclick();
  e.pick.value="1";e.pick.onchange();
  assert.equal(e.bucket.textContent,e.bars.children[23]["aria-label"]);
  e.bars.children[6].onclick();
  send({...data,now:data.now+3600,revision:"other-queue"},true);
  assert.equal(e.pick.selectedIndex,1);
  assert.equal(e.bars.children[6]["aria-pressed"],"true");
  send({...data,revision:"other-queue",now:data.now+86400},true);
  assert.equal(e.bars.children[23]["aria-pressed"],"true");
  e.pick.value="2";e.pick.onchange();
  assert.equal(e.bucket.textContent,"尚无连续采样");
  assert.ok(e.bars.children.every(b=>b.disabled&&b["aria-pressed"]==="false"));
  assert.deepEqual(sent,[]);
});

test("站点更名保留历史选择，同名换站或移除站点不继承原时段",()=>{
  const {send,elements:e,sent}=card("charger-monitor");
  const data=demoStations();
  data.items[0].device="private-device-1";
  const push=()=>{
    const d=projection("charger-monitor",data);
    assert.ok(!JSON.stringify(d).includes("private-device"));
    send(d,true);
  };
  push();
  e.bars.children[4].onclick();
  data.items[0].label="改名后";
  push();
  assert.equal(e.bars.children[4]["aria-pressed"],"true");
  assert.equal(e.pick.children[0].textContent,"改名后");
  data.items[0].device="private-device-2";
  data.revision="new-revision";
  push();
  assert.equal(e.bars.children[23]["aria-pressed"],"true");
  e.bars.children[7].onclick();
  data.items.reverse();
  data.revision="reordered";
  push();
  assert.equal(e.pick.selectedIndex,2);
  assert.equal(e.bars.children[7]["aria-pressed"],"true");
  data.items=[];
  data.revision="empty";
  push();
  assert.equal(e.bars.children.length,0);
  assert.deepEqual(sent,[]);
});

test("FlClash 停用会取消控制器补充采样",async t=>{
  const file=require.resolve("../src/main/business.cjs"),load=require("node:module").createRequire(file);
  const target={exports:{}};
  let received;
  const started=Promise.withResolvers();
  function execFile(_,args,opts,callback){
    received=opts.signal;
    started.resolve();
    if(!received)return callback(null,"{}");
    received.addEventListener("abort",()=>callback(received.reason),{once:true});
  }
  vm.runInNewContext(fs.readFileSync(file,"utf8"),{module:target,__dirname:path.dirname(file),
    require:key=>key==="node:child_process"?{execFile}:load(key)});
  const business=target.exports.createBusiness({root:temporary(t),trusted:()=>true});
  const controller=new AbortController();
  const pending=business.sample({id:"flclash"},()=>fixtures.sample("flclash"),controller.signal);
  await started.promise;
  controller.abort();
  assert.equal(received,controller.signal);
  await assert.rejects(pending,{name:"AbortError"});
});
