// Phone layout and connection checks using synthetic images and an isolated session.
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
  const win=new BrowserWindow({show:false,useContentSize:true,webPreferences:{sandbox:true,backgroundThrottling:false}});
  await win.loadFile(path.join(dir,"index.html"));
  const metrics=win.webContents.debugger;
  metrics.attach("1.3");
  let count=0;
  try{
    for(const ratio of [2.5,1.6,.75]){
      await win.webContents.executeJavaScript(`(async()=>{
        const img=document.querySelector("#cover"),board=document.querySelector("#board");
        board.hidden=img.hidden=false;
        document.querySelector("#landscape").setAttribute("hidden","");
        const canvas=document.createElement("canvas");
        canvas.width=800*${ratio};canvas.height=800;
        const ctx=canvas.getContext("2d");
        ctx.fillStyle="#738168";ctx.fillRect(0,0,canvas.width,canvas.height);
        ctx.fillStyle="#f9f7e9";
        ctx.fillRect(0,canvas.height*.47,canvas.width,canvas.height*.06);
        ctx.fillRect(canvas.width*.47,0,canvas.width*.06,canvas.height);
        img.src=canvas.toDataURL("image/webp");
        await img.decode();
      })()`);
      for(const [w,h] of [[320,568],[360,780],[390,844],[430,932],[480,800],[768,1024]]){
        for(const [width,height] of [[w,h],[h,w]]){
          await metrics.sendCommand("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:2,mobile:true});
          const r=await win.webContents.executeJavaScript(`(async()=>{
            await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
            const img=document.querySelector("#cover"),board=document.querySelector("#board").getBoundingClientRect();
            const box=img.getBoundingClientRect(),gap=document.querySelector("#cards").getBoundingClientRect().top-box.bottom;
            const maxWidth=Math.min(img.naturalWidth,board.width,innerHeight*.46*img.naturalWidth/img.naturalHeight);
            return {w:innerWidth,h:innerHeight,ratio:box.width/box.height,center:Math.abs(box.left+box.right-board.left-board.right),
              gap,fit:getComputedStyle(img).objectFit,width:box.width,maxWidth,overflow:document.documentElement.scrollWidth-innerWidth};
          })()`);
          assert.deepEqual([r.w,r.h],[width,height]);
          assert.ok(Math.abs(r.ratio-ratio)<.01&&Math.abs(r.width-r.maxWidth)<1&&r.center<1,JSON.stringify(r));
          assert.ok(r.fit==="contain"&&r.gap>=10&&r.gap<=20&&r.overflow<=1,JSON.stringify(r));
          count++;
        }
      }
    }
  }finally{
    await metrics.sendCommand("Emulation.clearDeviceMetricsOverride");
    metrics.detach();
  }
  console.log("Mobile cover orientation checks passed",count);
  // Load the real shell and handle every request in this temporary session.
  // Simulate a transient 503, then reconnect with exactly the same URL.
  const address="https://flyos.invalid";
  const state={device:{name:"模拟手机",revision:1,expiresAt:null},plugins:[],
    cover:"/api/cover/11111111-1111-1111-1111-111111111111.webp"};
  const image=Buffer.from(await win.webContents.executeJavaScript(
    'document.querySelector("#cover").src.split(",")[1]'),"base64");
  const calls=[];
  const response=(body,type,status=200)=>new Response(body,{status,
    headers:{"Content-Type":type+"; charset=utf-8","Cache-Control":"no-store"}});
  win.webContents.session.protocol.handle("https",req=>{
    const url=new URL(req.url);
    if(url.origin!==address||req.method!=="GET")return new Response(null,{status:403});
    const source=file=>fs.readFileSync(path.join(ui,file),"utf8");
    if(url.pathname==="/")return response(source("index.html"),"text/html");
    if(url.pathname==="/style.css")return response(source("style.css"),"text/css");
    if(url.pathname==="/app.js")return response(
      'window.EventSource=class extends EventTarget{constructor(){super();window.stream=this}close(){}};\n'+source("app.js"),
      "text/javascript");
    if(url.pathname==="/api/state")return response(JSON.stringify(state),"application/json");
    if(url.pathname===state.cover){
      calls.push(url.pathname);
      return calls.length===1?response("","text/plain",503):response(image,"image/webp");
    }
    return new Response(null,{status:404});
  });
  await win.loadURL(address);
  const page=code=>win.webContents.executeJavaScript(code);
  async function wait(condition){
    for(let i=0;i<80;i++){
      if(await page(condition))return;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    throw Error("等待头图状态超时 "+condition);
  }
  await wait('!!window.stream&&document.querySelector("#cover").hasAttribute("src")&&document.querySelector("#cover").complete');
  const publish=()=>page("window.stream.dispatchEvent(new MessageEvent('state',{data:"+JSON.stringify(JSON.stringify(state))+"}))");
  await publish();
  assert.ok(await page('document.querySelector("#cover").hidden&&!document.querySelector("#landscape").hasAttribute("hidden")'));
  assert.equal(calls.length,1);
  await page("window.dispatchEvent(new Event('offline'));window.dispatchEvent(new Event('online'))");
  await wait('!document.querySelector("#cover").hidden&&document.querySelector("#cover").naturalWidth>0');
  await publish();await publish();
  assert.deepEqual(calls,[state.cover,state.cover]);
  await page("location.hash='device'");
  await wait('document.querySelector("#cover").hidden&&document.querySelector("#landscape").hasAttribute("hidden")');
  await page("location.hash='home'");
  await wait('!document.querySelector("#cover").hidden');
  await page("window.stream.dispatchEvent(new MessageEvent('revoked',{data:'{}'}))");
  assert.ok(await page('document.querySelector("#board").hidden&&!document.querySelector("#cover").hasAttribute("src")'));
  console.log("Phone cover failure, reconnect, navigation and revocation passed");
  win.destroy();app.quit();
}).catch(error=>{console.error(error);app.exit(1)});
