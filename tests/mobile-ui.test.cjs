const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const vm = require("node:vm");
const { api, createClient, frameData, frameRequest, quickActions, sampleLabel } = require("../packages/flyos-mobile/ui/app.js");

test("刷新和历史数据提示保留成功时间，首次失败不显示虚构时间", () => {
  const updatedAt = Date.now();
  const stamp = sampleLabel({ updatedAt, status: "ready" });
  assert.match(stamp, /^更新于 /);
  assert.equal(sampleLabel({ updatedAt, status: "refreshing" }), "正在刷新 · " + stamp);
  const error = "刷新失败，当前为历史数据";
  assert.equal(sampleLabel({ updatedAt, status: "stale", error }), error + " · " + stamp);
  assert.equal(sampleLabel({ updatedAt: null, status: "error", error: "数据暂不可用" }), "数据暂不可用");
});

function setup(t, respond, monoNow = () => 0) {
  const snapshots = [], statuses = [], reasons = [], streams = [], requests = [];
  const view = {
    render: value => snapshots.push(value),
    status: value => statuses.push(value),
    signedOut: reason => reasons.push(reason),
  };
  const client = createClient(view, async (endpoint, body, syncClock) => {
    requests.push([endpoint, body]);
    return respond(endpoint, body, syncClock);
  }, () => {
    const stream = new EventEmitter();
    stream.addEventListener = stream.on;
    stream.close = () => { stream.closed = true; };
    stream.state = value => stream.emit("state", { data: JSON.stringify(value) });
    streams.push(stream);
    return stream;
  }, monoNow);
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

const settled = () => new Promise(resolve => setImmediate(resolve));

function coverView(t) {
  const { renderCover } = require("../packages/flyos-mobile/ui/app.js");
  const a = "/api/cover/11111111-1111-1111-1111-111111111111.webp";
  const b = a.replaceAll("1", "2");
  const requests = [], responses = [], streams = [], reasons = [], reads = [], posts = [];
  const snapshot = { cover: a, device: { revision: 1 }, plugins: [] };
  const held = new Map();
  function hold(endpoint) {
    const response = Promise.withResolvers();
    held.set("/api/" + endpoint, response.promise);
    return status => response.resolve(Response.json({ error: "模拟拒绝" }, { status }));
  }
  let stateStatus = 200;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const pending = held.get(url);
    held.delete(url);
    if (url === "/api/state") {
      reads.push(stateStatus);
      if (pending) return pending;
      return stateStatus === 200 ? Response.json(snapshot) : new Response(null, { status: stateStatus });
    }
    if (url === "/api/action" || url === "/api/refresh" || url === "/api/logout") {
      posts.push(url);
      if (pending) return pending;
      return Response.json({ error: "未授权此操作" }, { status: 403 });
    }
    requests.push(url);
    const response = Promise.withResolvers();
    responses.push({ ...response, options });
    // Even cancelled fetches may settle later in this mock.
    return response.promise;
  });
  const created = t.mock.method(URL, "createObjectURL");
  const revoked = t.mock.method(URL, "revokeObjectURL");
  const image = {
    hidden: true, dataset: {}, src: null,
    removeAttribute(name) { assert.equal(name, "src"); this.src = null; },
    decode() { this.decoding = Promise.withResolvers(); return this.decoding.promise; },
  };
  const fallback = { hidden: false, toggleAttribute(key, hidden) { assert.equal(key, "hidden"); this.hidden = hidden; } };
  const client = createClient({
    render(next, { connected } = {}) { renderCover(image, fallback, "home", next.cover, connected, client.end); },
    status() {},
    signedOut(reason) { reasons.push(reason); renderCover(image, fallback, "out"); },
  }, api, () => {
    const stream = new EventEmitter();
    stream.addEventListener = stream.on;
    stream.close = () => { stream.closed = true; };
    streams.push(stream);
    return stream;
  });
  t.after(() => {
    client.end();
    assert.deepEqual(revoked.mock.calls.map(call => call.arguments[0]), created.mock.calls.map(call => call.result));
  });
  async function respond(status) {
    const response = responses.shift();
    if (status === "network") response.reject(Error("网络中断"));
    else response.resolve(new Response(null, { status }));
    await settled();
  }
  async function load() {
    await respond(200);
    assert.match(image.src, /^blob:/);
    image.decoding.resolve();
    await settled();
  }
  return { a, b, client, image, fallback, requests, responses, streams, reasons, reads, posts, respond, load, hold,
    stateStatus(status) { stateStatus = status; },
    update(cover, revision = 1) {
      snapshot.cover = cover;
      snapshot.device.revision = revision;
      streams.at(-1).emit("state", { data: JSON.stringify(snapshot) });
    },
    revoke: () => streams.at(-1).emit("revoked"),
    navigate: tab => renderCover(image, fallback, tab, snapshot.cover, false, client.end),
  };
}

