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
const fixtures=require("./devkit/fixtures.cjs");
const pins=fixtures.pins();
const sandbox=!!layout.sandbox;
if(layout.data){
  process.env.FLYOS_MAA_PLUGIN=p.join(layout.plugins,"maa");
  process.env.FLYOS_MAA_DATA=layout.data("maa");
  process.env.FLYOS_MAA_LOGS=layout.logs;
}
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
  app.setPath("sessionData",layout.system);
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
const approvalFile=require("./permissions.cjs");
const approvalRetryDelays=[80,240,600,1200];
let allowed=Object.create(null), persistedApprovals, approvalState="unknown", approvalIssue="";
let maaWatchBaseline;
function publishApprovals(grants){
  if(maaWatchBaseline && maaWatchBaseline.grant!==grants.maa)maaWatchBaseline=undefined;
  allowed=grants;
  persistedApprovals={...grants};
  approvalState="ready";
}
let approvalTimer, approvalAttempts=0, setupDeferred=false, interruptedGrant;
// All readers of the MAA grant must enter the same bounded retry path.
// A cached grant may identify a waiting request, never authorize it.
function suspendApprovals(){
  if(approvalState==="ready" && allowed.maa)noteMaaGrantReadFailure();
  approvalState="unknown";
  allowed=Object.create(null);
  persistedApprovals=undefined;
  approvalIssue=approvalFile.unreadable;
}
function readApprovals(initial=false){
  try{
    const previousMaa=allowed.maa||interruptedGrant;
    const grants=approvalFile.read(fs,permissions,initial);
    if(grants===null)approvalState="first";
    else{
      if(approvalState==="ready"){
        const ids=new Set([...Object.keys(persistedApprovals),...Object.keys(grants)]);
        const changed=[...ids].filter(id=>persistedApprovals[id]!==grants[id]);
        if(!changed.length)return true;
        for(const id of changed)developer?.authorizationChanged(id);
      }
      publishApprovals(grants);
      // Switching directly between two enabled versions also ends the old grant.
      if(previousMaa && grants.maa!==previousMaa)revokeMaaGrant();
    }
    approvalIssue="";
    interruptedGrant=undefined;
    clearTimeout(approvalTimer);
    approvalTimer=undefined;
    return true;
  }catch{
    suspendApprovals();
    return false;
  }
}
function requireApprovals(){
  if(approvalState!=="ready")throw Error(approvalIssue||approvalFile.unreadable);
}
function retryApprovalsLater(){
  if(quitting||approvalTimer||approvalAttempts>=approvalRetryDelays.length)return;
  // A timer may be the last handle keeping an unsubmitted daily trigger alive.
  approvalTimer=setTimeout(()=>{
    approvalTimer=undefined;
    scan();
  },approvalRetryDelays[approvalAttempts++]);
}
readApprovals(true);
const paused=new Set(),authorizing=new Set();
// A probe may need the plugin enabled internally. Keep the user-facing
// authorization lock until the whole switch (including rollback) settles.
function switching(id){
  return !!id&&!!developer?.synchronizing(id);
}
function assertMutable(id){
  requireApprovals();
  if(switching(id))throw Error("插件正在切换版本，请在更新或回滚完成后再更改启用状态");
  if(paused.has(id)||authorizing.has(id))throw Error("插件正在复核，暂时无法更改授权");
}
let maaQueue,developer,notice,serviceIssue="",mobileIssue="",maaRecoveryIssue="";
// Publish a user decision only after its durable write. Re-enabling the
// same digest later cannot revive an invalidated update confirmation.
function saveApproval(id,grant,{plugin,user=true}={}){
  requireApprovals();
  if(!setupDeferred)approvalFile.checkCurrent(fs,permissions,persistedApprovals,id,grant);
  const next={...persistedApprovals};
  if(grant===undefined)delete next[id];
  else next[id]=grant;
  if(id==="maa"&&grant){
    const candidate={digest:plugin.digest,parts:plugin.parts};
    if(plugin.maaPolicy?.resources||plugin.maaPolicy?.mode&&plugin.maaPolicy.mode!=="smart")candidate.maaPolicy=plugin.maaPolicy;
    maaAuth.saveApproval(maaBaseline,permissions,baseline,candidate,next);
    baseline=candidate;
  }else write(permissions,next);
  publishApprovals(next);
  if(user)developer?.authorizationChanged(id);
}
const approved=a=>!!(approvalState==="ready" && a?.digest && !a.invalid && (allowed[a.id]===a.digest ||
  (a.id==="ai-quota" && a.digest===pins["ai-quota"]?.digest && allowed[a.id]===undefined)));
