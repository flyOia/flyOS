"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { createQueue } = require("../src/main/maa/queue.cjs");
const { plan, catalog, sandboxCatalog } = require("../src/main/maa/maa-plan.cjs");
const { service } = require("../src/main/maa/maa-bark.cjs");
const { statistics } = require("../src/main/maa/maa-records.cjs");

const sample = () => ({ tasks: ["Fight", "Infrast"], fight: { stage: "UR-7", times: 6 } });
const mobile = { requestId: "request-one", deviceId: "test-phone", source: "手机" };
const scheduled = { source: "定时" };
const daily = { daily: true };
const allow = () => true;

function json(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "flyos-maa-queue-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, "data"), plugins = path.join(base, "plugins"), logs = path.join(base, "logs");
  for (const dir of [home, logs]) fs.mkdirSync(dir);
  return { base, plugins, logs, data: () => home };
}
function appFixture(layout) {
  const app = path.join(layout.plugins, "maa", "app");
  const config = {
    Current: "Default", Configurations: { Default: {
      TaskQueue: [
        { TaskType: "Fight", StagePlan: ["1-7"], IsEnable: true, Stone: 30 },
        { TaskType: "Fight", StagePlan: ["Annihilation"], IsEnable: true },
      ],
      Gui: { RuntimeSettings: { ClientType: "Official" },
        ConnectSettings: { Config: "MuMuEmulator12", Address: "127.0.0.1:16384" } },
    } },
  };
  json(path.join(app, "config/gui.new.json"), config);
  json(path.join(app, "MAA.deps.json"), { libraries: { "MAA/6.23.5": {} } });
  json(path.join(app, "resource/stages.json"), [{ code: "1-7" }, { code: "CE-6" }, { code: "ZZ-3" }]);
  json(path.join(app, "resource/item_index.json"), { "30012": { name: "固源岩" } });
  json(path.join(app, "cache/resource/tasks.json"), { "UR-7": {} });
  json(path.join(app, "cache/gui/StageActivityV2.json"), { Official: { sideStoryStage: {
    UR: { MinimumRequired: "v6.14.0", Stages: [{ Value: "UR-7" }, { Value: "SSReopen-UR" },
      { Value: "UR-8", MinimumRequired: "v7.0.0" }],
    Activity: { UtcStartTime: "2026/12/16 04:00:00", UtcExpireTime: "2026/12/26 03:59:59", TimeZone: 8 } },
  } } });
  return { app, config };
}

test("MAA selects one open stage despite two Fight profiles and never inherits resource budgets", t => {
  const { app, config } = appFixture(fixture(t));
  const choices = catalog(app, Date.parse("2026-12-23T10:00:00Z"));
  assert.deepEqual(choices.stages, ["UR-7", "1-7"]);
  const { steps } = plan(sample(), choices);
  assert.deepEqual(steps.map(s => s.type), ["StartUp", "Fight", "Infrast"]);
  assert.deepEqual(steps[1].params, {
    stage: "UR-7", server: "CN", client_type: "Official", medicine: 0,
    medicine_expire_days: 0, stone: 0, series: 1, times: 6,
  });
  const advanced = sample();
  Object.assign(advanced.fight, { medicine: 2, stone: 1, material: { id: "30012", count: 4 }, series: 3 });
  const combat = plan(advanced, choices).steps[1].params;
  assert.equal(combat.medicine, 2);
  assert.equal(combat.stone, 1);
  assert.equal(combat.series, 3);
  assert.deepEqual(combat.drops, { "30012": 4 });
  assert.throws(() => plan(sample(), catalog(app, Date.parse("2026-12-25T20:00:00Z"))), /关卡/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app, "config/gui.new.json"))), config);
  config.Configurations.Default.Gui.RuntimeSettings.ClientType = "Other";
  json(path.join(app, "config/gui.new.json"), config);
  assert.deepEqual(catalog(app).stages, []);
});

test("MAA rejects ambiguous or privileged payloads without falling back to daily", () => {
  for (const payload of [
    {}, { tasks: [] }, daily, { launch: "vm", daily: true }, { launch: "other" },
    { tasks: ["Fight"] }, { tasks: ["Fight", "Fight"], fight: { stage: "1-7" } },
    { tasks: ["Award"], fight: { stage: "1-7" } }, { tasks: ["Recruit"], extra: 1 },
    { tasks: ["Custom"] }, { tasks: ["__proto__"] },
    ...[{ stage: "" }, { stage: "Annihilation" }, { stage: "ZZ-1" }, { series: 7 }, { times: 1.1 },
      { medicine: "0" }, { stone: 1000 }, { medicine: -1 }, { material: { id: "123", count: 5 } },
      { stage: "1-7", command: "unlisted" }].map(f => ({ tasks: ["Fight"], fight: { ...sample().fight, ...f } })),
  ]) assert.throws(() => plan(payload, sandboxCatalog, true));
});

function simulated(t, runner) {
  return createQueue({ layout: fixture(t), allowed: allow, sandbox: true, runner });
}
test("MAA phone, daily and desktop share FIFO; two identical rounds both run, request retries never do", async t => {
  const layout = fixture(t);
  const calls = [];
  const runner = {
    async run(job, ctx) {
      ctx.claim();
      calls.push(job);
      await new Promise(resolve => setImmediate(resolve));
      return { state: "success" };
    },
    async shutdown() { calls.push("closed"); return true; },
  };
  const opts = { layout, allowed: allow, sandbox: true, runner };
  const q = createQueue(opts);
  const payload = sample();
  await q.submit(payload, mobile);
  payload.fight.stage = "1-7";
  await assert.rejects(q.submit(sample(), { ...mobile, deviceId: "second" }), /重复/);
  await q.submit(daily, scheduled);
  await q.submit(sample());
  assert.equal(q.busy(), true);
  assert.equal(q.snapshot().current.source, "手机");
  assert.deepEqual(q.snapshot().waiting.map(x => x.source), ["定时", "电脑"]);
  const idle = q.stop("drain");
  await assert.rejects(q.submit(sample()), /停用/);
  await idle;
  assert.deepEqual(calls.map(x => x.title || x), ["UR-7 × 6 → 基建换班", "完整日常", "UR-7 × 6 → 基建换班", "closed"]);
  assert.equal(calls[0].steps[1].params.stage, "UR-7");
  assert.ok(calls[1].daily);
  assert.equal(q.busy(), false);
  assert.deepEqual(q.snapshot().history.map(x => x.closed), [true, undefined, undefined]);
  const restarted = createQueue(opts);
  assert.equal(restarted.snapshot().history.length, 3);
  await assert.rejects(restarted.submit(sample(), mobile), /重复/);
  assert.ok(!fs.readFileSync(path.join(layout.data(), "maa-queue.json"), "utf8").includes("test-phone"));
});

