const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");
const { read, sample } = require("../src/main/plugins.cjs");
const { readMobile, projectData } = require("../packages/flyos-mobile/services/manifest.cjs");

const demo = path.resolve(__dirname, "../examples/mobile-demo");
const simple = { apiVersion: 1, page: "index.html", fields: ["value"] };
function fixture(t, id = "weather") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flyos-mobile-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, bytes) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return file;
  };
  write("manifest.json", JSON.stringify({
    apiVersion: 1, id, name: id, application: id === "maa",
    widgets: [{ id: "w", template: "metric", size: "2x2" }],
  }));
  const page = write("mobile/public/index.html", "<h1>Test</h1>");
  const manifest = m => write("mobile/manifest.json", JSON.stringify(m));
  manifest(simple);
  return { dir, write, manifest, page, load: () => readMobile(read(dir)) };
}

test("桌面示例无需接入，移动示例仍可直接采样并生成两个独立入口", async () => {
  assert.equal(readMobile(read(path.resolve(__dirname, "../examples/hello"))), null);
  const plugin = read(demo);
  const mobile = readMobile(plugin);
  const data = projectData(mobile.fields, await sample(plugin));
  assert.deepEqual(Object.keys(data), ["value", "goal", "week"]);
  assert.equal(data.week.at(-1), data.value);
  assert.deepEqual(mobile.actions, []);
  for (const entry of [mobile.page, mobile.widget]) {
    const html = mobile.files.get(entry).toString();
    for (const type of ["css", "javascript"]) {
      const encoded = html.match(new RegExp("data:text/" + type + ";base64,([^\"]+)"))[1];
      const file = type === "css" ? "assets/walk.css" : "assets/walk.js";
      assert.deepEqual(Buffer.from(encoded, "base64"), mobile.files.get(file));
    }
    assert.ok(!html.includes("{{asset:"));
  }
});

test("示例页面响应父级的采样、刷新回执和离线消息", async () => {
  const plugin = read(demo), mobile = readMobile(plugin);
  const data = projectData(mobile.fields, await sample(plugin));
  function mount(entry) {
    const html = mobile.files.get(entry).toString();
    const sent = [], parent = { postMessage: message => sent.push(message) };
    const node = () => ({
      style: {}, setAttribute(name, value) { this[name] = value; },
      addEventListener(name, callback) { this[name] = callback; },
      append(...children) { this.children = children; },
      replaceChildren(...children) { this.children = children; },
    });
    const elements = Object.fromEntries([...html.matchAll(/ id="(\w+)"/g)].map(m => [m[1], node()]));
    const window = node();
    vm.runInNewContext(mobile.files.get("assets/walk.js").toString(), {
      parent, window, document: { getElementById: id => elements[id], createElement: node },
      ResizeObserver: class { observe() {} }, crypto: { randomUUID: () => "request1" },
    });
    const send = (message, source = parent) => window.message({ source, data: message });
    return { elements, sent, send };
  }
  const snapshot = { type: "fly:data", data, updatedAt: Date.now(), online: true, actions: [] };
  const widget = mount(mobile.widget);
  widget.send(snapshot, {});
  assert.equal(widget.elements.percent.textContent, undefined);
  widget.send(snapshot);
  assert.equal(widget.elements.percent.textContent, "80%");
  widget.elements.open.click();
  assert.equal(widget.sent.at(-1).type, "fly:open");
  const page = mount(mobile.page);
  page.send(snapshot);
  assert.equal(page.elements.chart.children.length, 7);
  page.elements.refresh.click();
  assert.equal(page.sent.at(-1).type, "fly:refresh");
  assert.equal(page.elements.refresh.disabled, true);
  page.send({ type: "fly:receipt", requestId: "request1", ok: true });
  assert.equal(page.elements.refresh.disabled, false);
  page.send({ ...snapshot, online: false });
  assert.equal(page.elements.refresh.disabled, true);
  page.send({ ...snapshot, data: null });
  assert.equal(page.elements.chart.children.length, 0);
  assert.equal(page.sent.length, 1);
});

test("仅发布已声明的 HTML 和静态资源，允许单独提供首页组件或详情页", t => {
  const { load, manifest, write } = fixture(t);
  write("mobile/public/extra.html", "unlisted");
  write("mobile/public/assets/log.txt", "local");
  write("services/server.js", "local");
  assert.deepEqual([...load().files.keys()], ["index.html"]);
  assert.equal(load().widget, null);
  manifest({ apiVersion: 1, fields: [], widget: "index.html" });
  assert.equal(load().page, null);
  assert.equal(load().widget, "index.html");
});