const walletIds=["ai-quota","deepseek"];
let walletJob, walletSnapshot;
// A completed reading must not outlive the same pair of grants as its request.
const walletScope=()=>JSON.stringify(walletIds.map(id=>[registry[id]?.digest,allowed[id]]));
function walletAuthorized(job) {
  if (quitting || !walletIds.every(id=>enabled(registry[id]))) return false;
  const scope=walletScope();
  if (walletSnapshot && walletSnapshot.scope!==scope) return false;
  return !job || (job===walletJob && !job.controller.signal.aborted && job.scope===scope);
}
function checkWalletGrants(job) {
  if (!walletAuthorized(job)) return false;
  try {
    const grants=approvalFile.read(fs,permissions);
    if (walletIds.every(id=>grants[id]===allowed[id])) return true;
  } catch { /* An unreadable grant cannot authorize a balance write. */ }
  revokeWallet();
  return false;
}
function revokeWallet() {
  if (!walletJob && !walletSnapshot) return;
  walletJob?.controller.abort();
  walletJob=undefined;
  walletSnapshot=undefined;
  if (!quitting) {
    mobile.changed("ai-quota");
    send({walletInvalidated:true});
  }
}
function readWallet(manual,notify=false) {
  const unavailable={error:"请先启用 AI 额度和 DeepSeek 插件"};
  if (walletIds.some(id=>tasks.stopping(id))) return {error:"插件即将停用"};
  if (!checkWalletGrants(walletJob)) { revokeWallet(); return unavailable; }
  if (walletJob) {
    if (manual) markManual(walletJob);
    if (notify) walletJob.notify=true;
    return walletJob.result;
  }
  const job={controller:new AbortController(),notify,scope:walletScope()};
  if (manual) markManual(job);
  walletJob=job;
  job.result=Promise.resolve().then(async()=>{
    if (!walletAuthorized(job)) return unavailable;
    let value;
    try {
      if (sandbox||test) value={currency:"CNY",balance:50,bonus:5,time:Date.now(),history:[]};
      else if (process.platform!=="win32") value={error:"需要 Windows Harness"};
      else {
        const balance=require("../../packages/ai-quota/services/hostbalance.cjs");
        const raw=await balance(job.controller.signal);
        // No asynchronous gap between the last grant check and the history write.
        if (!checkWalletGrants(job)) return unavailable;
        value=balance.record(home,raw);
      }
    } catch { value={error:"余额记录失败"}; }
    if (!checkWalletGrants(job)) return unavailable;
    walletSnapshot=value.error ? {scope:job.scope,at:walletSnapshot?.at,failed:true} :
      {scope:job.scope,value:value.balance,unit:value.currency==="USD"?"$":"¥",at:value.time,failed:false};
    if (job.notify) send({walletRead:value});
    return value;
  }).finally(()=>{
    job.finish?.();
    if (walletJob===job) {
      walletJob=undefined;
      mobile.changed("ai-quota");
    }
  });
  mobile.changed("ai-quota");
  return job.result;
}
const business=require("./business.cjs").createBusiness({
  root,inbox:p.join(home,"inbox"),sandbox:sandbox||test,enabled:id=>!!enabled(registry[id]),
  trusted:id=>!!enabled(registry[id])&&fixtures.compatible(pins,registry[id]),
  queue:()=>maaQueue,changed:id=>mobile.changed(id),refresh:(id,manual)=>void tick(id,false,manual),
  refreshWallet:()=>void readWallet(true,true),wallet:()=>walletSnapshot
});
const tasks=require("./tasks.cjs").createTasks({
  queue:()=>maaQueue,pending,plugin:id=>registry[id],isEnabled:enabled,
  related:()=>walletJob?walletIds.map(id=>[id,walletJob]):[],
  changed:()=>send({plugins:list(),errors}),
  async disable(id){
    assertMutable(id);
    saveApproval(id,id==="ai-quota"?false:undefined);
    delete memory[id];
    scan();
    await business.pause(id);
  }
});
const mobile = require("./mobile.cjs").mobileBridge({
  home,business,
  sampleFor(id) {
    const digest = registry[id]?.digest;
    const latest = memory[id]?.digest === digest ? memory[id] : null;
    const refreshing = pending.get(id)?.digest === digest || (id==="ai-quota" && !!walletJob);
    return { digest, ...latest, refreshing };
  },
  resample(id, digest) {
    const a = registry[id];
    if (!enabled(a) || a.digest !== digest) throw Error("插件状态已变更");
    // Only re-sample the approved provider. Do not expose refreshEntry or IPC.
    void tick(id,false,true);
  },
});
const bundled=require("./plugin-services.cjs");
const aiDigest=pins["ai-quota"]?.digest;
let quotaSeconds=90;
const audioDigest=pins["soundswitch"];
function trustedAudio(){
  const a=registry.soundswitch;
  return a?.digest===audioDigest && !!enabled(a);
}
function trustedNetwork(){
  return fixtures.compatible(pins,registry.flclash) && !!enabled(registry.flclash);
}
function hasCharger() {
  const a = registry["charger-monitor"];
  return !!enabled(a) && fixtures.compatible(pins,a);
}
function setupPlugins() {
  fs.mkdirSync(root, { recursive: true });
  setupDeferred=true;
  // Re-read after app readiness before any synchronous recovery or setup.
  if(approvalState!=="first"&&!readApprovals())return;
  let first=approvalState==="first";
  if(first){
    // Never overwrite a file that appeared between startup and initialization.
    try{
      fs.writeFileSync(permissions,"{}",{flag:"wx",mode:0o600});
      publishApprovals(Object.create(null));
    }catch{
      first=false;
      if(!readApprovals())return;
    }
  }
  // Recovery can replace both plugin files and grants. Run it only after
  // the full authorization map has been loaded, before starting any service.
  try{developer?.recover()}
  catch{
    // A malformed or conflicting journal cannot identify a safe installation.
    // Keep the desktop available without granting or retrying in a loop.
    approvalState="recovery";
    approvalIssue="更新恢复记录或备份无法核对，插件已暂停。请保留原件，检查后重新读取授权。";
    allowed=Object.create(null);
    persistedApprovals=undefined;
    return;
  }
  const next={...allowed};
  if(sandbox)fixtures.installFixtures(root,next);
  if(first){
    const dest=p.join(root,"hello");
    if(!fs.existsSync(dest))fs.cpSync(p.join(__dirname,"../../examples","hello"),dest,{recursive:true});
    bundled.setup(root);
  }
  if(sandbox&&JSON.stringify(next)!==JSON.stringify(allowed)){
    write(permissions,next);
    publishApprovals(next);
  }
  setupDeferred=false;
}
function send(data) {
  if (win && !win.isDestroyed()) win.webContents.send("event", data.plugins?{...data,approvalIssue}:data);
}
const appCache=new Map();
const maaAuth=require("./maa/maa-auth.cjs"),maaKey=p.join(root,"maa").toLowerCase();
const maaState=require("./maa/maa-state.cjs");
const maaAudit=maaAuth.audit(home);
const maaBaseline=p.join(home,"maa-authorized-files.json");
let baseline=maaAuth.readBaseline(maaBaseline),checkingMaa=false,maaRetry=0,maaTimer;
let maaWriteStarted=null, maaApprovalRetry=null, pluginScanTimer;
// The whole package, including enabled.json, has one bounded review.
// Preserve the earliest observation even when no client is polling.
function noteMaaGrantReadFailure(){
  // A failed package review can retire the waiting grant before the last
  // enabled.json retry. Keep its audit evidence separate from eligibility.
  if(maaApprovalRetry?.retired)return;
  interruptedGrant=allowed.maa;
  if(maaWriteStarted?.grant!==allowed.maa){
    maaWriteStarted={grant:allowed.maa,at:Date.now(),busy:!!maaQueue?.busy(),
      reason:"enabled.json · 授权文件暂不可读"};
  }
  maaApprovalRetry??={grant:allowed.maa,at:maaWriteStarted.at,busy:maaWriteStarted.busy,
    retired:false,exhausted:false};
}
function observeMaaBusy(){
  const busy=!!maaQueue?.busy();
  if(maaApprovalRetry && !maaApprovalRetry.exhausted && busy)maaApprovalRetry.busy=true;
  return busy;
}
function finishMaaApprovalRetries(){
  if(approvalState!=="unknown" || approvalTimer || approvalAttempts<approvalRetryDelays.length)return;
  // The final package scan has already covered queued watcher events.
  clearTimeout(pluginScanTimer);
  pluginScanTimer=undefined;
  const retry=maaApprovalRetry;
  if(!retry || retry.exhausted)return;
  retry.exhausted=true;
  const wait=maaWriteStarted, detail=wait?.scan || wait?.firstScan;
  const subject=detail ? detail+"，enabled.json" : "enabled.json ·";
  const problem="MAA · "+subject+" 授权读取重试耗尽（"+approvalAttempts+" 次），原授权代次失效";
  const busy=!!(retry.busy || wait?.busy || maaQueue?.busy());
  if(!paused.has("maa"))maaAudit.observe({invalid:true,problem},retry.grant,baseline,busy,retry.at);
  interruptedGrant=undefined;
  maaWriteStarted=null;
  return problem;
}
function invalidateMaa(){
  checkingMaa=true;appCache.delete(maaKey);
}
// Nested checks share one decision. Timestamp successful validation itself:
// reading a report or synchronizing services afterwards is not verification.
let maaReview=null;
function markMaaVerified(){
  if(maaReview && maaWriteStarted){
    maaReview.wait=maaWriteStarted;
    maaReview.verifiedAt=Date.now();
  }
}
function withMaaReview(check){
  if(maaReview)return check();
  maaReview={};
  try{
    const result=check();
    const {wait,verifiedAt}=maaReview;
    // A later failed grant read leaves the original wait open for its retry.
    if(wait && wait===maaWriteStarted && enabled(registry.maa) && wait.grant===allowed.maa){
      maaWriteStarted=null;
      if(!wait.expired && verifiedAt-wait.at>=maaAuth.waitLimit){
        revokeMaaGrant(true);
        maaAudit.observe({invalid:true,problem:maaAuth.timeoutReason(wait)},wait.grant,baseline,wait.busy,wait.at);
        return false;
      }
    }
    return result;
  }finally{maaReview=null}
}
function readMaa(name = "maa", readFailure) {
  // Keep comparing on the last retry even though its timer has fired.
  // approved() still requires a fresh grant before any execution.
  const interrupted = interruptedGrant;
  const grant = allowed.maa || interrupted;
  const status = maaAuth.review(() => {
    if (readFailure) throw readFailure;
    if (name !== "maa") throw Error("MAA 目录名称无效");
    return readInstalled(p.join(root,name));
  }, {grant, baseline, wait:maaWriteStarted, version:registry.maa?.version,
      busy:observeMaaBusy(), paused:paused.has("maa")});
  const a = status.plugin;
  // Keep only the inputs a file notification needs to disprove this grant.
  // Never put them on a pending registry entry or in the executable cache.
  if(approved(a) && !paused.has("maa") && a.parts && a.dir){
    maaWatchBaseline={generation:maaGeneration,grant:a.digest,dir:a.dir,parts:a.parts,maaPolicy:a.maaPolicy};
  }
  // Losing the grant file must neither reset a file review deadline nor
  // conceal an observed change to the protected files.
  if (interrupted && !a.runtimePending && a.digest!==interrupted) interruptedGrant=undefined;
  if(!grant || a.digest!==grant || maaWriteStarted?.grant!==grant)maaWriteStarted=status.wait;
  else if(!interrupted)markMaaVerified();
  checkingMaa = !!(a.invalid || a.runtimePending);
  clearTimeout(maaTimer);
  maaTimer=undefined;
  if (!checkingMaa) maaRetry=0;
  else {
    appCache.delete(maaKey);
    // A package retry must not silently restart exhausted grant reads.
    if (!quitting && (approvalState!=="unknown" || approvalTimer)) {
      let delay = status.retry;
      if (!status.wait && maaRetry < 3) delay = [300,850,1800][maaRetry++];
      if (delay) maaTimer = setTimeout(recheckMaa,delay);
    }
  }
  return bundled.attach(a);
}
let pluginErrors = [];
function recheckMaa() {
  if (quitting || paused.has("maa")) return false;
  return withMaaReview(reloadMaa);
}
function reloadMaa() {
  const previous = registry.maa, active = enabled(previous), priorWait = maaWriteStarted;
  invalidateMaa();
  // A change to shared grants has to reach every affected service.
  const before = allowed;
  if (approvalState !== "ready" || !readApprovals() ||
      (before !== allowed && [...new Set([...Object.keys(before), ...Object.keys(allowed)])]
        .some(id => id !== "maa" && before[id] !== allowed[id]))) {
    scan();
    return enabled(registry.maa);
  }
  baseline=maaAuth.recoverBaseline(maaBaseline,allowed.maa,baseline);
  const current = readMaa();
  registry.maa = current;
  // A pending check can already make active false before an actual withdrawal.
  if (!previous || before.maa !== allowed.maa || active !== enabled(current) || previous.digest !== current.digest ||
      previous.problem !== current.problem || previous.runtimePending !== current.runtimePending ||
      previous.invalid !== current.invalid || priorWait?.scan !== maaWriteStarted?.scan ||
      priorWait?.busy !== maaWriteStarted?.busy) publishPlugins(true);
  return enabled(current);
}
// Each admission keeps its original token by identity. A later timeout on
// the same digest cannot change why an earlier generation was retired.
let maaGeneration = {timedOut:false};
function retireMaaGeneration(timedOut=false) {
  maaWatchBaseline=undefined;
  if(approvalState==="unknown" && maaApprovalRetry){
    if(maaApprovalRetry.retired)return;
    maaApprovalRetry.retired=true;
  }
  maaGeneration.timedOut = timedOut;
  maaGeneration = {timedOut:false};
}
function revokeMaaGrant(timedOut=false){
  retireMaaGeneration(timedOut);
  maaRemote?.revoke?.(timedOut);
  maaReports?.revoke?.();
}
// A review can finish between polls. Check for a continuous grant even
// when the plugin has returned to the same version since the last poll.
function captureMaaGrant() {
  const grant = allowed.maa, generation = maaGeneration;
  const retired = () => generation.timedOut ? "timeout" : "deny";
  return () => {
    if (quitting || !grant) return "deny";
    if (generation !== maaGeneration) return retired();
    const valid = recheckMaa();
    if (generation !== maaGeneration) return retired();
    if (valid && allowed.maa === grant) return "allow";
    if ((registry.maa?.runtimePending && maaWriteStarted?.grant === grant) ||
        (approvalTimer && interruptedGrant === grant)) return "wait";
    return "deny";
  };
}
function maaProblem(){
  if(approvalIssue)return approvalIssue;
  if(runtimeIssue)return runtimeIssue;
  if(maaRecoveryIssue)return maaRecoveryIssue;
  if(paused.has("maa"))return "MAA 正在验证更新，请稍后重试";
  if(registry.maa?.verifyingItems)return "MAA 正在核验官方物品资源";
  if(registry.maa?.runtimePending)return registry.maa.problem || "MAA 正在等待运行数据写入完成";
  return registry.maa?.problem || (checkingMaa?"MAA 正在重新校验，请稍后重试":"请先在插件管理中启用 MAA");
}
function readInstalled(dir){
  const key=p.resolve(dir).toLowerCase(),cached=appCache.get(key);
  if(cached && Date.now()-cached.at<30000)return cached.plugin;
  const plugin=plugins.read(dir,{maaPolicy:key===maaKey?baseline?.maaPolicy:undefined,
    maaParts:key===maaKey?baseline?.parts:undefined,
    verifyOnline:key===maaKey&&!!allowed.maa&&!sandbox&&!test&&!quitting&&!paused.has("maa")});
  if(plugin.layered)appCache.set(key,{plugin,at:Date.now()});
  else appCache.delete(key);
  return plugin;
}
function watchPlugins() {
  function unchangedMaaFile(event) {
    const current=registry.maa, interrupted=approvalTimer && interruptedGrant;
    const grant=allowed.maa || interrupted;
    const pending=current?.runtimePending && !current.parts && !paused.has("maa") &&
      grant && maaWriteStarted?.grant===grant && maaWatchBaseline?.generation===maaGeneration &&
      maaWatchBaseline.grant===grant;
    const unchanged=maaAuth.unchanged(pending?maaWatchBaseline:current,event,error=>{
      // An unnamed event may already have blocked execution. A verified
      // edit or hard read error must still retire the waiting generation.
      if(paused.has("maa")||(!pending&&!approved(current)&&!interrupted))return;
      registry.maa=readMaa("maa",error);
      publishPlugins(true,interrupted);
    });
    // Matching a single file can never settle or skip a pending review.
    return unchanged && !pending && !checkingMaa;
  }
  const watcher=fs.watch(root, { recursive: true }, (_, file) => {
    const id=file && String(file).split(/[\\/]/)[0];
    if(id?.startsWith("."))return;
    if(!id||id.toLowerCase()==="maa"){
      if(id==="maa"&&unchangedMaaFile(String(file).slice(4)))return;
      if(id==="maa"&&allowed.maa&&!paused.has("maa")){recheckMaa();return}
      invalidateMaa();
    }
    if(id)appCache.delete(p.join(root,id).toLowerCase());
    else appCache.clear();
    if(!pluginScanTimer)pluginScanTimer=setTimeout(()=>{pluginScanTimer=undefined;scan()},500);
  });
  watcher.on("error",()=>{appCache.clear();scan()});
}
function scan() {
  return withMaaReview(scanPlugins);
}
function scanPlugins() {
  const retryingApproval=approvalState==="unknown";
  if(retryingApproval){
    if(setupDeferred)setupPlugins();
    else readApprovals();
    if(approvalState==="ready")appCache.clear();
    else retryApprovalsLater();
  }
  const ready=approvalState==="ready";
  // A timeout or a protected change can clear interruptedGrant during this scan.
  // Keep the comparison digest for local diagnostics only.
  const interruptedForAudit=interruptedGrant;
  // Each attempt must see a new directory error, including attempts 1–3.
  if(interruptedForAudit)appCache.delete(maaKey);
  if(ready)baseline=maaAuth.recoverBaseline(maaBaseline,allowed.maa,baseline);
  let next = {},
    bad = approvalIssue?[approvalIssue]:[];
  for (const e of fs
    .readdirSync(root, { withFileTypes: true })
    .filter((x) => x.isDirectory() && !x.name.startsWith("."))) {
    if(e.name.toLowerCase()==="maa"){next.maa=readMaa(e.name);continue}
    try {
      if(layout.hideDemo && e.name==="mobile-demo")continue;
      const a = readInstalled(p.join(root, e.name));
      if (a.id !== e.name) throw Error("目录名须与 id 一致");
      next[a.id] = bundled.attach(a);
    } catch (err) {
      const problem=e.name+" · "+err.message;
      bad.push(problem);
      if(/^[a-z][a-z0-9_-]{0,47}$/.test(e.name))next[e.name]={
        id:e.name,name:e.name,version:"未通过校验",widgets:[],invalid:true,problem
      };
    }
  }
  if(!next.maa){
    clearTimeout(maaTimer);
    // A missing installation ends the old grant even during an enabled.json retry.
    const missingGrant=allowed.maa || interruptedGrant;
    interruptedGrant=undefined;
    maaWriteStarted=null;
    if(missingGrant)next.maa={id:"maa",name:"MAA · 明日方舟",version:"未通过校验",widgets:[],invalid:true,
      problem:"MAA · manifest.json · 授权目录不存在或不是普通目录"};
  }
  pluginErrors=bad;
  registry = next;
  if(ready&&maaRuntimeReady&&!maaQueue&&!paused.has("maa"))startMaaRuntime();
  publishPlugins(false,interruptedForAudit);
  // Publication can recheck the same file for a report. Reset retries only
  // when that read has also succeeded.
  if(approvalState==="ready"){
    approvalAttempts=0;
    maaApprovalRetry=null;
  }
  if(retryingApproval&&!approvalTimer)maaQueue?.approvalSettled?.(approvalState==="ready"&&!quitting);
  if(startupSchedules.length&&(maaQueue||(!approvalTimer&&!runtimeTimer)))releaseStartupSchedules();
}
function publishPlugins(onlyMaa,interruptedForAudit) {
  const next=registry, bad=pluginErrors.slice(), suspended=new Map();
  const auditGrant=approvalState==="ready" ? allowed.maa : interruptedForAudit;
  const recordReview=next.maa?.runtimePending
    ? maaWriteStarted?.scan
    : approvalState==="ready" || (interruptedForAudit && next.maa?.problem);
  if(recordReview && !paused.has("maa"))
    maaAudit.observe(next.maa,auditGrant,baseline,maaWriteStarted?.busy??maaQueue?.busy(),maaWriteStarted?.at);
  const exhausted=finishMaaApprovalRetries();
  // A pending package cannot keep the old generation or a remote
  // reservation alive once the grant itself can no longer be verified.
  if(exhausted && next.maa?.runtimePending)next.maa={
    id:"maa",name:next.maa.name,version:"未通过校验",widgets:[],invalid:true,problem:exhausted
  };
  if(next.maa?.problem&&!next.maa.runtimePending)bad.push(next.maa.problem);
  if(!next.maa?.runtimePending && !(approvalTimer && interruptedGrant)){
    if(!enabled(next.maa))retireMaaGeneration(next.maa?.runtimeTimedOut===true);
    maaQueue?.reviewSettled?.();
  }
  if(next.maa?.runtimePending&&!next.maa.invalid&&allowed.maa)suspended.set("maa",allowed.maa);
  if(runtimeIssue)bad.push(runtimeIssue);
  if(!onlyMaa&&!walletAuthorized(walletJob))revokeWallet();
  for (const [id, job] of pending) {
    if (onlyMaa && id!=="maa") continue;
    if (!enabled(next[id]) || next[id].digest !== job.digest) pending.delete(id);
  }
  for (const id of Object.keys(memory)) {
    if (onlyMaa && id!=="maa") continue;
    if (!enabled(next[id]) || next[id].digest !== memory[id].digest) delete memory[id];
  }
  if(!enabled(registry.maa)){
    // A pending configuration still invalidates previously registered
    // commands, even during a simultaneous retry of enabled.json.
    if(!suspended.has("maa")&&(!(approvalTimer&&interruptedGrant)||next.maa?.invalid)){
      maaRemote?.revoke?.(next.maa?.runtimeTimedOut===true, next.maa?.keepReservation===true);
      maaReports?.revoke?.();
      releaseMaa();
    }
  }
  else resumeReports(maaQueue);
  if(!onlyMaa){
    services?.sync(registry,enabled);
    notice?.sync(!!enabled(registry.codex));
    if(!quitting&&!test&&!paused.has("charger-monitor")&&!developer?.synchronizing("charger-monitor")){
      void business.sync().then(()=>{serviceIssue=""},()=>{serviceIssue="充电站服务连接失败"});
    }
  }
  if (!test && !quitting) {
    const issue = mobile.sync(registry, enabled, suspended);
    mobileIssue=issue||"";
    if (issue) bad.push(issue);
  }
  errors = bad;
  const token = JSON.stringify([
    Object.values(next).map((x) => [x.id, x.digest, allowed[x.id], paused.has(x.id),x.runtimePending,x.problem]),
    bad,
  ]);
  if (prev !== token) {
    prev = token;
    send({ plugins: list(), errors });
  }
}
// Keep the old approval for the migration transaction, but never use a
// mismatched native adapter for sampling, rendering or executing actions.
const nativeMismatch=a=>!!a?.digest && (a.id==="ai-quota"||a.id==="charger-monitor") &&
  !fixtures.compatible(pins,a);
