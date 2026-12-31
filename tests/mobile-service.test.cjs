const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter, once } = require("node:events");
const { execFileSync } = require("node:child_process");
const { createInterface } = require("node:readline");
const { setTimeout: wait } = require("node:timers/promises");
const { mobileBridge } = require("../src/main/mobile.cjs");
const { read, sample } = require("../src/main/plugins.cjs");
const { createDevices, sessionCookie } = require("../packages/flyos-mobile/services/devices.cjs");
const { createEvents } = require("../packages/flyos-mobile/services/server.cjs");
const { api, createClient, renderCover } = require("../packages/flyos-mobile/ui/app.js");

const root = path.resolve(__dirname, "..");
const demo = read(path.join(root, "examples/mobile-demo"));
const host = read(path.join(root, "packages/flyos-mobile"));
const loopback = "127.0.0.1";
const webp = "data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
const grant = (plugin, actions = []) => ({ id: plugin.id, digest: plugin.digest, actions });

function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "flyos-mobile-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("安装器复制移动插件并保留完整摘要，重复安装不会覆盖现有插件", t => {
  const stage = temporary(t);
  const personal = temporary(t);
  const marker = path.join(personal, "personal-settings.json");
  fs.writeFileSync(marker, "unchanged");
  const inherited = process.env.FLYOS_PROFILE_DIR;
  process.env.FLYOS_PROFILE_DIR = personal;
  t.after(() => {
    if (inherited === undefined) delete process.env.FLYOS_PROFILE_DIR;
    else process.env.FLYOS_PROFILE_DIR = inherited;
  });
  // Follow the runtime allowlist so the isolated loader has the same shared
  // dependencies as a packaged installation, without copying private files.
  const runtime = require("../scripts/runtime-files.json").filter(name =>
    (name.startsWith("src/main/") && name.endsWith(".cjs")) || name.startsWith("packages/flyos-mobile/"));
  for (const name of ["scripts/local-plugin.cjs", ...runtime]) {
    fs.cpSync(path.join(root, name), path.join(stage, name));
  }
  const install = () => execFileSync(process.execPath, ["scripts/local-plugin.cjs", host.id],
    { cwd: stage, env: { ...process.env, FLYOS_PROFILE_DIR: stage }, stdio: "pipe", windowsHide: true });
  install();
  const installed = path.join(stage, "plugins", host.id);
  assert.equal(read(installed).digest, host.digest);
  const local = path.join(installed, "ui/app.js");
  fs.writeFileSync(local, "local edits");
  assert.throws(install);
  assert.equal(fs.readFileSync(local, "utf8"), "local edits");
  assert.deepEqual(fs.readdirSync(personal), [path.basename(marker)]);
  assert.equal(fs.readFileSync(marker, "utf8"), "unchanged");
  assert.ok(fs.statSync(path.join(stage, "data", "plugins", host.id)).isDirectory());
});

async function listen(server) {
  server.listen(0, loopback);
  await once(server, "listening");
  return server.address().port;
}

async function setup(t, handlers, options = {}) {
  const home = temporary(t);
  const samples = { [demo.id]: { digest: demo.digest, time: 123456789, data: await sample(demo) } };
  const refreshes = [];
  const bridge = mobileBridge({
    home, handlers, sampleFor: id => samples[id],
    resample: (id, digest) => refreshes.push([id, digest]),
    ...options,
  });
  t.after(bridge.close);
  const status = () => bridge.command({ op: "status" });
  const sync = (...plugins) => {
    const registry = Object.fromEntries([host, ...plugins].map(p => [p.id, p]));
    assert.equal(bridge.sync(registry, Boolean), null);
  };
  sync(demo);
  assert.equal(status().running, false);
  const tmp = http.createServer();
  const port = await listen(tmp);
  await new Promise(resolve => tmp.close(resolve));
  const origin = "https://mobile.test";
  async function ready() {
    for (let i = 0; i < 100 && !status().running && !status().error; i++) await wait(10);
    assert.equal(status().running, true, status().error);
  }
  bridge.command({ op: "configure", origin, port });
  await ready();
  const issue = (grants = [grant(demo)]) => {
    const { pairing } = bridge.command({ op: "pair", grants });
    assert.ok(pairing.url.startsWith(origin + "/#pair="));
    return pairing.url.split("=")[1];
  };
  const request = client({ port, origin });
  const pair = async (grants, cookie) => {
    const result = await request("/api/pair", { token: issue(grants), name: "测试手机" }, cookie);
    assert.equal(result.status, 200);
    return result;
  };
  return { bridge, home, port, samples, sync, request, pair, refreshes, status, ready, issue };
}

function client({ port, origin, ca }) {
  return async (url, body, cookie, overrides) => {
    const headers = { Host: new URL(origin).host, ...(!ca && { "X-Forwarded-Proto": "https" }),
      ...(cookie && { Cookie: cookie }), ...(body && { Origin: origin, "Content-Type": "application/json" }),
      ...overrides };
    const req = (ca ? https : http).request({
      host: loopback, port, path: url, method: body ? "POST" : "GET", headers,
      ca, servername: "mobile.test", agent: false, timeout: 5000,
    });
    req.on("timeout", () => req.destroy(Error("request timed out")));
    req.end(body ? JSON.stringify(body) : undefined);
    const [res] = await once(req, "response");
    if (res.headers["content-type"]?.startsWith("text/event-stream")) {
      const lines = createInterface({ input: res, crlfDelay: Infinity })[Symbol.asyncIterator]();
      return {
        async event(type) {
          assert.equal((await lines.next()).value, "event: " + type);
          const json = (await lines.next()).value;
          assert.equal((await lines.next()).value, "");
          return JSON.parse(json.slice(6));
        },
        async ended() { return (await lines.next()).done; },
        close: () => res.destroy(),
      };
    }
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    const bytes = Buffer.concat(chunks), text = bytes.toString();
    return {
      status: res.statusCode, text, bytes, headers: res.headers,
      json: res.headers["content-type"]?.startsWith("application/json") ? JSON.parse(text) : undefined,
      cookie: res.headers["set-cookie"]?.[0].split(";")[0],
    };
  };
}

