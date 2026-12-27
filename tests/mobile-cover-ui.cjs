// Static phone layout check with a synthetic image, no server or profile.
const {app,BrowserWindow}=require("electron");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const assert=require("node:assert/strict");
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-phone-layout-"));
for(const key of ["userData","sessionData","logs"])app.setPath(key,dir);
app.once("quit",()=>fs.rmSync(dir,{recursive:true,force:true}));
app.whenReady().then(async()=>{
  app.dock?.hide();
  const ui=path.resolve(__dirname,"../packages/flyos-mobile/ui");
  const html=fs.readFileSync(path.join(ui,"index.html"),"utf8")
    .replace('<script defer src="/app.js"></script>',"")
    .replace('href="/style.css"','href="./style.css"');
  fs.copyFileSync(path.join(ui,"style.css"),path.join(dir,"style.css"));
  fs.writeFileSync(path.join(dir,"index.html"),html);
  const win=new BrowserWindow({show:false,useContentSize:true,webPreferences:{sandbox:true}});
  await win.loadFile(path.join(dir,"index.html"));
  for (const width of [320,390,430]) {
    win.setContentSize(width,800);
    for(const ratio of [2.5,1.6,0.75]) {
      const result=await win.webContents.executeJavaScript(`(async()=>{
        const img=document.querySelector("#cover"),board=document.querySelector("#board");
        board.hidden=img.hidden=false;
        document.querySelector("#landscape").setAttribute("hidden","");
        const canvas=document.createElement("canvas");
        canvas.width=800*${ratio};canvas.height=800;
        img.src=canvas.toDataURL("image/webp");
        await img.decode();
        const box=img.getBoundingClientRect();
        return [box.width/box.height,box.width,board.clientWidth,document.querySelector("#cards").getBoundingClientRect().top-box.bottom];
      })()`);
      assert.ok(Math.abs(result[0]-ratio)<0.01 && result[1]>150 && result[1]<=result[2]+1,result);
      assert.ok(result[3]>=10 && result[3]<=20,result);
    }
  }
  console.log("Phone cover dimensions and card gaps passed");
  win.destroy();app.quit();
}).catch(error=>{console.error(error);app.exit(1)});