test("清单格式、路径、字段、操作边界独立于桌面校验", t => {
  const { dir, manifest, write, load } = fixture(t);
  for (const m of [
    {}, null, [], { apiVersion: 1, fields: [] }, { ...simple, apiVersion: 2 },
    { ...simple, fields: "value" }, { ...simple, fields: ["value", "value"] },
    { ...simple, fields: ["__proto__"] }, { ...simple, fields: ["api_key"] },
    { ...simple, fields: ["cookie"] }, { ...simple, fields: ["secret"] },
    { ...simple, fields: ["error"] }, { ...simple, fields: ["path"] },
    { ...simple, actions: ["reserve"] }, { ...simple, actions: ["setStage"] },
    { ...simple, actions: ["exec"] }, { ...simple, url: "http://localhost/" },
    { ...simple, page: "../public/index.html" }, { ...simple, widget: "/index.html" },
    { ...simple, widget: "file:///index.html" }, { ...simple, widget: "C:\\index.html" },
    { ...simple, page: "%2e%2e%2findex.html" }, { ...simple, page: "nul.html" },
    { ...simple, assets: null }, { ...simple, assets: ["assets/a.js", "assets/a.js"] },
  ]) {
    manifest(m);
    const plugin = read(dir);
    assert.throws(() => readMobile(plugin), /mobile\/manifest.json/);
  }
  for (const name of [
    "assets/data/a.js", "assets/services/app.js", "assets/config.js", "assets/token.js",
    "assets/auth.js", "assets/credentials.css", "assets/logs/app.js", "assets/.env",
    "assets/client.py", "assets/app.json", "assets/app.svg", "assets/../index.html",
    "assets/a.js?x", "assets/a.js:zone", "assets/a.js\n", "extra.html",
  ]) {
    manifest({ ...simple, assets: [name] });
    assert.throws(load, /assets/);
  }
  write("mobile/manifest.json", "{");
  assert.throws(load, /JSON/);
  write("mobile/manifest.json", Buffer.alloc(16385));
  assert.throws(load, /大小/);
});

test("每项操作与声明插件绑定，在分层校验的 MAA 中也可读取移动清单", t => {
  for (const [id, action] of [["maa", "setStage"], ["charger-monitor", "reserve"]]) {
    const { manifest, load } = fixture(t, id);
    manifest({ ...simple, actions: [action] });
    assert.deepEqual(load().actions, [action]);
    manifest({ ...simple, actions: [action === "reserve" ? "setStage" : "reserve"] });
    assert.throws(load, /actions/);
  }
});

test("内联资源必须已声明，受文件和展开大小上限约束", t => {
  const { manifest, write, load } = fixture(t);
  const asset = "assets/a.png";
  const token = "{{asset:" + asset + "}}";
  write("mobile/public/index.html", token);
  assert.throws(load, /未声明/);
  manifest({ ...simple, assets: [asset] });
  assert.throws(load, /宿主校验/);
  write("mobile/public/" + asset, Buffer.alloc(1024 * 1024 + 1));
  assert.throws(load, /大小/);
  write("mobile/public/" + asset, Buffer.alloc(1024 * 1024));
  write("mobile/public/index.html", token.repeat(4));
  assert.throws(load, /展开/);
});

test("已授权的内容保留内存快照，拒绝替换文件、链接与摘要缺失", t => {
  const { dir, page, write, load } = fixture(t);
  const plugin = read(dir);
  const approved = readMobile(plugin);
  const content = approved.files.get("index.html").toString();
  fs.writeFileSync(page, "changed");
  assert.equal(approved.files.get("index.html").toString(), content);
  assert.throws(() => readMobile(plugin), /已变化/);
  assert.throws(() => readMobile({ ...plugin, mobileHashes: undefined }), /宿主校验/);
  fs.linkSync(page, path.join(dir, "linked.html"));
  assert.throws(load, /链接/);
  fs.unlinkSync(path.join(dir, "linked.html"));
  write("mobile/public/index.html", content);
  const previous = path.dirname(page);
  const target = path.join(dir, "renamed");
  fs.renameSync(previous, target);
  fs.symlinkSync(target, previous, "junction");
  assert.throws(() => readMobile(plugin), /链接/);
});

test("只投影白名单内的标量和扁平数组，保留 0、false 和 null", () => {
  const data = Object.assign(Object.create({ inherited: 1 }), {
    value: 0, ok: false, unit: null, note: "测试", week: [1, null, false, "2"],
    token: "private", secret: "private", error: "private", local: "/private",
    nested: { x: 1 }, array: [1, {}], invalid: Infinity,
  });
  const fields = Object.keys(data).filter(key => key !== "local").concat("inherited");
  assert.deepEqual(projectData(fields, data), {
    value: 0, ok: false, unit: null, note: "测试", week: [1, null, false, "2"],
  });
  assert.deepEqual(projectData(fields, null), {});
});

test("CLI 继续检查后续插件，任一失败时返回非零状态", t => {
  const { dir, manifest } = fixture(t);
  manifest({});
  const result = spawnSync(process.execPath, [path.join(__dirname, "../scripts/check-mobile.cjs"), dir, demo],
    { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /apiVersion/);
  assert.match(result.stdout, /mobile-demo/);
});
