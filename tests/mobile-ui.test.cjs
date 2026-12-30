const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { api, createClient, frameRequest, sampleLabel } = require("../packages/flyos-mobile/ui/app.js");

test("刷新和历史数据提示保留成功时间，首次失败不显示虚构时间", () => {
  const updatedAt = Date.now();
  const stamp = sampleLabel({ updatedAt, status: "ready" });
  assert.match(stamp, /^更新于 /);
  assert.equal(sampleLabel({ updatedAt, status: "refreshing" }), "正在刷新 · " + stamp);
  const error = "刷新失败，当前为历史数据";
  assert.equal(sampleLabel({ updatedAt, status: "stale", error }), error + " · " + stamp);
  assert.equal(sampleLabel({ updatedAt: null, status: "error", error: "数据暂不可用" }), "数据暂不可用");
});

function setup(t, respond) {
  const snapshots = [], statuses = [], reasons = [], streams = [], requests = [];
  const view = {
    render: value => snapshots.push(value),
    status: value => statuses.push(value),
    signedOut: reason => reasons.push(reason),
  };
  const client = createClient(view, async (endpoint, body) => {
    requests.push([endpoint, body]);
    return respond(endpoint, body);
  }, () => {
    const stream = new EventEmitter();
    stream.addEventListener = stream.on;
    stream.close = () => { stream.closed = true; };
    stream.state = value => stream.emit("state", { data: JSON.stringify(value) });
    streams.push(stream);
    return stream;
  });
  t.after(() => client.end());
  return { client, snapshots, statuses, reasons, streams, requests };
}

test("pair once, render the cached sample before the stream opens and clear on revocation", async t => {
  const sample = { device: { name: "手机" }, plugins: [{ id: "demo", updatedAt: 123, data: { value: 1 } }] };
  const { client, snapshots, streams, requests, reasons } = setup(t, () => sample);
  const pair = { token: "one-time", name: "手机" };
  await client.connect(pair);
  assert.deepEqual(snapshots, [sample]);
  assert.equal(client.online, false);
  const stream = streams[0];
  stream.state(sample);
  assert.equal(client.online, true);
  await client.post("refresh", { id: "demo" });
  stream.state({ device: sample.device, plugins: [] });
  assert.deepEqual(snapshots.at(-1).plugins, []);
  stream.emit("revoked");
  assert.match(reasons.at(-1), /撤销/);
  assert.equal(client.online, false);
  assert.equal(stream.closed, true);
  stream.state(sample);
  await client.resume();
  assert.deepEqual(snapshots.at(-1).plugins, []);
  assert.deepEqual(requests, [["pair", pair], ["refresh", { id: "demo" }]]);
});

for (const first of ["SSE", "HTTP"]) {
  test("主动退出时" + first + "先返回也只提示一次已退出登录", async t => {
    const response = Promise.withResolvers();
    const { client, streams, reasons } = setup(t, endpoint => endpoint === "logout" ? response.promise : {});
    await client.connect();
    const stream = streams[0];
    stream.state({});
    const pending = client.post("logout", {});
    const confirm = () => stream.emit("revoked", { data: JSON.stringify({ reason: "logout" }) });
    if (first === "SSE") confirm();
    response.resolve({ ok: true });
    assert.deepEqual(await pending, { ok: true });
    if (first === "HTTP") confirm();
    assert.deepEqual(reasons, ["已退出登录。"]);
    assert.equal(stream.closed, true);
  });
}

test("退出通知后立即重新配对，迟到的退出响应不会关闭新连接", async t => {
  const response = Promise.withResolvers();
  const { client, streams, reasons, snapshots } = setup(t, endpoint =>
    endpoint === "logout" ? response.promise : {});
  await client.connect();
  streams[0].state({});
  const pending = client.post("logout", {});
  streams[0].emit("revoked", { data: JSON.stringify({ reason: "logout" }) });
  await client.connect({ token: "new-code", name: "手机" });
  streams[1].state({ version: 1 });
  response.resolve({ ok: true });
  await pending;
  assert.equal(client.online, true);
  streams[1].state({ version: 2 });
  assert.deepEqual(snapshots.at(-1), { version: 2 });
  assert.deepEqual(reasons, ["已退出登录。"]);
});

test("旧页面区分重新配对、电脑撤权和登录过期，旧版事件也能清屏", async t => {
  const { client, streams, reasons } = setup(t, () => ({}));
  for (const [reason, message] of [["replaced", /重新配对。检查登录状态/],
    ["revoked", /电脑已撤销授权/], ["expired", /登录已过期/], [undefined, /撤销/]]) {
    await client.connect();
    const stream = streams.at(-1);
    stream.state({});
    stream.emit("revoked", { data: JSON.stringify({ reason }) });
    assert.match(reasons.at(-1), message);
    assert.equal(client.online, false);
    assert.equal(stream.closed, true);
  }
});

