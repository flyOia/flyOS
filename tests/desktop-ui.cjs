// Manual smoke check after a frontend build: electron tests/desktop-ui.cjs.
// Only mock IPC and a fresh profile are used. No providers or native services.
const {app, BrowserWindow, ipcMain} = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const assert = require("node:assert/strict");
const {setTimeout:delay} = require("node:timers/promises");
const directory = fs.mkdtempSync(path.join(os.tmpdir(),"flyos-ui-"));
app.setPath("userData", directory);
app.setPath("sessionData", directory);
app.setPath("logs", directory);
app.on("quit",()=>{
  if(!process.argv.includes("--capture")){
    try{fs.rmSync(directory,{recursive:true,force:true});}catch{/* Windows may hold the session lock. */}
  }
});
const built = path.resolve(process.env.FLYOS_TEST_UI_DIR || "dist");
const widgets = [{key:"metric",name:"信息",template:"metric",size:"1x1"}];
const plugins = [
  ["flyos-mobile","flyOS Mobile"], ["codex","Codex 额度"], ["ai-quota","AI 额度"],
  ["maa","MAA · 明日方舟"], ["charger-monitor","充电站监控"], ["deepseek","DeepSeek"],
  ["flclash","FlClash"], ["homework","学习通作业"], ["dorm-ddns","DDNS"],
  ["soundswitch","SoundSwitch"], ["hello","Hello"],
].map(([id,name])=>({
  id,name,version:"1.0",active:id!=="hello",widgets,aiQuota:id==="ai-quota",
  runtimeReview:id==="maa"?{selection:{mode:"smart"},rules:require("../src/main/maa/maa-state.cjs").rules,
    history:[{at:Date.now(),busy:false,reason:"模拟公告校验失败"}]}:undefined,
  quotaSource:id==="codex",sidebar:id==="charger-monitor",network:id==="flclash",
  source:"static",
}));
let win, boot, runs=[], actions=[],devices=[{id:"test",name:"测试手机",grants:[],createdAt:Date.now(),expiresAt:Date.now()+60000}];
function mock(event,op,arg) {
  if(event.sender!==win.webContents)throw Error("unexpected IPC sender");
  actions.push({op,arg});
  switch(op){
    case "init": return boot;
    case "developer":return {items:[],sandbox:true,updating:false};
    case "stats": return {cpu:[0,0],free:10,ram:100};
    case "activity":return runs;
    case "maaPolicy":{
      plugins.find(p=>p.id==="maa").runtimeReview.selection=arg;
      win.webContents.send("event",{plugins,errors:[]});
      return true;
    }
    case "wallet":return {balance:50,currency:"CNY",time:Date.now()};
    case "mobile":
      if(arg.op==="updateDevice"){
        devices=devices.map(d=>({...d,expiresAt:arg.expiresAt,grants:arg.grants,revision:1}));
      }
      if(arg.op==="revoke")devices=[];
      return {running:true,origin:"https://board.example.com",port:27880,devices,issues:[],
        plugins:[{name:"充电站监控",id:"charger-monitor",actions:["reserve"],digest:"sample"}]};
    case "disablePlugin":
    case "toggle":{
      const id=arg.id||arg;
      const busy=runs.find(row=>row.id===id);
      if(busy&&arg.mode==="idle")return busy;
      runs=runs.filter(row=>row.id!==id);
      const p=plugins.find(p=>p.id===id);
      p.active=!p.active;
      win.webContents.send("event",{plugins,errors:[]});
      return null;
    }
    case "codexNotice":return {enabled:arg.enabled === true,sandbox:true};
    case "mobileQuota":case "mobileCover":case "save":case "quotaInterval":case "quickItems": return;
    default:throw Error("Unexpected test action "+op);
  }
}
async function check(){
  app.dock?.hide();
  win=new BrowserWindow({show:false,width:1360,height:900,useContentSize:true,webPreferences:{
    contextIsolation:true,nodeIntegration:false,sandbox:true,
    preload:path.resolve(__dirname,"../src/main/preload.cjs"),backgroundThrottling:false,
  }});
  win.webContents.session.webRequest.onBeforeRequest({urls:["https://*/*","http://*/*"]},(_event,cb)=>cb({cancel:true}));
  const errors=[];
  win.webContents.on("console-message",(event,level,message)=>{
    if(event.level==="error"||level===3)errors.push(event.message||message);
  });
  boot={sandbox:false,plugins,pluginRoot:"plugins",samples:{},tasks:[],shortcuts:false,errors:[],
    config:{version:2,entries:[
      {id:"url",name:"网址",kind:"app",target:"https://example.invalid/"},
      {id:"old",name:"旧入口",kind:"plugin",plugin:"mobile-demo",key:"demo"}]}};
  ipcMain.handle("fly",mock);
  const evaluate=src=>win.webContents.executeJavaScript(src);
  const wait=async src=>{
    for(let i=0;i<80;i++){
      if(await evaluate("Boolean("+src+")"))return;
      await delay(75);
    }
    throw Error("等待界面超时 "+src+"\n"+(await evaluate("document.body.innerText.slice(0,400)")));
  };
  const element=css=>"document.querySelector("+JSON.stringify(css)+")";
  const click=async css=>{
    await wait(element(css));
    await evaluate(element(css)+".click()");
    await delay(75);
  };
  const named=label=>click('[aria-label="'+label+'"]');
  const capture=async name=>{
    if(!process.argv.includes("--capture"))return;
    await delay(180);
    const shot=await win.webContents.capturePage();
    fs.writeFileSync(path.join(directory,name+".png"),shot.toPNG());
  };
  const body=()=>evaluate("document.body.innerText");
  const width=()=>evaluate("document.querySelector('.pluginShelf').scrollWidth - document.querySelector('.pluginShelf').clientWidth");
  await win.loadFile(path.join(built,"index.html"));
  await wait(element(".rail"));
  const railPositions=()=>evaluate(`Array.from(document.querySelectorAll(".rail button"),b=>{
    const r=b.getBoundingClientRect(),svg=b.querySelector("svg").getBoundingClientRect();
    return [b.ariaLabel,...[r.x,r.y,r.width,r.height,svg.width,svg.height].map(Math.round)];
  })`);
  await evaluate("window.testRail=document.querySelector('.rail'); true");
  const initial=await railPositions();
  for (const page of ["FlClash 网络看板","插件管理","开发者中心","小组件首页"]){
    await named(page);
    assert.equal(await evaluate("window.testRail===document.querySelector('.rail')"),true,page);
    assert.deepEqual(await railPositions(),initial,page);
    assert.equal(await evaluate("document.querySelector('.rail [aria-current=page]')?.ariaLabel"),page);
  }
  assert.equal(new Set(initial.map(row=>row.at(-1))).size,1,JSON.stringify(initial));
  await delay(250);
  const aligned=await evaluate(`(()=>{
    const marker=document.querySelector(".railMarker").getBoundingClientRect();
    const selected=document.querySelector(".rail [aria-current=page]").getBoundingClientRect();
    return Math.abs(marker.top-selected.top)<1 && Math.abs(marker.left-selected.left)<1;
  })()`);
  assert.ok(aligned,"选中背景应和入口对齐");
  assert.ok(await evaluate(`(()=>{
    const parent=document.createElement("div");
    parent.style.cssText="height:50px;width:100px;overflow:auto";
    parent.innerHTML='<nav style="width:80px;height:28px;overflow-x:auto;overflow-y:hidden"><span style="display:block;width:600px">标签</span></nav><div style="height:200px"></div>';
    document.querySelector(".paperHome").append(parent);
    const bar=parent.firstChild;
    const wheel=deltaY=>bar.firstChild.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY}));
    wheel(55);
    const forward=bar.scrollLeft;
    wheel(-17);
    const ok=forward>0&&bar.scrollLeft<forward&&!parent.scrollTop&&getComputedStyle(bar).scrollbarWidth==="none";
    parent.remove();return ok;
  })()`));
  await named("插件管理");
  await wait(element(".pluginCard"));
  assert.equal(await evaluate("document.querySelectorAll('.pluginCard').length"),plugins.length+1);
  assert.equal(actions.find(a=>a.op==="save").arg.entries.length,1);
  assert.equal(await width(),0);
  await capture("wide");
  await named("启用 Hello");
  assert.ok(await evaluate(element('[aria-label="停用 Hello"]')+" && !document.querySelector('.pluginView')"));
  await named("停用 Hello");
  await named("设置 flyOS Mobile");
  await wait(element(".mobileDevice"));
  await click(".pluginControls [aria-pressed=false]");
  assert.ok(await evaluate("!!document.querySelector('.rail [aria-label=手机看板与配对]')"));
  await click(".mobileGrants summary");
  await click(".mobileGrants input[type=checkbox]");
  await click(".mobileGrants>div>div .mobileCheck input");
  await click(".mobileGrants .mobileAction input");
  await click(".mobileGrants .primary");
  assert.equal(devices[0].expiresAt,null);
  assert.deepEqual(devices[0].grants[0].actions,["reserve"]);
  await click(".mobileGrants summary");
  assert.equal(await evaluate("document.querySelector('.mobileGrants .mobileAction input').checked"),true);
  await click(".mobileDevice button");
  await click(".mobileDevice .mobileWarning");
  assert.equal(devices.length,0);
  await capture("pairing");
  await named("停用 flyOS Mobile");
  assert.equal(await evaluate("!!document.querySelector('.rail [aria-label=手机看板与配对]')"),false);
  await named("启用 flyOS Mobile");
  await named("手机看板与配对");
  await click(".pluginControls [aria-pressed=true]");
  await named("停用 flyOS Mobile");
  await named("启用 flyOS Mobile");
  assert.equal(await evaluate("!!document.querySelector('.rail [aria-label=手机看板与配对]')"),false);
  await named("插件管理");
  win.setContentSize(490,820);
  await delay(150);
  assert.equal(await width(),0);
  await capture("narrow");
  await named("设置 MAA · 明日方舟");
  await click(".maaModes button:first-child");
  assert.equal(await evaluate("document.querySelectorAll('.maaRuleList .selected').length"),0);
  await click(".maaRuleImpact button:first-child");
  assert.ok(!actions.some(a=>a.op==="maaPolicy"));
  await click(".maaModes button:last-child");
  await named("资源更新豁免");
  assert.match(await body(),/资源更新豁免将开启/);
  await click(".maaRuleList label:not(.maaResourceChoice) input");
  assert.match(await body(),/公告将按原文核对/);
  assert.equal(await width(),0);
  await click(".maaRuleImpact .primary");
  await wait("document.body.innerText.includes('当前为自定义模式')");
  assert.ok(!actions.find(a=>a.op==="maaPolicy").arg.rules.includes("announcement"));
  assert.equal(actions.find(a=>a.op==="maaPolicy").arg.resources,true);
  await click(".maaRules summary");
  assert.match(await body(),/模拟公告校验失败/);
  await named("插件管理");
  await named("设置 AI 额度");
  await wait(element(".aiForm"));
  assert.equal(await width(),0);
  await named("插件管理");
  await named("设置 Codex 额度");
  await click(".codexPreferences input");
  assert.ok(actions.some(a=>a.op==="codexNotice"&&a.arg.op==="set"));
  await named("插件管理");
  await named("设置 快速启动");
  assert.match(await body(),/网址/);
  await named("停用 快速启动");
  assert.equal(await evaluate("!!document.querySelector('.rail [aria-label=搜索应用]')"),false);
  await named("启用 快速启动");
  assert.match(await body(),/网址/);
  win.setContentSize(1360,900);
  await named("插件管理");
  runs=[{id:"maa",title:"1-7 × 6",waiting:2,progress:25}];
  await named("停用 MAA · 明日方舟");
  await wait(element("dialog[open]"));
  await click("dialog > button:last-child");
  assert.ok(plugins.find(p=>p.id==="maa").active);
  await wait(element(".activityIsland"));
  await click(".activityIsland > button");
  await named("小组件首页");
  assert.ok(await evaluate("!!document.querySelector('.activityIsland progress')"));
  await named("插件管理");
  await named("停用 MAA · 明日方舟");
  await click("dialog > button:first-of-type");
  assert.ok(actions.some(a=>a.op==="disablePlugin"&&a.arg.mode==="after"));
  await named("启用 MAA · 明日方舟");
  runs=[{id:"maa",title:"1-7 × 6",waiting:1}];
  await named("停用 MAA · 明日方舟");
  await click("dialog > button:nth-of-type(2)");
  assert.ok(actions.some(a=>a.op==="disablePlugin"&&a.arg.mode==="now"));
  await wait("!document.querySelector('.activityIsland')");
  await named("设置");
  assert.doesNotMatch(await evaluate("document.querySelector('aside').innerText"),/AI 额度|快速启动/);
  await click("aside > button:first-of-type");
  await click(".sceneControls input");
  await click(".sceneControls button:last-child");
  await capture("scene");
  await click(".coverActions .primary");
  assert.equal(errors.length,0,errors.join("\n"));
  console.log("Desktop plugin, mobile, activity and theme checks passed");
  if(process.argv.includes("--capture"))console.log("Temporary captures",directory);
}
app.whenReady().then(check).then(()=>app.exit(0),err=>{console.error(err);app.exit(1);});