test("MAA independent launches never close MuMu; shutdown failures and unverified outcomes are visible", async t => {
  const seen = [];
  const q = simulated(t, {
    async launch(target) { seen.push(target); },
    async run(job, { claim }) { claim(); seen.push(job.title); return { state: "unknown" }; },
    async shutdown() { seen.push("close"); throw Error("fault"); },
  });
  await q.submit({ launch: "vm" });
  await q.submit({ launch: "maa" });
  assert.deepEqual(seen, ["vm", "maa"]);
  await q.submit(daily, scheduled);
  await q.submit(sample());
  await q.stop("drain");
  assert.deepEqual(seen, ["vm", "maa", "完整日常", "UR-7 × 6 → 基建换班", "close"]);
  assert.equal(q.snapshot().history[0].status, "未确认");
  assert.equal(q.snapshot().history[0].closed, false);
  assert.match(q.snapshot().history[0].detail, /关闭失败/);
});

test("MAA immediate stop waits for real acknowledgement and cancels only queued work", async t => {
  let runs = 0;
  const q = simulated(t, {
    async run(job, { signal, claim }) {
      claim(); runs++;
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return { state: "stopped" };
    },
    async shutdown() { return true; },
  });
  await q.submit(daily);
  await q.submit(sample());
  await q.stop("now");
  assert.equal(runs, 1);
  assert.deepEqual(q.snapshot().history.map(r => r.status), ["已停止", "已取消"]);
  assert.equal(q.snapshot().history[0].closed, true);
  q.resume();
  assert.equal(q.snapshot().draining, false);
});

test("MAA simulates, without touching external adapters, and never replays an interrupted job", async t => {
  const layout = fixture(t);
  json(path.join(layout.data(), "maa-queue.json"), { pending: [{id:"interrupted",title:"上次任务"}], history: [], requests: [] });
  const q = createQueue({ layout, sandbox: true, allowed: allow, reports: { round() { assert.fail("must not notify"); } } });
  assert.equal(q.busy(), false);
  assert.equal(q.snapshot().history[0].status, "未确认");
  await q.command({ op: "submit", payload: { tasks: ["Award"] }, requestId: "sandbox-round" });
  await q.stop("drain");
  assert.equal(q.snapshot().history[0].report, "模拟回执");
  assert.equal(q.snapshot().history[0].status, "成功");
  assert.equal(q.command({ op: "stats", period: "week", offset: 0 }).count, 0);
  assert.equal(q.widget().value, "成功");
});

test("MAA per-round Bark handles intermediate, failed and delayed results exactly once without real delivery", async t => {
  const layout = fixture(t);
  appFixture(layout);
  const messages = [];
  const deps = { key: async () => "simulated", post: async value => messages.push(value), network: async () => null };
  const reports = service(layout, null, deps);
  const results = ["success", "failed", "unknown"];
  const q = createQueue({ layout, remote: {}, reports, allowed: allow, runner: {
    async run(job, { claim }) { claim(); return { state: results.shift() }; },
    async shutdown() { return true; },
  } });
  await q.submit({ tasks: ["Fight"], fight: { stage: "1-7" } }, mobile);
  await q.submit(daily, scheduled);
  await q.submit({ tasks: ["Award"] });
  await q.stop("drain");
  assert.deepEqual(messages.map(x => x.title), ["明日方舟 · 成功", "明日方舟 · 失败", "明日方舟 · 未确认"]);
  assert.match(messages[2].body, /模拟器已关闭/);
  const last = q.snapshot().history[0];
  await reports.round(last, true);
  await Promise.all(["a","b"].map(id => reports.round({ ...last, id }, false)));
  const resumed = service(layout, null, deps);
  await Promise.all([resumed.resume(), resumed.resume()]);
  await resumed.round(last, true);
  await resumed.resume();
  assert.equal(messages.length, 5);
});

test("MAA weekly and monthly stats read one GUI report per day, keep direct drops and depot gains separate", t => {
  const layout = fixture(t);
  const { app } = appFixture(layout);
  const day = "2026-12-23", at = new Date(2026, 11, 23, 12).getTime();
  json(path.join(app, "data/DailyReport", day+".json"), { sessions: [
    { stage: "1-7", times: 7, sanity: 42, medicinesUsed: 1, drops: {"30012": 7} },
  ] });
  json(path.join(layout.data(), "depot-history.json"), {
    "2026-12-22": { at: at - 86400000, data: {"30012": 2} },
    [day]: { at, data: {"30012": 4} },
  });
  const run = { daily: true, started: at, ended: at+4000, status: "成功" };
  const history = [run, { ...run, status: "失败" }, { ...run, daily: false,
    stats: { count: 2, stage: "1-7", sanity: 12, medicine: 0, stones: 0, drops: { "30012": 3 } } }];
  for (const period of ["week", "month"]) {
    const stats = statistics(layout, history, period, 0, false, at);
    assert.deepEqual(stats.stages, [{ name: "1-7", qty: 9 }]);
    assert.equal(stats.seconds, 12);
    assert.equal(stats.sanity, 54);
    assert.equal(stats.medicine, 1);
    assert.deepEqual(stats.results, [{ name: "成功", qty: 2 }, { name: "失败", qty: 1 }]);
    assert.deepEqual(stats.drops, [{ name: "固源岩", qty: 10 }]);
    assert.deepEqual(stats.net, [{ name: "固源岩", qty: 2 }]);
    assert.equal(statistics(layout, history, period, 1, false, at).count, 0);
  }
});

