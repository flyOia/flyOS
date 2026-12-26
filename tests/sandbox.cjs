// Run with Electron after building. No daily profile, account, provider or
// notification is needed. Each run uses a fresh, disposable appData folder.
const {app,BrowserWindow} = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const delay = ms=>new Promise(resolve=>setTimeout(resolve,ms));
const temp=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-sandbox-"));
app.setPath("appData",temp);
app.setPath("userData",temp);
process.argv.push("--sandbox","--smoke-sandbox");
app.dock?.hide();
delete process.env.FLYOS_TEST;
delete process.env.FLYOS_PROFILE_DIR;
const timer=setTimeout(()=>{console.error("Sandbox timed out");app.exit(1)},45000);
app.on("quit",()=>{try{fs.rmSync(temp,{recursive:true,force:true})}catch{}});
const errors=[];
app.on("web-contents-created",(_,contents)=>{
  contents.on("console-message",(_event,level,message)=>{
    if(level>=3&&!String(message).includes("favicon"))errors.push(message);
  });
});
app.once("browser-window-created",(_,win)=>{
  win.webContents.once("did-finish-load",()=>run(win).catch(e=>{console.error(e,errors.slice(-5));app.exit(1)}));
});
require("../src/main/main.cjs");

async function run(win){
  const js=(code)=>win.webContents.executeJavaScript(code);
  const call=(op,arg)=>js("window.fly.call("+JSON.stringify(op)+","+(JSON.stringify(arg)||"undefined")+")");
  async function waitFor(expression){
    for(let i=0;i<100;i++){
      if(await js("!!("+expression+")"))return;
      await delay(80);
    }
    throw Error("Timed out: "+expression+"\n"+(await js('document.body.innerText.slice(0,400)')));
  }
  const click=async selector=>{
    const expr="document.querySelector("+JSON.stringify(selector)+")";
    await waitFor(expr);
    await js(expr+".click()");
    await delay(120);
  };
  const take=async name=>{
    if(!process.env.FLYOS_TEST_SHOTS)return;
    const file=path.join(process.env.FLYOS_TEST_SHOTS,name+".png");
    fs.writeFileSync(file,(await win.webContents.capturePage()).resize({width:1150}).toPNG());
  };
  await waitFor('document.querySelector("[aria-label=插件管理]")');
  const state=await call("init");
  assert.ok(state.sandbox&&state.pluginRoot.startsWith(temp));
  assert.equal(state.plugins.filter(p=>p.active).length,10);
  assert.equal(state.errors.length,0,JSON.stringify(state.errors));
  const status=await call("mobile",{op:"status"});
  assert.equal(status.plugins.length,6);
  assert.equal(status.running,false);
  for(const p of status.plugins){
    const info=await call("developer",{op:"inspect",id:p.id});
    assert.ok(info.preview?.mobile?.widget,p.id);
    assert.ok(Object.keys(info.preview.mobile.data).length>0,p.id);
  }
  console.log("PASS · 10 sandbox plugins and 6 mobile projections");
  await click('[aria-label=插件管理]');
  await waitFor('document.querySelectorAll(".pluginCard").length>=10');
  await take("plugins");
  await click('[aria-label=开发者中心]');
  await waitFor('document.querySelector(".devMeasures")');
  await take("developer");
  await js('Array.from(document.querySelectorAll(".devGrid nav button")).find(b=>b.innerText.includes("作业")).click()');
  await waitFor('document.querySelector(".devGrid h2")?.innerText.includes("作业")');
  await click(".devTabs button:nth-child(2)");
  await waitFor('document.querySelector(".devPhone iframe")');
  await delay(350);
  await take("preview");
  const frames=win.webContents.mainFrame.frames.filter(f=>f.url.startsWith("fly-widget://preview/"));
  assert.ok(frames.length,"preview frame missing");
  const rendered=await Promise.all(frames.map(f=>f.executeJavaScript("document.body.innerText")));
  assert.match(rendered.join(" "),/集合练习|路由实验|未交/);
  await click(".devTabs button:nth-child(3)");
  await waitFor('document.querySelector(".devDigest")');
  await click(".devTabs button:nth-child(4)");
  await waitFor('document.querySelector(".devGrid textarea")');
  win.setSize(640,760);
  await delay(220);
  assert.ok(await js('document.querySelector(".devCenter").scrollWidth <= document.querySelector(".devCenter").clientWidth+1'));
  await take("compact");
  console.log("PASS · plugin shelf, diagnostic report, live previews, version list and handoff");
  await call("maaRun");
  await call("maaRun");
  const activity=await call("activity");
  assert.ok(activity.some(item=>item.id==="maa"&&item.waiting===1));
  const warning=await call("disablePlugin",{id:"maa",mode:"idle"});
  assert.equal(warning.waiting,1);
  await call("disablePlugin",{id:"maa",mode:"after"});
  assert.equal((await call("init")).plugins.find(p=>p.id==="maa").active,false);
  const history=JSON.parse(fs.readFileSync(path.join(temp,"flyOS Developer/data/plugins/maa/maa-queue.json"),"utf8")).history;
  assert.equal(history.length,2);
  assert.ok(history.every(r=>r.status==="成功"));
  assert.equal((await call("activity")).length,0);
  assert.equal(BrowserWindow.getAllWindows().length,1);
  assert.deepEqual(errors,[]);
  console.log("PASS · two mock MAA rounds, drain, disable and no native alerts");
  clearTimeout(timer);
  app.exit(0);
}
