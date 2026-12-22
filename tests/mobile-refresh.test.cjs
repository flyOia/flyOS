const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { setImmediate: flush } = require("node:timers/promises");
const { createCatalog } = require("../packages/flyos-mobile/services/catalog.cjs");

// Exercise the desktop refresh action and every state it publishes, including
// the registry scan before sampling. No Electron process, windows or accounts.
function desktop(t, manual, mode = "valid") {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "flyos-refresh-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const main = path.resolve(__dirname, "../src/main/main.cjs");
  const fromMain = createRequire(main);
  const loader = fromMain("./plugins.cjs");
  const plugins = path.join(base, "plugins");
  const dir = path.join(plugins, "mobile-demo");
  fs.cpSync(path.resolve(__dirname, "../examples/mobile-demo"), dir, { recursive: true });
  const manifest = path.join(dir, "mobile", "manifest.json");
  if (mode === "none") fs.renameSync(path.dirname(manifest), path.join(base, "unused"));
  if (mode === "assets") fs.renameSync(manifest, path.join(base, "unused.json"));
  if (mode === "invalid") fs.writeFileSync(manifest, "{}");
  if (manual) {
    const manifest = path.join(dir, "manifest.json");
    const root = JSON.parse(fs.readFileSync(manifest));
    fs.writeFileSync(path.join(dir, "refresh.py"), "# mock");
    fs.writeFileSync(manifest, JSON.stringify({ ...root, refreshEntry: "refresh.py" }));
  }
  const plugin = loader.read(dir);
  const device = { grants: [{ id: plugin.id, digest: plugin.digest, actions: [] }] };
  fs.writeFileSync(path.join(base, "enabled.json"), JSON.stringify({ [plugin.id]: plugin.digest }));

  let next = Promise.resolve({ value: 6420 });
  let hookOK = true;
  const states = [];
  const overrides = {
    electron: {
      protocol: { registerSchemesAsPrivileged() {} },
      app: { getPath: () => base, requestSingleInstanceLock: () => false, quit() {} },
    },
    "./layout.cjs": { base, plugins },
    "./plugins.cjs": { ...loader, sample: () => next },
    "node:child_process": {
      execFile(_file, _args, _options, callback) { callback(null, { stdout: JSON.stringify({ ok: hookOK }) }); },
    },
    "./mobile.cjs": {
      mobileBridge({ sampleFor }) {
        // Use a fresh catalog on each event so a dropped desktop cache cannot
        // be masked by a phone's previous successful projection.
        const publish = () => {
          const catalog = createCatalog(sampleFor, new Map());
          catalog.sync([plugin]);
          states.push(catalog.snapshot(device).plugins[0]);
        };
        return { sync: publish, changed: publish };
      },
    },
  };
  const context = vm.createContext({
    __dirname: path.dirname(main), process: { env: {} }, clearTimeout,
    require: name => overrides[name] ?? fromMain(name),
  });
  vm.runInContext(fs.readFileSync(main, "utf8"), context, { filename: main });
  return {
    states,
    desktopData: () => vm.runInContext('memory["mobile-demo"]?.data', context),
    async refresh(result, ok = true) {
      next = result;
      hookOK = ok;
      await context.action("refresh", plugin.id);
      await flush();
    },
  };
}

for (const mode of ["none", "assets", "invalid", "valid"]) {
  test("手动检查失败后桌面仍重新采样，移动端单独标记历史数据 · " + mode, async t => {
    const { states, desktopData, refresh } = desktop(t, true, mode);
    await refresh({ value: 6420 });
    await refresh({ value: 7890 }, false);
    assert.equal(desktopData().value, 7890);
    if (mode === "valid") {
      assert.equal(states.at(-1).status, "stale");
      assert.equal(states.at(-1).data.value, 6420);
    } else assert.ok(states.every(s => s === undefined));
  });
}

for (const manual of [false, true]) {
  test("桌面刷新在扫描、读取和连续失败时保留成功采样" + (manual ? "（含 refreshEntry）" : ""), async t => {
    const { states, refresh } = desktop(t, manual);
    await refresh({ value: 6420 });
    const first = states.at(-1);
    assert.equal(first.status, "ready");
    assert.equal(first.data.value, 6420);
    states.length = 0;
    const slow = Promise.withResolvers();
    await refresh(slow.promise);
    assert.equal(states.at(-1).status, "refreshing");
    slow.reject(Error("private provider failure"));
    await flush();
    assert.equal(states.at(-1).status, "stale");
    await refresh({ error: "private" });
    if (manual) await refresh({ value: 0 }, false);
    assert.equal(states.at(-1).status, "stale");
    for (const state of states) {
      assert.deepEqual(state.data, first.data);
      assert.equal(state.updatedAt, first.updatedAt);
      assert.doesNotMatch(JSON.stringify(state), /private/);
    }
    await refresh({ value: 7890 });
    assert.equal(states.at(-1).status, "ready");
    assert.equal(states.at(-1).data.value, 7890);
    assert.ok(states.at(-1).updatedAt >= first.updatedAt);
    assert.equal(states.at(-1).error, undefined);
  });
}
