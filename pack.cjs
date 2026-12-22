const fs = require("fs"),
  p = require("path"),
  cp = require("child_process");


const target = p.resolve(process.argv[2] || "release/flyOS");
if (fs.existsSync(target)) throw Error("请使用新的输出目录");
cp.execFileSync(
  process.execPath,
  ["node_modules/vite/bin/vite.js", "build", "--base", "./"],
  { stdio: "inherit" },
);
const dist = p.dirname(require("electron"));
fs.cpSync(dist, target, {
  recursive: true,
  filter: (x) => !x.endsWith("default_app.asar"),
});
fs.renameSync(p.join(target, "electron.exe"), p.join(target, "flyOS.exe"));
const exe = p.join(target, "flyOS.exe");
cp.execFileSync(process.execPath, ["icon-build.mjs", exe, exe], {stdio:"inherit"});
fs.copyFileSync("icon.ico",p.join(target,"flyOS-board.ico"));
const app = p.join(target, "resources/app");
fs.mkdirSync(app, { recursive: true });
for (const src of [
  "package.json",
  "main.cjs","maa-window.py","maa-daily.py","maa-remote.cjs","maa-bark.cjs","maa-poster.py","maa-records.cjs","layout.cjs","notepad.cjs","sensors.py","sensors.cjs",
  
  "plugin-services.cjs",
  "desktop-events.cjs","desktop_events.py","alerts.cjs","alert.html","alert-preload.cjs","notify.py",
  "daily.cjs","quick-launch.cjs","quick_keys.py","foreground.cjs","foreground.py","quick.html","quick-preload.cjs",
  
  
  "plugins.cjs","maa-state.cjs","maa-auth.cjs",
  "preload.cjs",
  "dist",
  "examples",
  "icon.png",
  "README.md",
])
  fs.cpSync(src, p.join(app, src), { recursive: true });
console.log(target);
