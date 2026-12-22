const p = require("path");
const { read, sample } = require("../src/main/plugins.cjs");
async function check() {
  if (!process.argv[2])
    throw Error("node scripts/check-plugin.cjs <插件目录> [--sample]");
  const a = read(p.resolve(process.argv[2]));
  console.log("OK", a.id, a.version, a.provider?.type || "static");
  console.table(
    a.widgets.map(({ key, template, size }) => ({ key, template, size })),
  );
  if (process.argv.includes("--sample")) {
    const data = await sample(a);
    for (const w of a.widgets) {
      const d = data.widgets?.[w.key] ?? data;
      if (
        w.template === "progress" &&
        d.value != null &&
        (!Number.isFinite(d.value) || d.value < 0 || d.value > 100)
      )
        throw Error("progress.value 需要 0 至 100 的数字");
      if (w.template === "chart" && !Array.isArray(d.values))
        throw Error("chart.values 缺失");
      if (w.template === "list" && !Array.isArray(d.items))
        throw Error("list.items 缺失");
    }
    console.log("OK · 数据读取成功", Object.keys(data));
  }
}
check().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