test("手机头图首次失败后重连补载同一版本，连续状态推送和已加载图片不重复取图", async t => {
  const { client, a, image, fallback, requests, update, respond, load } = coverView(t);
  await client.connect();
  update(a);
  await respond(503);
  assert.ok(image.hidden && !fallback.hidden);
  for (let n = 0; n < 10; n++) update(a);
  assert.deepEqual(requests, [a]);
  client.offline();
  await client.resume();
  assert.deepEqual(requests, [a, a]);
  update(a);
  await load();
  assert.ok(!image.hidden && fallback.hidden);
  await client.resume();
  update(a);
  assert.deepEqual(requests, [a, a]);
});

test("手机头图重连快照先到，原请求随后解码失败才补载", async t => {
  const { client, a, image, fallback, requests, update, respond, load } = coverView(t);
  await client.connect();
  await respond(200);
  const original = image.decoding;
  client.offline();
  await client.resume();
  update(a);
  assert.deepEqual(requests, [a]);
  original.reject(Error("解码失败"));
  await settled();
  assert.deepEqual(requests, [a, a]);
  assert.ok(image.hidden && !fallback.hidden);
  await load();
  assert.ok(!image.hidden && fallback.hidden);
  assert.deepEqual(requests, [a, a]);
});

test("手机头图加载期间多次重连只补载一次，再失败须等下一次重连", async t => {
  const { client, a, image, fallback, requests, update, respond } = coverView(t);
  await client.connect();
  await client.resume();
  await client.resume();
  assert.deepEqual(requests, [a]);
  await respond(503);
  assert.deepEqual(requests, [a, a]);
  await respond("network");
  for (let n = 0; n < 10; n++) update(a);
  assert.ok(image.hidden && !fallback.hidden);
  assert.deepEqual(requests, [a, a]);
  await client.resume();
  assert.deepEqual(requests, [a, a, a]);
});

test("手机头图跨重连加载成功时沿用原请求", async t => {
  const { client, a, image, fallback, requests, update, load } = coverView(t);
  await client.connect();
  await client.resume();
  await load();
  update(a);
  await client.resume();
  assert.ok(!image.hidden && fallback.hidden);
  assert.deepEqual(requests, [a]);
});

test("等待补载时换图、离开首页、关闭共享或撤权，旧解码不能重试或恢复头图", async t => {
  const { client, a, b, image, fallback, requests, update, navigate, revoke, respond } = coverView(t);
  await client.connect();
  async function invalidate(change, artwork, hideFallback) {
    await respond(200);
    await client.resume();
    const old = image.decoding;
    change();
    old.reject(Error("旧图解码失败"));
    await settled();
    assert.equal(image.dataset.artwork, artwork);
    assert.equal(image.src, null);
    assert.ok(image.hidden);
    assert.equal(fallback.hidden, hideFallback);
  }
  await invalidate(() => update(b), b, false);
  await invalidate(() => navigate("device"), undefined, true);
  navigate("home");
  await invalidate(() => update(null), undefined, false);
  update(a);
  await invalidate(revoke, undefined, true);
  assert.deepEqual(requests, [a, b, b, a]);
});

test("手机头图换版、离开首页和撤权后，旧图片回调不能恢复显示", async t => {
  const { a, b, client, image, fallback, requests, update, navigate, respond, load } = coverView(t);
  await client.connect();
  await respond(200);
  const old = image.decoding;
  update(b);
  await respond(503);
  old.resolve();
  await settled();
  assert.ok(image.hidden && !fallback.hidden);
  await client.resume();
  await load();
  navigate("device");
  assert.ok(image.hidden && fallback.hidden);
  navigate("home");
  await load();
  update(null);
  assert.ok(image.hidden && !fallback.hidden);
  update("https://example.invalid/private.webp");
  assert.deepEqual(requests, [a, b, b, b]);
  update(a);
  await respond(200);
  client.end();
  image.decoding.resolve();
  await settled();
  assert.equal(image.src, null);
  assert.ok(image.hidden);
});

for (const mode of ["续期", "重连", "原图"]) {
  for (const status of [401, 403]) {
    test("手机头图已登记补载，" + mode + "返回 " + status + " 立即退出且不再取图", async t => {
      const { client, a, image, fallback, requests, responses, streams, reads, reasons, stateStatus, update, respond } = coverView(t);
      await client.connect();
      update(a);
      client.offline();
      await client.resume();
      update(a);
      const stream = streams.at(-1);
      const { signal, credentials, redirect, cache } = responses[0].options;
      assert.deepEqual([credentials, redirect, cache], ["same-origin", "error", "no-store"]);
      if (mode === "原图") await respond(status);
      else {
        stateStatus(status);
        if (mode === "续期") update(a, 2);
        else { client.offline(); await client.resume(); }
        await settled();
        assert.equal(signal.aborted, true);
        await respond(503);
      }
      assert.equal(client.online, false);
      assert.equal(stream.closed, true);
      assert.equal(reasons.length, 1);
      assert.match(reasons[0], /登录已失效/);
      update(a);
      await client.resume();
      assert.deepEqual(reads, mode === "原图" ? [200, 200] : [200, 200, status]);
      assert.deepEqual(requests, [a]);
      assert.equal(image.src, null);
      assert.ok(image.hidden && fallback.hidden);
    });
  }
}

