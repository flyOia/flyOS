"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {randomUUID}=require("node:crypto");
const plugins=require("../src/main/plugins.cjs");
const {checkRelease,runtimeSeal,checkRuntime,fileSeal}=require("../src/main/plugin-update.cjs");

function write(file,value){
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,typeof value==="string"?value:JSON.stringify(value));
}
function setup(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-update-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const root=path.join(home,"plugins"),live=path.join(root,"maa"),src=path.join(home,"source");
  for(const dir of [live,src]){
    for(const file of ["manifest.json","worker.py","daily.py","open.py"])
      write(path.join(dir,file),fs.readFileSync(path.resolve(__dirname,"../packages/maa",file),"utf8"));
  }
  return {home,root,live,src};
}

for(const local of [false,true]){
  test("按发布文件识别重复版本，保留本机程序与整包授权 · "+local,async t=>{
    const {live,root,src}=setup(t);
    if(local){
      write(path.join(live,"app/MAA.exe"),"local executable");
      write(path.join(live,"MaaControl.exe"),"local bridge");
    }
    const installed=plugins.read(live),target=plugins.read(src);
    assert.equal(installed.digest!==target.digest,local);
    assert.throws(()=>checkRelease(installed,target),/已经是这一版本/);
    await assert.rejects(plugins.importDirectory(src,root),/已经是这一版本/);
    fs.appendFileSync(path.join(src,"worker.py"),"\n# changed\n");
    assert.equal(plugins.read(src).version,installed.version);
    assert.doesNotThrow(()=>checkRelease(installed,plugins.read(src)));
    await assert.rejects(plugins.importDirectory(src,root),/同名插件/);
    assert.equal(plugins.read(live).digest,installed.digest);
    assert.deepEqual(fs.readdirSync(root),["maa"]);
  });
}

for(const change of ["append","add","remove","config","protected"]){
  test("待切换副本不得覆盖复制期间的新数据 · "+change,t=>{
    const {home,live}=setup(t);
    const file=path.join(live,"app/data/DailyReport/2026-12-24.json");
    const config=path.join(live,"app/config/gui.new.json");
    const settings=left=>({Current:"Default",Configurations:{Default:{TaskQueue:[]}},Gui:{WindowPlacement:{NormalPosition:{Left:left}}}});
    write(config,settings(42));
    if(change!=="add")write(file,{version:1,sessions:[]});
    const staged=path.join(home,"next");
    fs.cpSync(live,staged,{recursive:true});
    const initial=plugins.read(staged),seal=runtimeSeal(initial);
    if(change==="remove")fs.unlinkSync(file);
    if(change==="protected")fs.appendFileSync(path.join(live,"worker.py"),"\n# changed");
    if(change==="config")write(config,settings(43));
    if(change==="append"||change==="add")write(file,{version:1,sessions:[{stage:"1-7",
      startTime:"2026-12-24T12:00:00Z",endTime:"2026-12-24T12:01:00Z",drops:{rock:1},
      times:1,rounds:1,sanity:6,medicinesUsed:0,expiringMedicinesUsed:0,stonesUsed:0}]});
    const current=plugins.read(live);
    assert.equal(initial.digest===current.digest,change!=="protected");
    if(change!=="protected")assert.throws(()=>checkRuntime(current,seal),/运行数据/);
    assert.doesNotThrow(()=>checkRuntime(plugins.read(staged),seal));
  });
}

test("插件导入时源日报变化，拒绝交接并移除临时副本",t=>{
  const {root,src}=setup(t);
  const vm=require("node:vm"),moduleFile=require.resolve("../src/main/plugins.cjs");
  const load=require("node:module").createRequire(moduleFile);
  const dest=path.join(root,"other");
  fs.mkdirSync(dest);
  const file=path.join(src,"app/data/DailyReport/2026-12-24.json");
  write(file,{version:1,sessions:[]});
  let changed=false;
  const io={...fs,copyFileSync(from,to,mode){
    fs.copyFileSync(from,to,mode);
    if(from===file){fs.appendFileSync(file,"\n");changed=true}
  }};
  const ctx=vm.createContext({module:{},__filename:moduleFile,Buffer,URL,require:key=>key==="fs"?io:load(key)});
  vm.runInContext(fs.readFileSync(moduleFile,"utf8"),ctx);
  assert.throws(()=>ctx.copyChecked(src,dest),/运行数据/);
  assert.equal(changed,true);
  assert.deepEqual(fs.readdirSync(dest),[]);
  assert.ok(fs.readFileSync(file,"utf8").endsWith("\n"));
});
