"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),vm=require("node:vm");
const {createRequire}=require("node:module");
const {spawnSync}=require("node:child_process");
const {paths,initialize}=require("../src/main/profile.cjs");
const {read}=require("../src/main/plugins.cjs");
const {createVersions}=require("../src/main/devkit/versions.cjs");
const {sources,copyCode}=require("../src/main/devkit/fixtures.cjs");

const get=file=>JSON.parse(fs.readFileSync(file,"utf8"));
const save=(file,value)=>fs.writeFileSync(file,JSON.stringify(value));
const main=path.resolve(__dirname,"../src/main/main.cjs"),loader=createRequire(main);
function host(t,{first=false}={}){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-approval-pair-"));
  const options={bin:home,profile:path.join(home,"daily"),appData:home,userData:path.join(home,"user")};
  const layout=initialize(paths(options)),lab=initialize(paths({...options,sandbox:true}));
  const live=path.join(layout.plugins,"maa"),src=path.join(lab.plugins,"maa");
  const permissions=path.join(layout.system,"enabled.json"),file=path.join(layout.system,"maa-authorized-files.json");
  const local=name=>path.join(live,name);
  const old=read(sources("maa"));
  copyCode(old,live);
  copyCode(old,src);
  const original={digest:old.digest,parts:old.parts};
  if(!first)save(file,original);
  save(permissions,first?{hello:false}:{hello:false,maa:old.digest});
  const overrides={
    electron:{app:{getPath:()=>layout.system,setPath(){},commandLine:{appendSwitch(){}},requestSingleInstanceLock:()=>false,quit(){}},
      protocol:{registerSchemesAsPrivileged(){}},dialog:{showMessageBox:async()=>({response:1})}},
    "./layout.cjs":layout,
    "./plugins.cjs":{...loader("./plugins.cjs"),sample:async()=>({maa:{checked:["模拟"]}})}
  };
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  function restart(){
    const ctx=vm.createContext({__dirname:path.dirname(main),process:{env:{}},clearTimeout,setTimeout,AbortController,Buffer,console,
      require:key=>overrides[key]??loader(key)});
    const run=code=>vm.runInContext(code,ctx,{filename:main});
    run(fs.readFileSync(main,"utf8"));
    run("developer=createDeveloper();developer.recover();setupPlugins();scan()");
    return {run,action:ctx.action,approve:()=>ctx.action("toggle","maa")};
  }
  function publish(){
    fs.appendFileSync(path.join(src,"worker.py"),"\n# update\n");
    const release=createVersions({layout:lab,root:lab.plugins});
    return release.publish("maa",src,read(src).digest,[],"模拟");
  }
  return {home,layout,file,permissions,local,original,restart,publish,...restart()};
}
function checkPair(h,expected){
  assert.equal(get(h.permissions).maa,expected.digest);
  assert.equal(get(h.permissions).hello,false);
  assert.equal(h.run("allowed.maa"),expected.digest);
  assert.equal(h.run("baseline.digest"),expected.digest);
  assert.deepEqual(get(h.file).parts,JSON.parse(JSON.stringify(expected.parts)));
  assert.equal(get(h.file).digest,expected.digest);
}
function busy(){throw Object.assign(Error("模拟文件占用"),{code:"EBUSY"})}

for(const key of ["file","permissions"]){
  for(const mode of ["stage","swap"]){
    test("MAA 重新授权失败，授权与基线同版且保留诊断 · "+key+" "+mode,async t=>{
      const h=host(t),target=h[key];
      fs.appendFileSync(h.local("worker.py"),"\n# changed\n");
      assert.equal(h.run("recheckMaa()"),false);
      assert.match(h.run("registry.maa.problem"),/worker\.py/);
      const changed=t.mock.method(h.run("developer"),"authorizationChanged");
      const rename=fs.renameSync;
      let mock;
      if(mode==="stage")fs.mkdirSync(target+".tmp");
      else mock=t.mock.method(fs,"renameSync",(src,dest)=>dest===target?busy():rename(src,dest));
      try{await assert.rejects(h.approve())}
      finally{mock?.mock.restore()}
      assert.equal(changed.mock.callCount(),0);
      checkPair(h,h.original);
      assert.equal(h.run("recheckMaa()"),false);
      assert.match(h.run("registry.maa.problem"),/worker\.py/);
      fs.appendFileSync(h.local("open.py"),"\n# second\n");
      const reboot=h.restart();
      for(const app of [h,reboot]){
        assert.equal(app.run("recheckMaa()"),false);
        assert.match(app.run("registry.maa.problem"),/open\.py/);
        assert.match(app.run("registry.maa.problem"),/worker\.py/);
        assert.doesNotMatch(app.run("JSON.stringify(maaAudit.history())"),/缺少文件基线/);
      }
      if(mode==="stage")fs.rmdirSync(target+".tmp");
      assert.ok(await h.approve());
      assert.equal(changed.mock.callCount(),1);
      assert.equal(h.run("recheckMaa()"),true);
      checkPair(h,read(path.dirname(h.local("worker.py"))));
    });
  }
}