test("手机状态续期被拒绝时立即隐藏已显示的头图", async t => {
  const { client, a, image, update, stateStatus, load } = coverView(t);
  await client.connect();
  await load();
  assert.equal(image.hidden, false);
  stateStatus(403);
  update(a, 2);
  await settled();
  assert.equal(image.src, null);
  assert.ok(image.hidden && !client.online);
});

test("手机状态续期暂时失败仍允许重连，已显示的头图不重载", async t => {
  const { client, a, image, requests, update, stateStatus, reasons, load } = coverView(t);
  await client.connect();
  await load();
  stateStatus(503);
  update(a, 2);
  await settled();
  assert.ok(!client.online && !image.hidden);
  stateStatus(200);
  await client.resume();
  update(a, 2);
  assert.ok(client.online && !image.hidden);
  assert.deepEqual(reasons, []);
  assert.deepEqual(requests, [a]);
});

test("旧图迟到的授权拒绝不能关闭新会话或清掉新图", async t => {
  const { client, a, image, requests, update, respond, load } = coverView(t);
  await client.connect();
  client.end();
  await client.connect();
  update(a);
  await respond(401);
  await load();
  assert.ok(client.online && !image.hidden);
  assert.deepEqual(requests, [a, a]);
});

test("手机单项操作和刷新被拒绝时保留登录态与头图，不重发业务请求", async t => {
  const { client, a, image, requests, reasons, reads, posts, update, load } = coverView(t);
  await client.connect();
  update(a);
  await load();
  for (const endpoint of ["action", "refresh"]) {
    await assert.rejects(client.post(endpoint, { id: "demo" }), { status: 403, message: "未授权此操作" });
    assert.ok(client.online && !image.hidden);
  }
  assert.deepEqual(reasons, []);
  assert.deepEqual(requests, [a]);
  assert.deepEqual(reads, [200]);
  assert.deepEqual(posts, ["/api/action", "/api/refresh"]);
});

for (const mode of ["续期时断线", "重连时再次断线", "两次重连重叠"]) {
  for (const status of [401, 403]) {
    test(mode + "，同一会话迟到的 " + status + " 仍须退出并取消头图补载", async t => {
      const { client, a, image, requests, responses, streams, reads, reasons, update, hold, respond } = coverView(t);
      await client.connect();
      await client.resume();
      update(a);
      const release = hold("state");
      let reconnect;
      if (mode === "续期时断线") {
        update(a, 2);
        streams.at(-1).onerror();
      } else {
        streams.at(-1).onerror();
        reconnect = client.resume();
        if (mode === "重连时再次断线") client.offline();
        else { await client.resume(); update(a); }
      }
      const count = reads.length;
      release(status);
      await reconnect;
      await settled();
      assert.equal(reasons.length, 1);
      assert.match(reasons[0], /登录已失效/);
      assert.ok(streams.at(-1).closed && !client.online);
      assert.equal(responses[0].options.signal.aborted, true);
      await respond(503);
      await client.resume();
      assert.equal(reads.length, count);
      assert.deepEqual(requests, [a]);
      assert.ok(image.hidden && !image.src);
    });
  }
}

for (const endpoint of ["action", "refresh", "logout"]) {
  test(endpoint + " 的 401 在重新联网后到达仍清屏，不重发请求", async t => {
    const { client, a, image, posts, reasons, update, load, hold } = coverView(t);
    await client.connect();
    update(a);
    await load();
    const release = hold(endpoint);
    const pending = client.post(endpoint, {});
    client.offline();
    await client.resume();
    update(a);
    release(401);
    await assert.rejects(pending, { status: 401 });
    assert.ok(!client.online && image.hidden && !image.src);
    assert.deepEqual(posts, ["/api/" + endpoint]);
    assert.equal(reasons.length, 1);
  });
}

test("断线期间迟到的单项 403 不影响重新联网的会话和头图", async t => {
  const { client, a, image, reasons, update, load, hold } = coverView(t);
  await client.connect();
  update(a);
  await load();
  for (const endpoint of ["action", "refresh"]) {
    const release = hold(endpoint);
    const pending = client.post(endpoint, {});
    client.offline();
    await client.resume();
    update(a);
    release(403);
    await assert.rejects(pending, { status: 403 });
    assert.ok(client.online && !image.hidden);
  }
  assert.deepEqual(reasons, []);
});

