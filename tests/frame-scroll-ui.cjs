// electron tests/frame-scroll-ui.cjs. Use the shipped frame styles with
// synthetic overflow, without starting a provider or calling the station API.
const {app,BrowserWindow}=require("electron");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const assert=require("node:assert/strict");
const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-frame-layout-"));
for(const key of ["userData","sessionData","logs"])app.setPath(key,home);
app.once("quit",()=>{try{fs.rmSync(home,{recursive:true,force:true})}catch{}});
app.whenReady().then(async()=>{
  app.dock?.hide();
  const win=new BrowserWindow({show:false,width:450,height:380,useContentSize:true,
    webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
  for(const [name,source] of [["chart","charger-monitor/app/web/index.html"],["panel","deepseek/panel.html"]]){
    const html=fs.readFileSync(path.resolve(__dirname,"../packages",source),"utf8");
    const opening=html.match(new RegExp('<div [^>]*id="'+name+'"[^>]*>'))[0];
    const script=html.match(/<script id="chart-scroll">[\s\S]*?<\/script>/)?.[0]||"";
    const sample=name==="chart"?'<svg style="width:800px"></svg>':'<div style="flex:none;height:900px">模拟数据</div>';
    const file=path.join(home,name+".html");
    fs.writeFileSync(file,'<!doctype html><meta charset="utf-8">'+html.match(/<style>[\s\S]*?<\/style>/)[0]+
      '<body>'+opening+sample+"</div>"+script);
    await win.loadFile(file);
    const result=await win.webContents.executeJavaScript(`(()=>{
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
  win.destroy();app.quit();
}).catch(err=>{console.error(err);app.exit(1)});