test("MAA 首次授权未提交时还原为无基线，不从临时文件恢复执行权限",async t=>{
  const h=host(t,{first:true}),rename=fs.renameSync;
  const mock=t.mock.method(fs,"renameSync",(src,dest)=>dest===h.permissions?busy():rename(src,dest));
  try{await assert.rejects(h.approve())}
  finally{mock.mock.restore()}
  assert.equal(fs.existsSync(h.file),false);
  assert.deepEqual(get(h.permissions),{hello:false});
  assert.equal(h.run("baseline"),null);
  assert.equal(h.restart().run("enabled(registry.maa)"),false);
});

test("授权替换失败且旧基线暂时被锁时仍可诊断，解锁后可重新恢复",async t=>{
  const h=host(t),rename=fs.renameSync;
  fs.appendFileSync(h.local("worker.py"),"\n# changed\n");
  const mock=t.mock.method(fs,"renameSync",(src,dest)=>{
    if(dest===h.permissions||dest===h.file&&src!==h.file+".tmp")busy();
    return rename(src,dest);
  });
  try{
    await assert.rejects(h.approve());
    for(const app of [h,h.restart()]){
      assert.equal(app.run("recheckMaa()"),false);
      assert.equal(app.run("baseline.digest"),h.original.digest);
      assert.match(app.run("registry.maa.problem"),/worker\.py/);
    }
  }finally{mock.mock.restore()}
  const reboot=h.restart();
  assert.equal(reboot.run("recheckMaa()"),false);
  checkPair({...h,...reboot},h.original);
});

for(const key of ["file","permissions"]){
  test("在授权事务替换中退出，以 enabled.json 决定重启基线 · "+key,t=>{
    const h=host(t);
    fs.appendFileSync(h.local("worker.py"),"\n# candidate\n");
    const next=read(path.dirname(h.local("worker.py")));
    const env={...process.env};
    for(const k of Object.keys(env))if(k.startsWith("FLYOS_"))delete env[k];
    const result=spawnSync(process.execPath,["-e",`
      const fs=require("node:fs"),auth=require(process.argv[1]);
      const [file,permissions,dir,target]=process.argv.slice(2);
      const {digest,parts}=require(process.argv[6]).read(dir);
      const rename=fs.renameSync;
      fs.renameSync=(from,to)=>{
        rename(from,to);
        if(to===target)process.exit(71);
      };
      auth.saveApproval(file,permissions,JSON.parse(fs.readFileSync(file)),{digest,parts},{hello:false,maa:digest});
    `,loader.resolve("./maa/maa-auth.cjs"),h.file,h.permissions,path.dirname(h.local("worker.py")),h[key],loader.resolve("./plugins.cjs")],
      {cwd:h.home,env,encoding:"utf8",windowsHide:true,timeout:8000});
    assert.equal(result.status,71,result.stderr);
    const reboot=h.restart(),committed=key==="permissions";
    checkPair({...h,...reboot},committed?next:h.original);
    assert.equal(reboot.run("enabled(registry.maa)"),committed);
    fs.appendFileSync(h.local("open.py"),"\n# changed\n");
    assert.equal(reboot.run("recheckMaa()"),false);
    assert.match(reboot.run("registry.maa.problem"),/open\.py/);
    assert.equal(reboot.run("registry.maa.problem.includes('worker.py')"),!committed);
    assert.ok(!fs.existsSync(h.file+".previous"));
  });
}

test("版本激活不能在授权提交前发布候选基线或内存权限",async t=>{
  const h=host(t),candidate=h.publish(),rename=fs.renameSync;
  let observed=false;
  const mock=t.mock.method(fs,"renameSync",(src,dest)=>{
    if(dest===h.permissions){
      observed=true;
      assert.equal(h.run("allowed.maa"),h.original.digest);
      assert.equal(h.run("baseline.digest"),h.original.digest);
      busy();
    }
    return rename(src,dest);
  });
  try{await assert.rejects(h.action("developer",{...candidate,op:"change"}),/模拟文件占用/)}
  finally{mock.mock.restore()}
  assert.ok(observed);
  checkPair(h,h.original);
  assert.equal(h.run("enabled(registry.maa)"),true);
  assert.equal((await h.action("developer",{id:"maa",op:"versions"})).status.phase,"rolledBack");
});