for (const rePair of [false, true]) {
  test((rePair ? "重新配对" : "退出后检查登录") + "隔离旧续期、重连、操作拒绝和退出成功", async t => {
    const renewal = Promise.withResolvers(), reconnect = Promise.withResolvers();
    const action = Promise.withResolvers(), logout = Promise.withResolvers();
    const held = [renewal, reconnect];
    const { client, streams, reasons } = setup(t, endpoint => {
      if (endpoint === "action") return action.promise;
      if (endpoint === "logout") return logout.promise;
      if (endpoint === "state" && streams.length && held.length) return held.shift().promise;
      return { device: { revision: 1 } };
    });
    await client.connect();
    streams[0].state({ device: { revision: 2 } });
    const oldAction = client.post("action", {}), oldLogout = client.post("logout", {});
    const oldConnect = client.resume();
    if (!rePair) client.end("已退出");
    await client.connect(rePair ? { token: "new-code", name: "手机" } : undefined);
    streams.at(-1).state({ device: { revision: 1 } });
    renewal.reject(Object.assign(Error(), { status: 401 }));
    reconnect.reject(Object.assign(Error(), { status: 403 }));
    action.reject(Object.assign(Error(), { status: 401 }));
    logout.resolve({ ok: true });
    await assert.rejects(oldAction, /不会自动重试/);
    await Promise.all([oldConnect, oldLogout]);
    assert.ok(client.online && !streams.at(-1).closed);
    assert.deepEqual(reasons, rePair ? [] : ["已退出"]);
  });
}

for (const skew of [-600_000, 600_000]) {
  test("手机时钟偏差 " + skew / 1000 + " 秒，卡片重建时按宿主时钟计算快照年龄", async t => {
    const at = 1_800_000_000_000;
    t.mock.timers.enable({ apis: ["Date"], now: at + skew });
    const sample = { device: { revision: 1 }, plugins: [{ data: { now: at / 1000 }, updatedAt: at, actions: [] }] };
    let hostTime = at, mono = 0;
    t.mock.method(globalThis, "fetch", async () => Response.json(sample, {
      headers: { "X-Flyos-Now": String(hostTime) },
    }));
    const { client, streams, snapshots } = setup(t, api, () => mono);
    await client.connect();
    streams[0].state(sample);
    assert.deepEqual(snapshots[0], sample);
    const message = (status, detail) => frameData({ plugin: { ...sample.plugins[0], status }, detail }, client);
    assert.equal(message("ready", false).now, at);
    t.mock.timers.tick(420_000);
    mono += 420_000;
    for (const status of ["ready", "stale", "refreshing"]) {
      const msg = message(status, true);
      assert.equal(msg.type, "fly:data");
      assert.equal(msg.now - msg.updatedAt, 420_000);
      assert.equal(msg.data.now, at / 1000);
    }
    hostTime = at + 425_000;
    streams[0].emit("ping", { data: JSON.stringify({ now: hostTime }) });
    t.mock.timers.tick(1000);
    mono += 1000;
    assert.equal(message("ready", false).now, hostTime + 1000);
    hostTime += 2000;
    client.offline();
    await client.resume();
    streams[0].emit("ping", { data: JSON.stringify({ now: at }) });
    assert.equal(message("stale", true).now, hostTime);
  });
}

for (const jump of [-600_000, 600_000]) {
  for (const source of ["ping", "http"]) {
    test("系统时间调整 " + jump / 1000 + " 秒，卡片按单调时间推进并接受新的 " + source + " 校时", async t => {
      const at = 1_800_000_000_000, age = jump < 0 ? 900_000 : 120_000;
      t.mock.timers.enable({ apis: ["Date"], now: at + age - jump });
      let mono = 100;
      const late = Promise.withResolvers();
      const sample = { device: { id: "A" }, plugins: [] };
      const reply = (result, ms) => Response.json(result, { headers: { "X-Flyos-Now": String(at + ms) } });
      t.mock.method(globalThis, "fetch", async url => {
        if (url === "/api/state") return reply(sample, age);
        if (url === "/api/refresh") return late.promise;
        return reply({ ok: true, requestId: "new" }, age + 5000);
      });
      const { client, streams } = setup(t, api, () => mono);
      await client.connect();
      streams[0].state(sample);
      const elapsed = () => frameData({ detail: true, plugin: { status: "stale", updatedAt: at } }, client).now - at;
      const pending = client.post("refresh", {});
      t.mock.timers.setTime(at + age);
      mono += 16.75;
      streams[0].state(sample);
      assert.equal(elapsed(), age + 17);
      if (source === "ping") streams[0].emit("ping", { data: JSON.stringify({ now: at + age + 5000 }) });
      else await client.post("action", { requestId: "new" });
      assert.equal(elapsed(), age + 5000);
      mono += 1000;
      late.resolve(reply({ ok: true }, age - 10_000));
      await pending;
      assert.equal(elapsed(), age + 6000);
    });
  }
}