test("MAA verifies the exact MaaCore callback sequence, stage, counters and task IDs", () => {
  execFileSync(process.platform === "win32" ? "python" : "python3", ["-B", "-X", "utf8", "-c", `
import json, pathlib
for name in ("maa_core.py", "maa-daily.py", "../../../packages/maa/worker.py"):
    p=pathlib.Path(name)
    compile(p.read_text("utf8"),str(p),"exec")
from maa_core import CallbackLog
def result(stage="1-7", finished=(12,14), starts=True, extra_start=False, late_drop=False,
           cost_id=14, drop_id=14, drop_chain="Fight", final_id=14, final_chain="Fight",
           final_uuid="mock", end=10002, repeat=False, after_final=False):
    log=CallbackLog([{"type": "StartUp"}, {"type": "Fight","params":{"stage":"1-7"}}])
    log.ids=[12,14]
    def emit(code, taskid, taskchain, uuid="mock", **data):
        log(code,json.dumps(dict(taskid=taskid,taskchain=taskchain,uuid=uuid,**data)),None)
    if starts:emit(10001,12,"StartUp")
    emit(10002,12,"StartUp")
    if starts:emit(10001,14,"Fight")
    if extra_start:emit(10001,14,"Fight")
    emit(20003,cost_id,"Fight",what="FightTimes",details={"series":2,"sanity_cost":12})
    def drop():
        emit(20003,drop_id,drop_chain,what="StageDrops",details={"stage":{"stageCode":stage},"drops":[{"itemId":"30012","quantity":2}]})
    drop()
    emit(end,14,"Fight")
    if late_drop:drop()
    emit(3,final_id,final_chain,final_uuid,finished_tasks=finished)
    if repeat:emit(3,final_id,final_chain,final_uuid,finished_tasks=finished)
    if after_final:drop()
    return log.result()
assert result()==("success",{"stage":"1-7","count":2,"medicine":0,"stones":0,"sanity":12,"drops":{"30012":2}})
for changes in [dict(starts=False),dict(extra_start=True),dict(late_drop=True),
                dict(cost_id=45),dict(drop_id=45),dict(drop_chain="Award"),
                dict(final_id=45),dict(final_chain="Award"),dict(final_uuid="different"),
                dict(repeat=True),dict(after_final=True),dict(finished=[]),dict(finished=[14]),
                dict(finished=[14,12]),dict(finished=[12,14,14])]:
    assert result(**changes)==("unknown",None),changes
assert result(stage="1-8")==("failed",None)
assert result(end=10000)==("failed",None)
assert result(end=10004)==("stopped",None)
`], { cwd: path.join(__dirname, "../src/main/maa") });
});

test("MAA excludes unconfirmed custom round counters from saved history, reports and period totals", async t => {
  const layout = fixture(t);
  appFixture(layout);
  const receipts=[];
  const q=createQueue({ layout, allowed:allow, remote:{},
    reports:{async round(row){receipts.push(row);}},
    runner:{
      async run(){return {state:"unknown",stats:{stage:"1-7",count:2,sanity:12,drops:{"30012":2}}};},
    },
  });
  await q.submit({tasks:["Fight"],fight:{stage:"1-7",times:2}});
  await q.stop("drain");
  const {history}=JSON.parse(fs.readFileSync(path.join(layout.data(),"maa-queue.json"),"utf8"));
  assert.equal(history[0].status,"未确认");
  assert.equal(history[0].stats,undefined);
  assert.equal(receipts.length,1);
  assert.equal(receipts[0].stats,undefined);
  // Pre-fix queue files can already contain an unverified drop report.
  const legacy=[{...history[0],stats:{stage:"1-7",count:8,sanity:48,drops:{"30012":8}}}];
  for (const period of ["week","month"]) {
    for(const rows of [history,legacy]){
      const totals=statistics(layout,rows,period,0,false,history[0].started);
      assert.equal(totals.count,0);
      assert.equal(totals.sanity,0);
      assert.deepEqual(totals.drops,[]);
      assert.deepEqual(totals.results,[{name:"未确认",qty:1}]);
    }
  }
});

test("MAA worker verifies cold and warm starts, daily IDs and chains, terminal events, missing and conflicting receipts", t => {
  const layout = fixture(t);
  execFileSync(process.platform === "win32" ? "python" : "python3",
    ["-B", "-X", "utf8", path.join(__dirname, "maa-worker.py"), layout.base],
    { timeout: 15000 });
});

test("MAA scheduler waits for an independent launch and a stale cancellation cannot affect the next round", async t => {
  let ready;
  const launching = new Promise(resolve => { ready = resolve; });
  const calls = [];
  const q = simulated(t, {
    async launch() { await launching; calls.push("opened"); },
    async run(job, { claim }) {
      claim();
      calls.push(job.title);
      assert.throws(() => q.command({ op: "cancel", id: "previous-round" }), /不可用/);
      return { state: "success" };
    },
    async shutdown() { calls.push("closed"); return true; },
  });
  const start = q.submit({launch:"vm"});
  await q.submit(daily, scheduled);
  assert.equal(q.snapshot().waiting[0].title, "完整日常");
  assert.deepEqual(calls, []);
  ready();
  await start;
  await q.stop("drain");
  assert.deepEqual(calls, ["opened", "完整日常", "closed"]);
});

test("MAA cancellation while confirming an intermediate report still closes MuMu after removing waiting work", async t => {
  const layout = fixture(t);
  appFixture(layout);
  let release, reporting;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { reporting = resolve; });
  let closed = 0;
  const q = createQueue({
    layout, remote: {}, reports: { async round() { reporting(); await gate; } }, allowed: allow,
    runner: {
      async run(job, { claim }) { claim(); return { state: "success" }; },
      async shutdown() { closed++; return true; },
    },
  });
  await q.submit(daily, scheduled);
  await q.submit({ tasks: ["Award"] });
  await started;
  assert.equal(closed, 0);
  const stopped = q.stop("now");
  release();
  await stopped;
  assert.equal(closed, 1);
  assert.deepEqual(q.snapshot().history.map(x => x.status), ["成功","已取消"]);
});

