"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {read} = require("../src/main/plugins.cjs");
const auth = require("../src/main/maa/maa-auth.cjs");
const {runtimeSeal} = require("../src/main/plugin-update.cjs");
const notice = "app/cache/announcement.md", versions = "app/cache/version/summary.json";
const message = "### 公告\n[项目](https://maa.plus/)\n<table><tr><td><a href=\"https://prts.plus/\">文档</a></td></tr></table>";
function summary(v = "v6.23.5", mirrors = true) {
  const doc = {};
  for (const channel of ["alpha","beta","stable"]) {
    const key = "version/"+channel+".json";
    const version = channel==="alpha" ? "v6.23.6-alpha.1.d033.gc5439f73c6" : v;
    doc[channel] = {version,detail:"https://api.maa.plus/MaaAssistantArknights/api/"+key};
    if (mirrors) doc[key] = {version};
  }
  return doc;
}
function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-maa-cache-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const dir=path.join(home,"maa");
  const write=(key,data)=>{
    const file=path.join(dir,key);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,data);
    return file;
  };
  for(const name of ["manifest.json","worker.py","open.py"])
    write(name,fs.readFileSync(path.join(__dirname,"../packages/maa",name)));
  const baseline=read(dir);
  const review=(at=0,wait)=>auth.review(()=>read(dir),{grant:baseline.digest,baseline,wait,now:()=>at});
  return {dir,write,review,baseline};
}
for (const [key,initial,updated] of [
  [notice,message,"# 维护通知\n测试版本更新"],
  [versions,JSON.stringify(summary()),JSON.stringify(summary("v6.24.0-beta.1",false))],
]) {
  test("缓存新增、刷新、删除和重建保持授权，更新器仍核对原始内容 · "+key,t=>{
    const {dir,write,baseline}=fixture(t);
    const file=write(key,initial);
    const first=read(dir);
    assert.equal(first.digest,baseline.digest);
    assert.ok(!Object.hasOwn(first.parts,key));
    assert.ok(auth.unchanged(first,path.normalize(key)));
    const seal=runtimeSeal(first);
    write(key,updated);
    assert.equal(read(dir).digest,baseline.digest);
    assert.notEqual(runtimeSeal(read(dir)),seal);
    fs.unlinkSync(file);
    assert.equal(read(dir).digest,baseline.digest);
    write(key,initial);
    assert.equal(read(dir).digest,baseline.digest);
    write(key+".exe","x");
    assert.match(auth.reason(read(dir),baseline.digest,baseline),/exe/);
  });
  test("写入中、属性和内容占用只等原窗口，脚本变化优先阻断 · "+key,t=>{
    const {write,review,baseline}=fixture(t);
    const partial=key===notice?Buffer.from(message).subarray(0,5):initial.slice(0,-1);
    const file=write(key,partial);
    const pending=review();
    assert.equal(pending.plugin.runtimePending,true);
    const late=review(auth.waitLimit-1,pending.wait);
    assert.equal(late.retry,1);
    assert.equal(review(auth.waitLimit,late.wait).plugin.invalid,true);
    write(key,initial);
    for(const method of ["lstatSync","readFileSync"]){
      const real=fs[method];
      const mock=t.mock.method(fs,method,(f,...args)=>{
        if(f===file)throw Object.assign(Error("busy"),{code:"EBUSY"});
        return real(f,...args);
      });
      assert.equal(review().plugin.runtimePending,true);
      mock.mock.restore();
      assert.equal(review().plugin.digest,baseline.digest);
    }
    write(key,partial);
    write("worker.py","changed");
    const denied=review(2,pending.wait);
    assert.equal(denied.plugin.invalid,true);
    assert.match(denied.plugin.problem,/worker\.py/);
    assert.equal(denied.retry,undefined);
  });
  test("链接、错误目录和清单伪造不能扩大缓存例外 · "+key,t=>{
    const {dir,write,baseline}=fixture(t);
    write("other/"+key,initial);
    assert.notEqual(read(dir).digest,baseline.digest);
    const file=write(key,initial);
    fs.linkSync(file,path.join(dir,"other-link"));
    assert.throws(()=>read(dir),/硬链接/);
    fs.unlinkSync(path.join(dir,"other-link"));
    const m=JSON.parse(fs.readFileSync(path.join(dir,"manifest.json")));
    m.provider.entry=key;
    write("manifest.json",JSON.stringify(m));
    assert.throws(()=>read(dir),/入口/);
  });
}
test("公告拒绝未知链接、图片、嵌入内容、命令及错误编码，诊断不带原文",t=>{
  const {write,review}=fixture(t);
  for(const bad of ["[说明](https://maa.plus.example.org/)","![图](https://maa.plus/)",
    "<iframe src='x'></iframe>","[a](file:///private)","[点此](javascript:run())",
    "<a href=\"https://maa.plus/\" onclick=\"x\">a</a>","[ref]: ./other","<img src=x>",
    "[a](https://maa.plus/@other)","[a](https://maa.plus%2f.example.org/)","\u0000","\u202e"]){
    write(notice,"### 私有提示\n"+bad);
    const {plugin}=review();
    assert.equal(plugin.invalid,true,bad);
    assert.match(plugin.problem,/announcement\.md.*公告/);
    assert.doesNotMatch(plugin.problem,/私有提示|https:|private/);
  }
  for (const bad of [Buffer.from([0xff]),"# a\n"+"b".repeat(65536),"MZ invalid"])
    { write(notice,bad); assert.equal(review().plugin.invalid,true); }
});
test("版本摘要逐渠道核对详情与镜像，拒绝额外下载字段、重复键和不完整结构",t=>{
  const {write,review}=fixture(t);
  for(const alter of [
    s=>s.beta.detail=s.alpha.detail,s=>s.alpha.detail="https://private.example.org/",
    s=>s.stable.version="v6.2.5\n",s=>s.beta.download="url",s=>delete s.alpha,
    s=>delete s["version/alpha.json"],s=>s["version/beta.json"].version="v8.0.0",
    s=>s.extra={},s=>s.stable.version="run",s=>s.alpha=null,
  ]){
    const doc=summary();alter(doc);
    write(versions,JSON.stringify(doc));
    const {plugin}=review();
    assert.equal(plugin.invalid,true);
    assert.match(plugin.problem,/summary\.json.*官方详情地址/);
    assert.doesNotMatch(plugin.problem,/private|https:/);
  }
  for(const bad of ['{"beta":{},'+JSON.stringify(summary()).slice(1)," ".repeat(8193)]){
    write(versions,bad);
    assert.equal(review().plugin.invalid,true);
  }
});