test("未同步时钟时省略卡片时间，旧版和无效心跳不覆盖有效时钟", async t => {
  const at = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: at });
  const { client, streams } = setup(t, () => ({}));
  await client.connect();
  const message = () => frameData({ plugin: { actions: [] } }, client);
  assert.equal(message().now, undefined);
  streams[0].emit("ping", { data: JSON.stringify({ now: at + 10 }) });
  for (const data of ["{}", "bad", '{"now":null}', '{"now":-1}']) streams[0].emit("ping", { data });
  assert.equal(message().now, at + 10);
  await client.connect({ token: "new-code", name: "手机" });
  assert.equal(message().now, undefined);
});

for (const status of [200, 400, 401, 503]) {
  test("配对时断线和恢复不抢先重读原凭据，保留配对结果 " + status, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pairing = Promise.withResolvers();
    const a = { device: { id: "A" } }, b = { device: { id: "B" } };
    const { client, streams, reasons, requests, snapshots } = setup(t, endpoint =>
      endpoint === "pair" ? pairing.promise : a);
    await client.connect();
    streams[0].state(a);
    const pending = client.connect({ token: "test", name: "手机" });
    client.offline();
    t.mock.timers.tick(30_000);
    await client.resume();
    await client.connect();
    const reason = "配对请求失败 " + status;
    if (status === 200) pairing.resolve(b);
    else pairing.reject(Object.assign(Error(reason), { status }));
    await pending;
    t.mock.timers.tick(1000);
    if (status === 200) {
      streams.at(-1).state(b);
      assert.ok(client.online);
      assert.deepEqual(reasons, []);
      assert.deepEqual(snapshots.at(-1), b);
    } else {
      await client.resume();
      assert.deepEqual(reasons, [reason + "。"]);
      assert.equal(client.online, false);
    }
    assert.deepEqual(requests.map(([endpoint]) => endpoint), ["state", "pair"]);
  });
}

for (const status of [401, 403]) {
  test("开始配对前未带凭据的请求迟到 " + status + " 不影响已配对设备", async t => {
    const initial = Promise.withResolvers(), paired = { device: { id: "B" } };
    const { client, streams, reasons } = setup(t, endpoint => endpoint === "pair" ? paired : initial.promise);
    const pending = client.connect();
    await client.connect({ token: "test", name: "手机" });
    streams[0].state(paired);
    initial.reject(Object.assign(Error(), { status }));
    await pending;
    assert.ok(client.online && !streams[0].closed);
    assert.deepEqual(reasons, []);
  });
}

test("配对响应中断时提示先检查登录状态，不自动读取旧凭据", async t => {
  const { client, requests, reasons } = setup(t, () => { throw Error("断网"); });
  await client.connect({ token: "test", name: "手机" });
  await client.resume();
  assert.match(reasons[0], /配对结果未确认/);
  assert.deepEqual(requests.map(([endpoint]) => endpoint), ["pair"]);
});

test("读取快照后到事件流首帧之间更换设备，先前连接的拒绝不能影响新设备", async t => {
  const late = Promise.withResolvers(), a = { device: { id: "A" } }, b = { device: { id: "B" } };
  let reads = 0;
  const { client, streams, reasons } = setup(t, () => ++reads === 2 ? late.promise : a);
  await client.connect();
  const old = client.resume();
  await client.resume();
  streams.at(-1).state(b);
  late.reject(Object.assign(Error(), { status: 401 }));
  await old;
  assert.ok(client.online && !streams.at(-1).closed);
  assert.deepEqual(reasons, []);
});

for (const source of ["ping", "http"]) {
  for (const elapsed of [0, 15_000]) {
    test("迟到的刷新响应不能覆盖 " + source + " 校时，发起时间差 " + elapsed, async t => {
      const at = 1_800_000_000_000;
      t.mock.timers.enable({ apis: ["Date"], now: at + 410_000 });
      const reply = Promise.withResolvers();
      const sample = { device: { id: "A" }, plugins: [] };
      const response = (result, age) => Response.json(result, { headers: { "X-Flyos-Now": String(at + age) } });
      t.mock.method(globalThis, "fetch", async url => {
        if (url === "/api/state") return response(sample, 410_000);
        if (url === "/api/refresh") return reply.promise;
        return response({ ok: true, requestId: "latest" }, 425_000);
      });
      const { client, streams } = setup(t, api);
      await client.connect();
      streams[0].state(sample);
      const pending = client.post("refresh", {});
      t.mock.timers.tick(elapsed);
      if (source === "ping") streams[0].emit("ping", { data: JSON.stringify({ now: at + 425_000 }) });
      else await client.post("action", { requestId: "latest" });
      assert.equal(client.now - at, 425_000);
      reply.resolve(response({ ok: true }, 410_000));
      await pending;
      const detail = frameData({ detail: true, plugin: { updatedAt: at } }, client);
      assert.equal(detail.now - detail.updatedAt, 425_000);
    });
  }
}