test("只认宿主自带的超级插件，设备密钥与配对码不落盘，过期后拒绝访问", t => {
  const home = temporary(t);
  const bridge = mobileBridge({ home });
  const changed = { ...host, digest: "different" };
  assert.match(bridge.sync({ [host.id]: changed }, Boolean), /重新安装/);
  assert.throws(() => bridge.command({ op: "status" }));
  t.mock.timers.enable({ apis: ["Date"], now: 1780000000000 });
  const devices = createDevices(home);
  for (const origin of ["http://localhost", "https://user@example.org", "https://x/a", "https://x?x", "https://x#x"])
    assert.throws(() => devices.configure(origin, 17880));
  assert.throws(() => devices.configure("https://mobile.test", 70000));
  devices.configure("https://mobile.test/", 17880);
  devices.issue([grant(demo)]);
  const token = devices.pairing().url.split("=")[1];
  t.mock.timers.tick(120000);
  assert.equal(devices.pair(token, "test"), null);
  devices.issue([grant(demo)]);
  const fresh = devices.pairing().url.split("=")[1];
  const { key } = devices.pair(fresh, "test");
  const file = fs.readFileSync(path.join(home, "devices.json"), "utf8");
  assert.ok(!file.includes(key) && !file.includes(fresh));
  const cookie = sessionCookie(key);
  assert.equal(createDevices(home).authenticate(cookie).name, "test");
  t.mock.timers.tick(30 * 86400000);
  assert.ok(!devices.authenticate(cookie));
  assert.deepEqual(devices.list(), []);
});

test("HTTPS 来源、一次性配对、仅发布被授权的资源和字段、退出", async t => {
  const { request, issue, bridge, status, samples } = await setup(t);
  assert.equal((await request("/")).status, 200);
  for (const url of ["/api/state", "/api/events", "/p/mobile-demo/widget.html"])
    assert.equal((await request(url)).status, 401);
  for (const url of ["/api/refresh", "/api/action"])
    assert.equal((await request(url, { id: demo.id })).status, 401);
  assert.equal((await request("/", null, null, { Host: "other.test" })).status, 403);
  assert.equal((await request("/", null, null, { "X-Forwarded-Proto": "http" })).status, 403);
  const canceled = issue();
  bridge.command({ op: "cancel" });
  assert.equal((await request("/api/pair", { token: canceled, name: "test" })).status, 401);
  const args = { token: issue(), name: "我的手机" };
  assert.equal((await request("/api/pair", args, null, { Origin: "https://other.test" })).status, 403);
  assert.equal((await request("/api/pair", args, null, { "Content-Type": "text/plain" })).status, 415);
  const results = await Promise.all([request("/api/pair", args), request("/api/pair", args)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 401]);
  const { cookie, json, headers } = results.find(r => r.status === 200);
  assert.match(headers["set-cookie"][0], /^__Host-.*HttpOnly; Secure; SameSite=Strict; Max-Age=/);
  assert.equal(status().pairing, null);
  assert.equal(status().devices.length, 1);
  assert.equal(bridge.summary().value, 1);
  assert.equal(json.plugins[0].updatedAt, 123456789);
  assert.equal(json.plugins[0].data.value, 6420);
  assert.deepEqual(Object.keys(json.plugins[0].data), ["value", "goal", "week"]);
  for (const url of [json.plugins[0].widget, json.plugins[0].page, "/p/mobile-demo/assets/walk.css"]) {
    const res = await request(url, null, cookie);
    assert.equal(res.status, 200);
    assert.match(res.headers["content-security-policy"], /sandbox allow-scripts/);
    assert.match(res.headers["cache-control"], /no-store/);
  }
  for (const url of ["/p/mobile-demo/../manifest.json", "/p/mobile-demo/%2e%2e/manifest.json",
    "/p/mobile-demo/assets/server.js", "/p/mobile-demo/index.html?x", "/p/mobile-demo/services/server.cjs",
    "/p/flyos-mobile/manifest.json", "/api/devices", "/api/config", "/data/config.json"])
    assert.equal((await request(url, null, cookie)).status, 404);
  samples[demo.id].data = { error: "private error text" };
  bridge.changed(demo.id);
  const failed = await request("/api/state", null, cookie);
  assert.ok(failed.json.plugins[0].error && !failed.text.includes("private error text"));
  const logout = await request("/api/logout", {}, cookie);
  assert.equal(logout.status, 200);
  assert.equal(logout.headers["set-cookie"], undefined);
  assert.equal((await request("/api/state", null, cookie)).status, 401);
});

for (const exit of ["桌面撤权", "手机退出"]) {
  test("同一浏览器重新配对会断开全部旧连接，" + exit + "后不会再收到推送", { timeout: 10000 }, async t => {
    const { bridge, samples, pair, request, status, sync, ready } = await setup(t);
    const original = await pair();
    const other = await pair(); // Same name, independent browser.
    const tabs = await Promise.all([original, original, other].map(d => request("/api/events", null, d.cookie)));
    for (const tab of tabs) assert.equal((await tab.event("state")).plugins[0].data.value, 6420);
    const invalid = await request("/api/pair", { token: "invalid", name: "手机" }, original.cookie);
    assert.equal(invalid.status, 401);
    assert.equal((await request("/api/state", null, original.cookie)).status, 200);

    const replacement = await pair(undefined, original.cookie);
    assert.notEqual(replacement.cookie, original.cookie);
    assert.deepEqual(status().devices.map(d => d.id), [other.json.device.id, replacement.json.device.id]);
    for (const tab of tabs.slice(0, 2)) {
      assert.deepEqual(await tab.event("revoked"), { reason: "replaced" });
      assert.equal(await tab.ended(), true);
    }
    for (const url of ["/api/state", "/api/events", original.json.plugins[0].widget])
      assert.equal((await request(url, null, original.cookie)).status, 401);
    assert.equal((await request("/api/refresh", { id: demo.id }, original.cookie)).status, 401);
    const current = await request("/api/events", null, replacement.cookie);
    await current.event("state");
    if (exit === "手机退出") assert.equal((await request("/api/logout", {}, replacement.cookie)).status, 200);
    else bridge.command({ op: "revoke", id: replacement.json.device.id });
    assert.deepEqual(await current.event("revoked"), { reason: exit === "手机退出" ? "logout" : "revoked" });
    assert.equal(await current.ended(), true);
    samples[demo.id].data = { ...samples[demo.id].data, value: 7890 };
    bridge.changed(demo.id);
    assert.equal((await tabs[2].event("state")).plugins[0].data.value, 7890);
    tabs[2].close();
    bridge.sync({}, Boolean);
    sync(demo);
    await ready();
    for (const d of [original, replacement])
      assert.equal((await request("/api/state", null, d.cookie)).status, 401);
    assert.equal((await request("/api/state", null, other.cookie)).status, 200);
  });
}