const repairHint="插件与当前宿主不匹配，请在开发者中心的版本管理中安装宿主附带版";
function enabled(a) {
  return approved(a)&&!nativeMismatch(a)&&!paused.has(a.id)&&!(a.id==="maa"&&checkingMaa);
}
function widgetsFor(a) {
  if(a.id==="flclash" && trustedNetwork()){
    return a.widgets.map(w=>w.key==="quota"?{...w,name:"FlClash 总览",size:"4x3"}:w);
  }
  if(a.id!=="charger-monitor" || !hasCharger())return a.widgets;
  return [...a.widgets,{key:"availability",name:"充电站空位",template:"list",size:"4x2"}];
}
function runtimeReview(a) {
  let selection=null;
  try{selection=maaState.publicChoice(a.maaPolicy??baseline?.maaPolicy);}
  catch{ /* Show the validation error without forwarding damaged preferences. */ }
  const history=maaAudit.history().slice(0,5).map(({at,reason,busy})=>({at,reason,busy}));
  return {selection,rules:maaState.rules,history};
}
const quotaSource=a=>a.widgets?.some(w=>w.key==="weekly"&&w.template==="progress");
function publishSampleState(a) {
  mobile.changed(a.id);
  if (a.id!=="ai-quota" && quotaSource(a)) mobile.changed("ai-quota");
}
function list() {
  return Object.values(registry).map((a) => ({
    id: a.id,
    name: a.name,
    version: a.version,
    nativeMismatch:nativeMismatch(a),
    active: !!enabled(a), approvalUnavailable:!!approvalIssue, runtimePending:!!a.runtimePending, updating:switching(a.id),
    problem:(a.id==="maa"&&maaRecoveryIssue)||a.problem||(nativeMismatch(a)?repairHint:""),invalid:!!a.invalid||(a.id==="maa"&&!!maaRecoveryIssue),canRevoke:a.id==="maa"&&!!allowed.maa&&!enabled(a)&&!paused.has("maa"),
    runtimeReview:a.id==="maa"?runtimeReview(a):undefined,
    service:enabled(a)?services?.state(a):undefined,
    defaultShortcut:!!a.meta?.defaultShortcut,
    aiQuota:a.id==="ai-quota" && fixtures.compatible(pins,a),
    quotaSource:quotaSource(a),
    audio: a.id==="soundswitch" && trustedAudio(),
    network: a.id==="flclash" && fixtures.compatible(pins,a),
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
function markManual(job) {
  if(job.manual)return;
  job.manual=true;
  job.done=new Promise(resolve=>{job.finish=resolve});
}
function beginSample(a, manual = false) {
  const job = { digest:a.digest, manual:false, started:Date.now(),
    controller:globalThis.AbortController ? new AbortController() : null };
  if(manual)markManual(job);
  pending.set(a.id, job);
  publishSampleState(a);
  return job;
}
function endSample(a, job) {
  // A manual check can supersede an older read. A disabled or replaced
  // plugin must not write a late result into a new installation.
  job.finish?.();
  if (pending.get(a.id) !== job) return false;
  pending.delete(a.id);
  if(job.controller?.signal.aborted){
    // A failed disable can leave this grant enabled. Clear the phone spinner too.
    publishSampleState(a);
    return false;
  }
  return enabled(registry[a.id]) && registry[a.id].digest === job.digest;
}
function recordSample(a, data, refreshFailed, ms) {
  data=plugins.normalizeSample(a.id,data);
  const cached = memory[a.id];
  // A manual check and the subsequent desktop read have independent results.
  // Only the mobile catalog decides which fields and attempts are usable.
  const next = { time: Date.now(), digest: a.digest, data, refreshFailed, ms };
  if (business.missingSnapshot(a.id,data)) next.missingSnapshot=true;
  if ((refreshFailed || data?.error || next.missingSnapshot) && cached?.digest === a.digest)
    next.lastSuccess = cached.refreshFailed || cached.data?.error || cached.missingSnapshot ? cached.lastSuccess : cached;
  memory[a.id] = next;
  send({ sample: a.id, data });
  publishSampleState(a);
}
function interval(a){
  if(a.id==="charger-monitor"&&hasCharger())return 30;
  if(a.meta?.quotaInterval||["codex","deepseek"].includes(a.id))return quotaSeconds;
  return a.interval;
}
async function readSample(a, signal) {
  const data=a.id==="flyos-mobile"?mobile.summary():
    await business.sample(a,()=>sandbox?fixtures.sample(a.id,a.provider?.type==="static"?a.provider.data:{}):plugins.sample(bundled.provider(a),signal),signal);
  if(a.id!=="maa")return data;
  // Older providers report configuration errors inside the MAA object even
  // on exit code zero. Preserve that detail and normalize the common status.
  const error=plugins.sampleError(a.id,data);
  return {...data,...(error?{error}:{}),widgets:{...data?.widgets,queue:maaQueue?.widget()}};
}
async function tick(forceId, refreshFailed = false, manual = false) {
  if(quitting)return;
  if (!forceId) services?.sync(registry,enabled);
  for (const a of forceId ? [registry[forceId]] : Object.values(registry)) {
    if (!enabled(a) || tasks.stopping(a.id)) continue;
    const running=pending.get(a.id);
    if(running){
      // A user can join an in-flight background read without starting it twice.
      if(manual&&running.digest===a.digest)markManual(running);
      continue;
    }
    if(a.id==="charger-monitor"&&developer?.synchronizing(a.id))continue;
    const cached = memory[a.id];
    if (
      a.id !== forceId && cached?.digest === a.digest &&
      Date.now() - cached.time < interval(a) * 1000
    )
      continue;
    const job = beginSample(a,manual);
    (async () => {
      let data;
      try {
        data=await readSample(a,job.controller?.signal);
      } catch (e) {
        if(job.controller?.signal.aborted){endSample(a,job);return;}
        data = { error: String(e.message).slice(-180) };
        try{fs.appendFileSync(
          p.join(layout.managed?layout.logs:home, "plugins.log"),
          new Date().toISOString() + " " + a.id + " " + data.error + "\n",
        );}catch{ /* A blocked log must not leave a manual refresh pending. */ }
      }
      if (endSample(a, job)) recordSample(a, data, refreshFailed, Date.now()-job.started);
    })();
  }
}
function ruleSummary(choice) {
  const names={strict:"严格",smart:"智能",custom:"自定义"};
  const selected=maaState.rules.filter(r=>maaState.allows(choice,r.id)).map(r=>r.title);
  return "MAA · "+names[choice?.mode||"smart"]+"模式。"+
    (selected.length?"按内置规则处理"+selected.join("、")+"。":"全部文件按原文核对，正常写入也可能要求重新授权。")+
    (choice?.resources?"已开启资源更新豁免。仅核对官方物品索引与物品图标。遇到新资源时可能访问 GitHub 的 MaaResource 公开文件清单。":"")+
    "程序、脚本、任务逻辑、入口和敏感配置始终需要核对。";
}
function requireIdleMaa(){
  assertMutable("maa");
  if(maaQueue?.busy()||maaReports?.isBusy?.()||tasks.stopping("maa")||pending.get("maa")?.manual)
    throw Error("请等 MAA 任务、刷新和战报处理完成后再改规则");
}
function changeMaaPolicy(request){
  requireIdleMaa();
  if(!request?.mode)throw Error("请选择运行文件模式");
  const choice=maaState.selection(request);
  recheckMaa();
  const current=registry.maa;
  if(!current?.digest||current.invalid||current.runtimePending)throw Error(maaProblem());
  if(allowed.maa&&!enabled(current))throw Error("请先复核当前 MAA 的文件变化，或撤销旧授权");
  if(JSON.stringify(choice)===JSON.stringify(maaState.publicChoice(current.maaPolicy)))return false;
  const proposed=plugins.read(current.dir,{maaPolicy:choice});
  const changed=maaState.rules.filter(r=>maaState.allows(current.maaPolicy,r.id)!==maaState.allows(choice,r.id));
  const impact=changed.map(r=>(maaState.allows(choice,r.id)?"按规则验证 · ":"按原文核对 · ")+r.title);
  if(!!choice.resources!==!!current.maaPolicy.resources)
    impact.push(choice.resources?"开启资源更新豁免 · 变更时仅请求官方清单，不上传本机文件":"关闭资源更新豁免 · 物品索引与图标按原文核对");
  return approve(proposed,{previous:current.digest,grant:allowed.maa,generation:maaGeneration,
    message:[...impact,"规则变化将更新授权摘要，手机需要重新核对 MAA 共享权限。"].join("\n")});
}
async function approve(a,change) {
  assertMutable(a?.id);
  if(nativeMismatch(a))throw Error(repairHint);
  if(a?.runtimePending)throw Error("插件正在复核，暂时无法更改授权");
  if(!a||a.invalid)throw Error(a?.problem||"插件未通过校验");
  const options = {
    type: "question",
    title: change?"更改 MAA 运行文件规则":"启用本地插件",
    message: a.name + "  ·  " + a.version,
    detail: [
      a.dir,
      a.layered ? "完整应用 · "+a.all.length+" 个文件 · "+(a.size/1048576).toFixed(1)+" MiB" : "",
      a.problem,
      change?.message,
      a.id==="maa"?ruleSummary(a.maaPolicy):a.runtimeFiles?.length ? "以下可写数据不参与授权校验，请确认不含脚本或指令："+a.runtimeFiles.join("、") : "",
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
    buttons: ["取消", change?.grant?"确认并更新授权":"信任并启用"],
    defaultId: 0,
    cancelId: 0,
  };
  authorizing.add(a.id);
  let res;
  try{res=await dialog.showMessageBox(win,options);}
  finally{authorizing.delete(a.id);}
  if (res.response !== 1) return false;
  assertMutable(a.id);
  if(a.id==="maa"){
    if(change)recheckMaa();
    else {invalidateMaa();scan();}
    if(registry.maa?.invalid||registry.maa?.digest!==(change?.previous??a.digest))
      throw Error("确认期间 MAA 文件已变化，请重新检查");
    if(change){
      requireIdleMaa();
      if(allowed.maa!==change.grant||(change.grant&&maaGeneration!==change.generation)||
          plugins.read(a.dir,{maaPolicy:a.maaPolicy}).digest!==a.digest)
        throw Error("确认期间 MAA 授权或文件已变化，请重新检查");
    }
  }
  saveApproval(a.id,a.digest,{plugin:a});
  if(change){
    revokeMaaGrant();
    invalidateMaa();
  }
  scan();
  tick();
  return true;
}
async function install(dir) {
  requireApprovals();
  if(layout.hideDemo && plugins.read(dir).id==="mobile-demo")throw Error("步行记录仅用于开发沙盒");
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
  if(sandbox)throw Error("开发沙盒不启动外部程序");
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
let alerts, daily, dailyTimer, agenda, quick;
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
// Timer ticks cannot be retried by the scheduler. Reserve their order outside
// the plugin data being backed up; no candidate queue may write to that data.
const heldSchedules=[],startupSchedules=[];
function releaseStartupSchedules(){
  for(const slot of startupSchedules.splice(0)){
    if(quitting||!maaQueue)slot.reject(Error(maaProblem()));
    else runMaa("定时",slot.due).then(slot.resolve,slot.reject);
  }
}
async function runMaa(source="定时",due=()=>true){
  if(!due())throw Error("定时任务已更改");
  // A cold rollback can be verifying before a queue instance exists.
  if(paused.has("maa")){
    if(source!=="定时"||!allowed.maa||!developer?.synchronizing("maa")||quitting)
      throw Error(maaProblem());
    if(heldSchedules.length>=50)throw Error("MAA 等待队列已满");
    return new Promise((resolve,reject)=>heldSchedules.push({resolve,reject,due}));
  }
  if(!maaQueue&&runtimeIssue&&!runtimeTimer&&!quitting)scan();
  if(!maaQueue){
    // Preserve only the unsubmitted intent until the startup retries end.
    if(source==="定时"&&!quitting&&(approvalTimer||runtimeTimer)&&startupSchedules.length<50)
      return new Promise((resolve,reject)=>startupSchedules.push({resolve,reject,due}));
    throw Error(maaProblem());
  }
  const submitted=maaQueue.submit({daily:true},{source,due});
  // A timer can reserve a place and be cancelled before the next scan.
  if(maaApprovalRetry)observeMaaBusy();
  return submitted;
}
function releaseSchedules(failed=false){
  for(const slot of heldSchedules.splice(0)){
    if(failed||quitting)slot.reject(Error("MAA 未能恢复，定时轮未下发"));
    else runMaa("定时",slot.due).then(slot.resolve,slot.reject);
  }
}
function resumeReports(queue,recovered=false){
  const current=()=>queue===maaQueue&&!!queue&&!quitting&&enabled(registry.maa);
  if(!maaReports||!current())return;
  void Promise.resolve(maaReports.resume(recovered?current:undefined)).then(()=>{
    if(current())queue.syncReports?.();
  });
}
function createMaaQueue(initialState){
  // A retired instance cannot submit work using its successor's authority.
  const instance=require("./maa/queue.cjs").createQueue({layout,remote:maaRemote,reports:maaReports,initialState,
    sandbox,allowed:()=>maaQueue===instance&&!!enabled(registry.maa),digest:()=>allowed.maa,generation:()=>maaGeneration,
    pendingApproval:()=>maaQueue===instance&&approvalState==="unknown"&&approvalTimer&&!quitting?interruptedGrant:null,
    itemReview:()=>registry.maa?.verifyingItems?require("./maa/maa-items.cjs").verify.pending?.():null,
    runtimeTimedOut:(grant,epoch)=>maaQueue===instance && !!grant && !paused.has("maa") && !quitting && epoch.timedOut,
    runtimePending:()=>!!(maaQueue===instance&&registry.maa?.runtimePending&&allowed.maa&&!paused.has("maa")&&!quitting),
    isCurrent:()=>maaQueue===instance&&!quitting,
    reportsRestored:()=>resumeReports(instance,true),
    recheck:()=>maaQueue===instance&&recheckMaa(),changed:queueChanged});
  return instance;
}
function queueChanged(){
  if(!maaQueue||quitting)return;
  mobile.changed("maa");
  const a=registry.maa,m=memory.maa;
  if(enabled(a)&&m?.digest===a.digest){
    m.data={...m.data,widgets:{...m.data?.widgets,queue:maaQueue.widget()}};
    send({sample:"maa",data:m.data});
  }
}
let maaRuntimeReady=false,runtimeTimer,runtimeAttempts=0,runtimeIssue="";
function currentMaaGrant(){
  if(quitting||!enabled(registry.maa))return false;
  try{
    if(approvalFile.read(fs,permissions).maa===registry.maa.digest){
      markMaaVerified();
      return true;
    }
  }catch{
    // Also covers a read from resumeReports inside publishPlugins. A normal
    // scan must now reread the file before it can settle the original review.
    invalidateMaa();
    suspendApprovals();
    retryApprovalsLater();
    if(finishMaaApprovalRetries())revokeMaaGrant();
    return false;
  }
  // A final disk check can see a withdrawal that occurred during a scan.
  // A later grant, even for identical files, must never adopt old requests.
  invalidateMaa();
  revokeMaaGrant();
  maaTimer=setTimeout(recheckMaa,approvalRetryDelays[0]);
  return false;
}
function startMaaRuntime(){
  const file=p.join(layout.data("maa"),"remote.json");
  let remoteConfig;
  try{
    if(!sandbox&&(runtimeIssue||fs.lstatSync(file,{throwIfNoEntry:false}))){
      remoteConfig=JSON.parse(fs.readFileSync(file,"utf8"));
      if(!Number.isInteger(remoteConfig?.port)||remoteConfig.port<1||remoteConfig.port>65535||
         ![remoteConfig.user,remoteConfig.device].every(v=>typeof v==="string"&&v.trim()))throw Error();
    }
  }catch{
    runtimeIssue="MAA 远程配置 remote.json 暂不可读，请检查占用与配置后重新打开队列。";
    if(!quitting&&!runtimeTimer&&runtimeAttempts<approvalRetryDelays.length){
      runtimeTimer=setTimeout(()=>{runtimeTimer=undefined;scan()},approvalRetryDelays[runtimeAttempts++]);
    }
    return;
  }
  clearTimeout(runtimeTimer);
  runtimeTimer=undefined;
  runtimeIssue="";
  if(remoteConfig)maaRemote=require("./maa/maa-remote.cjs")(remoteConfig,currentMaaGrant,captureMaaGrant,withMaaReview);
  if(maaRemote)maaReports=require("./maa/maa-bark.cjs").service(layout,maaRemote,{
    authorized:currentMaaGrant,
    receiptChanged:()=>{if(!quitting)maaQueue?.syncReports()},
  });
  maaQueue=createMaaQueue();
  queueChanged();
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
 if(test || sandbox || !enabled(registry.maa))throw Error(maaProblem());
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
  if(op==="maaQueue"){
    if(!maaQueue&&runtimeIssue&&!runtimeTimer&&!quitting)scan();
    if(!maaQueue||(!enabled(registry.maa)&&arg?.op!=="cancel"))throw Error(maaProblem());
    return maaQueue.command(arg);
  }
  if(op==="maaReports"){
    if(!maaReports||!enabled(registry.maa))throw Error("请先启用 MAA 插件")
    const answer=await maaReports.action(arg)
    if(arg?.op==="auto")maaQueue?.syncReports?.()
    return answer
  }
  if(op==="maaRemote"){if(String(arg?.type).startsWith("LinkStart"))throw Error("请在任务队列中提交");if(!maaRemote)throw Error("远程服务尚未配置");return maaRemote(arg)}
  if(op==="maaAttached")return !!maaChild;
  if(op==="maaDock")return dockMaa(arg);
  if(op==="maaRun")return daily.manual(maaTarget,due=>runMaa("电脑",due),arg);
  if(op==="notepad") return require("./notepad.cjs")(win,arg);
  switch (op) {
    case "copyText":
      if(typeof arg!=="string"||arg.length>32000)throw Error("文本过长");
      return require("electron").clipboard.writeText(arg);
    case "activity": return tasks.activity();
    case "disablePlugin":
      assertMutable(arg?.id);
      return tasks.request(arg);
    case "retryApprovals":
      if(approvalState==="recovery")setupPlugins();
      else if(approvalState==="ready")readApprovals();
      appCache.clear();
      scan();
      requireApprovals();
      void tick();
      return true;
    case "developer": return developer.command(arg);
    case "appIcon": return require("./app-icon.cjs")(arg);
    case "codexNotice": return notice.command(arg);
    case "mobileQuota": return business.quota(arg);
    case "mobileCover": return mobile.cover(arg);
    case "charger": return business.openCharger();
    case "chargerReserve": return business.reserve(arg);
    case "stationPower": return business.power(arg);
    case "wallet": return readWallet(arg?.background!==true);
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
    case "agenda": return agenda.command(arg);
    case "dailyPick":
      return pick({title:"选择每天启动的程序或脚本",properties:["openFile"],
        filters:[{name:"程序或脚本",extensions:["exe","lnk","bat","cmd","py","pyw","ps1"]}]});
    case "dailyEdit":
      return daily.edit(arg);
    case "dailyList":
      return daily.list();
    case "dailyRetry":
      await daily.reload();
      await daily.tick();
      return daily.list();
    case "mobile":
      return mobile.command(arg);
    case "pluginService": {
      assertMutable(arg.id);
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
        sandbox,shortcuts, fullScreen:wantsFullScreen(), hideKey, tasks:daily.list(),dailyIssue:daily.issue(),
        pluginRoot: root,
        ...readDesktop(),
        desktop: sandbox?"":app.getPath("desktop"),
        plugins: list(),
        errors,approvalIssue,
        auto: !sandbox&&app.getLoginItemSettings().openAtLogin,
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
        icon = await require("./app-icon.cjs")(path);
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
      if(sandbox)return false;
      app.setLoginItemSettings({ openAtLogin: !!arg });
      return app.getLoginItemSettings().openAtLogin;
    case "fullscreen":
      toggleFullScreen();
      return;
    case "hide":
      win.hide();
      return;
    case "quit":
      app.quit();
      return;
    case "folder":
      return shell.openPath(root);
    case "import": {
      requireApprovals();
      const f = await pick({ properties: ["openDirectory"] });
      if (f) return install(f);
      return;
    }
    case "maaPolicy": return changeMaaPolicy(arg);
    case "revokeMaa": {
      assertMutable("maa");
      saveApproval("maa",undefined);
      delete memory.maa;
      scan();return;
    }
    case "toggle": {
      assertMutable(arg);
      if(arg==="maa")invalidateMaa();
      scan();
      const a = registry[arg];
      if (!a) throw Error("插件不可用");
      if (enabled(a)) return tasks.request({id:arg,mode:"idle"});
      if(arg==="ai-quota"&&a.digest===aiDigest){
        saveApproval(arg,undefined);
        scan();tick();return true;
      }
      return approve(a);
    }
    case "plugin": {
      if(typeof arg==="string")appCache.delete(p.join(root,arg).toLowerCase());
      scan();
      const a = registry[arg];
      if (!enabled(a) || !a.launch) throw Error("插件未启用");
      if(a.id==="charger-monitor" && hasCharger())return shell.openExternal(await business.openCharger());
      return interactiveLaunch(
        a.launch.type === "file" ? p.join(a.dir, a.launch.path) : a.launch.url,
      );
    }
    case "refresh": {
      scan();
      const a = registry[arg];
      if (!enabled(a)) return;
      if(tasks.stopping(a.id))throw Error("插件即将停用");
      if (a.refreshEntry && !sandbox) {
        if (pending.get(a.id)?.manual) return { ok: false, error: "正在刷新" };
        const job = beginSample(a, true);
        const run = require("node:util").promisify(require("node:child_process").execFile);
        let result;
        try {
          const r = await run("python", ["-B", "-X", "utf8", p.join(a.dir, a.refreshEntry), "--trigger", "manual"], {
            cwd: a.dir, windowsHide: true,signal:job.controller?.signal,timeout: a.refreshTimeout || 30000, maxBuffer: 65536,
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
      tick(a.id,false,true);
      return;
    }
    case "stats":
      return {
        ...(sandbox?{}:await require("./sensors.cjs").sample()),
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
function createDeveloper(){
  const waitsForMaa=id=>["maa","flyos-mobile","charger-monitor"].includes(id);
  let verifying="",checkedMaa,priorMobileMismatch=false;
  function resumeMaa(prepared){
    // Publish the validated instance. A failed preflight keeps the original.
    if(prepared)maaQueue=prepared;
    paused.delete("maa");
    maaRecoveryIssue="";
    appCache.delete(maaKey);
    scan();
    const a=registry.maa;
    if(enabled(a)&&checkedMaa?.digest===a.digest){
      recordSample(a,checkedMaa.data,false,checkedMaa.ms);
    }else if(enabled(a))void tick("maa");
    checkedMaa=undefined;
    releaseSchedules();
  }
  return require("./devkit/center.cjs").createCenter({
    layout,root,registry:()=>registry,enabled:approved,nativeMismatch,approved:id=>!!allowed[id],
    getMaaPolicy:()=>baseline?.maaPolicy,
    canRecover:()=>approvalState==="ready",requireApprovals,approvalIssue:()=>approvalIssue,
    interval,memory:id=>memory[id],audit:maaAudit,business,
    failures:id=>id==="charger-monitor"?serviceIssue:id==="flyos-mobile"?mobileIssue:id==="maa"?(runtimeIssue||maaRecoveryIssue||maaQueue?.storageProblem?.()):"",
    online:()=>!quitting,
    queueProblem:snapshot=>runtimeIssue||maaQueue?.storageProblem(snapshot),
    prepareQueue(snapshot){
      if(!maaQueue)return;
      if(maaQueue.busy())throw Error("MAA 仍有任务，无法切换队列");
      const ready=createMaaQueue(snapshot);
      const issue=ready.storageProblem(snapshot);
      if(issue)throw Error(issue);
      return ready;
    },
    retainApproval(id,oldDigest,nextDigest){
      // Honor a confirmed disable, including one written before a restart.
      // Never turn a missing approval into a grant from the recovery journal.
      const permits=grants=>grants&&(
        grants[id]===oldDigest||(nextDigest&&grants[id]===nextDigest)||
        (id==="ai-quota"&&grants[id]===undefined&&oldDigest===aiDigest));
      requireApprovals();
      // During synchronous startup recovery we just read the whole map.
      return !!(permits(allowed)&&(setupDeferred||permits(approvalFile.read(fs,permissions))));
    },
    queueWritePaused:id=>waitsForMaa(id)&&maaQueue?.writePaused(),
    busy:id=>authorizing.has(id)||tasks.stopping(id)||pending.has(id)||!!(walletJob&&walletIds.includes(id))||
      (id==="maa"&&maaReports?.isBusy?.())||(waitsForMaa(id)&&maaQueue?.busy()),
    async confirm({id,from,to,digest,active,entry,launch,rollback,nativeDigest,priorNativeDigest,priorDigest}){
      if(id==="flyos-mobile"){
        const source=plugins.read(fixtures.sources(id));
        if(source.digest!==digest)throw Error("手机服务必须与当前宿主完全匹配，请安装宿主附带版");
        // An older installation can be authorized but already blocked by
        // the host. Repair it without ever executing that older copy.
        priorMobileMismatch=active&&priorDigest!==source.digest&&!!mobileIssue;
      }else if(["ai-quota","charger-monitor"].includes(id)||(active&&id==="flclash")){
        const source=plugins.read(fixtures.sources(id));
        const oldCompatible=fixtures.compatible(pins,{id,nativeDigest:priorNativeDigest});
        const repair=!rollback && id!=="flclash" && digest===source.digest && digest===pins[id]?.digest;
        if(!fixtures.compatible(pins,source)||!fixtures.compatible(pins,{id,nativeDigest})||
           (!oldCompatible&&!repair))
          throw Error("更新或回退所需的原生服务与宿主不兼容，请安装匹配的宿主附带版");
      }
      const result=await dialog.showMessageBox(win,{
        type:"question",buttons:["取消",rollback?"确认回退":"确认更新"],defaultId:0,cancelId:0,
        message:id+"   "+from+" → "+to,
        detail:[digest,entry+(launch?" · 可以启动应用":""),
          active?"将授权并重启这一版本，请确认来源可信。":"保留停用状态。",
          "等待相关任务结束后，自动备份、切换并检查服务。若检查失败将恢复原版本。"].join("\n\n")
      });
      return result.response===1;
    },
    async pause(id){
      paused.add(id);
      if(walletIds.includes(id))revokeWallet();
      verifying=id;
      send({plugins:list(),errors});
      if(id==="maa"){
        maaWatchBaseline=undefined;
        checkedMaa=undefined;
        maaRecoveryIssue="";
        await dockMaa(null);
      }
      if(id==="flyos-mobile")mobile.close();
      if(id==="codex")notice?.sync(false);
      await business.pause(id);
      services?.sync(registry,enabled);
    },
    activate(id,a,active){
      if(active&&id==="flyos-mobile"&&sandbox&&a.digest===plugins.read(fixtures.sources(id)).digest)mobile.reload(a.digest);
      // Preserve a disable even if an obsolete grant matches the target.
      saveApproval(id,active?a.digest:false,{plugin:a,user:false});
      appCache.delete(p.join(root,id).toLowerCase());
      delete memory[id];
    },
    async resume(id,{probe=false}={}){
      // The only permitted access to a candidate MAA version is a private
      // sample. Keep desktop IPC, timers, mobile grants and services paused.
      if(id==="maa"){
        if(!probe)return resumeMaa();
        appCache.delete(maaKey);
        scan();
        return;
      }
      paused.delete(id);
      appCache.delete(p.join(root,id).toLowerCase());
      scan();
      if(id==="charger-monitor")return business.sync({probe});
      void tick(id);
    },
    settled(id){
      if(verifying!==id)return;
      verifying="";
      if(id==="maa"&&paused.has(id)){
        checkedMaa=undefined;
        maaRecoveryIssue="MAA 恢复检查失败，任务已暂停。请检查配置和版本后重启。";
        releaseSchedules(true);
      }
      send({plugins:list(),errors});
      if(id==="charger-monitor"&&enabled(registry[id])&&!serviceIssue)void tick(id);
    },
    async committed(id,prepared){
      if(id==="maa")return resumeMaa(prepared);
      if(id!=="charger-monitor")return;
      try{
        await business.activateCharger();
        serviceIssue="";
      }catch(error){
        serviceIssue=error.code==="CHARGER_RELEASE_UNKNOWN"?"无法确认充电站放行状态":"充电站监控恢复失败";
        throw error;
      }
    },
    async verify(id,a,active,{restoring=false}={}){
      if(id==="maa"){
        if(!active)return;
        if(!paused.has(id)||!approved(registry.maa)||registry.maa.digest!==a.digest)
          throw Error("MAA 更新复核未通过");
        const started=Date.now();
        const data=await readSample(a);
        if(plugins.sampleError(id,data)||!Array.isArray(data?.maa?.checked))throw Error("MAA 更新后采样失败");
        checkedMaa={digest:a.digest,data,ms:Date.now()-started};
        return data;
      }
      if(restoring && nativeMismatch(a))
        return {message:"已恢复原安装和数据。原生插件与当前宿主不匹配，仍暂停运行。"};
      if(active&&!enabled(registry[id]))throw Error("服务授权未恢复");
      if(!active)return;
      if(id==="charger-monitor"){
        if(!hasCharger())throw Error("原生服务与当前宿主不兼容，请先更新宿主");
        await business.sync({probe:true});
      }
      if(id==="flyos-mobile"){
        if(restoring&&priorMobileMismatch&&mobileIssue&&a.digest!==plugins.read(fixtures.sources(id)).digest)
          return {message:"已恢复原安装和配对数据。原手机服务与宿主不匹配，仍保持停用。"};
        for(let i=0;i<20;i++){
          const state=mobile.command({op:"status"});
          if(state.error)throw Error("手机服务重启失败");
          if(!state.origin||state.running)return;
          await new Promise(resolve=>setTimeout(resolve,100));
        }
        throw Error("手机服务启动超时");
      }
      if(a.provider&&a.provider.type!=="static"){
        for(let i=0;pending.has(id)&&i<200;i++)await new Promise(resolve=>setTimeout(resolve,100));
        if(memory[id]?.digest!==a.digest||plugins.sampleError(id,memory[id]?.data))throw Error("更新后采样失败");
      }
    },
    notify:id=>send({versionsChanged:id}),
    synchronizing:id=>verifying===id
  });
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => win && show());
  let settling;
  app.on("before-quit", (e) => {
    if(maaQueue?.busy()||developer?.updating){
      e.preventDefault();
      if(!settling){
        clearInterval(dailyTimer);
        settling=(async()=>{
          // Finish an atomic switch. While quitting, decline any new rounds
          // and wait for cancellation and emulator shutdown acknowledgments.
          if(maaQueue?.busy())await maaQueue.stop("now");
          while(developer?.updating)await new Promise(resolve=>setTimeout(resolve,150));
        })().finally(()=>{settling=null;app.quit()});
      }
      return;
    }
    quitting=true;
    const child=releaseMaa();
    if(child && child.exitCode===null){
      e.preventDefault();
      child.once("close",()=>app.quit());
    }
  });
  function stopServices(){
    quitting = true;
    revokeWallet();
    clearTimeout(maaTimer);
    clearTimeout(approvalTimer);
    clearTimeout(pluginScanTimer);
    clearTimeout(runtimeTimer);
    maaQueue?.approvalSettled?.(false);
    releaseStartupSchedules();
    daily?.close();daily?.audit("调度器退出");clearInterval(dailyTimer);
    quick?.close();
    services?.close();
    mobile.close();
    developer?.close();notice?.close();void business.close();
    desktopEvents?.close();
    alerts?.close();
    require("./sensors.cjs").close();
  }
  app.whenReady().then(async () => {
    fs.mkdirSync(root,{recursive:true});
    developer=createDeveloper();
    setupPlugins();
    scan();
    protocol.handle("fly-widget", (request) => {
      const url=new URL(request.url);
      if(url.hostname==="preview"){
        const html=developer.html(url.pathname.slice(1));
        if(!html)return new Response("Expired",{status:404});
        return new Response(html,{headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store",
          "Content-Security-Policy":"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data:; base-uri 'none'; form-action 'none'"}});
      }
      const [id, key, digest] = url.pathname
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
        !e.url.startsWith("fly-widget://local/") &&
        !e.url.startsWith("fly-widget://preview/")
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
    if(!test){
      maaRuntimeReady=true;
      scan();
    }
    ipcMain.handle("fly", async (e, ...args) => {
      if (e.senderFrame !== win.webContents.mainFrame) throw Error("无权限");
      return action(...args);
    });
    alerts=sandbox?{post:()=>{},close:()=>{},place:()=>{}}:require("./alerts.cjs")(home,bounds,test);
    notice=require("./codex-notice.cjs")({home,notify:alerts.post,sandbox:sandbox||test});
    notice.sync(!!enabled(registry.codex));
    if(!test&&!sandbox)services=bundled.manager(home,prefs,savePreferences,alerts.post);
    agenda=require("./agenda.cjs")({home,notify:alerts.post,
      ...(!sandbox&&!test?require("./agenda-inbox.cjs")(home,alerts.scan):{})});
    daily=require("./daily.cjs")({home,send,logDir:test?null:layout.logs,report:alerts.post,
      lookup:(target,key)=>p.resolve(target).toLowerCase()===maaTarget.toLowerCase()?maaQueue?.dailyReceipt(key):null,
      run:(target,due)=>{
        if(p.resolve(target).toLowerCase()===maaTarget.toLowerCase())return runMaa("定时",due);
        if(sandbox)throw Error("沙盒不执行系统任务");
        if(/\.ps1$/i.test(target))return start("powershell.exe",["-NoProfile","-File",target],p.dirname(target));
        return launch(target);
      }
    });
    if(!test&&!sandbox)quick=await require("./quick-launch.cjs")(
      id=>send({quick:id}),
      keys=>alerts.post("全局快捷键被占用",keys.join("、")+" 注册失败，请关闭冲突的快捷键后在设置中重新开启。"),
      ()=>updateLayer(false)
    );
    fitDisplay();
    await win.loadFile(p.join(__dirname, "../../dist/index.html"));
    fitDisplay();
    if (!test && !(sandbox&&!app.isPackaged&&process.argv.includes("--smoke-sandbox"))) {
      show();
      if(!sandbox)desktopEvents=require("./desktop-events.cjs")(()=>{
        show();
        send({widgetHome:true});
      },()=>win.hide());
      const setupMaa=p.join(layout.data("maa"),"install.pending");
      let installPending=!sandbox&&fs.existsSync(setupMaa);
      function finishMaaSetup(){
        if(!installPending||quitting||daily.issue()||approvalState!=="ready"||!registry.maa)return;
        if(!fs.existsSync(setupMaa)){installPending=false;return;}
        try{
          daily.ensure(maaTarget,"04:00");
          fs.unlinkSync(setupMaa);
          installPending=false;
        }catch{
          daily.audit("未能完成 MAA 默认任务配置，已保留安装待办");
          return;
        }
        if(!registry.maa.invalid&&!enabled(registry.maa))approve(registry.maa).catch(console.error);
      }
      const schedule=()=>{
        finishMaaSetup();
        agenda.tick();
        daily.tick().catch(err=>daily.audit("调度异常",null,err.message));
      };
      schedule();
      dailyTimer=setInterval(schedule,10000);
    }
    setInterval(tick, 1000);
    tick();
    watchPlugins();
    if (test) require("../../tests/smoke.cjs")(win, app, { scan, install, action });
  });
}