test("MAA verified intermediate daily harvests depot history even when Bark is off", async t => {
  const layout = fixture(t);
  const { app } = appFixture(layout);
  for (const name of ["MAA.exe", "MaaCore.dll", "resource/config.json"]) json(path.join(app,name), {});
  const local = new Date();
  local.setHours(12, 0, 0, 0);
  const day = [local.getFullYear(), String(local.getMonth()+1).padStart(2,"0"), String(local.getDate()).padStart(2,"0")].join("-");
  const date = day.slice(5);
  fs.mkdirSync(path.join(layout.logs,"maa"), { recursive: true });
  const lines = ["已读取勾选 · 更新数据", "已连接原版 MAA · PID 42", "开始任务: 更新数据 (仓库识别)",
    "完成任务: 更新数据 (仓库识别)", "已收到 MAA 远程回执", "队列已结束"];
  fs.writeFileSync(path.join(layout.logs,"maa","daily.log"), lines.map((msg,i)=>date+" 12:00:0"+i+" "+msg).join("\n"));
  json(path.join(app, "data/DepotData.json"), { done:true, syncTime:new Date(+local+3000).toISOString(), data:{ "30012": 8 } });
  const reports = service(layout, null, { post:async()=>assert.fail("No notification expected") });
  await reports.action({ op:"auto", value:false });
  await reports.round({ daily:true, started:+local, ended:+local+6000, status:"成功", id:"test-daily" },true);
  const ledger=JSON.parse(fs.readFileSync(path.join(layout.data(), "depot-history.json"),"utf8"));
  assert.equal(ledger[day].data["30012"],8);
});

test("MAA queued requests cannot cross plugin revisions even after the replacement is approved", async t => {
  let version="original", runs=0;
  const q=createQueue({ layout:fixture(t), sandbox:true, allowed:allow, digest:()=>version,
    runner:{
      async run(job,{ claim }) {
        runs++;
        claim();
        await new Promise(resolve=>setImmediate(resolve));
        version="replacement";
        return { state:"success" };
      },
      async shutdown(){return true;},
    },
  });
  await q.submit(daily,scheduled);
  await q.submit(sample(),mobile);
  await q.stop("drain");
  assert.equal(runs,1);
  assert.equal(q.snapshot().history[0].status,"失败");
  assert.equal(q.snapshot().history[0].closed,true);
});

test("MAA Bark totals, preview and resend are scoped to a single daily round; weekly totals stay cumulative", async t => {
  const layout = fixture(t);
  const { app } = appFixture(layout);
  for (const name of ["MAA.exe", "MaaCore.dll", "resource/config.json"]) json(path.join(app,name), {});
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  t.mock.method(Date,"now",()=>+noon+3600000);
  const day = [noon.getFullYear(),String(noon.getMonth()+1).padStart(2,"0"),String(noon.getDate()).padStart(2,"0")].join("-");
  const messages = [], previews = [], lines = [];
  const reports = service(layout,null,{
    network:async()=>null, key:async()=>"mock", post:async x=>messages.push(x),
    render:async record=>{previews.push(record.loot);return Buffer.from("mock");},
  });
  const rows = [0,30].map((minutes,i)=>{
    const prefix = "12:" + String(minutes).padStart(2,"0") + ":";
    for(const [s,msg] of [["00","已读取勾选 · 刷理智"],["01","已连接原版 MAA · PID 42"],
      ["19","已收到 MAA 远程回执"],["20","队列已结束"]])
      lines.push(day.slice(5)+" "+prefix+s+" "+msg);
    const started = +noon + minutes*60000;
    return {id:"daily-"+i, source:"定时", daily:true, title:"完整日常", status:"成功",
      started, ended:started+20000, closed:i===1};
  });
  fs.mkdirSync(path.join(layout.logs,"maa"),{recursive:true});
  fs.writeFileSync(path.join(layout.logs,"maa","daily.log"),lines.join("\n"));
  json(path.join(layout.data(),"maa-queue.json"),{history:rows});
  const report = path.join(app, "data/DailyReport",day+".json");
  const sessions = rows.map(({started},i)=>({
    startTime:new Date(started+2000).toISOString(),endTime:new Date(started+18000).toISOString(),
    stage:"1-7",times:3-i, sanity:6*(3-i), medicinesUsed:i, stonesUsed:0, drops:{"30012":i+3},
  }));
  json(report,{version:1,sessions});
  // A broken depot ledger must not suppress verified combat totals or be overwritten.
  const ledger = path.join(layout.data(),"depot-history.json");
  fs.writeFileSync(ledger,"{");
  lines.splice(2,0,day.slice(5)+" 12:00:02 开始任务: 更新数据 (仓库识别)",
    day.slice(5)+" 12:00:05 完成任务: 更新数据 (仓库识别)");
  fs.writeFileSync(path.join(layout.logs,"maa","daily.log"),lines.join("\n"));
  json(path.join(app,"data/DepotData.json"),{done:true,syncTime:new Date(+noon+3000).toISOString(),data:{"30012":8}});
  await reports.round(rows[0],true);
  assert.equal(fs.readFileSync(ledger,"utf8"),"{");
  await reports.round(rows[1],true);
  const id=day+"T12:30:00";
  await reports.action({op:"preview",id});
  await reports.action({op:"report",id});
  assert.equal(messages.length,3);
  assert.match(messages[0].body,/固源岩 ×3[\s\S]+1-7 ×3[\s\S]+18 理智/);
  for(const msg of messages.slice(1)){
    assert.match(msg.body,/固源岩 ×4[\s\S]+1-7 ×2[\s\S]+12 理智[\s\S]+用药 1/);
    assert.doesNotMatch(msg.body,/1-7 ×5|30 理智|固源岩 ×7/);
  }
  assert.equal(previews[0].count,2);
  assert.equal(previews[0].sanity,12);
  assert.equal(previews[0].items[0].qty,4);
  for(const period of ["week","month"]){
    const totals=statistics(layout,rows,period,0,false,+noon);
    assert.equal(totals.count,5);
    assert.equal(totals.sanity,30);
    assert.equal(totals.drops[0].qty,7);
  }

  for(const startTime of [null,new Date(rows[1].started-2000).toISOString()]){
    json(report,{version:1,sessions:[sessions[0],{...sessions[1],startTime}]});
    await reports.action({op:"report",id});
    await reports.action({op:"preview",id});
    assert.match(messages.at(-1).body,/本轮数据未确认/);
    assert.doesNotMatch(messages.at(-1).body,/1-7 ×|固源岩 ×|\d+ 理智/);
    assert.equal(previews.at(-1).unconfirmed,true);
    assert.equal(previews.at(-1).count,0);
  }
});

