const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  screen,
  Tray,
  Menu,
  nativeImage,
} = require("electron");
const fs = require("fs"),
  p = require("path"),
  os = require("os"),
  { spawn } = require("child_process"),
  plugins = require("./plugins.cjs");
const { protocol } = require("electron");
const layout = require("./layout.cjs");
process.env.FLYOS_ROOT=layout.base;
const pins=Object.freeze({});
protocol.registerSchemesAsPrivileged([
  { scheme: "fly-widget", privileges: { standard: true, secure: true } },
]);
const test =
  process.env.FLYOS_TEST === "1" &&
  !app.isPackaged &&
  fs.existsSync(p.join(__dirname, "../../tests/smoke.cjs"));
if (test) app.setPath("userData", p.resolve("testprofile"));
else if(layout.managed){
  app.setPath("userData",layout.system);
  app.setPath("logs",layout.logs);
  app.commandLine.appendSwitch("disk-cache-dir",p.join(layout.cache,"http"));
}
const home = app.getPath("userData"),
  priorRoot = p.join(home, "plugins"),
  root =
    test ? priorRoot :
    layout.plugins,
  cfg = p.join(home, "desktop.json"),
  permissions = p.join(home, "enabled.json");
let win,
  tray,
  quitting = false,
  registry = {},
  errors = [],
  memory = {},
  pending = new Map(),
  prev = "";