test("换设备时只应用新响应的时钟，换设备后的续期拒绝仍生效", async t => {
  const at = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: at });
  let id = "A";
  t.mock.method(globalThis, "fetch", async () => {
    if (id === "denied") return new Response(null, { status: 403 });
    const headers = id === "B" ? {} : { "X-Flyos-Now": String(at + (id === "A" ? 600_000 : 1000)) };
    return Response.json({ device: { id, revision: 1 }, plugins: [] }, { headers });
  });
  const { client, streams, reasons } = setup(t, api);
  await client.connect();
  assert.equal(client.now, at + 600_000);
  id = "B";
  await client.resume();
  assert.equal(client.now, undefined);
  id = "C";
  await client.resume();
  assert.equal(client.now, at + 1000);
  id = "denied";
  streams.at(-1).state({ device: { id: "C", revision: 2 } });
  await settled();
  assert.match(reasons[0], /登录已失效/);
});

// Run the shell's real menu, iframe, confirmation and notification handlers.
async function mountedBoard() {
  let stream, article, frame, pending;
  const posts = [], messages = [], nodes = {};
  const data = { names: ["甲", "乙", "丙"], stationRefs: ["a", "b", "c"], revision: "same", armed: false };
  const plugin = { id: "charger-monitor", widget: "/widget", status: "ready", actions: ["reserve"], data };
  const snapshot = { device: { id: "A", name: "手机" }, plugins: [plugin] };
  const window = { addEventListener(type, fn) { this[type] = fn; }, scrollTo() {} };
  const location = { hash: "", pathname: "/" };
  function element(tag) {
    const children = {};
    const el = {
      hidden: true, dataset: {}, classList: { toggle() {} },
      append(child) { this.first ??= child; }, replaceChildren() { this.first = null; },
      setAttribute() {}, removeAttribute() {}, toggleAttribute() {}, hasAttribute() { return false; },
      remove() { this.removed = true; },
      querySelector(selector) { return children[selector] ??= element(); },
      showModal() { this.open = true; },
      close(value) { this.open = false; this.returnValue = value; this.onclose?.(); },
    };
    if (tag === "iframe") {
      frame = el;
      el.contentWindow = { postMessage: msg => messages.push(msg) };
      queueMicrotask(() => el.onload());
    }
    return el;
  }
  const document = {
    addEventListener() {}, querySelectorAll: () => [], createElement: element,
    getElementById(id) { return nodes[id] ??= element(); },
  };
  document.getElementById("card").content = { firstElementChild: { cloneNode: () => article = element() } };
  class Observer { observe() {} }
  class Stream extends EventEmitter {
    constructor() { super(); stream = this; }
    addEventListener(...args) { this.on(...args); }
    close() { this.closed = true; }
  }
  async function fetch(url, options) {
    if (url === "/api/state" || url === "/api/pair") return Response.json(snapshot);
    const body = JSON.parse(options.body);
    posts.push({ url, body });
    return pending?.promise ?? Response.json({ ok: true, requestId: body.requestId });
  }
  vm.runInNewContext(fs.readFileSync(require.resolve("../packages/flyos-mobile/ui/app.js"), "utf8"), {
    window, document, location, history: { replaceState() { location.hash = ""; } },
    ResizeObserver: Observer, MutationObserver: Observer, EventSource: Stream,
    fetch, URLSearchParams, AbortSignal, TextEncoder, crypto, performance, setTimeout() {}, clearTimeout() {},
  });
  function push(changes = {}) {
    Object.assign(data, changes);
    stream.emit("state", { data: JSON.stringify(snapshot) });
  }
  await settled();
  push();
  assert.equal(nodes.status.dataset.state, "online");
  return {
    nodes, posts, messages, push, plugin,
    article: () => article,
    menu() { article.querySelector(".more").onclick(); return nodes.choices.first; },
    navigate(tab) { location.hash = "#" + tab; window.hashchange(); },
    async reconnect() { window.offline(); window.online(); await settled(); push(); },
    send(payload) {
      const type = payload ? "fly:action" : "fly:refresh";
      return window.message({ source: frame.contentWindow, origin: "null",
        data: { type, requestId: "test-request", action: "reserve", payload } });
    },
    hold() { pending = Promise.withResolvers(); return status => pending.resolve(new Response(null, { status })); },
    async replace(inTab) {
      snapshot.device.id = "B";
      if (inTab) {
        location.hash = "#pair=test";
        window.hashchange();
        document.getElementById("deviceName").value = "新设备";
        nodes.pairForm.onsubmit({ preventDefault() {} });
      } else window.online();
      await settled();
      push();
      assert.equal(nodes.status.dataset.state, "online");
    },
  };
}