for(const key of ["file","permissions"]){
  test("替换已完成但返回异常时核对真实提交结果 · "+key,async t=>{
    const h=host(t),rename=fs.renameSync;
    fs.appendFileSync(h.local("worker.py"),"\n# changed\n");
    const candidate=read(path.dirname(h.local("worker.py")));
    const mock=t.mock.method(fs,"renameSync",(src,dest)=>{
      rename(src,dest);
      if(src===h[key]+".tmp")busy();
    });
    const committed=key==="permissions";
    try{
      if(committed)assert.ok(await h.approve());
      else await assert.rejects(h.approve());
    }finally{mock.mock.restore()}
    checkPair(h,committed?candidate:h.original);
    assert.equal(h.run("recheckMaa()"),committed);
  });
}

test("重启看到未收尾的诊断副本时不会撤销用户的停用",t=>{
  const h=host(t);
  fs.renameSync(h.file,h.file+".previous");
  fs.appendFileSync(h.local("worker.py"),"\n# candidate\n");
  const candidate=read(path.dirname(h.local("worker.py")));
  save(h.file,{digest:candidate.digest,parts:candidate.parts});
  save(h.permissions,{hello:false,maa:false});
  const reboot=h.restart();
  assert.equal(reboot.run("allowed.maa"),false);
  assert.equal(reboot.run("enabled(registry.maa)"),false);
  assert.equal(get(h.permissions).maa,false);
});

test("首次启动写入初始授权，只为开发沙盒新安装的模拟插件增加授权",t=>{
  const h=host(t);
  fs.unlinkSync(h.permissions);
  const first=h.restart();
  assert.deepEqual(get(h.permissions),{});
  assert.ok(first.run("registry.hello"));
  h.layout.sandbox=true;
  const lab=h.restart();
  assert.equal(lab.run("enabled(registry.maa)"),false);
  assert.equal(lab.run("enabled(registry.homework)"),true);
  assert.equal(get(h.permissions).homework,read(sources("homework")).digest);
  fs.mkdirSync(h.permissions+".tmp");
  const reopened=h.restart();
  assert.ok(reopened.run("enabled(registry.homework)"));
  assert.ok(fs.statSync(h.permissions+".tmp").isDirectory());
});

test("旧基线恢复受阻时再次尝试授权，不丢失唯一可用的诊断副本",async t=>{
  const h=host(t),rename=fs.renameSync;
  fs.appendFileSync(h.local("worker.py"),"\n# first change\n");
  let moved=false;
  const lock=t.mock.method(fs,"renameSync",(src,dest)=>{
    if(dest===h.permissions||dest===h.file&&moved)busy();
    if(dest===h.file)moved=true;
    return rename(src,dest);
  });
  try{
    await assert.rejects(h.approve());
    assert.ok(moved);
    fs.appendFileSync(h.local("open.py"),"\n# another change\n");
    await assert.rejects(h.approve());
    const restarted=h.restart();
    assert.equal(restarted.run("baseline.digest"),h.original.digest);
    assert.match(restarted.run("registry.maa.problem"),/worker\.py/);
    assert.match(restarted.run("registry.maa.problem"),/open\.py/);
    assert.equal(restarted.run("enabled(registry.maa)"),false);
  }finally{lock.mock.restore()}
  const recovered=h.restart();
  checkPair({...h,...recovered},h.original);
});

test("原诊断基线短暂不可读后重新授权写入失败，原件仍可用于定位",async t=>{
  const h=host(t),file=fs.readFileSync(h.file),read=fs.readFileSync,rename=fs.renameSync;
  let first=true;
  t.mock.method(fs,"readFileSync",(f,...args)=>{
    if(first&&f===h.file){first=false;busy()}
    return read(f,...args);
  });
  const reboot=h.restart();
  fs.appendFileSync(h.local("worker.py"),"\n# changed\n");
  t.mock.method(fs,"renameSync",(from,to)=>to===h.permissions?busy():rename(from,to));
  await assert.rejects(reboot.approve(),/模拟文件占用/);
  assert.equal(first,false);
  assert.deepEqual(fs.readFileSync(h.file),file);
  assert.equal(reboot.run("recheckMaa()"),false);
  assert.match(reboot.run("registry.maa.problem"),/worker.py/);
});
test("基线持续不可读时拒绝覆盖，恢复可读后允许重新确认",async t=>{
  const h=host(t),file=fs.readFileSync(h.file),read=fs.readFileSync;
  const locked=t.mock.method(fs,"readFileSync",(f,...args)=>f===h.file?busy():read(f,...args));
  const reboot=h.restart();
  fs.appendFileSync(h.local("worker.py"),"\n# changed\n");
  await assert.rejects(reboot.approve(),/基线暂不可读/);
  assert.deepEqual(read(h.file),file);
  assert.equal(get(h.permissions).maa,h.original.digest);
  locked.mock.restore();
  assert.equal(await reboot.approve(),true);
  assert.notEqual(get(h.file).digest,h.original.digest);
});

