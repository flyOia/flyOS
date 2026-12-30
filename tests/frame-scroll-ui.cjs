// electron tests/frame-scroll-ui.cjs. Use the shipped frame styles with
// synthetic overflow, without starting a provider or calling the station API.
const {app,BrowserWindow}=require("electron");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const assert=require("node:assert/strict");
const {setTimeout:delay}=require("node:timers/promises");
const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-frame-layout-"));
for(const key of ["userData","sessionData","logs"])app.setPath(key,home);
app.once("quit",()=>{try{fs.rmSync(home,{recursive:true,force:true})}catch{}});
app.whenReady().then(async()=>{
  app.dock?.hide();
  const win=new BrowserWindow({show:false,width:450,height:380,useContentSize:true,
    webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  win.webContents.session.webRequest.onBeforeRequest({urls:["https://*/*","http://*/*"]},(_,cb)=>cb({cancel:true}));
  const evaluate=src=>win.webContents.executeJavaScript(src);
  const load=source=>win.loadFile(path.resolve(__dirname,"..",source));
  const sendData=data=>evaluate(`window.dispatchEvent(new MessageEvent("message",{
    source:window,data:{type:"fly:data",data:${JSON.stringify(data)}}
  }))`);
  async function checkBars(...selectors){
    for(const selector of selectors){
      const style=await evaluate(`(()=>{
        const el=document.querySelector(${JSON.stringify(selector)});
        return [getComputedStyle(el).scrollbarWidth,getComputedStyle(el,"::-webkit-scrollbar").display];
      })()`);
      assert.deepEqual(style,["none","none"],selector);
    }
  }
  async function checkBoundary(selector){
    const value=await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).overscrollBehavior`);
    assert.equal(value,"contain",selector);
  }
  async function wheel(selector){
    const [x,y]=await evaluate(`(async()=>{
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const el=document.querySelector(${JSON.stringify(selector)});
      if(el===document.documentElement)return [innerWidth/2,innerHeight/2];
      const r=el.getBoundingClientRect();
      return [r.left+r.width/2,r.top+r.height/2];
    })()`);
    await win.webContents.debugger.sendCommand("Input.dispatchMouseEvent",{type:"mouseWheel",x,y,deltaX:0,deltaY:60});
    await delay(220);
  }
  for(const [name,source] of [["chart","charger-monitor/app/web/index.html"],["panel","deepseek/panel.html"]]){
    const html=fs.readFileSync(path.resolve(__dirname,"../packages",source),"utf8");
    const opening=html.match(new RegExp('<div [^>]*id="'+name+'"[^>]*>'))[0];
    const script=html.match(/<script id="chart-scroll">[\s\S]*?<\/script>/)?.[0]||"";
    const sample=name==="chart"?'<svg style="width:800px"></svg>':'<div style="flex:none;height:900px">模拟数据</div>';
    const file=path.join(home,name+".html");
    fs.writeFileSync(file,'<!doctype html><meta charset="utf-8">'+html.match(/<style>[\s\S]*?<\/style>/)[0]+
      '<body>'+opening+sample+"</div>"+script);
    await win.loadFile(file);
    const result=await evaluate(`(()=>{
      const el=document.querySelector("div");
      el.focus();
      if(el.id==="chart"){
        el.firstChild.dispatchEvent(new WheelEvent("wheel",{deltaY:60,bubbles:true,cancelable:true}));
      }else el.scrollTop=60;
      return [getComputedStyle(el).scrollbarWidth,el===document.activeElement,el.scrollLeft,el.scrollTop];
    })()`);
    assert.deepEqual(result,name==="chart"?["none",true,60,0]:["none",true,0,60]);
    console.log(name,"滚动和焦点通过",result);
  }
  win.webContents.debugger.attach("1.3");
  for(const [source,row] of [
    ["ai-quota/overview.html",{name:"模拟周额度",value:72}],
    ["ai-quota/ui/balance-view.html",{name:"模拟额度",value:50}],
    ["homework/board.html",{group:"未交",title:"模拟作业",course:"模拟课程",status:"未交"}]
  ]){
    await load("packages/"+source);
    await sendData({rows:Array(20).fill(row)});
    await checkBars("html","body");
    await checkBoundary("html");
    await checkBoundary("body");
    await wheel("html");
    assert.ok(await evaluate("scrollY>0"),source);
    console.log(source,"页面滚动通过");
  }

  await load("packages/dorm-ddns/ui/subdomains.html");
  await sendData({available:true,root:{hostname:"example.invalid",status:"normal",records:[{line:"default",type:"A"}]}});
  await checkBars("html","body",".records-wrap");
  await checkBoundary("html");
  await checkBoundary(".records-wrap");
  // Force overflow even when the responsive table would stack its columns.
  const top=await evaluate(`(()=>{
    const wrap=document.querySelector(".records-wrap");
    wrap.querySelector("table").style.minWidth="1400px";
    wrap.scrollIntoView({block:"center"});
    return scrollY;
  })()`);
  await wheel(".records-wrap");
  const [left,outer]=await evaluate("[document.querySelector('.records-wrap').scrollLeft,scrollY]");
  assert.ok(Math.abs(left-60)<1);
  assert.equal(outer,top);
  const results=await evaluate(`(()=>{
    const wrap=document.querySelector(".records-wrap");
    const move=(deltaY,extra={})=>{
      const before=wrap.scrollLeft;
      const e=new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY,...extra});
      wrap.querySelector("td").dispatchEvent(e);
      return [wrap.scrollLeft-before,e.defaultPrevented];
    };
    const reverse=move(-17),line=move(2,{deltaMode:1}),page=move(1,{deltaMode:2});
    const ignored=[{ctrlKey:true},{metaKey:true},{shiftKey:true},{altKey:true},{cancelable:false},
      {deltaX:30},{deltaX:12}].map(extra=>move(12,extra));
    const table=wrap.querySelector("table");
    table.addEventListener("wheel",e=>e.preventDefault(),{once:true});
    const handled=move(12);
    table.style.minWidth=(wrap.clientWidth+1)+"px";
    ignored.push(move(12));
    table.style.minWidth="0";
    return {reverse,line,page,width:wrap.clientWidth,ignored,handled,fits:move(12)};
  })()`);
  for(const [key,expected] of [["reverse",-17],["line",32],["page",results.width]]){
    const [distance,prevented]=results[key];
    assert.ok(Math.abs(distance-expected)<1,key);
    assert.equal(prevented,true,key);
  }
  assert.deepEqual(results.handled,[0,true]);
  for(const result of [...results.ignored,results.fits])assert.deepEqual(result,[0,false]);
  const before=await evaluate("scrollY");
  await wheel(".records-wrap");
  assert.ok(await evaluate("scrollY")>before,"不溢出的表格允许页面纵向滚动");
  console.log("DDNS 表格悬停、滚轮单位、修饰键和页面滚动通过");

  await load("src/main/alert.html");
  await evaluate('document.querySelector("section div").textContent="模拟提醒\\n".repeat(30)');
  await checkBars("section");
  await checkBoundary("section");
  await wheel("section");
  assert.ok(await evaluate("document.querySelector('section').scrollTop>0"));
  console.log("长提醒滚动通过");

  for(const sheet of ["style.css","card.css"]){
    const css=fs.readFileSync(path.resolve(__dirname,"../packages/flyos-mobile/ui",sheet),"utf8");
    const file=path.join(home,sheet+".html");
    fs.writeFileSync(file,'<!doctype html><meta charset="utf-8"><style>'+css+'</style>'+
      '<pre style="height:120px">'+"模拟文本\n".repeat(40)+'</pre><div style="height:900px"></div>');
    await win.loadFile(file);
    await checkBars("html","body","pre");
    await checkBoundary("pre");
    await wheel("pre");
    assert.ok(await evaluate("document.querySelector('pre').scrollTop>0 && scrollY===0"));
    await wheel("html");
    assert.ok(await evaluate("scrollY>0"),sheet);
    console.log(sheet,"手机页面和内层文本滚动通过");
  }
  win.webContents.debugger.detach();
  win.destroy();app.quit();
}).catch(err=>{console.error(err);app.exit(1)});