// A failed admission must preserve the entire live map, including insertion
// order. A read of the unchanged file alone cannot detect a premature eviction.
for(const size of [1,10000])for(const kind of ["daily","launch"])for(const failure of ["create","replace"]){
  test(`MAA 请求持久化失败保留顺序与容量 · ${kind} / ${size} / ${failure}`,async t=>{
    const layout=fixture(t), file=path.join(layout.data(),"maa-queue.json");
    const old={history:[{id:"prior-0",title:"上一轮",status:"成功"}],pending:[],
      requests:Array.from({length:size},(_,i)=>["known-id-"+i,"prior-"+i])};
    json(file,old);
    const original=fs.readFileSync(file),fresh="new-request-01";
    const payload=kind==="daily"?daily:{launch:"vm"};
    const calls=[];
    const execute=async()=>{
      // A restart at this point must already recognize this request.
      calls.push(JSON.parse(fs.readFileSync(file,"utf8")));
      return {state:"success"};
    };
    const options={layout,allowed:allow,sandbox:true,runner:{launch:execute,run:execute}};
    const q=createQueue(options);
    const submit=(requestId,queue=q)=>queue.command({op:"submit",requestId,payload});
    assert.equal(q.storageProblem(),"");
    await assert.rejects(submit("known-id-0"),/重复/);
    let mock;
    if(failure==="create")fs.mkdirSync(file+".tmp");
    else{
      const rename=fs.renameSync;
      mock=t.mock.method(fs,"renameSync",(src,dest)=>{
        if(dest===file)throw Object.assign(Error("simulated file lock"),{code:"EBUSY"});
        return rename(src,dest);
      });
    }
    try{
      await assert.rejects(submit(fresh),/无法保存/);
      assert.equal(calls.length,0);
      assert.equal(q.busy(),false);
      assert.equal(q.snapshot().waiting.length,0);
      assert.deepEqual(fs.readFileSync(file),original);
      assert.equal(q.storageProblem(),"");
      assert.equal(q.storageProblem(old),"");
      await assert.rejects(submit("known-id-0"),/重复/);
    }finally{
      if(mock)mock.mock.restore();
      else fs.rmdirSync(file+".tmp");
    }
    assert.equal(fs.existsSync(file+".tmp"),false);
    const accepted=await submit(fresh);
    await q.stop("drain");
    assert.equal(calls.length,1);
    const expected=[...old.requests,[fresh,accepted.id]].slice(-10000);
    assert.deepEqual(calls[0].requests,expected);
    assert.deepEqual(calls[0].pending.map(r=>r.id),kind==="launch"?[]:[accepted.id]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).requests,expected);
    await assert.rejects(submit(fresh,createQueue(options)),/重复/);
    assert.equal(calls.length,1);
  });
}

test("MAA 单独启动已持久化后丢失回执，当前实例和重启后都拒绝重发",async t=>{
  const layout=fixture(t);
  let calls=0;
  const options={layout,sandbox:true,allowed:allow,runner:{async launch(){calls++;throw Error("no receipt")}}};
  const q=createQueue(options),req={op:"submit",requestId:"unknown-launch",payload:{launch:"maa"}};
  await assert.rejects(q.command(req),/启动失败/);
  await assert.rejects(q.command(req),/重复/);
  await assert.rejects(createQueue(options).command(req),/重复/);
  assert.equal(calls,1);
});

test("MAA 运行中追加任务写盘失败，不干扰已受理的任务或调换原有顺序",async t=>{
  const layout=fixture(t),file=path.join(layout.data(),"maa-queue.json");
  const started=Promise.withResolvers(),finish=Promise.withResolvers();
  const order=[];
  const q=createQueue({layout,sandbox:true,allowed:allow,runner:{async run(round){
    order.push(round.title);
    if(order.length===1){started.resolve();await finish.promise}
    return {state:"success"};
  }}});
  await q.submit(daily,{requestId:"current-00"});
  await started.promise;
  const waiting=await q.submit({tasks:["Award"]},{requestId:"waiting-00"});
  const before=fs.readFileSync(file);
  fs.mkdirSync(file+".tmp");
  try{
    await assert.rejects(q.submit({tasks:["Recruit"]},{requestId:"waiting-01"}),/无法保存/);
    assert.deepEqual(q.snapshot().waiting.map(row=>row.id),[waiting.id]);
    assert.deepEqual(fs.readFileSync(file),before);
  }finally{fs.rmdirSync(file+".tmp")}
  await q.submit({tasks:["Recruit"]},{requestId:"waiting-01"});
  finish.resolve();
  await q.stop("drain");
  assert.deepEqual(order,["完整日常","领取奖励","公开招募"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).requests.map(([id])=>id),["current-00","waiting-00","waiting-01"]);
});

for(const mode of ["once","persistent","invalid","timeout","expired"]){
  test("Bark 授权恢复后按轮核对待发、去重和历史 · "+mode,async t=>{
    const layout=fixture(t),file=path.join(layout.data(),"reports.json");
    const state=path.join(layout.data(),"maa-queue.json");
    const row={id:"report-1",source:"定时",daily:true,title:"完整日常",status:"成功",started:Date.now()-1000,
      ended:Date.now()-(mode==="expired"?86400001:0)};
    json(file,{auto:true,roundIds:["handled-0"]});
    let calls=0;
    const deps={key:async()=>"simulated",network:async()=>null,post:async()=>{
      calls++;
      if(mode==="timeout")throw Error("模拟发送结果未知");
    }};
    const reports=service(layout,null,deps);
    const pending=await reports.round(row,false);
    json(state,{history:[{...row,report:pending}],pending:[],requests:[]});
    const q=createQueue({layout,remote:{},reports,allowed:allow});
    const prior=fs.readFileSync(file),read=fs.readFileSync;
    let count=0,failures=0;
    const mocked=t.mock.method(fs,"readFileSync",(target,...args)=>{
      if(target===file&&++count>=2&&(mode==="persistent"||mode==="once"&&!failures)){
        failures++;throw Object.assign(Error("file busy"),{code:"EBUSY"});
      }
      return read(target,...args);
    });
    if(mode==="invalid")fs.writeFileSync(file,"{");
    await reports.resume();
    mocked.mock.restore();
    if(mode==="persistent"||mode==="invalid"){
      assert.equal(calls,0);
      assert.deepEqual(fs.readFileSync(file),mode==="invalid"?Buffer.from("{"):prior);
      fs.writeFileSync(file,prior);
    }
    if(mode==="once")assert.equal(failures,1);
    await reports.resume();
    q.syncReports();
    const expected=mode==="timeout"?"战报未确认送达":mode==="expired"?"未自动推送":"Bark 已接收";
    assert.equal(q.snapshot().history[0].report,expected);
    assert.equal(JSON.parse(read(state)).history[0].report,expected);
    assert.deepEqual(JSON.parse(read(file)).roundIds,[row.id,"handled-0"]);
    assert.deepEqual(JSON.parse(read(file)).pendingRounds,[]);
    const reboot=service(layout,null,deps);
    await reboot.resume();await reboot.round(row,true);
    const reopened=createQueue({layout,remote:{},reports:reboot,allowed:allow});
    assert.equal(reopened.snapshot().history[0].report,expected);
    assert.equal(calls,Number(mode!=="expired"));
  });
}