const reserve = { armed: true, revision: "same", stations: [0] };

for (const [mode, status] of [["卡片排队", 401], ["卡片刷新", 403], ["按钮刷新", 401], ["快捷排队", 403], ["退出", 401]]) {
  test("重新配对后旧" + mode + "失败不向新设备提示或回执", async () => {
    const ui = await mountedBoard(), previous = ui.article(), release = ui.hold();
    let task;
    if (mode === "退出") task = ui.nodes.logout.onclick();
    else if (mode === "按钮刷新") task = previous.querySelector("button").onclick();
    else if (mode === "快捷排队") {
      previous.querySelector(".more").onclick();
      task = ui.nodes.choices.first.onclick();
    } else task = ui.send(mode === "卡片排队" ? reserve : undefined);
    if (ui.nodes.confirm.open) ui.nodes.accept.onclick();
    await settled();
    assert.equal(ui.posts.length, 1);
    await ui.replace(true);
    release(status);
    await task;
    await settled();
    assert.ok(previous.removed && previous !== ui.article());
    assert.equal(ui.nodes.status.dataset.state, "online");
    assert.equal(ui.nodes.notice.hidden, true);
    assert.ok(!ui.messages.some(msg => msg.type === "fly:receipt"));
  });
}

test("跨标签页换设备时清理同版卡片、旧提示及打开的确认框", async () => {
  const ui = await mountedBoard(), previous = ui.article();
  await ui.send();
  assert.equal(ui.nodes.notice.hidden, false);
  const task = ui.send(reserve);
  assert.equal(ui.nodes.confirm.open, true);
  await ui.replace(false);
  assert.ok(previous.removed && previous !== ui.article());
  assert.equal(ui.nodes.confirm.open, false);
  await task;
  assert.equal(ui.nodes.notice.hidden, true);
  assert.equal(ui.posts.length, 1);
});

for (const [label, changes] of [
  ["站点缺失", { names: null }], ["空名称", { names: ["", "乙", "丙"] }],
  ["空白名称", { names: [" ", "乙", "丙"] }], ["无效名称", { names: [null, "乙", "丙"] }],
  ["列表缩短", { names: ["甲"] }], ["目标改名", { names: ["丁", "乙", "丙"] }],
  ["同名换站", { stationRefs: ["new", "b", "c"] }], ["站点授权失效", { loginRequired: true }],
  ["状态不可读", { stateUnavailable: true }], ["已开始排队", { armed: true }],
]) {
  test("排队确认期间" + label + "，修订号相同也不提交", async () => {
    const ui = await mountedBoard();
    const task = ui.send(reserve);
    assert.equal(ui.nodes.confirm.open, true);
    ui.push(changes);
    ui.nodes.accept.onclick();
    await task;
    assert.deepEqual(ui.posts, []);
    assert.equal(ui.messages.at(-1).ok, false);
  });
}

test("站点名称无效时禁用快捷排队，越界或空选择不能打开确认，仍可结束排队", async () => {
  const ui = await mountedBoard();
  for (const stations of [null, [], [-1], [3], [0, 1.5], ["0"], [0, 0]]) {
    const task = ui.send({ ...reserve, stations });
    assert.ok(!ui.nodes.confirm.open);
    await task;
  }
  ui.push({ revision: null });
  const invalid = ui.send({ ...reserve, revision: null });
  assert.ok(!ui.nodes.confirm.open);
  await invalid;
  ui.push({ revision: reserve.revision });
  for (const names of [null, [], [null], [""], [" "], ["甲", " "], "甲"]) {
    ui.push({ names });
    assert.deepEqual(quickActions(ui.plugin), []);
    const task = ui.send(reserve);
    assert.ok(!ui.nodes.confirm.open);
    await task;
  }
  assert.deepEqual(ui.posts, []);
  ui.push({ names: null, armed: true, loginRequired: true, stateUnavailable: true });
  assert.equal(quickActions(ui.plugin)[0].payload.armed, false);
  const stop = ui.send({ armed: false, revision: "same" });
  ui.nodes.accept.onclick();
  await stop;
  assert.equal(ui.posts.length, 1);
  assert.equal(ui.posts[0].body.payload.armed, false);
});

test("排队确认期间非目标站点改名，选中的站点仍可正常提交一次", async () => {
  const ui = await mountedBoard();
  const task = ui.send(reserve);
  ui.push({ names: ["甲", "乙", "丁"] });
  ui.nodes.accept.onclick();
  await task;
  assert.equal(ui.posts.length, 1);
  assert.deepEqual(ui.posts[0].body.payload, reserve);
});