test("端口冲突后可恢复，更换 HTTPS 地址会清除旧授权和未使用的二维码", async t => {
  const { bridge, status, pair, issue, ready, port, request } = await setup(t);
  const origin = status().origin;
  const { cookie } = await pair();
  issue();
  const conflict = http.createServer();
  const busy = await listen(conflict);
  t.after(() => conflict.close());
  bridge.command({ op: "configure", origin, port: busy });
  for (let i = 0; i < 100 && !status().error; i++) await wait(10);
  assert.match(status().error, /占用/);
  assert.equal(status().running, false);
  assert.equal(status().pairing, null);
  assert.throws(() => issue(), /先启动/);
  bridge.command({ op: "configure", origin, port });
  await ready();
  assert.equal((await request("/api/state", null, cookie)).status, 200);
  const token = issue();
  const other = "https://different.test";
  bridge.command({ op: "configure", origin: other, port });
  await ready();
  assert.deepEqual(status().devices, []);
  const changed = client({ port, origin: other });
  assert.equal((await changed("/api/pair", { token, name: "test" })).status, 401);
  assert.equal((await changed("/api/state", null, cookie)).status, 401);
  assert.equal((await request("/api/state", null, cookie)).status, 403);
});

test("MAA 短暂复核只暂停原配对码，阻止访问和操作，复核成功后同一码可用一次", async t => {
  const maa = read(path.join(root,"packages/maa"));
  const calls = [];
  const handler = async request => { calls.push(request); return {ok:true}; };
  const {bridge,sync,request,pair,status,issue,refreshes} = await setup(t, new Map([["maa:setStage",handler]]));
  sync(demo,maa);
  const grants = [grant(maa,["setStage"]),grant(demo)];
  const existing = await pair(grants);
  const stream = await request("/api/events",null,existing.cookie);
  t.after(stream.close);
  assert.equal((await stream.event("state")).plugins.length,2);
  const token = issue(grants), original = status().pairing;
  const redeem = value => request("/api/pair",{token:value,name:"测试设备"},existing.cookie);
  const action = {id:"maa",action:"setStage",requestId:"waiting-123",payload:{}};
  const page = existing.json.plugins[0].page;
  const held = new Map([["maa",maa.digest]]);
  bridge.sync({[host.id]:host,[demo.id]:demo,maa},Boolean,held);
  held.clear(); // The caller cannot silently undo suspension without another sync.
  assert.deepEqual((await stream.event("state")).plugins.map(p=>p.id),[demo.id]);
  assert.deepEqual(status().pairing,original);
  assert.throws(()=>issue(grants));
  assert.equal((await redeem("invalid")).status,401);
  const paused = await redeem(token);
  assert.equal(paused.status,503);
  assert.equal(paused.cookie,undefined);
  assert.equal(status().devices.length,1);
  assert.equal((await request(page,null,existing.cookie)).status,404);
  assert.equal((await request("/api/refresh",{id:"maa"},existing.cookie)).status,403);
  assert.equal((await request("/api/action",action,existing.cookie)).status,403);
  assert.deepEqual(refreshes,[]);
  assert.deepEqual(calls,[]);
  sync(demo,maa);
  assert.deepEqual(status().pairing,original);
  assert.equal((await stream.event("state")).plugins.length,2);
  assert.equal((await request(page,null,existing.cookie)).status,200);
  assert.equal((await request("/api/action",action,existing.cookie)).json.ok,true);
  assert.equal(calls.length,1);
  const restored = await redeem(token);
  assert.equal(restored.status,200);
  assert.deepEqual(restored.json.plugins.map(({id,digest,actions})=>({id,digest,actions})),grants);
  assert.equal((await redeem(token)).status,401);
  assert.deepEqual(await stream.event("revoked"),{reason:"replaced"});
});

test("临时复核不延长配对有效期，摘要变更、超时、操作取消与其他授权失效都会使原码作废", async t => {
  const maa = read(path.join(root,"packages/maa"));
  const handlers = new Map([["maa:setStage",async()=>({ok:true})]]);
  const {bridge,sync,status,issue,request} = await setup(t,handlers);
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const hold = (digest=maa.digest,other=demo) =>
    bridge.sync({[host.id]:host,[other.id]:other},Boolean,new Map([["maa",digest]]));
  const redeem = token => request("/api/pair",{token,name:"测试设备"});
  const grants = [grant(maa,["setStage"]),grant(demo)];
  for(const invalidate of [
    () => hold("different"),
    () => bridge.sync({[host.id]:host,[demo.id]:demo,maa:{...maa,digest:"different"}},Boolean,new Map([["maa",maa.digest]])),
    () => sync(demo,{...maa,digest:"different"}),
    () => sync(demo), // The host no longer marks the failure as transient.
    () => hold(maa.digest,{...demo,digest:"different"}),
    () => bridge.command({op:"cancel"}),
    () => {handlers.clear(); sync(demo,maa);},
    () => {t.mock.timers.tick(120000);hold();},
  ]){
    handlers.set("maa:setStage",async()=>({ok:true}));
    sync(demo,maa);
    const token=issue(grants);
    hold();
    const original=status().pairing;
    assert.ok(original);
    t.mock.timers.tick(100);
    hold();
    assert.deepEqual(status().pairing,original);
    invalidate();
    assert.equal(status().pairing,null);
    sync(demo,maa);
    assert.equal((await redeem(token)).status,401);
  }
  sync(demo,maa);
  const token=issue(grants);
  hold(); sync(demo,maa);
  handlers.clear(); // A handler can disappear between the last scan and redemption.
  assert.equal((await redeem(token)).status,401);
  assert.equal(status().devices.length,0);
  const independent=issue([grant(demo)]);
  hold();
  assert.equal((await redeem(independent)).status,200);
});

