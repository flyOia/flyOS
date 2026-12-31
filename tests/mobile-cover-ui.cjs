// After npm run build, run electron tests/mobile-cover-ui.cjs. Both windows
// are hidden. Use the real renderer and cover validator, with no live service.
const {app,BrowserWindow,ipcMain}=require("electron");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const assert=require("node:assert/strict");
const {randomUUID}=require("node:crypto");
const {setTimeout:delay}=require("node:timers/promises");
for(const key of Object.keys(process.env))if(key.startsWith("FLYOS_"))delete process.env[key];
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-phone-layout-"));
for(const key of ["userData","sessionData","logs"])app.setPath(key,dir);
app.once("quit",()=>fs.rmSync(dir,{recursive:true,force:true}));

async function until(check,label){
  for(let i=0;i<200;i++){
    if(await check())return;
    await delay(50);
  }
  throw Error("等待头图状态超时 "+label);
}

// Runs inside the desktop. A fixed seed makes both the detail and the
// incompressible alpha channel reproducible without storing any fixtures.
async function dropImage(w,h,alpha){
  const canvas=document.createElement("canvas");
  canvas.width=w;canvas.height=h;
  const ctx=canvas.getContext("2d"),pixels=ctx.createImageData(w,h);
  const data=new Uint32Array(pixels.data.buffer);
  let n=123456789;
  for(let i=0;i<data.length;i++){
    n^=n<<13;n^=n>>>17;n^=n<<5;
    data[i]=alpha?n:n|0xff000000;
  }
  ctx.putImageData(pixels,0,0);
  function mark(x,y,width,height,colors){
    for(const [u,v] of [[.03,.03],[.97,.03],[.03,.97],[.97,.97]]){
      ctx.fillStyle=colors.shift();
      ctx.fillRect(x+(u-.02)*width,y+(v-.02)*height,.04*width,.04*height);
    }
    if(alpha)ctx.clearRect(x+.48*width,y+.48*height,.04*width,.04*height);
  }
  mark(0,0,w,h,["red","lime","blue","yellow"]);
  // At 150% zoom and 60% on both axes, this is the selected 5:2 region.
  if(alpha)mark(240,768,800,320,["yellow","blue","lime","red"]);
  const blob=await new Promise(done=>canvas.toBlob(done));
  const transfer=new DataTransfer();
  transfer.items.add(new File([blob],"sample.png",{type:"image/png"}));
  document.querySelector(".coverEditor").dispatchEvent(new DragEvent("drop",{
    bubbles:true,cancelable:true,dataTransfer:transfer
  }));
}

async function desktopCovers(){
  const bridge=require("../src/main/mobile.cjs").mobileBridge({home:dir});
  const win=new BrowserWindow({show:false,webPreferences:{sandbox:true,backgroundThrottling:false,
    partition:"desktop",preload:path.resolve(__dirname,"../src/main/preload.cjs")}});
  win.webContents.session.webRequest.onBeforeRequest({urls:["https://*/*","http://*/*"]},(_,cb)=>cb({cancel:true}));
  const updates=[];
  ipcMain.handle("fly",(event,op,arg)=>{
    assert.equal(event.sender,win.webContents);
    if(op==="init")return {plugins:[{id:"flyos-mobile",name:"flyOS Mobile",active:true,widgets:[]}],samples:{},tasks:[],errors:[]};
    if(op==="activity")return [];
    if(op==="stats")return {cpu:[0,0],free:1,ram:2};
    if(op==="mobile")return {running:true,origin:"https://flyos.invalid",port:27880,devices:[],issues:[],plugins:[]};
    if(op==="mobileCover"){bridge.cover(arg);updates.push(arg)}
  });
  const page=code=>win.webContents.executeJavaScript(code);
  const element=css=>"document.querySelector("+JSON.stringify(css)+")";
  const ready=css=>until(()=>page("!!"+element(css)),css);
  const click=async css=>{await ready(css);await page(element(css)+".click()")};
  const share=".mobileSettings>section>.mobileCheck input:not(:disabled)";
  const edit=".mobileSettings>section:has(>.mobileCheck)>button:not(:disabled)";
  const save=".coverActions .primary:not(:disabled)";
  async function upload(...args){
    await click(edit);await ready(".coverEditor");
    await page("("+dropImage.toString()+")(..."+JSON.stringify(args)+")");
    await ready(".coverWindow img");
    await ready(save);
  }
  async function receive(action){
    updates.length=0;
    await action();
    await until(()=>updates.length,"mobileCover");
    const [src]=updates;
    assert.ok(src?.startsWith("data:image/webp;base64,"),"桌面导出失败，手机将回退默认图");
    const bytes=Buffer.from(src.split(",")[1],"base64");
    assert.ok(src.length<=550000&&bytes.length<=400*1024);
    return bytes;
  }
  const load=()=>win.loadFile(path.resolve(__dirname,"../dist/index.html"));
  try{
    await load();
    await click('[aria-label="插件管理"]');
    await click('[aria-label="设置 flyOS Mobile"]');
    await upload(1200,750,false);
    await click(save);
    await until(()=>page("!document.querySelector('.coverEditor')"),"保存未共享的插画");
    assert.ok(updates.every(value=>value===null));
    const landscape=await receive(()=>click(share));
    assert.ok(updates[0].length>400*1024,"合规的 WebP 转为 Base64 后可超过 400 KiB");
    await upload(1200,1600,true);
    const portrait=await receive(()=>click(save));
    await click(edit);
    await click(".coverEditor .mobileCheck input");
    for(let i=0;i<5;i++)await click('.coverScale [aria-label="放大"]');
    for(const key of ["ArrowRight","ArrowDown"]){
      await page(`document.querySelector(".coverStage").dispatchEvent(new KeyboardEvent("keydown",{
        bubbles:true,shiftKey:true,key:"${key}"
      }))`);
    }
    const manual=await receive(()=>click(save));
    // Older records lack fullMobile. Reloading must not expand the shared area.
    await page(`new Promise((resolve,reject)=>{
      const open=indexedDB.open("flyOS.appearance");
      open.onsuccess=()=>{
        const db=open.result,tx=db.transaction("covers","readwrite");
        const store=tx.objectStore("covers"),read=store.get("home");
        read.onsuccess=()=>{const pic=read.result;delete pic.fullMobile;store.put(pic,"home")};
        tx.oncomplete=()=>{db.close();resolve()};
        tx.onabort=()=>reject(tx.error);
      };
    })`);
    assert.ok(manual.equals(await receive(load)),"旧取景应继续同步同一范围");
    return [{ratio:1.6,bytes:landscape},{ratio:.75,bytes:portrait},{ratio:2.5,bytes:manual}];
  }finally{
    ipcMain.removeHandler("fly");
    win.destroy();
  }
}

