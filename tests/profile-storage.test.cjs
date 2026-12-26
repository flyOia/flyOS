const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const vm = require("node:vm");
const {createRequire} = require("node:module");
const {harvest} = require("../src/main/maa/maa-records.cjs");

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flyos-storage-"));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  return dir;
}

function blockNextRead(t, file) {
  const read = fs.readFileSync;
  let blocked = false;
  t.mock.method(fs, "readFileSync", (name, ...args) => {
    if (name === file && !blocked) {
      blocked = true;
      throw Object.assign(Error("busy"), {code:"EBUSY"});
    }
    return read(name, ...args);
  });
}

// Use the actual init/save handlers without opening Electron or starting services.
function desktop(home) {
  const main = path.resolve(__dirname, "../src/main/main.cjs"), load = createRequire(main);
  const mocks = {
    electron: {protocol:{registerSchemesAsPrivileged(){}}, app:{
      getPath:()=>home, getLoginItemSettings:()=>({}), requestSingleInstanceLock:()=>false, quit(){},
    }},
    "./layout.cjs": {base:home, plugins:path.join(home,"plugins")},
  };
  const ctx = vm.createContext({__dirname:path.dirname(main), process:{env:{}},
    require:key=>mocks[key] ?? load(key)});
  vm.runInContext(fs.readFileSync(main, "utf8"),ctx);
  vm.runInContext("fullScreenPref=false; daily={list:()=>[],issue:()=>''}",ctx);
  return ctx.action;
}

const item = {id:"mine", kind:"app", name:"我的应用", target:"demo.exe"};
const original = JSON.stringify({version:2,entries:[item]});
const empty = {version:2,entries:[]};

for (const problem of ["busy", "truncated", "unexpected"]) {
  test("桌面启动读取异常时拒绝默认布局写回，恢复后可重新加载 · "+problem, async t => {
    const home = temporary(t), file = path.join(home,"desktop.json"), call = desktop(home);
    const raw = problem==="busy" ? original : problem==="truncated" ? "{" : '{"version":2,"entries":null}';
    fs.writeFileSync(file,raw);
    if (problem==="busy") blockNextRead(t,file);
    const boot = await call("init");
    await assert.rejects(call("save",empty));
    assert.ok(boot.layoutIssue);
    assert.equal(fs.readFileSync(file,"utf8"),raw);
    fs.writeFileSync(file,original);
    const recovered = await call("init");
    assert.deepEqual(recovered.config.entries,[item]);
    await call("save",empty);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),empty);
  });
}

test("桌面初装和旧布局迁移仍可保存，拒绝覆盖外部修改", async t => {
  const home = temporary(t), file = path.join(home,"desktop.json"), call = desktop(home);
  assert.equal((await call("init")).config,null);
  await call("save",empty);
  fs.writeFileSync(file,JSON.stringify({tiles:[item]}));
  await assert.rejects(call("save",empty));
  assert.deepEqual((await call("init")).config.tiles,[item]);
  await call("save",JSON.parse(original));
  assert.equal(fs.readFileSync(file,"utf8"),original);
});

function scan(home) {
  const id = "2026-12-23T12:00:00";
  fs.mkdirSync(path.join(home,"data"),{recursive:true});
  fs.writeFileSync(path.join(home,"data","DepotData.json"),
    JSON.stringify({done:true,syncTime:id,data:{"30012":5}}));
  return () => harvest({data:()=>home}, {id,day:id.slice(0,10),seconds:3,pid:42,
    steps:[{name:"仓库识别",end:true}],verified:true,closed:true,state:"已完成"},home);
}