test("订阅立即下发缓存，采样、重连、插件启停、移除及撤权实时生效", { timeout: 15000 }, async t => {
  const { bridge, samples, pair, request, refreshes, sync, status, ready, issue } = await setup(t);
  const { cookie, json } = await pair();
  const stream = await request("/api/events", null, cookie);
  assert.deepEqual(await stream.event("state"), json);
  assert.equal((await request("/api/refresh", { id: demo.id }, cookie)).status, 200);
  assert.deepEqual(refreshes, [[demo.id, demo.digest]]);
  samples[demo.id] = { digest: demo.digest, time: 1357908642, data: { value: 7000, token: "private" } };
  bridge.changed(demo.id);
  const snapshot = await stream.event("state");
  assert.equal(snapshot.plugins[0].updatedAt, 1357908642);
  assert.deepEqual(snapshot.plugins[0].data, { value: 7000 });
  const invalid = { ...demo, id: "broken", mobileHashes: new Map([["bad", "bad"]]) };
  sync(demo, invalid);
  assert.deepEqual(await stream.event("state"), snapshot);
  assert.equal(status().issues.length, 1);
  issue();
  sync();
  assert.deepEqual((await stream.event("state")).plugins, []);
  assert.equal(status().pairing, null);
  assert.equal((await request(json.plugins[0].widget, null, cookie)).status, 404);
  assert.equal((await request("/api/refresh", { id: demo.id }, cookie)).status, 403);
  sync(demo);
  assert.deepEqual(await stream.event("state"), snapshot);
  sync({ ...demo, digest: "another-build" });
  assert.deepEqual((await stream.event("state")).plugins, []);
  stream.close();
  bridge.sync({}, Boolean);
  assert.throws(() => status(), /启用/);
  sync(demo);
  await ready();
  const resumed = await request("/api/events", null, cookie);
  assert.deepEqual(await resumed.event("state"), snapshot);
  bridge.command({ op: "revoke", id: json.device.id });
  await resumed.event("revoked");
  assert.equal(await resumed.ended(), true);
  assert.equal((await request("/api/events", null, cookie)).status, 401);
  assert.equal((await request("/api/state", null, cookie)).status, 401);
});

test("配对和状态响应头提供宿主毫秒时间，事件流和 HTTP 快照内容保持一致", async t => {
  const { request, pair } = await setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { cookie, json, headers } = await pair();
  assert.equal(headers["x-flyos-now"], String(Date.now()));
  t.mock.timers.tick(420_000);
  const state = await request("/api/state", null, cookie);
  assert.equal(state.headers["x-flyos-now"], String(Date.now()));
  assert.deepEqual(state.json, json);
  assert.equal(Object.hasOwn(state.json, "now"), false);
  const stream = await request("/api/events", null, cookie);
  assert.deepEqual(await stream.event("state"), state.json);
  stream.close();
});

test("慢连接只等一次 drain，心跳不覆盖状态，撤权或断开会丢弃待发送更新", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let value = 0;
  const events = createEvents({ snapshot: () => ({ value }) });
  function connect(id) {
    const res = new EventEmitter();
    res.messages = [];
    res.writeHead = () => {};
    res.write = frame => res.messages.push(JSON.parse(frame.split("data: ")[1]));
    res.end = frame => { if (frame) res.write(frame); };
    events.open({ id, expiresAt: Date.now() + 60000 }, res);
    return res;
  }
  const slow = connect("slow"), fast = connect("fast");
  slow.writableNeedDrain = true;
  for (let i = 0; i < 20; i++) {
    value++;
    events.publish();
  }
  assert.equal(fast.messages.length, 21);
  assert.equal(slow.listenerCount("drain"), 1);
  assert.equal(slow.messages.length, 1);
  t.mock.timers.tick(10_000);
  events.publish(null, true);
  assert.deepEqual(fast.messages.at(-1), { now: Date.now() });
  slow.writableNeedDrain = false;
  slow.emit("drain");
  assert.deepEqual(slow.messages, [{ value: 0 }, { value: 20 }]);
  slow.writableNeedDrain = fast.writableNeedDrain = true;
  value++;
  events.publish();
  const before = fast.messages.length;
  events.disconnect("slow", "revoked");
  fast.emit("close");
  for (const res of [slow, fast]) {
    assert.equal(res.listenerCount("drain"), 0);
    res.writableNeedDrain = false;
    res.emit("drain");
  }
  assert.deepEqual(slow.messages, [{ value: 0 }, { value: 20 }, { reason: "revoked" }]);
  assert.equal(fast.messages.length, before);
});

for (const kib of [1, 96, 200]) {
  test(kib + " KiB 快照连续推送后同一连接收到最新状态并继续工作", { timeout: 10000 }, async t => {
    const { bridge, samples, request, pair } = await setup(t);
    const { cookie } = await pair();
    const stream = await request("/api/events", null, cookie);
    await stream.event("state");
    const week = ["x".repeat(kib * 1024)];
    function push(value, refreshing = false) {
      samples[demo.id] = { digest: demo.digest, time: value, data: { value, week }, refreshing };
      bridge.changed(demo.id);
    }
    // All three notifications happen in one turn, before the socket can drain.
    push(6420, true);
    push(7000);
    push(7890);
    const values = [];
    for (let i = 0; i < 3; i++) {
      const plugin = (await stream.event("state")).plugins[0];
      assert.equal(plugin.data.week[0].length, kib * 1024);
      values.push(plugin.data.value);
      if (plugin.data.value === 7890) break;
    }
    assert.equal(values.at(-1), 7890);
    push(9000);
    assert.equal((await stream.event("state")).plugins[0].data.value, 9000);
    stream.close();
  });
}

test("手机离线时成功采样后再遇到缺字段或超限，重连显示最新有效值与原时间", async t => {
  const { bridge, samples, request, pair } = await setup(t);
  const { cookie, json } = await pair();
  assert.equal(json.plugins[0].data.value, 6420);
  const time = 1700000000000;
  // No SSE subscriber or snapshot reads between these samples.
  for (const [index, data] of [{ value: 7890 }, { other: 123 }, { value: "x".repeat(262145) }].entries()) {
    samples[demo.id] = { digest: demo.digest, time: time + index, data };
    bridge.changed(demo.id);
  }
  const snapshot = (await request("/api/state", null, cookie)).json;
  assert.equal(snapshot.plugins[0].data.value, 7890);
  assert.equal(snapshot.plugins[0].updatedAt, time);
  assert.equal(snapshot.plugins[0].status, "stale");
  const stream = await request("/api/events", null, cookie);
  assert.deepEqual(await stream.event("state"), snapshot);
  stream.close();
});