test("after a lost action response, refresh state without replaying any operation", async t => {
  const action = Promise.withResolvers();
  const { client, snapshots, statuses, streams, requests } = setup(t, endpoint =>
    endpoint === "action" ? action.promise : { version: 2 });
  await client.connect();
  streams[0].state({ version: 1 });
  const pending = client.post("action", { id: "charger-monitor", action: "reserve", requestId: "request1" });
  streams[0].onerror();
  assert.equal(statuses.at(-1), "offline");
  assert.equal(streams[0].closed, true);
  await assert.rejects(client.post("refresh", { id: "demo" }), /离线/);
  await client.resume();
  assert.equal(client.online, false);
  streams[1].state({ version: 3 });
  action.resolve({ ok: true });
  await assert.rejects(pending, /不会自动重试/);
  streams[0].emit("revoked");
  streams[0].state({ version: 0 });
  assert.equal(client.online, true);
  assert.deepEqual(snapshots.at(-1), { version: 3 });
  assert.deepEqual(requests.map(([name]) => name), ["state", "action", "state"]);
});

test("ping extends the timeout, then a missed heartbeat forces reauthentication", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let authorized = true;
  const { client, streams, requests, reasons } = setup(t, () => {
    if (authorized) return {};
    throw Object.assign(Error("登录已失效"), { status: 401 });
  });
  await client.connect();
  streams[0].state({});
  t.mock.timers.tick(20_000);
  streams[0].emit("ping");
  t.mock.timers.tick(10_000);
  assert.equal(client.online, true);
  authorized = false;
  t.mock.timers.tick(15_000);
  assert.equal(client.online, false);
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(reasons.at(-1), /登录已失效/);
  t.mock.timers.tick(60_000);
  assert.deepEqual(requests.map(([name]) => name), ["state", "state"]);
});

test("a late snapshot cannot restore access after logout", async t => {
  const late = Promise.withResolvers();
  const { client, snapshots, streams } = setup(t, () => late.promise);
  const pending = client.connect();
  client.end();
  late.resolve({ device: { name: "旧授权" }, plugins: [] });
  await pending;
  assert.deepEqual(snapshots, []);
  assert.deepEqual(streams, []);
});

test("only the registered sandbox can request its own authorized actions", () => {
  const source = {};
  const card = { frame: { contentWindow: source }, plugin: { id: "maa", actions: ["setStage"] } };
  const cards = new Map([["maa", card]]);
  const data = { type: "fly:action", id: "other", action: "setStage", requestId: "request_1", payload: { stage: "示例" } };
  const event = { origin: "null", source, data };
  const msg = frameRequest(cards, event);
  assert.equal(msg.card.plugin.id, "maa");
  assert.equal(msg.id, undefined);
  assert.equal(msg.action, "setStage");
  assert.equal(frameRequest(cards, { ...event, origin: "https://elsewhere.invalid" }), undefined);
  assert.equal(frameRequest(cards, { ...event, source: {} }), undefined);
  for (const change of [
    { action: "reserve" }, { requestId: "x" }, { payload: [] },
    { payload: { text: "字".repeat(3000) } }, { type: "fly:run" },
  ]) assert.equal(frameRequest(cards, { ...event, data: { ...data, ...change } }), undefined);
  const resize = height => frameRequest(cards, { ...event, data: { type: "fly:resize", height } });
  assert.equal(resize(10000).height, 480);
  assert.equal(resize(-1).height, 90);
  assert.equal(resize(NaN), undefined);
  cards.clear();
  assert.equal(frameRequest(cards, event), undefined);
});

test("send credentials only to the same origin and require a matching action receipt", async t => {
  const payload = { requestId: "example_1" };
  let result = { ok: true, requestId: payload.requestId };
  t.mock.method(globalThis, "fetch", async (path, options) => {
    assert.equal(path, "/api/action");
    assert.equal(options.method, "POST");
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(options.body), payload);
    return Response.json(result);
  });
  assert.deepEqual(await api("action", payload), result);
  result = { ok: true, requestId: "different" };
  await assert.rejects(api("action", payload), /回执无效/);
  result = { ok: false, error: "未确认成功" };
  await assert.rejects(api("action", payload), /未确认成功/);
});