test("补发多轮战报时中途撤权，余下轮次恢复授权前不得认领或发送",async t=>{
  const layout=fixture(t),file=path.join(layout.data(),"reports.json"),calls=[];
  const pendingRounds=["第一轮","第二轮"].map((title,i)=>({id:"late-"+i,source:"电脑",title,status:"成功",
    started:Date.now()-1000,ended:Date.now()}));
  json(file,{auto:true,pendingRounds});
  let allowed=true;
  const reports=service(layout,null,{
    authorized:()=>allowed,key:async()=>"simulated",post:async body=>{
      calls.push(body.body.split("\n")[0]);
      allowed=false;
    }
  });
  await reports.resume();
  await reports.resume();
  assert.deepEqual(calls,["电脑 · 第一轮"]);
  const state=JSON.parse(fs.readFileSync(file));
  assert.deepEqual(state.pendingRounds.map(row=>row.id),["late-1"]);
  assert.deepEqual(state.roundIds,["late-0"]);
  allowed=true;
  await reports.resume();await reports.resume();
  assert.deepEqual(calls,["电脑 · 第一轮","电脑 · 第二轮"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).pendingRounds,[]);
});

test("补发已开始准备但尚未投递时撤权，保留历史和待发项",async t=>{
  const layout=fixture(t),file=path.join(layout.data(),"reports.json");
  const row={id:"waiting-1",title:"任务",source:"电脑",status:"成功",started:Date.now()-100,ended:Date.now()};
  json(file,{auto:true,roundIds:["previous"],pendingRounds:[row]});
  let block=true,enabled=true,calls=0;
  const reports=service(layout,null,{
    authorized:()=>enabled,key:async()=>{if(block)enabled=false;return "simulated"},post:async()=>calls++
  });
  await reports.resume();
  assert.equal(calls,0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).roundIds,["previous"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).pendingRounds,[row]);
  enabled=true;block=false;
  await reports.resume();await reports.resume();
  assert.equal(calls,1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).roundIds,["waiting-1","previous"]);
});

function dailyReportFixture(t,layout,row){
  const {app}=appFixture(layout);
  for(const name of ["MAA.exe","MaaCore.dll","resource/config.json"])json(path.join(app,name),{});
  const noon=new Date();noon.setHours(12,0,0,0);
  t.mock.method(Date,"now",()=>+noon+3600000);
  const day=[String(noon.getMonth()+1).padStart(2,"0"),String(noon.getDate()).padStart(2,"0")].join("-");
  Object.assign(row,{daily:true,started:+noon,ended:+noon+20000});
  fs.mkdirSync(path.join(layout.logs,"maa"));
  fs.writeFileSync(path.join(layout.logs,"maa","daily.log"),[
    "00 已读取勾选 · 刷理智","01 已连接原版 MAA · PID 42","19 已收到 MAA 远程回执","20 队列已结束"
  ].map(s=>day+" 12:00:"+s).join("\n"));
  json(path.join(layout.data(),"maa-queue.json"),{history:[row]});
}

for(const mode of ["normal","retry","reboot","daily","revoked","disabled","expired","post","fresh"]){
  test("战报补发仅在准备完成后认领，已开始投递不重发 · "+mode,async t=>{
    const layout=fixture(t),file=path.join(layout.data(),"reports.json");
    const state=()=>JSON.parse(fs.readFileSync(file));
    const row={id:"late-report",title:"完整日常",source:"电脑",started:Date.now()-1000,ended:Date.now(),status:"成功"};
    json(file,{auto:true,roundIds:["already-posted"]});
    if(mode==="daily")dailyReportFixture(t,layout,row);
    let authorized=true,keys=0,posts=0,atPost;
    const deps={authorized:()=>authorized,network:async()=>null,key:async()=>{
      if(++keys===1&&!["normal","post"].includes(mode))throw Object.assign(Error("mock lock"),{code:"EBUSY"});
      return "mock";
    },post:async message=>{
      posts++;
      atPost={state:state(),title:message.title};
      if(mode==="post")throw Error("mock timeout");
    }};
    let svc=service(layout,null,deps);
    const status=await svc.round(row,mode==="fresh");
    if(mode==="fresh")assert.match(status,/准备失败/);
    else await svc.resume();
    if(!["normal","post"].includes(mode)){
      assert.equal(posts,0);
      assert.equal(state().pendingRounds.length,1);
      assert.deepEqual(state().roundIds,["already-posted"]);
      assert.equal(svc.receipt(row.id),undefined);
    }
    if(mode==="reboot")svc=service(layout,null,deps);
    if(mode==="revoked"){
      authorized=false;await svc.resume();
      assert.equal(posts,0);assert.equal(keys,1);
      assert.equal(state().pendingRounds.length,1);
      authorized=true;
    }
    if(mode==="expired"){
      const s=state();s.pendingRounds[0].ended=Date.now()-86400001;json(file,s);
    }
    if(mode==="disabled"){
      await svc.action({op:"auto",value:false});
      await svc.action({op:"auto",value:true});
    }
    await Promise.all([svc.resume(),svc.resume()]);
    const reboot=service(layout,null,deps);
    await reboot.resume();await reboot.round(row,true);
    const skip=["disabled","expired"].includes(mode);
    assert.equal(posts,skip?0:1);
    if(!skip){
      assert.ok(atPost.state.roundIds.includes(row.id));
      assert.equal(atPost.state.pendingRounds.length,0);
      if(mode==="daily")assert.match(atPost.title,/日常/);
    }
    assert.deepEqual(state().pendingRounds,[]);
    assert.deepEqual(state().roundIds,[row.id,"already-posted"]);
    const result=reboot.receipt(row.id);
    if(skip)assert.equal(result,"未自动推送");
    else if(mode==="post")assert.equal(result,"战报未确认送达");
    else if(mode==="daily")assert.match(result,/已发纯文字/);
    else assert.equal(result,"Bark 已接收");
  });
}