test("刷新、连续失败与重连保留最近成功数据，恢复后更新，换版后清空历史", { timeout: 10000 }, async t => {
  const { bridge, samples, request, pair, sync } = await setup(t);
  const initial = samples[demo.id];
  const { cookie, json } = await pair();
  const stream = await request("/api/events", null, cookie);
  const original = json.plugins[0];
  assert.equal(original.status, "ready");
  await stream.event("state");
  async function change(value) {
    samples[demo.id] = { digest: demo.digest, ...value };
    bridge.changed(demo.id);
    return (await stream.event("state")).plugins[0];
  }
  assert.deepEqual(await change({ ...initial, refreshing: true }), { ...original, status: "refreshing" });
  const stale = { ...original, status: "stale", error: "刷新失败，当前为历史数据" };
  for (const data of [{ error: "private server details" }, { error: "retry" }, { value: "x".repeat(262145) }])
    assert.deepEqual(await change({ time: initial.time + 5000, data }), stale);
  assert.deepEqual((await request("/api/state", null, cookie)).json.plugins[0], stale);
  const time = initial.time + 10000;
  const fresh = await change({ time, data: { value: 7890 } });
  assert.deepEqual(fresh, { ...original, updatedAt: time, data: { value: 7890 } });
  stream.close();

  const updated = { ...demo, digest: "new-version" };
  sync(updated);
  assert.deepEqual((await request("/api/state", null, cookie)).json.plugins, []);
  samples[demo.id] = { digest: updated.digest, data: { error: "private" }, time, lastSuccess: initial };
  bridge.changed(demo.id);
  const next = await pair([grant(updated)], cookie);
  const empty = next.json.plugins[0];
  assert.equal(empty.status, "error");
  assert.equal(empty.data, null);
  assert.equal(empty.updatedAt, null);
  samples[demo.id].lastSuccess = { ...initial, digest: updated.digest };
  bridge.changed(demo.id);
  const recovered = (await request("/api/state", null, next.cookie)).json.plugins[0];
  assert.equal(recovered.status, "stale");
  assert.equal(recovered.updatedAt, original.updatedAt);
  assert.deepEqual(recovered.data, original.data);
});

test("嵌套作业数据只向获授权的手机提供数量和截止时间摘要", async t => {
  const { sync, pair, request, samples } = await setup(t);
  const homework = read(path.join(root, "examples/mobile-homework"));
  const data = await sample(homework);
  assert.equal(data.widgets.board.rows.length, 4);
  assert.equal(data.widgets.pending.value, 3);
  samples[homework.id] = { digest: homework.digest, time: Date.now(), data };
  const original = await pair();
  sync(demo, homework);
  const url = "/p/mobile-homework/widget.html";
  assert.equal((await request(url, null, original.cookie)).status, 404);
  assert.deepEqual((await request("/api/state", null, original.cookie)).json, original.json);
  const { cookie, json, text } = await pair([grant(homework)], original.cookie);
  assert.equal(json.plugins.length, 1);
  assert.equal(json.plugins[0].widget, url);
  assert.deepEqual(json.plugins[0].data, { pendingCount: 3, dueInHours: [5, 36] });
  assert.doesNotMatch(text, /widgets|数学|作文|仅供桌面/);
  assert.equal((await request(url, null, cookie)).status, 200);
  assert.equal((await request("/p/mobile-homework/provider.py", null, cookie)).status, 404);
  assert.equal((await request(original.json.plugins[0].widget, null, cookie)).status, 404);
});

test("仅配对设备可读取共享插画，取消共享和撤权立即终止访问", async t => {
  const { bridge, request, pair } = await setup(t);
  assert.match((await request("/")).headers["content-security-policy"], /img-src [^;]*\bblob:/);
  const { cookie, json } = await pair();
  assert.equal(json.cover, undefined);
  assert.throws(() => bridge.cover("file:///unknown"));
  assert.throws(() => bridge.cover("data:image/webp;base64,ZmFrZQ=="));
  bridge.cover(webp);
  const first = (await request("/api/state", null, cookie)).json.cover;
  assert.match(first, /^\/api\/cover\/.+\.webp$/);
  assert.equal((await request(first)).status, 401);
  const { headers } = await request(first, null, cookie);
  assert.equal(headers["content-type"], "image/webp");
  assert.match(headers["cache-control"], /no-store/);
  assert.match(headers["content-security-policy"], /default-src 'none'/);
  bridge.cover(null);
  assert.equal((await request(first, null, cookie)).status, 404);
  bridge.cover(webp);
  const second = (await request("/api/state", null, cookie)).json.cover;
  assert.notEqual(first, second);
  bridge.command({ op: "revoke", id: json.device.id });
  assert.equal((await request(second, null, cookie)).status, 401);
});

test("MAA 的实际移动入口区分授权，入队回执与最终结果通过 SSE 分别到达", async t => {
  const { createBusiness } = require("../src/main/business.cjs");
  const plugin = read(path.join(root, "packages/maa"));
  const state = { stages:["1-7"], current:null, waiting:[], history:[], sandbox:true };
  const calls = [];
  const queue = {
    snapshot: () => state,
    async submit(payload, meta) {
      calls.push({ payload, meta });
      state.waiting.push({ title:"1-7" });
      return { ok:true };
    },
  };
  const business = createBusiness({ root: temporary(t), enabled: id => id === "maa", trusted: () => false,
    queue: () => queue, changed: id => service.bridge.changed(id) });
  const service = await setup(t, undefined, { business });
  const { samples, sync, request, pair, bridge } = service;
  samples.maa = { digest:plugin.digest };
  sync(plugin);
  const { cookie, json } = await pair([grant(plugin, ["setStage"])]);
  assert.deepEqual(json.plugins[0].actions, ["setStage"]);
  const stream = await request("/api/events", null, cookie);
  await stream.event("state");
  const action = { id:"maa", action:"setStage", requestId:"mobile-game", payload:{ tasks:["Fight"], fight:{stage:"1-7"} } };
  assert.equal((await request("/api/action", {...action, action:"launch"}, cookie)).status,403);
  assert.equal((await request("/api/action", {...action, requestId:"bad-launch", payload:{launch:"vm"}}, cookie)).json.ok,false);
  const accepted = await request("/api/action", action, cookie);
  assert.equal(accepted.json.outcome, "queued");
  assert.equal((await stream.event("state")).plugins[0].data.waitingCount,1);
  assert.equal((await request("/api/action", action, cookie)).status,409);
  assert.equal(calls.length,1);
  assert.equal(calls[0].meta.deviceId,json.device.id);
  state.history = [{ ...state.waiting.pop(), status:"成功", ended:Date.now() }];
  bridge.changed("maa");
  assert.deepEqual((await stream.event("state")).plugins[0].data.results, ["成功"]);
  stream.close();
});