for (const [label, changes] of [
  ["名称缺失", { names: null }], ["空列表", { names: [] }], ["空名称", { names: ["甲", "", "丙"] }],
  ["空白名称", { names: ["甲", " ", "丙"] }], ["非字符串", { names: ["甲", 2, "丙"] }],
  ["列表缩短", { names: ["甲"] }], ["列表增加", { names: ["甲", "乙", "丙", "丁"] }],
  ["同名换站", { stationRefs: ["new", "b", "c"] }], ["非目标换站", { stationRefs: ["a", "other", "c"] }],
  ["站点顺序变化", { stationRefs: ["a", "c", "b"] }],
]) {
  test("排队确认中" + label + "又恢复，立即关闭原确认且本修订号不再开放排队", async () => {
    const ui = await mountedBoard();
    const original = { ...ui.plugin.data };
    const pending = ui.send(reserve);
    assert.equal(ui.nodes.confirm.open, true);
    ui.push(changes);
    const closed = !ui.nodes.confirm.open;
    ui.push(original);
    if (ui.nodes.confirm.open) ui.nodes.accept.onclick();
    await pending;
    assert.deepEqual(ui.posts, []);
    assert.ok(closed);
    assert.equal(ui.messages.at(-1).ok, false);
    assert.doesNotMatch(ui.menu().textContent, /开始排队/);
    ui.nodes.dismiss.onclick();
    const again = ui.send(reserve);
    assert.ok(!ui.nodes.confirm.open);
    await again;
    assert.deepEqual(ui.posts, []);
    ui.push({ revision: "new" });
    const restart = ui.menu();
    assert.match(restart.textContent, /开始排队/);
    const task = restart.onclick();
    ui.nodes.accept.onclick();
    await task;
    assert.equal(ui.posts.length, 1);
    assert.equal(ui.posts[0].body.payload.revision, "new");
  });
}

test("同一修订号换站后快捷菜单和旧按钮都不能开始排队，切页、重连也不解锁", async () => {
  const ui = await mountedBoard();
  const oldButton = ui.menu();
  assert.match(oldButton.textContent, /开始排队/);
  ui.push({ stationRefs: ["a", "new", "c"] });
  assert.equal(ui.nodes.shortcuts.open, false);
  assert.doesNotMatch(ui.menu().textContent, /开始排队/);
  ui.nodes.dismiss.onclick();
  const task = oldButton.onclick();
  assert.ok(!ui.nodes.confirm.open);
  await task;
  ui.push({ stationRefs: ["a", "b", "c"] });
  ui.navigate("device");
  ui.navigate("home");
  await ui.reconnect();
  assert.doesNotMatch(ui.menu().textContent, /开始排队/);
  ui.nodes.dismiss.onclick();
  assert.deepEqual(ui.posts, []);
  assert.deepEqual(Array.from(ui.messages.filter(m => m.type === "fly:data").at(-1).actions), []);
});

test("没有站点代号时按名称识别，离开首页时的变化仍有效，换插件版本或设备后重新核对", async () => {
  const ui = await mountedBoard();
  ui.push({ stationRefs: null, revision: "no-refs" });
  ui.navigate("device");
  ui.push({ names: ["甲", "乙", "丁"] });
  ui.push({ names: ["甲", "乙", "丙"] });
  ui.navigate("home");
  assert.doesNotMatch(ui.menu().textContent, /开始排队/);
  ui.nodes.dismiss.onclick();
  ui.plugin.digest = "new-build";
  ui.push();
  assert.match(ui.menu().textContent, /开始排队/);
  ui.nodes.dismiss.onclick();
  ui.push({ names: null });
  ui.push({ names: ["甲", "乙", "丙"] });
  assert.doesNotMatch(ui.menu().textContent, /开始排队/);
  ui.nodes.dismiss.onclick();
  await ui.replace(false);
  assert.match(ui.menu().textContent, /开始排队/);
});

test("首次即缺站点的修订号不能靠恢复名称开启排队，结束已有排队的确认不被换站取消", async () => {
  const ui = await mountedBoard();
  ui.push({ revision: "missing", names: null });
  ui.push({ names: ["甲"] });
  assert.doesNotMatch(ui.menu().textContent, /开始排队/);
  ui.nodes.dismiss.onclick();
  ui.push({ armed: true });
  const end = ui.menu();
  assert.equal(end.textContent, "结束排队");
  const task = end.onclick();
  ui.push({ names: null, loginRequired: true });
  assert.equal(ui.nodes.confirm.open, true);
  ui.nodes.accept.onclick();
  await task;
  assert.deepEqual(ui.posts.map(post => post.body.payload), [{ armed: false, revision: "missing" }]);
});