for(const mode of ["on","stay-off","switch","key-fail","backlog","queued","post-timeout","failed-switch","second-service"]){
  test("切换自动推送时区分尚在准备、排队等待和已提交的轮次 · "+mode,{timeout:5000},async t=>{
    const layout=fixture(t),file=path.join(layout.data(),"reports.json");
    const state=()=>JSON.parse(fs.readFileSync(file));
    const old={id:"old-1",source:"电脑",title:"旧战报",status:"成功",started:Date.now()-2000,ended:Date.now()};
    const next={...old,id:"new-1",title:"新战报"};
    json(file,{auto:true,roundIds:["prior"]});
    const entered=Promise.withResolvers(),release=Promise.withResolvers(),sent=[];
    let keys=0;
    const deps={
      key:async()=>{
        if(++keys===1&&mode!=="post-timeout"){
          entered.resolve();await release.promise;
          if(mode==="key-fail")throw Error("mock key unavailable");
        }
        return "simulated";
      },
      post:async message=>{
        sent.push(message.body.split("\n")[0]);
        if(mode==="post-timeout"&&sent.length===1){
          entered.resolve();await release.promise;
          throw Error("mock timeout");
        }
      },network:async()=>null
    };
    const reports=service(layout,null,deps);
    if(mode==="backlog")await reports.round(old,false);
    const first=mode==="backlog"?reports.resume():reports.round(old,true);
    await entered.promise;
    const second=mode==="queued"?reports.round({...old,id:"old-2",title:"排队旧战报"},true):null;
    const toggle=mode==="second-service"?service(layout,null,deps):reports;
    const set=value=>toggle.action({op:"auto",value});
    try{
      if(mode==="on")await set(true);
      else if(mode==="failed-switch"){
        const rename=fs.renameSync;
        const fail=t.mock.method(fs,"renameSync",(from,to)=>{
          if(to===file)throw Error("mock setting locked");
          return rename(from,to);
        });
        await assert.rejects(set(false),/locked/);
        fail.mock.restore();
        assert.equal(state().auto,true);
      }else{
        await set(false);
        if(mode!=="stay-off")await set(true);
      }
    }finally{release.resolve()}
    const [result]=await Promise.all([first,second]);
    const reboot=service(layout,null,deps);
    await reboot.resume();
    await reboot.round(old,true);
    if(second)await reboot.round({...old,id:"old-2"},true);
    const expected=["on","failed-switch","post-timeout"].includes(mode)?["电脑 · 旧战报"]:[];
    assert.deepEqual(sent,expected);
    if(mode==="post-timeout")assert.equal(result,"战报未确认送达");
    if(!expected.length)assert.equal(reboot.receipt(old.id),"未自动推送");
    assert.deepEqual(state().pendingRounds,[]);
    assert.ok(state().roundIds.includes("prior"));
    assert.ok(state().roundIds.includes(old.id));
    if(second)assert.ok(state().roundIds.includes("old-2"));
    await reboot.round(next,true);
    if(mode!=="stay-off")expected.push("电脑 · 新战报");
    assert.deepEqual(sent,expected);
  });
}

test("图片战报准备期间关闭并重开自动推送，旧链接关闭且不发送",{timeout:5000},async t=>{
  const layout=fixture(t),row={id:"picture-old",source:"定时",title:"完整日常",status:"成功"};
  dailyReportFixture(t,layout,row);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let closed=0,sent=0;
  const reports=service(layout,null,{
    network:async()=>({}),key:async()=>"mock",render:async()=>Buffer.from("mock"),
    publish:async()=>{
      entered.resolve();await release.promise;
      return {url:"https://example.invalid/mock",close(){closed++}};
    },
    post:async()=>{sent++}
  });
  const result=reports.round(row,true);
  await entered.promise;
  try{
    await reports.action({op:"auto",value:false});
    await reports.action({op:"auto",value:true});
  }finally{release.resolve()}
  assert.equal(await result,"未自动推送");
  await reports.resume();
  assert.equal(closed,1);
  assert.equal(sent,0);
  assert.equal(reports.receipt(row.id),"未自动推送");
  await reports.round({...row,id:"new-text",daily:false},true);
  assert.equal(sent,1);
});

test("进程返回成功但自选回执越界时，磁盘、战报和统计均不采用异常结果",async t=>{
  const layout=fixture(t);
  appFixture(layout);
  const good={stage:"1-7",count:1,sanity:6,medicine:0,stones:0,drops:{"30012":1}};
  const replies=[{count:2},{stage:"CE-6"},{medicine:1},{stones:1},{sanity:-1},{drops:{"30012":false}},{}];
  const receipts=[];
  const q=createQueue({layout,remote:{},allowed:allow,runner:{
    async run(){return {state:"success",stats:{...good,...replies.shift()}}}
  },reports:{async round(row){receipts.push(row);return "模拟"}}});
  for(let i=0;i<7;i++)await q.submit({tasks:["Fight"],fight:{stage:"1-7",times:1}});
  await q.stop("drain");
  const {history}=JSON.parse(fs.readFileSync(path.join(layout.data(),"maa-queue.json")));
  assert.equal(receipts.length,7);
  for(const row of [...receipts.slice(0,-1),...history.slice(1)]){
    assert.equal(row.status,"未确认");
    assert.equal(row.stats,undefined);
  }
  assert.equal(history[0].status,"成功");
  const totals=statistics(layout,history,"week",0,false,history[0].started);
  assert.equal(totals.count,1);
  assert.equal(totals.medicine,0);
  assert.equal(totals.drops[0].qty,1);
});