test("业务适配器按设备、插件、操作与版本授权，隔离重复请求、错误与回执", async t => {
  const calls = [];
  const handler = async request => {
    calls.push(request);
    if (request.payload.fail) throw Error("private business error");
    return { ok: true, secret: "private" };
  };
  const handlers = new Map([["charger-monitor:reserve", handler]]);
  const { status, issue, request, pair, sync, ready, bridge, home } = await setup(t, handlers);
  const dir = path.join(home, "charger-monitor");
  fs.cpSync(demo.dir, dir, { recursive: true });
  const edit = (name, props) => {
    const file = path.join(dir, name);
    const current = JSON.parse(fs.readFileSync(file));
    fs.writeFileSync(file, JSON.stringify({ ...current, ...props }));
  };
  edit("manifest.json", { id: "charger-monitor" });
  edit("mobile/manifest.json", { actions: ["reserve"] });
  const plugin = read(dir);
  sync(demo, plugin);
  const operation = { id: plugin.id, action: "reserve", payload: { slot: 17 }, requestId: "test-00001" };
  assert.throws(() => issue([]));
  assert.throws(() => issue([grant(demo, ["reserve"])]));
  assert.throws(() => issue([grant({ ...plugin, digest: "stale" })]));
  const demoOnly = await pair();
  assert.equal((await request("/api/action", operation, demoOnly.cookie)).status, 403);
  assert.equal((await request("/api/refresh", { id: plugin.id }, demoOnly.cookie)).status, 403);
  assert.equal((await request("/p/charger-monitor/widget.html", null, demoOnly.cookie)).status, 404);
  const readOnly = await pair([grant(plugin)]);
  assert.deepEqual(readOnly.json.plugins[0].actions, []);
  assert.equal((await request("/api/action", operation, readOnly.cookie)).status, 403);
  const { cookie } = await pair([grant(plugin, ["reserve"])]);
  const dispatch = props => request("/api/action", { ...operation, ...props }, cookie);
  assert.equal((await dispatch({ action: "setStage" })).status, 403);
  assert.equal((await dispatch({ action: "exec" })).status, 403);
  assert.equal((await dispatch({ requestId: "bad" })).status, 400);
  assert.equal((await dispatch({ payload: { data: "s".repeat(8192) } })).status, 400);
  const concurrent = await Promise.all([dispatch(), dispatch()]);
  assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(concurrent.find(r => r.status === 200).json, { ok: true, requestId: operation.requestId });
  assert.equal((await dispatch()).status, 409);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.slot, 17);
  // Exceed the original 64-request window before restarting.
  for (let n = 0; n < 65; n++) {
    const result = await dispatch({ requestId: "operation_" + n });
    assert.equal(result.json.ok, true);
  }
  assert.equal(calls.length, 66);
  bridge.sync({}, Boolean);
  sync(plugin);
  await ready();
  assert.equal((await dispatch()).status, 409);
  assert.equal(calls.length, 66);
  const failed = await dispatch({ requestId: "test-00002", payload: { fail: true } });
  assert.equal(failed.json.ok, false);
  assert.ok(!failed.text.includes("private"));
  const downgraded = await pair([grant(plugin)], cookie);
  assert.equal((await dispatch({ requestId: "test-00003" })).status, 401);
  assert.equal((await request("/api/action", operation, downgraded.cookie)).status, 403);
  sync();
  assert.equal((await request("/api/refresh", { id: plugin.id }, downgraded.cookie)).status, 403);
  assert.equal(calls.length, 67);
  handlers.clear();
  sync(plugin);
  assert.deepEqual(status().plugins[0].actions, []);
  assert.throws(() => issue([grant(plugin, ["reserve"])]));
});