const {openSnapshot} = require("./json-snapshot.cjs");
let desktop;
function readDesktop() {
  try {
    const snapshot = openSnapshot(cfg, data => {
      if (!data || ![undefined, 1, 2].includes(data.version)) return false;
      const items = data.version === 2 ? data.entries : data.tiles;
      return Array.isArray(items) && items.every(t => t?.kind === "app" || t?.kind === "plugin");
    });
    // A missing file following a failed or successful read is not a fresh profile.
    if (snapshot.value === null && (desktop === null || desktop?.value))
      throw Error("原桌面布局已消失");
    desktop = snapshot;
    return {config:desktop.value};
  } catch {
    desktop = null;
    return {config:{version:2, entries:[]}, layoutIssue:true};
  }
}
function load(f, d) {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return d;
  }
}
function write(f, v) {
  fs.writeFileSync(f + ".tmp", JSON.stringify(v));
  fs.renameSync(f + ".tmp", f);
}
let allowed = load(permissions, {});
const mobile = require("./mobile.cjs").mobileBridge({
  home,
  sampleFor(id) {
    const digest = registry[id]?.digest;
    const latest = memory[id]?.digest === digest ? memory[id] : null;
    const refreshing = pending.get(id)?.digest === digest;
    return { digest, ...latest, refreshing };
  },
  resample(id, digest) {
    const a = registry[id];
    if (!enabled(a) || a.digest !== digest) throw Error("插件状态已变更");
    // Only re-sample the approved provider. Do not expose refreshEntry or IPC.
    void tick(id);
  },
});
const bundled=require("./plugin-services.cjs");
const aiDigest=pins["ai-quota"];
let quotaSeconds=90;
const chargerDigest=pins["charger-monitor"];
const audioDigest=pins["soundswitch"];
function trustedAudio(){
  const a=registry.soundswitch;
  return a?.digest===audioDigest && !!enabled(a);
}
const flDigest=pins["flclash"];
function trustedNetwork(){
  return registry.flclash?.digest===flDigest && !!enabled(registry.flclash);
}
function hasCharger() {
  const a = registry["charger-monitor"];
  return !!enabled(a) && a.digest === chargerDigest;
}
let updateHold;
const updateBlocked=id=>!!updateHold&&(updateHold==="*"||updateHold===id);
const recoveryMessage="插件恢复检查未通过，已暂停执行。请检查原版本和数据后重新启动。";
async function checkPendingUpdate(){
  const {pendingUpdate,verifyRestoredMaa}=require("./plugin-update.cjs");
  // An interrupted switch needs its original updater. Only a restored,
  // still-authorized MAA installation is eligible for a read-only probe.
  updateHold="*";
  try{
    const pending=pendingUpdate(home);
    if(!pending){updateHold=undefined;return}
    const {tx}=pending;
    updateHold=tx.id;
    if(tx.id!=="maa"||tx.phase!=="verifying"||test)return;
    const {parse}=require("./maa/maa-state.cjs");
    const queueFile=p.join(layout.managed?p.join(layout.base,"data","plugins","maa"):home,"maa-queue.json");
    await verifyRestoredMaa({system:home,transaction:tx,queueFile,
      read:()=>plugins.read(p.join(root,"maa")),
      approved:a=>!quitting&&a.digest===allowed.maa&&parse(fs.readFileSync(permissions)).root.maa===a.digest,
      probe:a=>plugins.sample(bundled.provider(a)),
      commit(retire){
        retire();
        updateHold=undefined;
      }});
  }catch{ /* Keep the record and deny all affected execution paths. */ }
}
function setupPlugins() {
  fs.mkdirSync(root, { recursive: true });
  const dest=p.join(root,"hello"); if(!fs.existsSync(permissions)&&!fs.existsSync(dest)) fs.cpSync(p.join(__dirname,"../../examples","hello"),dest,{recursive:true});
}
function send(data) {
  if (win && !win.isDestroyed()) win.webContents.send("event", data);
}
const appCache=new Map();
const maaAuth=require("./maa/maa-auth.cjs"),maaKey=p.join(root,"maa").toLowerCase();
const maaBaseline=p.join(home,"maa-authorized-files.json");
let baseline=load(maaBaseline,null),checkingMaa=false,maaRetry=0,maaTimer;
let maaWriteStarted=null;
function invalidateMaa(){
  checkingMaa=true;appCache.delete(maaKey);
}
function readMaa(name = "maa") {
  const status = maaAuth.review(() => {
    if (name !== "maa") throw Error("MAA 目录名称无效");
    if (allowed.maa) maaAuth.checkGrant(permissions,allowed.maa);
    return readInstalled(p.join(root,name));
  }, {grant:allowed.maa, baseline, wait:maaWriteStarted, version:registry.maa?.version});
  const a = status.plugin;
  maaWriteStarted = status.wait;
  checkingMaa = !!(a.invalid || a.runtimePending);
  clearTimeout(maaTimer);
  if (!checkingMaa) maaRetry=0;
  else {
    appCache.delete(maaKey);
    let delay = status.retry;
    if (!status.wait && maaRetry < 3) delay = [300,850,1800][maaRetry++];
    if (!quitting && delay) maaTimer = setTimeout(recheckMaa,delay);
  }
  return bundled.attach(a);
}
let pluginErrors = [];
function recheckMaa() {
  if (quitting) return false;
  const previous = registry.maa, active = enabled(previous);
  invalidateMaa();
  const current = readMaa();
  registry.maa = current;
  if (!previous || active !== enabled(current) || previous.digest !== current.digest ||
      previous.problem !== current.problem || previous.runtimePending !== current.runtimePending ||
      previous.invalid !== current.invalid) publishPlugins(true);
  return enabled(current);
}
// Bind an unclaimed LinkStart to the same continuous authorization.
let maaGeneration = 0;
function captureMaaGrant() {
  const grant = allowed.maa, generation = maaGeneration;
  let deadline = Infinity;
  return () => {
    if (quitting || !grant || generation !== maaGeneration || Date.now() >= deadline) return "deny";
    const valid = recheckMaa();
    if (generation !== maaGeneration) return "deny";
    if (valid && allowed.maa === grant) return "allow";
    if (registry.maa?.runtimePending && maaWriteStarted?.grant === grant) {
      deadline = Math.min(deadline, maaWriteStarted.at + maaAuth.waitLimit);
      return "wait";
    }
    return "deny";
  };
}
function currentMaaGrant(){
  if(quitting||!enabled(registry.maa))return false;
  try{
    const st=fs.lstatSync(permissions);
    return st.isFile()&&st.nlink===1&&
      require("./maa/maa-state.cjs").parse(fs.readFileSync(permissions)).root.maa===registry.maa.digest;
  }catch{return false}
}
function maaProblem(){
  if(updateBlocked("maa"))return recoveryMessage;
  if(registry.maa?.runtimePending)return "MAA 正在复核运行文件，请稍后重试";
  return registry.maa?.problem || (checkingMaa?"MAA 正在重新校验，请稍后重试":"请先在插件管理中启用 MAA");
}
function readInstalled(dir){
  const key=p.resolve(dir).toLowerCase(),cached=appCache.get(key);
  if(cached && Date.now()-cached.at<30000)return cached.plugin;
  const plugin=plugins.read(dir);
  if(plugin.layered)appCache.set(key,{plugin,at:Date.now()});
  else appCache.delete(key);
  return plugin;
}
function scan() {
  let next = {}, bad = [];
  for (const e of fs
    .readdirSync(root, { withFileTypes: true })
    .filter((x) => x.isDirectory() && !x.name.startsWith("."))) {
    if(e.name.toLowerCase()==="maa"){next.maa=readMaa(e.name);continue}
    try {
      const a = readInstalled(p.join(root, e.name));
      if (a.id !== e.name) throw Error("目录名须与 id 一致");
      next[a.id] = bundled.attach(a);
    } catch (err) {
      bad.push(e.name+" · "+err.message);
    }
  }
  if(!next.maa){
    clearTimeout(maaTimer);
    maaWriteStarted=null;
    if(allowed.maa)next.maa={id:"maa",name:"MAA · 明日方舟",version:"未通过校验",widgets:[],invalid:true,
      problem:"MAA · manifest.json · 授权目录不存在或不是普通目录"};
  }
  pluginErrors=bad;
  registry = next;
  publishPlugins(false);
}
function publishPlugins(onlyMaa) {
  const next=registry, bad=pluginErrors.slice();
  if(next.maa?.problem)bad.push(next.maa.problem);
  if(!enabled(next.maa) && !next.maa?.runtimePending) maaGeneration++;
  for (const [id, job] of pending) {
    if (onlyMaa && id!=="maa") continue;
    if (!enabled(next[id]) || next[id].digest !== job.digest) pending.delete(id);
  }
  for (const id of Object.keys(memory)) {
    if (onlyMaa && id!=="maa") continue;
    if (!enabled(next[id]) || next[id].digest !== memory[id].digest) delete memory[id];
  }
  if(!enabled(registry.maa)&&(!registry.maa?.runtimePending||registry.maa.invalid)){
    maaRemote?.revoke?.();
    maaReports?.revoke?.();
    if(!registry.maa?.runtimePending||registry.maa.invalid)releaseMaa()
  }
  else if(maaReports)void maaReports.resume();
  if(!onlyMaa)services?.sync(registry,enabled);
  if (!test && !quitting) {
    const issue = mobile.sync(registry, enabled);
    if (issue) bad.push(issue);
  }
  errors = bad;
  const token = JSON.stringify([
    Object.values(next).map((x) => [x.id, x.digest, allowed[x.id], x.runtimePending]),
    bad,
  ]);
  if (prev !== token) {
    prev = token;
    send({ plugins: list(), errors });
  }
}
function enabled(a) {
  if(!a||updateBlocked(a.id)||a.invalid||!a.digest||(a.id==="maa"&&checkingMaa))return false;
  if(a?.id==="ai-quota" && a.digest===aiDigest && allowed[a.id]===undefined)
    return true; // Built-in, no executable provider or launch action. Explicit disable wins.
  return a && allowed[a.id] === a.digest;
}
function widgetsFor(a) {
  if(a.id==="flclash" && trustedNetwork()){
    return a.widgets.map(w=>w.key==="quota"?{...w,name:"FlClash 总览",size:"4x3"}:w);
  }
  if(a.id!=="charger-monitor" || !hasCharger())return a.widgets;
  return [...a.widgets,{key:"availability",name:"充电站空位",template:"list",size:"4x2"}];
}
function list() {
  return Object.values(registry).map((a) => ({
    id: a.id,
    name: a.name,
    version: a.version,
    active: !!enabled(a),
    problem:updateBlocked(a.id)?recoveryMessage:a.problem||"",invalid:!!a.invalid||updateBlocked(a.id),runtimePending:!!a.runtimePending,canRevoke:a.id==="maa"&&!!allowed.maa&&!enabled(a),
    service:enabled(a)?services?.state(a):undefined,
    defaultShortcut:!!a.meta?.defaultShortcut,
    aiQuota:a.id==="ai-quota" && a.digest===aiDigest,
    quotaSource:a.widgets.some(w=>w.key==="weekly"&&w.template==="progress"),
    audio: a.id==="soundswitch" && trustedAudio(),
    network: a.id==='flclash' && a.digest===flDigest,
    sidebar: a.id === "charger-monitor" && hasCharger(),
    widgets: enabled(a)
      ? widgetsFor(a).map((w) => ({
          ...w,
          html: w.html
            ? "fly-widget://local/" + a.id + "/" + w.key + "/" + a.digest
            : undefined,
        }))
      : [],
    icon: a.icon,
    launch: !!a.launch,
    detail: a.detail || null,
    canRefresh: !!a.refreshEntry,
    source: a.provider?.type || "static",
  }));
}
function beginSample(a, manual = false) {
  const job = { digest: a.digest, manual };
  pending.set(a.id, job);
  mobile.changed(a.id);
  return job;
}
function endSample(a, job) {
  // A manual check can supersede an older read. A disabled or replaced
  // plugin must not write a late result into a new installation.
  if (pending.get(a.id) !== job) return false;
  pending.delete(a.id);
  return enabled(registry[a.id]) && registry[a.id].digest === job.digest;
}
function recordSample(a, data, refreshFailed) {
  data=plugins.normalizeSample(a.id,data);
  const cached = memory[a.id];
  // A manual check and the subsequent desktop read have independent results.
  // Only the mobile catalog decides which fields and attempts are usable.
  const next = { time: Date.now(), digest: a.digest, data, refreshFailed };
  if ((refreshFailed || data?.error) && cached?.digest === a.digest)
    next.lastSuccess = cached.refreshFailed || cached.data?.error ? cached.lastSuccess : cached;
  memory[a.id] = next;
  send({ sample: a.id, data });
  mobile.changed(a.id);
}
async function tick(forceId, refreshFailed = false) {
  if(quitting)return;
  if (!forceId) services?.sync(registry,enabled);
  for (const a of forceId ? [registry[forceId]] : Object.values(registry)) {
    if (!enabled(a) || pending.has(a.id)) continue;
    const cached = memory[a.id];
    if (
      a.id !== forceId && cached?.digest === a.digest &&
      Date.now() - cached.time < (a.id==="charger-monitor" && hasCharger()?30:a.meta?.quotaInterval?quotaSeconds:a.interval) * 1000
    )
      continue;
    const job = beginSample(a);
    (async () => {
      let data;
      try {
        data = a.id === "flyos-mobile" ? mobile.summary() : await plugins.sample(bundled.provider(a));
      } catch (e) {
        data = { error: String(e.message).slice(-180) };
        fs.appendFileSync(
          p.join(layout.managed?layout.logs:home, "plugins.log"),
          new Date().toISOString() + " " + a.id + " " + data.error + "\n",
        );
      }
      if (endSample(a, job)) recordSample(a, data, refreshFailed);
    })();
  }
}
async function approve(a) {
  if(a?.runtimePending)throw Error("MAA 正在复核运行文件，请稍后重试");
  if(!a||a.invalid)throw Error(a?.problem||"插件未通过校验");
  if(updateBlocked(a.id))throw Error(recoveryMessage);
  const res = await dialog.showMessageBox(win, {
    type: "question",
    title: "启用本地插件",
    message: a.name + "  ·  " + a.version,
    detail: [
      a.dir,
      a.layered ? "完整应用 · "+a.all.length+" 个文件 · "+(a.size/1048576).toFixed(1)+" MiB" : "",
      a.problem,
      a.id==="maa"?"MAA 状态策略 v2 · 仅允许校验后的任务日期、窗口、公告、统计、指定日志和已验证的干员识别截图变化。执行配置、资源与程序更新需要重新确认。":a.runtimeFiles?.length ? "以下可写数据不参与授权校验，请确认不含脚本或指令："+a.runtimeFiles.join("、") : "",
      a.id === "flyos-mobile" ? "配置后会在本机回环地址启动手机看板，已配对设备可通过你配置的 HTTPS 入口访问已授权插件。" : "",
      a.mobileHashes?.has(p.join("mobile", "manifest.json")) ? "此插件提供手机页面。配对时可单独授权其数据和操作。" : "",
      a.provider?.type === "python"
        ? "Python 脚本将以当前用户权限运行，可访问文件与网络。仅启用你信任的代码。"
        : a.provider?.url || "本地静态内容",
      a.launch ? "点击组件可启动 " + (a.launch.path || a.launch.url) : "",
      a.widgets.map((w) => w.template + " " + w.size).join("   "),
    ]
      .filter(Boolean)
      .join("\n\n"),
    buttons: ["取消", "信任并启用"],
    defaultId: 0,
    cancelId: 0,
  });
  if (res.response !== 1) return false;
  if(a.id==="maa"){
    invalidateMaa();scan();
    if(registry.maa?.invalid||registry.maa?.digest!==a.digest)throw Error("确认期间 MAA 文件已变化，请重新检查");
    baseline={digest:a.digest,parts:a.parts};
    write(maaBaseline,baseline);
  }
  allowed[a.id] = a.digest;
  write(permissions, allowed);
  scan();
  tick();
  return true;
}
async function install(dir) {
  const imported=await plugins.importDirectory(dir,root);
  appCache.delete(p.join(root,imported.id).toLowerCase());
  scan();
  const a=registry[imported.id];
  if(!a||a.digest!==imported.digest)throw Error("插件发生变化，请重新检查");
  await approve(a);
  return { plugin:true };
}
function targetDisplay() {
  const primary=screen.getPrimaryDisplay();
  return screen.getAllDisplays().find(d=>d.id!==primary.id) || primary;
}
function wantsFullScreen(){
  return fullScreenPref ?? targetDisplay().id!==screen.getPrimaryDisplay().id;
}
function bounds() {
  const display=targetDisplay();
  const rect = { ...(wantsFullScreen()?display.bounds:display.workArea) };
  // Chromium rounds 2048 physical pixels at 150% up to 1366 DIP.
  // 1365 DIP maps back to the measured 2048 px instead of 2049.
  if (
    display.scaleFactor === 1.5 &&
    display.size.width === 1366 &&
    display.size.height === 1024 &&
    rect.width === 1366
  )
    rect.width--;
  return rect;
}
let fitTimer, layerRequested=false, showingUntil=0;
function updateLayer(active){
  if(!win||win.isDestroyed())return;
  layerRequested=active;
  const above=active && wantsFullScreen();
  if(above)win.setAlwaysOnTop(true,"pop-up-menu");
  else win.setAlwaysOnTop(false);
}
function placeWindow(){
  if(!win || win.isDestroyed())return;
  const full=wantsFullScreen();
  const target=targetDisplay();
  const current=screen.getDisplayMatching(win.getBounds());
  if(win.isFullScreen() && (!full || current.id!==target.id))win.setFullScreen(false);
  if(!win.isFullScreen()){
    win.setBounds(bounds());
    if(full)win.setFullScreen(true);
  }
  updateLayer(layerRequested);
  alerts?.place();
}
function fitDisplay(){
  placeWindow();
  clearTimeout(fitTimer);
  fitTimer=setTimeout(placeWindow,250);
}
function toggleFullScreen(){
  fullScreenPref=!wantsFullScreen();
  savePreferences();
  fitDisplay();
  send({fullScreen:fullScreenPref});
}
function show(){
  if(!win||win.isDestroyed())return;
  showingUntil=Date.now()+350;
  if(win.isMinimized())win.restore();
  fitDisplay();
  win.show();
  win.focus();
  updateLayer(true);
}
function start(file, args, cwd) {
  return new Promise((resolve, reject) => {
    const c = spawn(file, args, {
      cwd,
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    });
    c.once("error", reject);
    c.once("spawn", () => {
      c.unref();
      resolve(true);
    });
  });
}
function interactiveLaunch(target) {
  updateLayer(false);
  return require("./foreground.cjs")(target,bundled.launcher(target),()=>launch(target));
}
async function launch(target) {
  const appId=bundled.launcher(target);
  if(appId)return start("explorer.exe",["shell:AppsFolder\\"+appId]);
  if (target === "@map") {
    const dir = p.join(app.getPath("desktop"), "component-map-v2.6"),
      url = "http://127.0.0.1:4173";
    for (let i = 0; i < 20; i++) {
      try {
        const r = await fetch(url, {
          signal: AbortSignal.timeout(1000),
          redirect: "error",
        });
        if (!(await r.text()).includes("元件定位台"))
          throw Error("4173 端口已被占用");
        return shell.openExternal(url);
      } catch (e) {
        if (e.message.includes("4173 端口")) throw e;
        if (!i) await start("node", ["server.js"], dir);
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    throw Error("元件定位台未就绪");
  }
  if (/^https?:\/\//i.test(target)) return shell.openExternal(target);
  if (!p.isAbsolute(target) || !fs.existsSync(target))
    throw Error("路径不存在，请重新添加");
  if (/\.pyw?$/i.test(target) && fs.statSync(target).isFile())
    return start("python", [target], p.dirname(target));
  const error = await shell.openPath(p.normalize(target));
  if (error) throw Error(error);
}
async function pick(options) {
  const r = await dialog.showOpenDialog(win, options);
  return r.filePaths[0];
}
let alerts, daily, dailyTimer, quick;
const preferences=p.join(home,"actions.json");
const prefs=load(preferences,{});
let desktopEvents;
let services;
let shortcuts=prefs.shortcuts!==false;
let fullScreenPref=typeof prefs.fullScreen==="boolean"?prefs.fullScreen:undefined;
const hideKey="Ctrl + Win + Alt 连按两次";
function savePreferences(){
  write(preferences,{...prefs,shortcuts,fullScreen:fullScreenPref});
}
let quickItems=[];
function bindQuick(){
  if(!quick)return;
  const saved=desktop?.value?.entries||[];
  quick.update(!shortcuts?[]:quickItems.map(item=>{
    const target=saved.find(t=>t.id===item.id&&t.kind==="app")?.target;
    const appId=target&&bundled.launcher(target);
    const match=appId?["app",appId]:target&&p.isAbsolute(target)&&/\.exe$/i.test(target)?["exe",p.normalize(target)]:null;
    return {...item,match};
  }));
}
const maaTarget=p.join(root,"maa","daily.py");
// Serialize admission before checking authorization. "locked" acknowledges
// startup, but only exit releases this worker's slot for the next timer.
let maaSession;
async function runMaa(due){
  while(maaSession){
    if(due?.trigger?.kind!=="scheduled")throw Error(registry.maa?.runtimePending ? maaProblem() : "已有 MAA 任务正在执行");
    await maaSession;
  }
  if(quitting || (due && !due()))throw Error("每日任务已改变，未下发");
  const session=Promise.withResolvers();
  maaSession=session.promise;
  let lease;
  function release(){
    if(maaSession!==session.promise)return;
    lease?.release();
    maaSession=null;
    session.resolve();
  }
  try{
    const grant=allowed.maa, generation=maaGeneration;
    if(test || !grant)throw Error(maaProblem());
    // Wait only before the first scheduled launch. Never replay a worker.
    if(!recheckMaa()){
      const window=maaWriteStarted;
      if(!due || !registry.maa?.runtimePending)throw Error(maaProblem());
      for(const ms of [100,200,400,800,1500]){
        await new Promise(resolve=>setTimeout(resolve,ms));
        if(quitting || !due() || generation!==maaGeneration || allowed.maa!==grant ||
           Date.now()-window.at>=maaAuth.waitLimit)
          throw Error("MAA 定时任务已取消或复核超时，未下发");
        if(recheckMaa())break;
        if(!registry.maa?.runtimePending || maaWriteStarted!==window)throw Error(maaProblem());
      }
      if(!enabled(registry.maa))throw Error("MAA 复核超时，未下发");
    }
    if(!currentMaaGrant())throw Error(maaProblem());
    if(!maaRemote)throw Error("MAA 远程服务未配置");
    lease=maaRemote.reserve();
  }catch(error){release();throw error}
  return new Promise((resolve,reject)=>{
    let child
    try{
      child=spawn("python",["-B","-X","utf8",p.join(__dirname,"maa/maa-daily.py")],{
        cwd:p.dirname(maaTarget),windowsHide:true,stdio:["pipe","pipe","pipe"]
      })
    }catch(e){release();reject(e);return}
    child.stdin.on("error",()=>{})
    let completed
    function finishReport(start){
      completed=undefined
      if(!maaReports)return
      let authorized=false
      try{authorized=!quitting&&recheckMaa()}catch{ /* Keep the pending row. */ }
      if(authorized)void maaReports.finish(start)
      else maaReports.defer(start)
    }
    child.once("close",()=>{if(completed!==undefined)finishReport(completed)})
    child.stderr.on("data",chunk=>console.error("MAA daily:",chunk.toString().slice(-400)))
    child.once("error",e=>{release();reject(e)})
    child.once("close",()=>{release();reject(Error("MAA 任务进程未能启动"))})
    require("node:readline").createInterface({input:child.stdout}).on("line",async op=>{
      const event=/^(capture|stage|report):(\d+(?:\.\d+)?)$/.exec(op)
      if(event){
        const start=Number(event[2])
        if(event[1]==="report"){finishReport(start);return}
        completed=start
        let result=false
        try{
          result=event[1]==="capture"?maaReports.capture(start):await maaReports.stage(start)
        }catch{ /* The worker keeps its execution receipt on disk. */ }
        if(child.stdin.writable)child.stdin.write(JSON.stringify({result})+"\n")
        return
      }
      if(op==="locked")return resolve(true)
      if(op==="busy")return reject(Error("已有 MAA 任务正在执行"))
      let reply
      try{reply={result:await lease.request(op)}}catch(e){reply={error:e.message}}
      if(child.stdin.writable)child.stdin.write(JSON.stringify(reply)+"\n")
    })
  })
}
let maaRemote,maaReports
let maaChild=null,maaFocused=false,maaClosing=Promise.resolve();
function releaseMaa(){
 const child=maaChild;maaChild=null;maaFocused=false;
 if(child){
   maaClosing=new Promise(resolve=>child.once("close",resolve));
   if(child.stdin.writable)child.stdin.end("null\n");
 }
 return child;
}
async function dockMaa(rect){
 if(!rect){releaseMaa();return maaClosing}
 await maaClosing;
 scan();
 if(test || !enabled(registry.maa))throw Error(maaProblem());
 if(!Array.isArray(rect)||rect.length!==4||!rect.every(Number.isFinite))throw Error("窗口尺寸无效");
 const [x,y,w,h]=rect, [width,height]=win.getContentSize();
 const z=win.webContents.getZoomFactor();
 if(x<0||y<0||w<100||h<100||(x+w)*z>width+3||(y+h)*z>height+3)throw Error("请调整 flyOS 窗口大小");
 const scale=z*screen.getDisplayMatching(win.getBounds()).scaleFactor;
 const line=JSON.stringify(rect.map(v=>Math.round(v*scale)))+"\n";
 if(maaChild){if(maaChild.stdin.writable)maaChild.stdin.write(line);return}
 const child=maaChild=spawn("python",["-B","-X","utf8",p.join(__dirname,"maa/maa-window.py"),String(win.getNativeWindowHandle().readUInt32LE())],{windowsHide:true,stdio:["pipe","pipe","ignore"]});
 child.stdin.on("error",()=>{});
 child.stdin.write(line);
 return new Promise((resolve,reject)=>{
   let done=false;
   const fail=message=>{if(!done){done=true;reject(Error(message))}};
   require("readline").createInterface({input:child.stdout}).on("line",s=>{
     try{const r=JSON.parse(s);
       if(typeof r.focus==="boolean"){
         if(child===maaChild){maaFocused=r.focus;updateLayer(win.isVisible()&&(r.focus||win.isFocused()))}
         return;
       }
       if(r.ok){done=true;resolve(true)}else fail(r.error||"无法嵌入")}catch{fail("窗口响应异常")}
   });
   child.on("error",e=>fail(e.message));
   child.on("close",()=>{if(maaChild===child){maaChild=null;maaFocused=false;updateLayer(win.isFocused())}fail("窗口已关闭")});
 });
}

async function action(op, arg) {
  if(op==="maaReports"){
    if(!maaReports||!enabled(registry.maa))throw Error("请先启用 MAA 插件")
    return maaReports.action(arg)
  }
  if(op==="maaRemote"){if(!maaRemote)throw Error("远程服务尚未配置");return maaRemote(arg)}
  if(op==="maaAttached")return !!maaChild;
  if(op==="maaDock")return dockMaa(arg);
  if(op==="maaRun")return daily.manual(maaTarget,runMaa,arg);
  if(op==="notepad") return require("./notepad.cjs")(win,arg);
  switch (op) {
    case "wallet":
      throw Error("Integration unavailable");
    case "quotaInterval":
      if(![30,60,90,180,300,600].includes(arg))throw Error("无效的读取间隔");
      quotaSeconds=arg;
      return;
    case "quickItems":
      quickItems=arg;
      bindQuick();
      return;
    case "shortcuts":
      shortcuts=!!arg;
      savePreferences();
      bindQuick();
      return shortcuts;
    case "dailyPick":
      return pick({title:"选择每天启动的程序或脚本",properties:["openFile"],
        filters:[{name:"程序或脚本",extensions:["exe","lnk","bat","cmd","py","pyw","ps1"]}]});
    case "dailyEdit":
      return daily.edit(arg);
    case "dailyList":
      return daily.list();
    case "dailyRetry":
      await daily.reload();
      void daily.tick().catch(err=>daily.audit("调度异常",null,err.message));
      return daily.list();
    case "mobile":
      return mobile.command(arg);
    case "pluginService": {
      const a=registry[arg.id];
      if(!enabled(a)||!services)throw Error("插件未启用");
      services.set(a,arg.active);
      services.sync(registry,enabled);
      send({plugins:list(),errors});
      return;
    }
    case "testNotice":
      alerts.post("通知已接通","隐藏看板或切换页面不会清除这条消息。请点击确认。");
      return;
    case "init":
      return {
        shortcuts, fullScreen:wantsFullScreen(), hideKey, tasks:daily.list(),dailyIssue:daily.issue(),
        pluginRoot: root,
        ...readDesktop(),
        desktop: app.getPath("desktop"),
        plugins: list(),
        errors,
        auto: app.getLoginItemSettings().openAtLogin,
        samples: Object.fromEntries(
          Object.entries(memory).map(([k, v]) => [k, v.data]),
        ),
      };
    case "save":
      if (!desktop || arg?.version !== 2) throw Error("桌面布局尚未读取，已暂停保存");
      desktop.save(arg);
      bindQuick();
      return;
    case "open":
      return interactiveLaunch(arg);
    case "addFolder":
    case "add": {
      const folder = op === "addFolder";
      const path = folder ? await pick({title:"选择快速启动文件夹", properties:["openDirectory"]}) : arg || (await pick({ title:"选择应用或文件", properties: ["openFile"] }));
      if (!path) return;
      if (
        !folder && fs.statSync(path).isDirectory() &&
        fs.existsSync(p.join(path, "manifest.json"))
      )
        return install(path);
      let icon;
      try {
        icon = (await app.getFileIcon(path, { size: "large" })).toDataURL();
      } catch {}
      return { name: folder ? p.basename(path) || path : p.parse(path).name, target: path, icon };
    }
    case "image": {
      const file = await pick({
        filters: [
          {
            name: "图片",
            extensions: ["png", "jpg", "jpeg", "webp", "ico", "svg"],
          },
        ],
      });
      if (!file) return;
      if (fs.statSync(file).size > 16777216)
        throw Error("请选择小于 16 MB 的图片");
      const type =
        { ".svg": "svg+xml", ".ico": "x-icon", ".jpg": "jpeg" }[
          p.extname(file).toLowerCase()
        ] || p.extname(file).slice(1);
      return (
        "data:image/" +
        type +
        ";base64," +
        fs.readFileSync(file).toString("base64")
      );
    }
    case "login":
      app.setLoginItemSettings({ openAtLogin: !!arg });
      return app.getLoginItemSettings().openAtLogin;
    case "fullscreen":
      toggleFullScreen();
      return;
    case "hide":
      win.hide();
      return;
    case "quit":
      quitting = true;
      app.quit();
      return;
    case "folder":
      return shell.openPath(root);
    case "import": {
      const f = await pick({ properties: ["openDirectory"] });
      if (f) return install(f);
      return;
    }
    case "revokeMaa": {
      delete allowed.maa;delete memory.maa;
      write(permissions,allowed);scan();return;
    }
    case "toggle": {
      if(arg==="maa")invalidateMaa();
      scan();
      const a = registry[arg];
      if (!a) throw Error("插件不可用");
      if (enabled(a)) {
        if(arg==="ai-quota")allowed[arg]=false;
        else delete allowed[arg];
        delete memory[arg];
        write(permissions, allowed);
        scan();
        return;
      }
      if(arg==="ai-quota"&&a.digest===aiDigest){
        delete allowed[arg];
        write(permissions,allowed);
        scan();tick();return true;
      }
      return approve(a);
    }
    case "plugin": {
      if(typeof arg==="string")appCache.delete(p.join(root,arg).toLowerCase());
      scan();
      const a = registry[arg];
      if (!enabled(a) || !a.launch) throw Error("插件未启用");
      return interactiveLaunch(
        a.launch.type === "file" ? p.join(a.dir, a.launch.path) : a.launch.url,
      );
    }
    case "refresh": {
      scan();
      const a = registry[arg];
      if (!enabled(a)) return;
      if (a.refreshEntry) {
        if (pending.get(a.id)?.manual) return { ok: false, error: "正在刷新" };
        const job = beginSample(a, true);
        const run = require("node:util").promisify(require("node:child_process").execFile);
        let result;
        try {
          const r = await run("python", ["-B", "-X", "utf8", p.join(a.dir, a.refreshEntry), "--trigger", "manual"], {
            cwd: a.dir, windowsHide: true, timeout: a.refreshTimeout || 30000, maxBuffer: 65536,
          });
          try { result = JSON.parse(String(r.stdout).trim().split(/\r?\n/).pop() || "{}"); }
          catch { result = { ok: true }; }
        } catch (e) {
          let parsed = null;
          for (const text of [e.stdout, e.stderr]) {
            if (parsed) break;
            try { parsed = JSON.parse(String(text || "").trim().split(/\r?\n/).pop() || ""); } catch {}
          }
          result = parsed || { ok: false, error: e.killed || e.code === "ETIMEDOUT" ? "只读检查超时" : "只读检查启动失败" };
        }
        if (endSample(a, job)) tick(a.id, result?.ok === false);
        return result;
      }
      tick(a.id);
      return;
    }
    case "stats":
      return {
        ...await require("./sensors.cjs").sample(),
        ram: os.totalmem(),
        free: os.freemem(),
        up: os.uptime(),
        cpu: os
          .cpus()
          .reduce(
            (a, c) => [
              a[0] + c.times.idle,
              a[1] + Object.values(c.times).reduce((x, y) => x + y),
            ],
            [0, 0],
          ),
      };
  }
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => win && show());
  app.on("before-quit", (e) => {
    quitting=true;
    const child=releaseMaa();
    if(child && child.exitCode===null){
      e.preventDefault();
      child.once("close",()=>app.quit());
    }
  });
  function stopServices(){
    quitting = true;
    daily?.close();daily?.audit("调度器退出");clearInterval(dailyTimer);
    quick?.close();
    services?.close();
    mobile.close();
    desktopEvents?.close();
    alerts?.close();
    require("./sensors.cjs").close();
  }
  app.whenReady().then(async () => {
    await checkPendingUpdate();
    setupPlugins();
    if(!updateHold&&!fs.existsSync(permissions)){
      bundled.setup(root);
      fs.writeFileSync(permissions,JSON.stringify(allowed),{flag:"wx",mode:0o600});
    }
    scan();
    protocol.handle("fly-widget", (request) => {
      const [id, key, digest] = new URL(request.url).pathname
        .slice(1)
        .split("/");
      const a = registry[id],
        w =
          enabled(a) &&
          a.digest === digest &&
          a.widgets.find((v) => v.key === key && v.template === "html");
      if (!w) return new Response("Disabled", { status: 403 });
      const html=w.html;
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy":
            "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'",
        },
      });
    });
    const icon = nativeImage.createFromPath(p.join(__dirname, "../../icon.png"));
    win = new BrowserWindow({
      skipTaskbar: true,
      ...bounds(),
      show: false,
      frame: false,
      backgroundColor: "#fffefa",
      icon,
      webPreferences: {
        preload: p.join(__dirname, "preload.cjs"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: !test,
      },
    });
    win.setMenu(null);
    win.once("closed",stopServices);
    win.webContents.on("render-process-gone",releaseMaa);
    win.webContents.on("will-prevent-unload",()=>{quitting=false;});
    win.on("focus",()=>updateLayer(true));
    win.on("blur",()=>{if(maaChild){
        setTimeout(()=>{if(!win.isDestroyed()&&!win.isFocused()&&!maaFocused)updateLayer(false)},220);
      }else if(Date.now()>=showingUntil)updateLayer(false)});
    win.on("hide",()=>updateLayer(false));
    win.webContents.on("before-input-event",(event,input)=>{
      if(input.key==="F11"&&!input.alt&&!input.control&&!input.meta&&!input.shift){
        event.preventDefault();
        if(input.type==="keyDown"&&!input.isAutoRepeat)toggleFullScreen();
      }
    });
    win.webContents.on("will-frame-navigate", (e) => {
      if (
        !e.isMainFrame &&
        !e.url.startsWith("fly-widget://local/")
      )
        e.preventDefault();
    });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.webContents.session.setPermissionRequestHandler((w, perm, cb) =>
      cb(false),
    );
    win.on("close", (e) => {
      if (!quitting) {
        e.preventDefault();
        win.hide();
      }
    });
    tray = new Tray(icon.resize({ width: 24 }));
    tray.setToolTip("flyOS");
    tray.on("click", show);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "显示看板", click: show },
        { label: "隐藏看板    "+hideKey, click:()=>win.hide() },
        { label: "切换全屏    F11", click:toggleFullScreen },
        { label: "插件目录", click: () => shell.openPath(root) },
        { label: "退出", click: () => app.quit() },
      ]),
    );
    for (const ev of [
      "display-added",
      "display-removed",
      "display-metrics-changed",
    ])
      screen.on(ev, fitDisplay);
    const remoteConfig=load(p.join(layout.data("maa"),"remote.json"),null)
    if(!test&&remoteConfig)maaRemote=require("./maa/maa-remote.cjs")(remoteConfig,currentMaaGrant,captureMaaGrant)
    if(maaRemote){
      maaReports=require("./maa/maa-bark.cjs").service(layout,maaRemote,{authorized:currentMaaGrant})
      if(enabled(registry.maa))void maaReports.resume()
    }
    ipcMain.handle("fly", async (e, ...args) => {
      if (e.senderFrame !== win.webContents.mainFrame) throw Error("无权限");
      return action(...args);
    });
    alerts=require("./alerts.cjs")(home,bounds,test);
    if(!test)services=bundled.manager(home,prefs,savePreferences,alerts.post);
    daily=require("./daily.cjs")({home,send,logDir:test?null:layout.logs,report:alerts.post,run:(target,due)=>{
      if(p.resolve(target).toLowerCase()===maaTarget.toLowerCase())return runMaa(due);
      if(/\.ps1$/i.test(target))return start("powershell.exe",["-NoProfile","-File",target],p.dirname(target));
      return launch(target);
    }});
    if(!test)quick=await require("./quick-launch.cjs")(
      id=>send({quick:id}),
      keys=>alerts.post("全局快捷键被占用",keys.join("、")+" 注册失败，请关闭冲突的快捷键后在设置中重新开启。"),
      ()=>updateLayer(false)
    );
    fitDisplay();
    await win.loadFile(p.join(__dirname, "../../dist/index.html"));
    fitDisplay();
    if (!test) {
      show();
      desktopEvents=require("./desktop-events.cjs")(()=>{
        show();
        send({widgetHome:true});
      },()=>win.hide());
      const setupMaa=p.join(layout.data("maa"),"install.pending");
      let setupPending=fs.existsSync(setupMaa);
      const schedule=()=>{
        if(setupPending && registry.maa && !daily.issue()){
          try{
            daily.ensure(maaTarget,"04:00");
            fs.unlinkSync(setupMaa);
            setupPending=false;
            if(!registry.maa.invalid&&!enabled(registry.maa))approve(registry.maa).catch(console.error);
          }catch{daily.audit("无法完成默认任务配置，保留安装待办")}
        }
        daily.tick().catch(err=>daily.audit("调度异常",null,err.message));
      };
      schedule();
      dailyTimer=setInterval(schedule,10000);
    }
    setInterval(tick, 1000);
    tick();
    let debounce;
    const watcher=fs.watch(root, { recursive: true }, (_, file) => {
      const id=file && String(file).split(/[\\/]/)[0];
      if(id?.startsWith("."))return;
      if(!id||id.toLowerCase()==="maa"){
        if(id==="maa"&&!checkingMaa&&maaAuth.unchanged(registry.maa,String(file).slice(4)))return;
        if(id==="maa"&&allowed.maa){recheckMaa();return}
        invalidateMaa();
      }
      if(id)appCache.delete(p.join(root,id).toLowerCase());
      else appCache.clear();
      if(!debounce)debounce=setTimeout(()=>{debounce=null;scan()},500);
    });
    watcher.on("error",()=>{appCache.clear();scan()});
    if (test) require("../../tests/smoke.cjs")(win, app, { scan, install, action });
  });
}

