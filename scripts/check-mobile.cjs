const fs = require("node:fs");
const path = require("node:path");
const { read } = require("../src/main/plugins.cjs");
const { readMobile } = require("../packages/flyos-mobile/services/manifest.cjs");

function sources(root) {
  const dir = path.join(__dirname, "..", root);
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => path.join(dir, entry.name))
    .filter(candidate => fs.existsSync(path.join(candidate, "mobile", "manifest.json")));
}

const dirs = process.argv.slice(2);
if (!dirs.length) dirs.push(...sources("packages"), ...sources("examples"));
for (const dir of dirs) {
  try {
    const plugin = read(path.resolve(dir));
    const mobile = readMobile(plugin);
    if (!mobile) throw Error("缺少 mobile/manifest.json");
    console.log("OK", plugin.id, "Mobile v1", mobile.widget || "无组件", mobile.page || "无详情页",
      mobile.assets.length + " 个资源", mobile.actions.join(", ") || "只读");
  } catch (error) {
    process.exitCode = 1;
    console.error(dir, error.message);
  }
}