test("运行文件模式变更先展示影响，取消不写入，确认后重启并沿用",async t=>{
  const h=host(t);
  const current=()=>h.run('list().find(p=>p.id==="maa").runtimeReview');
  assert.equal(current().selection.mode,"smart");
  assert.ok(current().rules.some(r=>r.id==="announcement"));
  const mock=h.run("dialog");
  const before=fs.readFileSync(h.file);
  mock.showMessageBox=async(_win,options)=>{
    assert.match(options.detail,/严格模式/);
    assert.match(options.detail,/按原文核对 · 公告/);
    return {response:0};
  };
  assert.equal(await h.action("maaPolicy",{mode:"strict"}),false);
  assert.deepEqual(fs.readFileSync(h.file),before);
  checkPair(h,h.original);
  mock.showMessageBox=async()=>({response:1});
  const choice={mode:"custom",rules:["announcement"]};
  assert.equal(await h.action("maaPolicy",choice),true);
  const digest=get(h.permissions).maa;
  assert.notEqual(digest,h.original.digest);
  assert.deepEqual(get(h.file).maaPolicy,choice);
  const next=h.restart();
  const cache=h.local("app/cache");
  fs.mkdirSync(cache,{recursive:true});
  fs.writeFileSync(path.join(cache,"announcement.md"),"### 新公告\n私有模拟正文");
  assert.equal(next.run("recheckMaa()"),true);
  assert.equal(next.run("registry.maa.digest"),digest);
  fs.writeFileSync(path.join(cache,"etag.json"),"{}");
  assert.equal(next.run("recheckMaa()"),false);
  assert.match(next.run("registry.maa.problem"),/etag.json/);
  const view=next.run('list().find(p=>p.id==="maa").runtimeReview');
  assert.match(JSON.stringify(view.history),/etag.json/);
  assert.doesNotMatch(JSON.stringify(view),/私有模拟正文/);
  await assert.rejects(next.action("maaPolicy",{mode:"smart"}),/请先复核/);
});

for(const mode of ["script","cache","busy","disable","disk"]){
  test("确认规则期间状态变化或写入失败，原授权不被替换 · "+mode,async t=>{
    const h=host(t),before=fs.readFileSync(h.file);
    const rename=fs.renameSync;
    const dialog=h.run("dialog");
    dialog.showMessageBox=async()=>{
      if(mode==="script")fs.appendFileSync(h.local("worker.py"),"# edited");
      if(mode==="cache"){
        fs.mkdirSync(h.local("app/cache"),{recursive:true});
        fs.writeFileSync(h.local("app/cache/announcement.md"),"### 新公告\n测试正文");
      }
      if(mode==="busy")h.run("maaQueue={busy:()=>true,syncReports:()=>{}}");
      if(mode==="disable")save(h.permissions,{hello:false,maa:false});
      if(mode==="disk")t.mock.method(fs,"renameSync",(from,to)=>{
        if(to===h.permissions)busy();
        return rename(from,to);
      });
      return {response:1};
    };
    await assert.rejects(h.action("maaPolicy",{mode:"strict"}),/文件已变化|任务|已被修改|文件占用|授权或文件/);
    assert.equal(get(h.permissions).maa,mode==="disable"?false:h.original.digest);
    assert.deepEqual(fs.readFileSync(h.file),before);
  });
}
test("停用状态切换模式需要明确同意启用，规则不可自行新增",async t=>{
  const h=host(t);
  await h.action("toggle","maa");
  await assert.rejects(h.action("maaPolicy",{mode:"custom",rules:["worker.py"]}),/规则无效/);
  h.run("dialog").showMessageBox=async(_win,options)=>{
    assert.equal(options.buttons[1],"信任并启用");
    return {response:1};
  };
  assert.equal(await h.action("maaPolicy",{mode:"strict"}),true);
  assert.equal(h.run("enabled(registry.maa)"),true);
  assert.equal(get(h.file).maaPolicy.mode,"strict");
});
test("完整更新和回退按日常版规则核验安装，不继承沙盒的默认规则",async t=>{
  const h=host(t);
  await h.action("maaPolicy",{mode:"strict"});
  const original=get(h.permissions).maa;
  const fresh=h.publish();
  await h.action("developer",{...fresh,op:"change"});
  assert.equal(h.run("enabled(registry.maa)"),true);
  assert.equal(get(h.file).maaPolicy.mode,"strict");
  assert.notEqual(get(h.permissions).maa,original);
  const versions=await h.action("developer",{op:"versions",id:"maa"});
  const restore=versions.backups[0];
  await h.action("maaPolicy",{mode:"custom",rules:["frame"]});
  await h.action("developer",{id:"maa",key:restore.key,digest:restore.digest,op:"change",rollback:true});
  assert.deepEqual(get(h.file).maaPolicy,{mode:"custom",rules:["frame"]});
  assert.equal(h.restart().run("recheckMaa()"),true);
});