for (const mode of ["negative","fraction","array","oversized","duplicate","log","text-log"]) {
  test("异常仓库快照不能用部分物品覆盖同日完整记录 · "+mode,t=>{
    const home=temporary(t), collect=scan(home);
    const file=path.join(home,"depot-history.json");
    const previous=JSON.stringify({"2026-12-23":{at:1,data:{"30012":4,"30013":7}}});
    fs.writeFileSync(file,previous);
    const time="2026-12-23T12:00:01";
    const bad='{"30012":8,"30013":-1}';
    const depot=path.join(home,"data","DepotData.json");
    if(mode.endsWith("log")){
      fs.unlinkSync(depot);
      fs.mkdirSync(path.join(home,"debug"));
      const data=mode==="log"?bad:JSON.stringify('{"30012":8,"30012":7}');
      fs.writeFileSync(path.join(home,"debug","asst.log"),
        '[2026-12-23 12:00:01.000][Px42] Assistant::append_callback | SubTaskExtraInfo '+
        '{"what":"DepotInfo","details":{"done":true,"data":'+data+'}}');
    }else{
      const data={negative:bad,oversized:JSON.stringify({valid:1,['x'.repeat(97)]:2}),fraction:'{"30012":8,"30013":0.5}',array:'[1,2]',
        duplicate:'{"30012":8,"\\u0033\\u0030\\u0030\\u0031\\u0032":1}'}[mode];
      fs.writeFileSync(depot,'{"done":true,"syncTime":"'+time+'","data":'+data+'}');
    }
    assert.equal(collect(),false);
    assert.equal(fs.readFileSync(file,"utf8"),previous);
    fs.writeFileSync(depot,JSON.stringify({done:true,syncTime:time,data:{"30012":8,"30013":0}}));
    if(mode.endsWith("log"))fs.unlinkSync(path.join(home,"debug","asst.log"));
    assert.equal(collect(),true);
    assert.equal(collect(),false);
    assert.equal(JSON.parse(fs.readFileSync(file))["2026-12-23"].data["30013"],0);
  });
}

for(const encoded of [true,false]){
  test("仓库回调接受完整对象及字符串，恢复后不重复写入 · "+encoded,t=>{
    const home=temporary(t),collect=scan(home);
    fs.unlinkSync(path.join(home,"data","DepotData.json"));
    fs.mkdirSync(path.join(home,"debug"));
    const data={"30012":5,"30013":0};
    const event={what:"DepotInfo",details:{done:true,data:encoded?JSON.stringify(data):data}};
    fs.writeFileSync(path.join(home,"debug","asst.log"),
      "[2026-12-23 12:00:01.000][Px42] Assistant::append_callback | SubTaskExtraInfo "+JSON.stringify(event));
    assert.equal(collect(),true);
    assert.equal(collect(),false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home,"depot-history.json")))["2026-12-23"].data,data);
  });
}

const history = JSON.stringify({"2026-12-22":{at:1,data:{"30012":2}}});
for (const fault of ["busy","truncated","unexpected"]) {
  test("仓库历史不可读时保留原件，恢复后按天合并 · "+fault, t => {
    const home = temporary(t), file = path.join(home,"depot-history.json"), collect = scan(home);
    const raw = fault==="busy" ? history : fault==="truncated" ? "{" : '{"other":{}}';
    fs.writeFileSync(file,raw);
    if (fault==="busy") blockNextRead(t,file);
    assert.throws(collect);
    assert.equal(fs.readFileSync(file,"utf8"),raw);
    fs.writeFileSync(file,history);
    assert.equal(collect(),true);
    assert.equal(collect(),false);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file))),["2026-12-22","2026-12-23"]);
  });
}

test("桌面首次保存遇到已有布局或上次遗留的临时文件时保留原件", async t => {
  const home = temporary(t), file = path.join(home,"desktop.json"), call = desktop(home);
  const staged = file + ".tmp";
  fs.writeFileSync(staged,original);
  assert.ok((await call("init")).layoutIssue);
  await assert.rejects(call("save",empty));
  assert.equal(fs.readFileSync(staged,"utf8"),original);
  fs.renameSync(staged,file);
  await call("init");
  fs.unlinkSync(file);
  await assert.rejects(call("save",empty));
  assert.equal(fs.existsSync(file),false);
  assert.ok((await call("init")).layoutIssue);
  await assert.rejects(call("save",empty));
  const fresh = desktop(home);
  assert.equal((await fresh("init")).config,null);
  fs.writeFileSync(file,original);
  await assert.rejects(fresh("save",empty));
  assert.equal(fs.readFileSync(file,"utf8"),original);
});

test("仓库历史首次创建后，替换前复核受阻不会覆盖原件或留下本次临时文件", t => {
  const home = temporary(t), file = path.join(home,"depot-history.json"), collect = scan(home);
  assert.equal(collect(),true);
  assert.equal(collect(),false);
  fs.writeFileSync(file,history);
  const read = fs.readFileSync;
  let count = 0;
  t.mock.method(fs,"readFileSync",(name,...args)=>{
    if (name===file && ++count===2) throw Object.assign(Error("busy"),{code:"EBUSY"});
    return read(name,...args);
  });
  assert.throws(collect);
  assert.equal(fs.readFileSync(file,"utf8"),history);
  assert.equal(fs.existsSync(file+".tmp"),false);
  assert.equal(collect(),true);
});