async function setupHTTPS(t, holdLogout) {
  const { bridge, port, ready, home, status } = await setup(t);
  const config = path.join(home, "openssl.cnf");
  fs.writeFileSync(config, "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=extensions\n" +
    "[dn]\nCN=mobile.test\n[extensions]\nsubjectAltName=DNS:mobile.test\n");
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-config", config, "-keyout", "test.key", "-out", "test.crt"],
    { cwd: home, stdio: "pipe", windowsHide: true });
  } catch (e) {
    if (e.code === "ENOENT") return t.skip("系统未安装 openssl，无法生成临时测试证书");
    throw e;
  }
  const cert = fs.readFileSync(path.join(home, "test.crt"));
  const key = fs.readFileSync(path.join(home, "test.key"));
  const proxy = https.createServer({ cert, key }, (req, res) => {
    const upstream = http.request({
      host: loopback, port, method: req.method, path: req.url, agent: false,
      headers: { ...req.headers, "x-forwarded-proto": "https" },
    }, async result => {
      if (req.url === "/api/logout" && holdLogout) await holdLogout;
      res.writeHead(result.statusCode, result.headers);
      result.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  t.after(() => { proxy.close(); proxy.closeAllConnections(); });
  const tlsPort = await listen(proxy);
  const origin = "https://mobile.test:" + tlsPort;
  bridge.command({ op: "configure", origin, port });
  await ready();
  const request = client({ port: tlsPort, origin, ca: cert });
  return { bridge, origin, request, status };
}

test("本机 HTTPS 代理保留来源信息，校验证书并完成配对、订阅、访问及撤权", { timeout: 20000 }, async t => {
  const fixture = await setupHTTPS(t);
  if (!fixture) return;
  const { bridge, origin, request, status } = fixture;
  const { pairing } = bridge.command({ op: "pair", grants: [grant(demo)] });
  const url = new URL(pairing.url);
  assert.equal(url.origin, origin);
  assert.equal(url.search, "");
  assert.equal((await request("/api/state")).status, 401);
  const { cookie, json } = await request("/api/pair", {
    token: new URLSearchParams(url.hash.slice(1)).get("pair"), name: "HTTPS",
  });
  assert.ok(cookie);
  assert.equal((await request(json.plugins[0].page, null, cookie)).status, 200);
  const stream = await request("/api/events", null, cookie);
  assert.deepEqual(await stream.event("state"), json);
  const renewed = bridge.command({ op: "pair", grants: [grant(demo)] }).pairing;
  const replacement = await request("/api/pair", {
    token: new URLSearchParams(new URL(renewed.url).hash.slice(1)).get("pair"), name: "改名的手机",
  }, cookie);
  assert.equal(replacement.status, 200);
  await stream.event("revoked");
  assert.equal(await stream.ended(), true);
  assert.equal((await request("/api/state", null, cookie)).status, 401);
  const current = await request("/api/events", null, replacement.cookie);
  assert.deepEqual(await current.event("state"), replacement.json);
  bridge.command({ op: "revoke", id: replacement.json.device.id });
  await current.event("revoked");
  assert.equal((await request(json.plugins[0].page, null, replacement.cookie)).status, 401);
  assert.equal(status().devices.length, 0);
});

test("HTTPS 延迟退出响应到重新配对之后，旧会话失效且新 Cookie 仍可使用", { timeout: 20000 }, async t => {
  const gate = Promise.withResolvers();
  const fixture = await setupHTTPS(t, gate.promise);
  if (!fixture) return;
  const { bridge, request, status } = fixture;
  // Two tabs share a single cookie. Apply Set-Cookie in response arrival order.
  let cookie;
  async function browser(url, body) {
    const response = await request(url, body, cookie);
    if (response.cookie !== undefined) cookie = response.cookie.endsWith("=") ? undefined : response.cookie;
    return response;
  }
  function pair() {
    const { pairing } = bridge.command({ op: "pair", grants: [grant(demo)] });
    const token = new URLSearchParams(new URL(pairing.url).hash.slice(1)).get("pair");
    return browser("/api/pair", { token, name: "手机" });
  }
  assert.equal((await pair()).status, 200);
  const oldCookie = cookie;
  const stream = await browser("/api/events");
  await stream.event("state");
  const pending = browser("/api/logout", {});
  let fresh;
  try {
    assert.deepEqual(await stream.event("revoked"), { reason: "logout" });
    assert.equal(await stream.ended(), true);
    assert.equal((await request("/api/state", null, oldCookie)).status, 401);
    fresh = await pair();
    assert.equal(fresh.status, 200);
    assert.notEqual(cookie, oldCookie);
    assert.equal((await browser("/api/state")).status, 200);
  } finally {
    gate.resolve();
  }
  const logout = await pending;
  assert.equal(logout.status, 200);
  const reload = await browser("/api/state");
  assert.equal(reload.status, 200);
  assert.deepEqual(reload.json.device, fresh.json.device);
  assert.equal(logout.headers["set-cookie"], undefined);
  assert.equal((await request("/api/state", null, oldCookie)).status, 401);
  assert.equal(status().devices.length, 1);
});

test("已配对设备即时变更操作和到期日，不更换二维码或丢失防重记录",async t=>{
  const charger=read(path.join(root,"packages/charger-monitor"));
  let calls=0;
  const {bridge,home,sync,pair,request,status,issue}=await setup(t,new Map([
    ["charger-monitor:reserve",async()=>{calls++;return {ok:true,outcome:"applied"}}]
  ]));
  sync(charger,demo);
  const initial=await pair([grant(charger)]), other=await pair([grant(demo)]);
  const {cookie,json:{device:{id}}}=initial;
  const stream=await request("/api/events",null,cookie);
  t.after(stream.close);
  await stream.event("state");
  issue([grant(demo)]);
  const before=status().pairing;
  const update=(grants,expiresAt)=>bridge.command({op:"updateDevice",id,grants,expiresAt});
  const action={id:charger.id,action:"reserve",payload:{},requestId:"first-queue"};
  const granted=[grant(charger,["reserve"])];
  assert.equal((await request("/api/action",action,cookie)).status,403);
  for(const invalid of [0,-1,NaN,Infinity,undefined,"2099"])
    assert.throws(()=>update(granted,invalid));
  assert.throws(()=>update([grant(charger,["launch"])],null));
  assert.throws(()=>update([{...granted[0],digest:"replaced"}],null));
  update(granted,null);
  const live=await stream.event("state");
  assert.deepEqual(live.plugins[0].actions,["reserve"]);
  assert.equal(live.device.expiresAt,null);
  assert.deepEqual(status().pairing,before);
  assert.deepEqual((await request("/api/state",null,other.cookie)).json,other.json);
  const extended=await request("/api/state",null,cookie);
  assert.match(extended.headers["set-cookie"][0],/HttpOnly; Secure; SameSite=Strict; Max-Age=31536000/);
  assert.equal((await request("/api/state",null,extended.cookie)).status,200);
  assert.equal((await request("/api/action",action,cookie)).status,200);
  const saved=createDevices(path.join(home,host.id));
  assert.deepEqual(saved.authenticate(cookie).grants,granted);
  assert.equal(saved.authenticate(cookie).expiresAt,null);
  const until=Date.now()+86400000;
  update([grant(charger)],until);
  assert.deepEqual((await stream.event("state")).plugins[0].actions,[]);
  assert.equal((await request("/api/action",{...action,requestId:"new-queue"},cookie)).status,403);
  assert.equal(status().devices.find(d=>d.id===id).expiresAt,until);
  update(granted,null);
  assert.equal((await request("/api/action",action,cookie)).status,409);
  assert.equal(calls,1);
  bridge.command({op:"revoke",id});
  assert.equal((await request("/api/state",null,extended.cookie)).status,401);
  assert.throws(()=>update(granted,null));
});

test("长期设备跨过默认三十天，更改期限和过期重启不能恢复访问",t=>{
  const dir=temporary(t);
  t.mock.timers.enable({apis:["Date"],now:1780000000000});
  const devices=createDevices(dir);
  devices.configure("https://mobile.test",17880);
  devices.issue([grant(demo)]);
  assert.equal(devices.pairing().expiresAt-Date.now(),120000);
  const {device,key}=devices.pair(devices.pairing().url.split("=")[1],"mock");
  const cookie=sessionCookie(key);
  devices.update(device.id,[grant(demo)],null,0);
  const longCookie=devices.renewal(cookie);
  t.mock.timers.tick(31*86400000);
  const restored=createDevices(dir);
  assert.equal(restored.authenticate(longCookie).id,device.id);
  assert.throws(()=>restored.update(device.id,[],null,0));
  restored.update(device.id,[],Date.now()+60000,1);
  assert.deepEqual(restored.authenticate(longCookie).grants,[]);
  t.mock.timers.tick(60000);
  assert.equal(restored.authenticate(cookie),null);
  assert.equal(createDevices(dir).authenticate(longCookie),null);
  assert.throws(()=>restored.update(device.id,[],null));
});

for (const scenario of ["unchanged","extend","other-plugin","other-action","other-device","rejected-edit",
  "drop","regrant","disable-enable","replace-restore","revoked","handler-error"]) {
  test("手机操作等待回执时核对本次授权 · "+scenario,{timeout:10000},async t=>{
    const plugin=read(path.join(root,scenario==="other-action"?"packages/maa":"packages/charger-monitor"));
    const action=plugin.id==="maa"?"setStage":"reserve";
    const ready=Promise.withResolvers(),finish=Promise.withResolvers();
    let calls=0;
    const handlers=new Map([[plugin.id+":"+action,async()=>{
      calls++;ready.resolve();await finish.promise;
      if(scenario==="handler-error")throw Error("private sample");
      return {ok:true,outcome:action==="reserve"?"applied":"queued"};
    }],["maa:launch",async()=>{throw Error("unexpected launch")}]]);
    const {bridge,sync,pair,request,status}=await setup(t,handlers);
    sync(plugin,demo);
    const grants=[grant(plugin,[action])];
    const {cookie,json:{device:{id,expiresAt}}}=await pair(grants);
    const operation={id:plugin.id,action,payload:{},requestId:"receipt-one"};
    const edit=(items=grants,expiry=expiresAt,device=id)=>
      bridge.command({op:"updateDevice",id:device,grants:items,expiresAt:expiry});
    const pending=request("/api/action",operation,cookie);
    await ready.promise;
    try {
      if(scenario==="unchanged")edit();
      if(scenario==="extend"||scenario==="handler-error")edit(grants,null);
      if(scenario==="other-plugin")edit([...grants,grant(demo)]);
      if(scenario==="other-action")edit([grant(plugin,["launch",action])]);
      if(scenario==="other-device")edit([],null,(await pair([grant(demo)])).json.device.id);
      if(scenario==="rejected-edit")assert.throws(()=>edit([],0));
      if(scenario==="drop"||scenario==="regrant")edit([grant(plugin)]);
      if(scenario==="regrant")edit();
      if(scenario==="disable-enable"){sync(demo);sync(plugin,demo)}
      if(scenario==="replace-restore"){sync({...plugin,digest:"v2"},demo);sync(plugin,demo)}
      if(scenario==="revoked")bridge.command({op:"revoke",id});
    } finally {finish.resolve()}
    const result=await pending;
    const denied=["drop","regrant","disable-enable","replace-restore"].includes(scenario);
    assert.equal(result.status,scenario==="revoked"?401:denied?403:200,result.text);
    if(denied)assert.match(result.json.error,/核对/);
    if(!denied&&scenario!=="revoked"){
      assert.equal(result.json.requestId,operation.requestId);
      assert.equal(result.json.ok,scenario!=="handler-error");
      if(result.json.ok)assert.equal(result.json.outcome,action==="reserve"?"applied":"queued");
      assert.doesNotMatch(result.text,/private sample/);
    }
    const duplicate=await request("/api/action",operation,cookie);
    assert.equal(duplicate.status,scenario==="revoked"?401:scenario==="drop"?403:409);
    assert.equal(calls,1);
    if(scenario==="extend")assert.equal(status().devices[0].expiresAt,null);
  });
}

for (const [operation, status] of [
  ["续期", 401], ["续期", 403], ["重连", 401], ["重连", 403],
  ["action", 401], ["refresh", 401], ["logout", 401], ["logout", 200],
  ["头图", 401], ["头图", 403],
]) {
  test("另一标签页重新配对后，旧" + operation + "的 " + status + " 不影响新设备", { timeout: 10000 }, async t => {
    const { bridge, pair, request } = await setup(t);
    if (operation === "头图") bridge.cover(webp);
    const first = await pair();
    let cookie = first.cookie, held = first.json.cover, stream, latest;
    const release = Promise.withResolvers(), received = Promise.withResolvers();
    const signs = [], images = [];
    const shown = Promise.withResolvers();
    const image = { hidden: true, dataset: {}, removeAttribute() { this.src = null; }, async decode() {} };
    const fallback = { toggleAttribute() { if (!image.hidden) shown.resolve(); } };

    // Each request keeps the cookie it started with. Delay delivery even if
    // the real browser would have cancelled the obsolete request already.
    t.mock.method(globalThis, "fetch", async (url, options) => {
      const sent = cookie, delayed = held === url;
      if (url === first.json.cover) images.push(options.signal);
      if (delayed) {
        held = null;
        if (status !== 200) await release.promise;
      }
      const result = await request(url, options.body && JSON.parse(options.body), sent,
        delayed && status === 403 ? { Origin: "https://other.test" } : undefined);
      if (delayed) {
        received.resolve(result.status);
        if (status === 200) await release.promise;
      }
      return new Response(result.bytes, { status: result.status, headers: result.headers });
    });
    const board = createClient({
      render(next, { connected } = {}) {
        latest = next;
        renderCover(image, fallback, "home", next.cover, connected, board.end);
      },
      clear() { renderCover(image, fallback, "out"); },
      status() {}, signedOut(reason) { signs.push(reason); },
    }, api, () => {
      const events = new EventEmitter();
      events.addEventListener = events.on;
      events.state = value => events.emit("state", { data: JSON.stringify(value) });
      events.close = () => { events.closed = true; events.source?.close(); };
      return stream = events;
    });
    t.after(() => { release.resolve(); board.end(); });
    async function open() {
      await board.connect();
      stream.source = await request("/api/events", null, cookie);
      stream.state(await stream.source.event("state"));
      assert.ok(board.online);
    }
    await open();
    let task;
    if (operation === "续期" || operation === "重连") {
      held = "/api/state";
      if (operation === "续期") stream.state({ ...latest, device: { ...latest.device, revision: 2 } });
      else task = board.resume();
    } else if (operation !== "头图") {
      held = "/api/" + operation;
      task = board.post(operation, { id: demo.id }).catch(error => error);
    }
    board.offline();
    if (status === 200) await received.promise;
    const second = await pair(undefined, cookie);
    assert.notEqual(second.json.device.id, first.json.device.id);
    cookie = second.cookie;
    await open();
    release.resolve();
    assert.equal(await received.promise, status);
    await task;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(latest.device.id, second.json.device.id);
    assert.deepEqual(signs, []);
    assert.ok(board.online && !stream.closed);
    if (operation === "头图") {
      assert.equal(second.json.cover, first.json.cover);
      assert.equal(images.length, 2);
      assert.ok(images[0].aborted);
      await shown.promise;
      assert.equal(image.hidden, false);
    }
  });
}