test("空闲时调整规则不会因自身触发的战报扫描而误报忙碌",async t=>{
  const h=host(t);
  const report=h.run('require("./maa/maa-bark.cjs").service(layout,null,{authorized:()=>false})');
  h.run("r=>{maaQueue={busy:()=>false};maaReports=r}")(report);
  assert.equal(await h.action("maaPolicy",{mode:"strict"}),true);
  assert.equal(get(h.file).maaPolicy.mode,"strict");
  await report.resume();
});

test("规则记录损坏时阻断旧授权，不把非法选项和历史原件传给界面",async t=>{
  const h=host(t);
  await h.action("maaPolicy",{mode:"custom",rules:["announcement"]});
  const old=get(h.file);
  save(h.file,{...old,maaPolicy:{mode:"custom",rules:{unexpected:"private-value"}}});
  save(path.join(h.layout.system,"maa-authorization-history.json"),[null,{reason:{bad:true}}]);
  const broken=h.restart();
  t.after(()=>broken.run("clearTimeout(maaTimer)"));
  const view=broken.run('list().find(p=>p.id==="maa")');
  assert.equal(view.active,false);
  assert.match(view.problem,/运行文件规则/);
  assert.doesNotMatch(JSON.stringify(view.runtimeReview),/private-value|unexpected|bad/);
  assert.ok(view.runtimeReview.history.length>0);
  assert.ok(view.runtimeReview.history.every(item=>typeof item.reason==="string"));
  assert.ok(broken.run("maaAudit.history().every(entry=>Array.isArray(entry.diff))"));
  assert.equal(view.runtimeReview.selection,null);
  assert.equal(get(h.permissions).maa,old.digest);
  save(h.file,old);
  assert.equal(h.restart().run("recheckMaa()"),true);
});

test("物品豁免只由用户确认，重启沿用，关闭后恢复逐字节核对",async t=>{
  const h=host(t),resource=h.local("app/resource/item_index.json");
  fs.mkdirSync(path.dirname(resource),{recursive:true});
  const sample=name=>JSON.stringify({"30012":{name,icon:"30012.png",description:null,usage:"测试",sortId:1,classifyType:"MATERIAL"}});
  fs.writeFileSync(resource,sample("原版"));
  await h.approve();
  const items=require("../src/main/maa/maa-items.cjs");
  const expected=items.inspect(resource,"app/resource/item_index.json",fs.lstatSync(resource,{bigint:true}));
  const original=get(h.permissions).maa;
  const dialog=h.run("dialog");
  dialog.showMessageBox=async(_win,options)=>{
    assert.match(options.detail,/GitHub/);
    return {response:1};
  };
  const on={mode:"smart",resources:true};
  await assert.rejects(h.action("maaPolicy",{...on,pins:{}}),/规则无效/);
  assert.ok(await h.action("maaPolicy",on));
  assert.equal(get(h.file).maaPolicy.pins["app/resource/item_index.json"],expected.digest);
  assert.notEqual(get(h.permissions).maa,original);
  assert.equal(h.run('list().find(a=>a.id==="maa").runtimeReview.selection.pins'),undefined);
  t.mock.method(items,"verify",(_name,_item)=>"verified");
  fs.writeFileSync(resource,sample("新版"));
  const next=h.restart();
  assert.equal(next.run("recheckMaa()"),true);
  next.run("dialog").showMessageBox=async()=>({response:1});
  assert.ok(await next.action("maaPolicy",{mode:"smart"}));
  assert.equal(get(h.file).maaPolicy,undefined);
  fs.writeFileSync(resource,sample("第三版"));
  assert.equal(next.run("recheckMaa()"),false);
  assert.match(next.run("registry.maa.problem"),/item_index/);
});