app.whenReady().then(async()=>{
  app.dock?.hide();
  const ui=path.resolve(__dirname,"../packages/flyos-mobile/ui");
  const win=new BrowserWindow({show:false,useContentSize:true,webPreferences:{sandbox:true,backgroundThrottling:false}});
  const covers=await desktopCovers();
  // Simulate a transient 503, then reconnect with exactly the same URL.
  const address="https://flyos.invalid";
  const state={device:{name:"模拟手机",revision:1,expiresAt:null},
    plugins:[{id:"sample",name:"模拟卡片",status:"ready",actions:[]}],cover:"/api/cover/"+randomUUID()+".webp"};
  let image=covers[0].bytes,holdNext;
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
      if(holdNext){
        const pending=holdNext;
        holdNext=null;
        return pending;
      }
      return calls.length===1?response("","text/plain",503):response(image,"image/webp");
    }
    return new Response(null,{status:404});
  });
  await win.loadURL(address);
  const page=code=>win.webContents.executeJavaScript(code);
  const wait=condition=>until(()=>page(condition),condition);
  await wait('!!window.stream&&performance.getEntriesByType("resource").some(e=>e.name.includes("/api/cover/"))');
  const publish=()=>page("window.stream.dispatchEvent(new MessageEvent('state',{data:"+JSON.stringify(JSON.stringify(state))+"}))");
  await publish();
  assert.ok(await page('document.querySelector("#cover").hidden&&!document.querySelector("#landscape").hasAttribute("hidden")'));
  assert.equal(calls.length,1);
  await page("window.dispatchEvent(new Event('offline'));window.dispatchEvent(new Event('online'))");
  await wait('!document.querySelector("#cover").hidden&&document.querySelector("#cover").naturalWidth>0');
  await publish();await publish();
  assert.deepEqual(calls,[state.cover,state.cover]);

  // A new state snapshot can arrive before the old image request fails.
  const late=Promise.withResolvers(),before=calls.length;
  holdNext=late.promise;
  state.cover="/api/cover/"+randomUUID()+".webp";
  await publish();
  await until(()=>calls.length>before,"等待中的手机头图");
  await page("window.previous=window.stream;window.dispatchEvent(new Event('offline'));window.dispatchEvent(new Event('online'))");
  await wait("window.stream!==window.previous");
  await publish();
  assert.equal(calls.length,before+1);
  late.resolve(response("","text/plain",503));
  await wait('!document.querySelector("#cover").hidden&&document.querySelector("#cover").naturalWidth>0');
  assert.deepEqual(calls.slice(before),[state.cover,state.cover]);

  const metrics=win.webContents.debugger;
  metrics.attach("1.3");
  const gaps=[],clearances=[];
  async function checkLayout(width,height,ratio,offline){
    const r=await page(`(async()=>{
      window.scrollTo(0,0);
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const img=document.querySelector("#cover"),board=document.querySelector("#board").getBoundingClientRect();
      const box=img.getBoundingClientRect(),gap=document.querySelector("#cards article").getBoundingClientRect().top-box.bottom;
      const maxWidth=Math.min(img.naturalWidth,board.width,innerHeight*.46*img.naturalWidth/img.naturalHeight);
      // Check all four markers on the rendered page as well as in the WebP.
      const visible=[[.03,.03],[.97,.03],[.03,.97],[.97,.97]].every(([x,y])=>
        document.elementFromPoint(box.left+x*box.width,box.top+y*box.height)===img);
      const clearance=document.querySelector("nav").getBoundingClientRect().top-box.bottom;
      const controls=[...document.querySelectorAll("nav a,#offline:not([hidden]) button")].every(el=>{
        const rect=el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2));
      });
      return {visible,clearance,controls,offline:!document.querySelector("#offline").hidden,
        w:innerWidth,h:innerHeight,ratio:box.width/box.height,center:Math.abs(box.left+box.right-board.left-board.right),
        gap,fit:getComputedStyle(img).objectFit,width:box.width,maxWidth,overflow:document.documentElement.scrollWidth-innerWidth};
    })()`);
    assert.deepEqual([r.w,r.h,r.offline],[width,height,offline]);
    assert.ok(Math.abs(r.ratio-ratio)<.01&&r.center<1,JSON.stringify(r));
    assert.ok(offline?r.width<=r.maxWidth+1:Math.abs(r.width-r.maxWidth)<1,JSON.stringify(r));
    assert.ok(r.fit==="contain"&&r.gap>=10&&r.gap<=20&&r.overflow<=1,JSON.stringify(r));
    assert.ok(r.visible&&r.controls&&r.clearance>=6,JSON.stringify(r));
    return r;
  }
  try{
    for(const {ratio,bytes} of covers){
      if(image!==bytes){
        image=bytes;
        state.cover="/api/cover/"+randomUUID()+".webp";
        await publish();
        await wait('!document.querySelector("#cover").hidden');
      }
      const {width,height,markers,alpha}=await page(`(()=>{
        const img=document.querySelector("#cover"),canvas=document.createElement("canvas");
        canvas.width=canvas.height=100;
        const ctx=canvas.getContext("2d");
        ctx.drawImage(img,0,0,100,100);
        const pixel=(x,y)=>ctx.getImageData(x,y,1,1).data;
        return {width:img.naturalWidth,height:img.naturalHeight,alpha:pixel(50,50)[3],
          markers:[[3,3],[97,3],[3,97],[97,97]].map(([x,y])=>Array.from(pixel(x,y),v=>Math.round(v/255)))};
      })()`);
      const corners=[[1,0,0,1],[0,1,0,1],[0,0,1,1],[1,1,0,1]];
      assert.deepEqual(markers,ratio===2.5?corners.reverse():corners);
      if(ratio===1.6)assert.deepEqual([width,height],[1200,750]);
      else{
        assert.equal(alpha,0);
        assert.ok(ratio===.75?height>=540&&height<1200:width>=600&&width<1000);
      }
      assert.equal(width/height,ratio);
      console.log("Desktop WebP received",width,height,bytes.length);
      for(const [w,h] of [[320,568],[360,780],[390,844],[430,932],[480,800],[768,1024]]){
        for(const [width,height] of [[w,h],[h,w]]){
          await metrics.sendCommand("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:2,mobile:true});
          const check=offline=>checkLayout(width,height,ratio,offline);
          gaps.push((await check(false)).gap);
          if(height<=500){
            const count=calls.length;
            await page("window.previous=window.stream;window.dispatchEvent(new Event('offline'))");
            clearances.push((await check(true)).clearance);
            await page("window.dispatchEvent(new Event('online'))");
            await wait("window.stream!==window.previous");
            // The banner stays until the new stream delivers its first state.
            clearances.push((await check(true)).clearance);
            await publish();
            clearances.push((await check(false)).clearance);
            assert.equal(calls.length,count);
          }
        }
      }
    }
  }finally{
    await metrics.sendCommand("Emulation.clearDeviceMetricsOverride");
    metrics.detach();
  }
  console.log("Mobile cover orientation checks passed",gaps.length,"card gap",Math.min(...gaps),Math.max(...gaps));
  console.log("Offline, reconnecting and online checks passed",clearances.length,"minimum clearance",Math.min(...clearances));
  await page("location.hash='device'");
  await wait('document.querySelector("#cover").hidden&&document.querySelector("#landscape").hasAttribute("hidden")');
  await page("location.hash='home'");
  await wait('!document.querySelector("#cover").hidden');
  await page("window.stream.dispatchEvent(new MessageEvent('revoked',{data:'{}'}))");
  assert.ok(await page('document.querySelector("#board").hidden&&!document.querySelector("#cover").hasAttribute("src")'));
  console.log("Phone cover failure, reconnect, navigation and revocation passed");
  win.destroy();app.quit();
}).catch(error=>{console.error(error);app.exit(1)});