for(const [mode, expected] of [
  ["regrant",/授权已变化/], ["denied",/授权/], ["check-error",/授权/],
  ["stage",/指定关卡.*重新选关/], ["material",/指定材料/],
  ["config",/配置.*MuMu/], ["version",/版本/], ["non-fight",/配置/],
  ["remote",/连接 MAA.*远程连接/], ["runner-error",/执行器异常/], ["unchanged",null],
]){
  test("排队后的执行前复核与重启记录 · "+mode, async t=>{
    const layout=fixture(t), {app}=appFixture(layout);
    const entered=Promise.withResolvers(),finish=Promise.withResolvers();
    let epoch=1, running=true, calls=0, shutdowns=0;
    const options={layout,remote:{},allowed:allow,generation:()=>epoch,digest:()=>"same-build",
      recheck(){
        if(!running&&mode==="check-error")throw Error("test-private-path");
        return running||mode!=="denied";
      },
      runner:{
        async run(round,ctx){
          calls++;
          if(calls===1){ctx.claim();entered.resolve();await finish.promise;}
          else if(mode==="remote")return {state:"failed",reason:"remote",stage:"online"};
          else if(mode==="runner-error")throw Error("test-private-path");
          return {state:"success"};
        },
        async shutdown(){shutdowns++;return true}
      }};
    const q=createQueue(options);
    await q.submit(daily);
    await entered.promise;
    const fight={stage:"1-7",times:1};
    if(mode==="material")fight.material={id:"30012",count:1};
    const input=mode==="non-fight"?{tasks:["Award"]}:
      ["regrant","denied","check-error","remote"].includes(mode)?daily:{tasks:["Fight"],fight};
    await q.submit(input);
    assert.equal(q.snapshot().waiting.length,1);
    if(mode==="regrant")epoch++;
    if(mode==="stage")json(path.join(app,"resource/stages.json"),[]);
    if(mode==="material")json(path.join(app,"resource/item_index.json"),{});
    if(mode==="config"||mode==="non-fight")json(path.join(app,"config/gui.new.json"),{});
    if(mode==="version")fs.unlinkSync(path.join(app,"MAA.deps.json"));
    running=false;
    finish.resolve();
    await q.stop("drain");
    const [second,first]=q.snapshot().history;
    assert.equal(first.status,"成功");
    assert.equal(second.status,expected?"失败":"成功");
    const rejected=!!expected&&!["remote","runner-error"].includes(mode);
    assert.equal(calls,rejected?1:2);
    assert.equal(shutdowns,1);
    if(expected){
      assert.match(second.detail,expected);
      if(rejected)assert.match(second.detail,/执行前复核.*未下发/);
      else assert.doesNotMatch(second.detail,/执行前复核/);
      assert.doesNotMatch(second.detail,/test-private-path|未通过授权、连接或任务校验/);
    }
    running=true;
    const saved=createQueue(options).snapshot().history;
    assert.equal(saved.length,2);
    assert.equal(saved[0].detail,second.detail);
    assert.equal(shutdowns,1);
  });
}

for(const mode of ["key","render","publish","pending","no-resume","revoked","retired","cycle","expired","twice","claimed","post-timeout"]){
  test("图片准备期间恢复授权，只重建尚未提交的同轮战报 · "+mode,{timeout:6000},async t=>{
    const layout=fixture(t),file=path.join(layout.data(),"reports.json");
    const row={id:"image-recovery",title:"完整日常",source:"电脑",status:"成功"};
    dailyReportFixture(t,layout,row);
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    let enabled=true,live=true,keys=0,pictures=0,links=0,closed=0;
    const sent=[],phase=mode==="key"||mode==="render"?mode:
      ["claimed","post-timeout"].includes(mode)?"post":"publish";
    const pause=async where=>{
      if(where===phase&&keys===1){entered.resolve();await release.promise}
    };
    const reports=service(layout,null,{
      authorized:()=>enabled,
      key:async()=>{keys++;await pause("key");return "mock"},
      network:async()=>({}),
      render:async()=>{pictures++;await pause("render");return Buffer.from("fixture")},
      publish:async()=>{
        const url="https://example.invalid/"+(++links);
        await pause("publish");
        if(mode==="twice"&&links===2){reports.revoke();void reports.resume()}
        return {url,close(){closed++}};
      },
      post:async message=>{
        sent.push(message.image);
        await pause("post");
        if(mode==="post-timeout")throw Error("no receipt");
      }
    });
    t.after(()=>reports.revoke());
    if(mode==="pending")await reports.round(row,false);
    const result=mode==="pending"?reports.resume():reports.round(row,true,reports.capture(),async()=>true,()=>live);
    await entered.promise;
    enabled=false;reports.revoke();
    if(mode!=="revoked")enabled=true;
    if(mode==="retired")live=false;
    if(mode==="cycle")for(const value of [false,true])await reports.action({op:"auto",value});
    if(mode==="expired"){
      const later=Date.now()+25*3600000;
      t.mock.method(Date,"now",()=>later);
    }
    const scans=mode==="no-resume"?[]:[reports.resume(),reports.resume()];
    release.resolve();
    await Promise.all([result,...scans]);
    const state=JSON.parse(fs.readFileSync(file));
    const completed=phase==="post",recover=["key","render","publish","pending"].includes(mode);
    const expected=completed?["https://example.invalid/1"]:recover?["https://example.invalid/2"]:[];
    assert.deepEqual(sent,expected);
    assert.equal(keys,1+Number(recover||mode==="twice"));
    assert.equal(closed,links-Number(recover));
    assert.ok(pictures>0);
    assert.equal(state.pendingRounds.length,Number(!completed&&!recover&&!["cycle","expired"].includes(mode)));
    if(completed||recover){
      assert.equal(state.roundIds.filter(id=>id===row.id).length,1);
      assert.match(reports.receipt(row.id),mode==="post-timeout"?/未确认/:/Bark 已接收/);
      await reports.resume();
      assert.deepEqual(sent,expected);
    }
  });
}
