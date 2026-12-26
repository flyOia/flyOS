const fs = require("fs"),
  p = require("path"),
  cp = require("child_process");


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
// Package only runtime files. Keep development plugins and credentials outside the bundle.
const files = [
  "package.json",
  "src/main/business.cjs",
  "src/main/charger.cjs",
  "src/main/devkit/versions.cjs",
  "packages/flyos-mobile/ui/card.js",
  "packages/flyos-mobile/ui/card.css",

  "src/main/maa/maa-plan.cjs",
  "src/main/maa/maa-runner.cjs",
  "src/main/maa/maa_core.py",
  "src/main/maa/queue-state.cjs",
  "src/main/maa/queue.cjs",

  "src/main/profile.cjs",
  "src/main/permissions.cjs",
  "src/main/tasks.cjs",
  "src/main/app-icon.cjs",
  "src/main/codex-notice.cjs",
  "src/main/codex-complete.py",
  "src/main/devkit/fixtures.cjs",

  "icon.png",
  "LICENSE",
  "assets/qrcode-generator-LICENSE.txt",
  "dist",
  "examples/hello",
  "packages/flyos-mobile/manifest.json",
  "packages/flyos-mobile/docs/mobile-v1.md",
  "packages/flyos-mobile/schemas/mobile.schema.json",
  "packages/flyos-mobile/services/catalog.cjs",
  "packages/flyos-mobile/services/devices.cjs",
  "packages/flyos-mobile/services/http.cjs",
  "packages/flyos-mobile/services/manifest.cjs",
  "packages/flyos-mobile/services/server.cjs",
  "packages/flyos-mobile/ui/index.html",
  "packages/flyos-mobile/ui/app.js",
  "packages/flyos-mobile/ui/style.css",
  "scripts/notify.py",
  "src/main/alert-preload.cjs",
  "src/main/alert.html",
  "src/main/alerts.cjs",
  "src/main/daily-store.cjs",
  "src/main/daily.cjs",
  "src/main/strict-json.cjs",
  "src/main/desktop-events.cjs",
  "src/main/desktop_events.py",
  "src/main/foreground.cjs",
  "src/main/foreground.py",
  "src/main/json-snapshot.cjs",
  "src/main/layout.cjs",
  "src/main/maa/maa-auth.cjs",
  "src/main/maa/maa-bark.cjs",
  "src/main/maa/maa-cache.cjs",
  "src/main/maa/maa-report-file.cjs",
  "src/main/maa/maa-daily.py",
  "src/main/maa/maa-png.cjs",
  "src/main/maa/maa-poster.py",
  "src/main/maa/maa-records.cjs",
  "src/main/maa/maa-report-store.cjs",
  "src/main/maa/maa-remote.cjs",
  "src/main/maa/maa-state.cjs",
  "src/main/maa/maa-window.py",
  "src/main/maa/maa_callbacks.py",
  "src/main/main.cjs",
  "src/main/mobile.cjs",
  "src/main/notepad.cjs",
  "src/main/plugin-services.cjs",
  "src/main/plugin-update.cjs",
  "src/main/plugins.cjs",
  "src/main/preload.cjs",
  "src/main/quick-launch.cjs",
  "src/main/quick-preload.cjs",
  "src/main/quick.html",
  "src/main/quick_keys.py",
  "src/main/sensors.cjs",
  "src/main/sensors.py"
];
for (const src of files) {
  const dest = p.join(app, src);
  fs.mkdirSync(p.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
}
console.log(target);
