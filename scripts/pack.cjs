const fs = require("fs"),
  p = require("path"),
  cp = require("child_process");


const runtime = require("./runtime.cjs");
if (process.argv[2]==="--check") {
  runtime.check();
  console.log("发行目录结构、完整性校验与开发沙盒检查通过");
  process.exit(0);
}
if (process.platform!=="win32") throw Error("生成 Windows 可执行程序需要在 Windows 运行。可使用 npm run pack -- --check 检查发行目录。");
const target = p.resolve(process.argv[2] || "release/flyOS");
if (fs.existsSync(target)) throw Error("请使用新的输出目录");
cp.execFileSync(
  process.execPath,
  ["node_modules/vite/bin/vite.js", "build", "src/renderer", "--outDir", "../../dist", "--emptyOutDir", "--base", "./"],
  { stdio: "inherit" },
);
const dist = p.dirname(require("electron"));
fs.cpSync(dist, target, {
  recursive: true,
  filter: (x) => !x.endsWith("default_app.asar"),
});
fs.renameSync(p.join(target, "electron.exe"), p.join(target, "flyOS.exe"));
const exe = p.join(target, "flyOS.exe");
cp.execFileSync(process.execPath, ["scripts/icon-build.mjs", exe, exe], {stdio:"inherit"});
fs.copyFileSync("icon.ico",p.join(target,"flyOS-board.ico"));
const app = p.join(target, "resources/app");
fs.mkdirSync(app, { recursive: true });
runtime.stage(app);
console.log(target);
