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
const agenda=require("../src/main/agenda.cjs")({home:directory,notify:()=>assert.fail("Unexpected reminder")});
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
let handoff;
function mock(event,op,arg) {
  if(event.sender!==win.webContents)throw Error("unexpected IPC sender");
  actions.push({op,arg});
  if(op==="copyText")return; // Inspect the request without changing the real clipboard.
  if(op==="developer"&&handoff){
    if(arg.op==="list")return {items:[handoff.row],sandbox:true,updating:false};
    if(arg.op==="inspect")return handoff.detail;
    if(arg.op==="handoff")return handoff.original;
  }
  switch(op){
    case "init": return boot;
    case "agenda":return agenda.command(arg);
    case "maaQueue":return {reports:true,waiting:[],history:[],materials:[],stages:[]};
    case "maaReports":return {runs:[],bark:{auto:false,hasKey:false},plans:[],loot:{}};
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
    case "open":case "mobileQuota":case "mobileCover":case "save":case "quotaInterval":case "quickItems": return;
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
      ...Array.from({length:22},(_,i)=>({id:"quick"+i,name:"模拟快捷方式"+i,kind:"app",target:"https://example.invalid/"+i})),
      {id:"old",name:"旧入口",kind:"plugin",plugin:"mobile-demo",key:"demo"}]}};
  const now=Date.now();
  boot.samples.homework={widgets:{board:{at:now/1000,rows:[
    {title:"实验报告",course:"物理实验",group:"未交",due:now/1000+1800},
    {title:"本周阅读",course:"现代文学",group:"未交",due:now/1000+2*86400},
    {title:"单元作业",course:"数学",group:"未交",due:now/1000-2*86400},
  ]}}};
  boot.tasks=[{id:"auto",at:"08:00",target:"plugins/maa/daily.py",enabled:true}];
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
  const checkScrollAreas=async(...selectors)=>{
    for(const css of selectors){
      const style=await evaluate(`(()=>{
        const el=${element(css)};
        if(!el)return null;
        const {scrollbarWidth,overscrollBehavior}=getComputedStyle(el);
        return [scrollbarWidth,overscrollBehavior];
      })()`);
      assert.deepEqual(style,["none","contain"],css);
    }
  };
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
  // Phone refresh updates the desktop, which returns only the wallet display choice.
  const walletRead = async expected => {
    for(let i=0;i<80;i++){
      const rows=actions.findLast(a=>a.op==="mobileQuota")?.arg;
      const row=rows?.find(r=>r.id==="deepseek");
      if(row?.unit===expected){
        assert.deepEqual(Object.keys(row).sort(),["id","unit"]);
        return;
      }
      await delay(50);
    }
    assert.fail("桌面未同步模拟钱包的币种");
  };
  await walletRead("¥");
  win.webContents.send("event",{walletRead:{balance:50,currency:"USD",time:Date.now()}});
  await walletRead("$");
  const reads = actions.filter(a=>a.op==="wallet").length;
  win.webContents.send("event",{walletInvalidated:true});
  await walletRead("¥");
  assert.ok(actions.filter(a=>a.op==="wallet").length>reads);
  assert.equal(actions.findLast(a=>a.op==="wallet").arg.background,true);
  const homeLayout=()=>evaluate(`[".banner",".darktop",".darkweek",".duo",".aiPanel",".darkbottom",".launchColumn"].map(css=>{
    const r=document.querySelector(css).getBoundingClientRect();return [r.x,r.y,r.width,r.height].map(Math.round);
  })`);
  // Dispatch on the actual React shortcut list, including its local handlers.
  await wait(element(".applist .link"));
  const movement=await evaluate(`(()=>{
    const bar=document.querySelector(".applist");
    if(bar.scrollWidth-bar.clientWidth<400)throw Error("快捷项不足以测试滚动");
    const wheel=(deltaY,extra={})=>{
      bar.scrollLeft=200;
      const before=bar.scrollLeft;
      const event=new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY,...extra});
      bar.firstElementChild.dispatchEvent(event);
      return [bar.scrollLeft-before,event.defaultPrevented];
    };
    const rows=[wheel(55),wheel(-17),wheel(2,{deltaMode:1}),wheel(12,{ctrlKey:true}),
      wheel(12,{shiftKey:true}),wheel(12,{metaKey:true}),wheel(12,{altKey:true}),
      wheel(10,{deltaX:30}),wheel(12,{cancelable:false})];
    bar.scrollLeft=0;
    return rows;
  })()`);
  for(const [i,[distance,prevented]] of movement.entries()){
    const expected=[55,-17,32][i]??0;
    assert.ok(Math.abs(distance-expected)<1,"滚动位移 "+JSON.stringify(movement[i]));
    assert.equal(prevented,expected!==0);
  }
  await checkScrollAreas(".applist",".homework .tasks",".hwFilters",".widgetSurface","dialog.flyNote","dialog.flyNote textarea");
  // Exercise the browser's generated click, not just synthetic pointer events.
  async function checkGestures(single){
    const pointer=win.webContents.debugger;
    pointer.attach("1.3");
    try{
      const contents=()=>evaluate(`[...document.querySelectorAll(".applist .link")].map(el=>el.dataset.holdId)`);
      const order=await contents();
      if(single)assert.equal(order.length,1);
      const opens=()=>actions.filter(a=>a.op==="open").length;
      const initial=opens();
      const escape=async()=>{
        for(const type of ["keyDown","keyUp"])
          await pointer.sendCommand("Input.dispatchKeyEvent",{type,key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
      };
      for(const action of single?["move","cancel-before","click"]:["move","cancel-before","cancel-after","click","sort","restore"]){
        const [x,y,next]=await evaluate(`(()=>{
          const boxes=[...document.querySelectorAll(".applist .rowbutton")].map(b=>b.getBoundingClientRect());
          return [boxes[0].left+boxes[0].width/2,boxes[0].top+boxes[0].height/2,(boxes[1]||boxes[0]).right-4];
        })()`);
        const mouse=(type,position)=>pointer.sendCommand("Input.dispatchMouseEvent",{
          type,x:position,y,button:"left",buttons:type==="mouseReleased"?0:1,clickCount:type==="mouseMoved"?0:1});
        await mouse("mousePressed",x);
        if(action==="cancel-before"){await escape();await delay(430);}
        if(["cancel-after","sort","restore"].includes(action))await wait(element(".flyHeld"));
        const dest=action==="move"?x+14:action==="click"||action==="cancel-before"?x:next;
        await mouse("mouseMoved",dest);
        if(action==="cancel-after")await escape();
        if(action.startsWith("cancel"))assert.equal(await evaluate('!!document.querySelector(".flyHeld")'),false);
        await mouse("mouseReleased",dest);
        await delay(210);
        assert.equal(opens(),initial+Number(["click","sort","restore"].includes(action)),action);
        assert.deepEqual(await contents(),action==="sort"?[order[1],order[0],...order.slice(2)]:order,action);
      }
    }finally{pointer.detach();}
  }
  await checkGestures(false);
  const before=await homeLayout();
  const pending=path.join(directory,"agenda-pending.json");
  fs.writeFileSync(pending,"[");
  await named("本月日历");
  await wait(element(".agGrid.ag-month"));
  await wait(element(".agenda .agAlert"));
  assert.match(await body(),/日程暂为只读/);
  assert.ok(await evaluate("document.querySelector('.agTop .agPrimary').disabled"));
  assert.equal(fs.readFileSync(pending,"utf8"),"[");
  fs.writeFileSync(pending,"[]");
  await click(".agenda .agAlert button");
  await wait("!document.querySelector('.agTop .agPrimary').disabled && !document.querySelector('.agenda .agAlert')");
  const todayKey=await evaluate('document.querySelector(".agCell[data-today] button").ariaLabel.slice(0,10)');
  assert.match(await evaluate("document.querySelector('.agTimeline').innerText"),/MAA · 日常任务/);
  const gridOK=()=>evaluate(`(()=>{
    const boxes=[...document.querySelectorAll('.agCell')].map(b=>b.getBoundingClientRect());
    return boxes.length>=28 && boxes[0].width>60 && boxes[0].x===boxes[7].x &&
      boxes[7].top>boxes[0].bottom && boxes[6].y===boxes[0].y;
  })()`);
  assert.ok(await gridOK(),"月历必须按星期显示七列");
  await click(".agTop .agPrimary");
  await capture("editor");
  await evaluate(`(()=>{
    const input=document.querySelector(".agendaEditor input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"小组讨论");
    input.dispatchEvent(new Event("input",{bubbles:true}));
  })()`);
  await click(".agendaEditor .agPrimary");
  await wait(element(".agTimeline .agTick"));
  await capture("month");
  const dropped=await evaluate(`(async()=>{
    const transfer=new DataTransfer();
    const event=(name,el)=>el.dispatchEvent(new DragEvent(name,{dataTransfer:transfer,bubbles:true,cancelable:true}));
    const from=document.querySelector(".agTimeline li[draggable=true]");
    const to=document.querySelector(".agCell:not([data-outside]):not([data-chosen])");
    event("dragstart",from);
    await new Promise(r=>setTimeout(r,60));
    event("dragover",to);event("drop",to);event("dragend",from);
    return to.querySelector("button").ariaLabel.slice(0,10);
  })()`);
  await delay(180);
  assert.equal(agenda.command({op:"list"})[0].day,dropped);
  assert.ok(await gridOK());
  await capture("moved");
  await click(".agSegments button:nth-child(2)");
  assert.equal(await evaluate("document.querySelectorAll('.agGrid.ag-week .agCell').length"),7);
  await click(".agSegments button:last-child");
  assert.equal(await evaluate("document.querySelectorAll('.agHours>div').length"),24);
  await named("每日任务");
  await wait(element(".agFilters"));
  assert.equal(await evaluate("document.querySelectorAll('.agGrid.ag-month').length"),0);
  assert.match(await body(),/小组讨论/);
  assert.match(await body(),/已逾期/);
  // Moving a personal appointment to an earlier date cannot create a past
  // occurrence of the automatic task. On day 1 the tested drop is in the future.
  assert.equal(await evaluate("document.querySelector('.agTimeline').innerText.includes('MAA · 日常任务')"),
    dropped>=todayKey);
  await named("完成 小组讨论");
  assert.equal(agenda.command({op:"list"}).length,1);
  await capture("tasks");
  await click(".agFilters button:nth-child(3)");
  assert.equal(await evaluate("document.querySelectorAll('.agTimeline .agTick').length"),0);
  await click(".agAuto summary");
  await wait(element(".dailyTask"));
  await named("本月日历");
  await wait(element(".agTimeline .agTick[aria-pressed=true]"));
  await click(".agSegments button:first-child");
  await named("编辑 小组讨论");
  await click(".agendaEditor .agDanger");
  await click(".agendaEditor .agDanger");
  assert.equal(agenda.command({op:"list"}).length,0);

  // The editor holds the series start, while the picker shows one occurrence.
  const field=async (css,value)=>evaluate(`(()=>{
    const control=document.querySelector(${JSON.stringify(css)});
    const select=control instanceof HTMLSelectElement;
    const proto=select?HTMLSelectElement.prototype:HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto,"value").set.call(control,${JSON.stringify(value)});
    control.dispatchEvent(new Event(select?"change":"input",{bubbles:true}));
  })()`);
  const chosenDay=()=>evaluate("document.querySelector('.agPicker input').value");
  const startDay="2026-09-21", occurrence="2027-01-04";
  await click(".agTop .agPrimary");
  await field(".agendaEditor input","周会");
  await field(".agendaEditor input[type=date]",startDay);
  await field(".agendaEditor input[type=time]","11:45");
  await field(".agendaEditor select","weekly");
  await click(".agendaEditor .agPrimary");
  assert.equal(await chosenDay(),startDay);
  await field(".agPicker input",occurrence);
  await named("编辑 周会");
  await field(".agendaEditor input","评审周会");
  await click(".agendaEditor .agPrimary");
  const monthDay=await chosenDay();
  await named("每日任务");
  await wait(element(".agFilters"));
  await field(".agPicker input",occurrence);
  await click(".agFilters button:nth-child(2)");
  await named("完成 评审周会");
  await field(".agFilters select","done");
  await named("编辑 评审周会");
  await field(".agendaEditor input[type=time]","12:30");
  await field(".agFields label:last-child select","15");
  await click(".agendaEditor .agPrimary");
  assert.deepEqual([monthDay,await chosenDay()],[occurrence,occurrence]);
  assert.equal(await evaluate("document.querySelector('.agFilters select').value"),"done");
  assert.equal(await evaluate("document.querySelector('.agTimeline .agTick').ariaPressed"),"true");
  assert.match(await evaluate("document.querySelector('.agTimeline').innerText"),/12:30.*提前 15 分钟/s);
  const series=agenda.command({op:"list"});
  assert.equal(series.length,1);
  assert.equal(series[0].day,startDay);
  assert.deepEqual(series[0].done,[occurrence]);
  await named("本月日历");
  await named("编辑 评审周会");
  await field(".agendaEditor select","none");
  await click(".agendaEditor .agPrimary");
  assert.equal(await chosenDay(),startDay);
  await named("编辑 评审周会");
  await click(".agendaEditor .agDanger");
  await click(".agendaEditor .agDanger");
  assert.equal(agenda.command({op:"list"}).length,0);
  win.setContentSize(740,700);
  await delay(130);
  await checkScrollAreas(".agLayout");
  assert.ok(await evaluate("document.querySelector('.agLayout').scrollWidth<=document.querySelector('.agLayout').clientWidth+1"));
  assert.ok(await gridOK());
  await capture("narrow-month");
  win.setContentSize(1360,900);
  await named("小组件首页");
  await delay(150);
  assert.deepEqual(await homeLayout(),before);
  // Hidden windows normally skip queue polling. Enable only this mock page.
  await evaluate("void Object.defineProperty(document,'hidden',{configurable:true,value:false})");
  await named("MAA · 明日方舟");
  await wait(element(".mBottom button"));
  await checkScrollAreas(".mMist",".mqHistory");
  const dev=win.webContents.debugger;
  dev.attach("1.3");
  const behaviors=[];
  try{
    for(const value of ["no-preference","reduce"]){
      await dev.sendCommand("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value}]});
      behaviors.push(await evaluate(`(async()=>{
        const original=Element.prototype.scrollIntoView;
        let behavior;
        Element.prototype.scrollIntoView=function(options){
          if(this.querySelector(".mReport"))behavior=options?.behavior;
          return original.call(this,options);
        };
        try{
          document.querySelector(".mBottom button").click();
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          return behavior;
        }finally{Element.prototype.scrollIntoView=original}
      })()`));
    }
  }finally{
    dev.detach();
    await evaluate("delete document.hidden");
  }
  assert.deepEqual(behaviors,["smooth","instant"]);
  // The component library also works in a fresh profile with no live plugins.
  await named("开发者中心");
  await named("组件库");
  const phone='document.querySelector(".kitPhone").shadowRoot';
  await wait(phone+'?.querySelector("input")');
  assert.equal(await evaluate('getComputedStyle('+phone+'.querySelector(".kitSurface")).scrollbarWidth'),"none");
  const localActions=actions.length;
  const value=async(query,next)=>evaluate(`(()=>{
    const input=${query};
    const prototype=input instanceof HTMLSelectElement?HTMLSelectElement:HTMLInputElement;
    Object.getOwnPropertyDescriptor(prototype.prototype,"value").set.call(input,${JSON.stringify(next)});
    input.dispatchEvent(new Event(input instanceof HTMLSelectElement?"change":"input",{bubbles:true,composed:true}));
  })()`);
  await value(element(".kitDesktop input[type=text]"),"模拟阅读");
  await wait(phone+'.querySelector("input").value==="模拟阅读"');
  await value(phone+'.querySelector("select")',"60");
  await wait(element(".kitDesktop select")+'.value==="60"');
  await evaluate(phone+'.querySelector("input[type=checkbox]").click()');
  await wait("!"+element(".kitDesktop input[type=checkbox]")+".checked");
  await evaluate(phone+'.querySelector("input[type=checkbox]").click()');
  await wait(element(".kitDesktop progress"));
  await capture("components");
  for(const state of ["zero","empty","loading","error","ready"]){
    await click('[data-sample-state="'+state+'"]');
    await wait(element(".kitDesktop [data-view]")+'.dataset.view==="'+state+'"');
    assert.equal(await evaluate(phone+'.querySelector("[data-view]").dataset.view'),state);
    if(state==="zero")assert.match(await evaluate(phone+'.querySelector("[data-view]").textContent'),/0 分钟/);
    if(state==="loading")assert.ok(await evaluate(phone+'.querySelector("progress")!==null'));
    if(state==="error")assert.ok(await evaluate(phone+'.querySelector("[role=alert]")!==null'));
  }
  await click(".kitReset");
  assert.equal(await evaluate(phone+'.querySelector("input").value'),"今日阅读");
  for(const width of [1360,740,480]){
    win.setContentSize(width,850);await delay(100);
    assert.ok(await evaluate('document.querySelector(".devCenter").scrollWidth<=document.querySelector(".devCenter").clientWidth+1'));
    assert.ok(await evaluate(phone+'.querySelector(".kitSurface").scrollWidth<=document.querySelector(".kitPhone").clientWidth+1'));
  }
  assert.ok(!actions.slice(localActions).some(a=>["mobile","refresh","launch","dailyEdit","save"].includes(a.op)));
  win.setContentSize(1360,900);
  await evaluate(phone+'.querySelector("input").focus()');
  win.webContents.sendInputEvent({type:"keyDown",keyCode:"Escape"});
  win.webContents.sendInputEvent({type:"keyUp",keyCode:"Escape"});
  await wait("document.activeElement.ariaLabel==='组件库'");
  await named("组件库");
  const original=fs.readFileSync(path.resolve(__dirname,"../docs/handoffs/maa.md"),"utf8").trim();
  const row={id:"maa",name:"MAA",version:"1.0.0",health:"正常",active:true,interval:30};
  handoff={original,row,detail:{...row,...require("../src/main/devkit/center.cjs").summarizeHandoff("maa",original),
    diagnostic:"MAA · 本机诊断",reading:"mock-private-reading",history:[],
    manifest:{entry:"worker.py",actions:["setStage"],fields:[],widgets:[],files:[],permissions:[]}}};
  await named("关闭组件库");
  await click(".devTabs button:nth-child(4)");
  await wait(element(".devGrid textarea"));
  await evaluate(`(()=>{
    const input=document.querySelector(".devGrid textarea");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(input,"核对排队任务");
    input.dispatchEvent(new Event("input",{bubbles:true}));
  })()`);
  await wait("document.querySelector('.devGrid section>pre').textContent.includes('核对排队任务')");
  const context=await evaluate("document.querySelector('.devGrid section>pre').textContent");
  for(const text of ["待验证和下一步","worker.py","setStage","本机诊断","省略"])assert.ok(context.includes(text));
  assert.doesNotMatch(context,/mock-private-reading/);
  assert.ok(!actions.some(a=>a.op==="developer"&&a.arg.op==="handoff"));
  await click(".devGrid details summary");
  await wait("document.querySelector('.devGrid details pre')?.textContent.includes('待验证和下一步')");
  assert.equal(await evaluate("document.querySelector('.devGrid details pre').textContent"),original);
  await checkScrollAreas(".devTabs",".devGrid textarea",".devGrid details pre");
  // At the top of the handoff, a wheel over the text must not move the outer page.
  const [x,y,outer]=await evaluate(`(()=>{
    const pre=document.querySelector(".devGrid details pre");
    pre.scrollIntoView({block:"center"});
    const box=pre.getBoundingClientRect();
    return [box.left+box.width/2,box.top+box.height/2,pre.closest(".devCenter").scrollTop];
  })()`);
  assert.ok(outer>50);
  dev.attach("1.3");
  try{
    for(const deltaY of [-50,50]){
      await dev.sendCommand("Input.dispatchMouseEvent",{type:"mouseWheel",x,y,deltaX:0,deltaY});
      await delay(220);
      assert.equal(await evaluate("document.querySelector('.devCenter').scrollTop"),outer);
      assert.equal(await evaluate("document.querySelector('.devGrid details pre').scrollTop>0"),deltaY>0);
    }
  }finally{dev.detach();}
  await click(".devGrid section .devLine button");
  assert.equal(actions.findLast(a=>a.op==="copyText").arg,context);
  // A live list update must also reach the copyable handoff, without
  // resetting the task field or reloading an unchanged preview.
  Object.assign(row,{health:"数据过期",diagnostic:"MAA · 模拟数据过期"});
  await wait("document.querySelector('.devGrid section>pre').textContent.includes('模拟数据过期')");
  assert.equal(await evaluate("document.querySelector('.devGrid textarea').value"),"核对排队任务");
  await click(".devGrid section .devLine button");
  assert.match(actions.findLast(a=>a.op==="copyText").arg,/核对排队任务[\s\S]*模拟数据过期/);
  handoff=undefined;
  await named("小组件首页");await delay(100);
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
  assert.deepEqual(actions.find(a=>a.op==="save").arg.entries.map(e=>e.id),
    boot.config.entries.filter(e=>e.id!=="old").map(e=>e.id));
  assert.equal(await width(),0);
  await capture("wide");
  await named("启用 Hello");
  assert.ok(await evaluate(element('[aria-label="停用 Hello"]')+" && !document.querySelector('.pluginView')"));
  await named("停用 Hello");
  await named("设置 flyOS Mobile");
  await wait(element(".mobileDevice"));
  const selectedRail=()=>evaluate("document.querySelector('.rail [aria-current=page]')?.ariaLabel");
  assert.equal(await selectedRail(),"插件管理");
  await click(".pluginControls [aria-pressed=false]");
  assert.equal(await selectedRail(),"手机看板与配对");
  await click(".pluginControls [aria-pressed=true]");
  assert.equal(await selectedRail(),"插件管理");
  assert.equal(await evaluate("document.querySelector('.railMarker').hidden"),false);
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
  assert.equal(await selectedRail(),"插件管理");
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
  await checkScrollAreas(".activityIsland section");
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
  await checkScrollAreas("aside");
  assert.doesNotMatch(await evaluate("document.querySelector('aside').innerText"),/AI 额度|快速启动/);
  await click("aside > button:first-of-type");
  await click(".sceneControls input");
  await click(".sceneControls button:last-child");
  await capture("scene");
  // Drop an in-memory fixture into the actual editor. Give its outer sheet
  // enough overflow to observe unintended native scrolling.
  await evaluate(`(async()=>{
    const canvas=document.createElement("canvas");
    canvas.width=1000;canvas.height=620;
    const file=await new Promise(done=>canvas.toBlob(done));
    const transfer=new DataTransfer();
    transfer.items.add(new File([file],"sample.png",{type:"image/png"}));
    document.querySelector(".coverEditor").dispatchEvent(new DragEvent("drop",{
      bubbles:true,cancelable:true,dataTransfer:transfer
    }));
  })()`);
  await wait(element(".coverWindow img"));
  win.setContentSize(780,460);
  await delay(160);
  const cropState=()=>evaluate(`(()=>{
    const stage=document.querySelector(".coverStage"),sheet=stage.closest("aside");
    const r=stage.getBoundingClientRect();
    return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2),
      zoom:document.querySelector(".coverScale input")?.value,touch:getComputedStyle(stage).touchAction,
      scroll:sheet.scrollTop,overflow:sheet.scrollHeight-sheet.clientHeight};
  })()`);
  const sendWheel=async(deltaX,deltaY)=>{
    const {x,y}=await cropState();
    await dev.sendCommand("Input.dispatchMouseEvent",{type:"mouseWheel",x,y,deltaX,deltaY});
    await delay(220);
  };
  dev.attach("1.3");
  try{
    const preview=await cropState();
    assert.equal(preview.zoom,undefined);
    assert.notEqual(preview.touch,"none");
    assert.ok(preview.overflow>5);
    await sendWheel(0,35);
    assert.ok((await cropState()).scroll>preview.scroll,"完整预览允许面板滚动");
    await click(".coverEditor .mobileCheck input");
    await named("放大");
    await evaluate("document.querySelector('.coverSheet').scrollTop=0");
    const beforeZoom=await cropState();
    assert.equal(beforeZoom.touch,"none");
    assert.ok(beforeZoom.overflow>50);
    await sendWheel(0,55);
    const smaller=await cropState();
    assert.ok(+smaller.zoom<+beforeZoom.zoom);
    assert.equal(smaller.scroll,beforeZoom.scroll);
    await sendWheel(45,0);
    assert.equal((await cropState()).zoom,smaller.zoom);
    await sendWheel(0,-17);
    const larger=await cropState();
    assert.ok(+larger.zoom>+smaller.zoom);
    assert.equal(larger.scroll,beforeZoom.scroll);
    const oldTop=await evaluate("document.querySelector('.coverWindow img').style.top");
    await evaluate(`document.querySelector(".coverStage").focus({preventScroll:true})`);
    win.webContents.sendInputEvent({type:"keyDown",keyCode:"Down"});
    win.webContents.sendInputEvent({type:"keyUp",keyCode:"Down"});
    await wait("document.querySelector('.coverWindow img').style.top!=="+JSON.stringify(oldTop));
    assert.equal((await cropState()).scroll,beforeZoom.scroll);
    const flags=await evaluate(`(()=>{
      const stage=document.querySelector(".coverStage");
      return [{ctrlKey:true},{shiftKey:true},{metaKey:true},{altKey:true},{cancelable:false},
        {deltaX:60,deltaY:10},{deltaX:0,deltaY:0}].map(extra=>{
        const e=new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-12,...extra});
        stage.dispatchEvent(e);
        return e.defaultPrevented;
      });
    })()`);
    await delay(80);
    assert.ok(flags.every(x=>!x));
    assert.equal((await cropState()).zoom,larger.zoom);
    await click(".sceneControls button:first-of-type");
    assert.equal((await cropState()).zoom,"1");
    await click(".sceneControls button:last-child");
    assert.equal((await cropState()).zoom,larger.zoom);
  }finally{
    dev.detach();
    win.setContentSize(1360,900);
  }
  await click(".coverActions .primary");
  const pins=plugins.filter(p=>p.active).map(p=>({
    id:"tab-"+p.id,kind:"plugin",plugin:p.id,key:"metric",name:p.name+" 模拟读数"
  }));
  boot.config.entries=[boot.config.entries[0],...pins];
  await win.loadFile(path.join(built,"index.html"));
  await wait(element(".applist .link"));
  await checkGestures(true);
  await checkScrollAreas(".widgetTabs");
  const tabLeft=await evaluate(`(()=>{
    const nav=document.querySelector(".widgetTabs"),active=nav.querySelector("[aria-pressed=true]");
    active.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:240}));
    if(nav.scrollLeft<=active.offsetLeft+active.offsetWidth)throw Error("当前标签应已移出视口");
    return nav.scrollLeft;
  })()`);
  win.webContents.send("event",{sample:pins[0].plugin,data:{widgets:{metric:{value:42}}}});
  await wait("document.querySelector('.widgetSurface .metric b')?.textContent.trim()==='42'");
  await delay(1100); // Include a clock tick after the sample rerender.
  assert.equal(await evaluate("document.querySelector('.widgetTabs').scrollLeft"),tabLeft);
  await click(".widgetTabs button:last-child");
  await wait(`(()=>{
    const nav=document.querySelector(".widgetTabs"),last=nav.lastElementChild;
    return last.ariaPressed==="true"&&last.getBoundingClientRect().right<=nav.getBoundingClientRect().right+1;
  })()`);
  assert.equal(errors.length,0,errors.join("\n"));
  console.log("Desktop plugin, mobile, activity and theme checks passed");
  if(process.argv.includes("--capture"))console.log("Temporary captures",directory);
}
app.whenReady().then(check).then(()=>app.exit(0),err=>{console.error(err);app.exit(1);});
