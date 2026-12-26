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
