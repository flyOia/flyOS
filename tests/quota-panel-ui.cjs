// Manual layout regression: electron tests/quota-panel-ui.cjs. No wallet access.
const {app,BrowserWindow}=require("electron");
const path=require("node:path"),fs=require("node:fs"),os=require("node:os");
const assert=require("node:assert/strict");
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-quota-"));
for(const name of ["userData","sessionData","logs"])app.setPath(name,dir);
app.once("quit",()=>fs.rmSync(dir,{recursive:true,force:true}));
app.whenReady().then(async()=>{
  app.dock?.hide();
  const win=new BrowserWindow({show:false,useContentSize:true,webPreferences:{sandbox:true,nodeIntegration:false}});
  const data={chart:true,reset:true,rows:[
    {name:"Codex 额度",value:72,reset:1770000000000,history:[[1,76],[2,72]]},
    {name:"DeepSeek",id:"deepseek",value:33.04,currency:"¥",detail:"赠金 ¥0.00 · 16:12:30 更新",history:[[1,45],[2,33.04]]},
  ]};
  for(const [w,h] of [[244,222],[224,202],[190,180]]){
    win.setContentSize(w,h);
    await win.loadFile(path.resolve(__dirname,"../packages/ai-quota/overview.html"));
    const sizes=await win.webContents.executeJavaScript(`(()=>{
      render(${JSON.stringify(data)});
      const root=document.documentElement,svg=document.querySelectorAll("svg");
      svg[1].dispatchEvent(new MouseEvent("mousemove",{clientX:innerWidth-1}));
      return [root.scrollHeight-innerHeight,root.scrollWidth-innerWidth,svg.length,document.querySelectorAll(".track").length,
        document.querySelectorAll("output")[1].textContent.endsWith("¥33.04")];
    })()`);
    console.log(w,h,sizes);
    assert.deepEqual(sizes,[0,0,2,1,true]);
  }
  win.destroy();
  app.quit();
}).catch(error=>{console.error(error);app.exit(1)});