function coverView(t){
  const {renderCover}=require("../packages/flyos-mobile/ui/app.js");
  const requests=[],streams=[];
  const a="/api/cover/11111111-1111-1111-1111-111111111111.webp";
  const b=a.replaceAll("1","2");
  let url=null;
  const image={
    hidden:true,complete:true,naturalWidth:0,
    getAttribute:()=>url,
    removeAttribute(){url=null;this.complete=true;this.naturalWidth=0},
    set src(value){requests.push(value);url=value;this.complete=false;this.naturalWidth=0},
    finish(ok){this.complete=true;this.naturalWidth=ok?640:0;this[ok?"onload":"onerror"]?.()}
  };
  const fallback={hidden:false,toggleAttribute(key,hidden){assert.equal(key,"hidden");this.hidden=hidden}};
  let snapshot={cover:a};
  const client=createClient({
    render(next,{connected}={}){renderCover(image,fallback,"home",next.cover,connected)},
    status(){},signedOut(){renderCover(image,fallback,"out")}
  },async endpoint=>{assert.equal(endpoint,"state");return snapshot},()=>{
    const stream=new EventEmitter();
    stream.addEventListener=stream.on;
    stream.close=()=>{};
    streams.push(stream);
    return stream;
  });
  t.after(()=>client.end());
  return {a,b,client,image,fallback,requests,
    update(cover){snapshot={cover};streams.at(-1).emit("state",{data:JSON.stringify(snapshot)})},
    revoke:()=>streams.at(-1).emit("revoked"),
    navigate:tab=>renderCover(image,fallback,tab,snapshot.cover)};
}
test("手机头图首次失败后重连补载同一版本，连续状态推送和已加载图片不重复取图",async t=>{
  const {client,a,image,fallback,requests,update}=coverView(t);
  await client.connect();
  update(a);
  image.finish(false);
  assert.ok(image.hidden&&!fallback.hidden);
  for(let n=0;n<10;n++)update(a);
  assert.deepEqual(requests,[a]);
  client.offline();await client.resume();
  assert.deepEqual(requests,[a,a]);
  update(a);image.finish(true);
  assert.ok(!image.hidden&&fallback.hidden);
  await client.resume();update(a);
  assert.deepEqual(requests,[a,a]);
});
test("手机头图重连快照先到，原请求随后失败才补载，迟到回调不影响补载",async t=>{
  const {client,a,image,fallback,requests,update}=coverView(t);
  await client.connect();
  const {onload,onerror}=image;
  client.offline();await client.resume();
  update(a);
  assert.deepEqual(requests,[a]);
  image.finish(false);
  assert.deepEqual(requests,[a,a]);
  onerror();onload();
  assert.ok(image.hidden&&!fallback.hidden);
  image.finish(true);
  assert.ok(!image.hidden&&fallback.hidden);
  assert.deepEqual(requests,[a,a]);
});
test("手机头图加载期间多次重连只补载一次，再失败须等下一次重连",async t=>{
  const {client,a,image,fallback,requests,update}=coverView(t);
  await client.connect();
  await client.resume();await client.resume();
  assert.deepEqual(requests,[a]);
  image.finish(false);
  assert.deepEqual(requests,[a,a]);
  image.finish(false);
  for(let n=0;n<10;n++)update(a);
  assert.ok(image.hidden&&!fallback.hidden);
  assert.deepEqual(requests,[a,a]);
  await client.resume();
  assert.deepEqual(requests,[a,a,a]);
});
test("手机头图跨重连加载成功时沿用原请求",async t=>{
  const {client,a,image,fallback,requests,update}=coverView(t);
  await client.connect();
  await client.resume();
  const lateError=image.onerror;
  image.finish(true);
  lateError();update(a);
  await client.resume();
  assert.ok(!image.hidden&&fallback.hidden);
  assert.deepEqual(requests,[a]);
});
test("等待补载时换图、离开首页、关闭共享或撤权，旧回调不能重试或恢复头图",async t=>{
  const {client,a,b,image,fallback,requests,update,navigate,revoke}=coverView(t);
  await client.connect();
  async function invalidate(change,src,hideFallback){
    await client.resume();
    const {onload,onerror}=image;
    change();
    onerror();onload();
    assert.equal(image.getAttribute("src"),src);
    assert.ok(image.hidden);
    assert.equal(fallback.hidden,hideFallback);
  }
  await invalidate(()=>update(b),b,false);
  await invalidate(()=>navigate("device"),null,true);
  navigate("home");
  await invalidate(()=>update(null),null,false);
  update(a);
  await invalidate(revoke,null,true);
  assert.deepEqual(requests,[a,b,b,a]);
});
test("手机头图换版、离开首页和撤权后，旧图片回调不能恢复显示",async t=>{
  const {a,b,client,image,fallback,requests,update,navigate}=coverView(t);
  await client.connect();
  const old=image.onload;
  update(b);image.finish(false);old();
  assert.ok(image.hidden&&!fallback.hidden);
  await client.resume();image.finish(true);
  const completed=image.onload;
  navigate("device");completed();
  assert.ok(image.hidden&&fallback.hidden);
  navigate("home");image.finish(true);
  update(null);completed();
  assert.ok(image.hidden&&!fallback.hidden);
  update("https://example.invalid/private.webp");
  assert.deepEqual(requests,[a,b,b,b]);
  update(a);
  const pending=image.onload;
  client.end();pending();
  assert.equal(image.getAttribute("src"),null);
  assert.ok(image.hidden);
});
