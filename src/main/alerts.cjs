const fs=require("node:fs"), path=require("node:path"), {randomUUID}=require("node:crypto");
const {BrowserWindow, ipcMain}=require("electron");

module.exports=function alerts(home,bounds,test){
  const dir=path.join(home,"inbox");
  fs.mkdirSync(dir,{recursive:true});
  let popup, active="", last="", ready=false, queue=[], closing=false;
  const cache=new Map();
  function place(){
    if(!popup || popup.isDestroyed())return;
    const b=bounds(),width=Math.min(b.width-24,382);
    popup.setBounds({x:b.x+b.width-width-14,y:b.y+12,width,height:180});
  }
  function refresh(){
    if(closing)return;
    if(!queue.length){
      active=last="";
      popup?.hide();
      return;
    }
    if(!popup){
      popup=new BrowserWindow({width:382,height:180,show:false,frame:false,resizable:false,
        transparent:true,skipTaskbar:true,alwaysOnTop:true,fullscreenable:false,
        webPreferences:{preload:path.join(__dirname,"alert-preload.cjs"),contextIsolation:true,sandbox:true,nodeIntegration:false}});
      popup.on("close",e=>{if(!closing)e.preventDefault()});
      popup.on("closed",()=>{popup=null;ready=false;last=""});
      popup.webContents.setWindowOpenHandler(()=>({action:"deny"}));
      popup.webContents.on("will-navigate",e=>e.preventDefault());
      popup.webContents.on("did-finish-load",()=>{ready=true;last="";refresh()});
      popup.loadFile(path.join(__dirname,"alert.html"));
      place();
    }
    if(!ready)return;
    const i=Math.max(0,queue.findIndex(a=>a.id===active)), item=queue[i];
    active=item.id;
    const key=[active,i,queue.length,item.time].join("/");
    if(last!==key){
      popup.webContents.send("notice",{...item,index:i,total:queue.length});
      last=key;
    }
    if(!test && !popup.isVisible())popup.showInactive();
  }
  function scan(){
    if(closing)return;
    let names;
    try{names=fs.readdirSync(dir)}catch{return}
    const next=[];
    for(const name of names){
      if(!/^[a-f0-9]{32}\.json$/.test(name))continue;
      try{
        const file=path.join(dir,name),st=fs.lstatSync(file);
        if(!st.isFile()||st.size>32768)continue;
        let item=cache.get(name);
        if(!item||item.time!==st.mtimeMs){
          const {app,title,body=""}=JSON.parse(fs.readFileSync(file,"utf8").replace(/^\uFEFF/,""));
          if(![[app,60],[title,150],[body,4000]].every(([s,n])=>typeof s==="string" && [...s].length<=n)||!app.trim()||!title.trim())continue;
          item={id:name.slice(0,32),time:st.mtimeMs,app,title,body};
          cache.set(name,item);
        }
        next.push(item);
      }catch{}
    }
    for(const key of cache.keys())if(!fs.existsSync(path.join(dir,key)))cache.delete(key);
    queue=next.sort((a,b)=>a.time-b.time||a.id.localeCompare(b.id));
    refresh();
  }
  function post(title,body){
    const f=path.join(dir,randomUUID().replaceAll("-",""));
    fs.writeFileSync(f+".tmp",JSON.stringify({app:"flyOS",title,body:String(body).slice(0,4000)}));
    fs.renameSync(f+".tmp",f+".json");
    scan();
  }
  function command(e,id,op){
    if(e.senderFrame!==popup?.webContents.mainFrame || id!==active)return;
    const i=queue.findIndex(a=>a.id===id);
    if(i<0)return;
    if(op==="ack"){
      try{fs.unlinkSync(path.join(dir,id+".json"))}catch{}
      scan();
    }else if(op==="prev"||op==="next"){
      active=queue[(i+(op==="next"?1:-1)+queue.length)%queue.length].id;
      refresh();
    }
  }
  ipcMain.on("notice-action",command);
  const timer=setInterval(scan,1500);
  scan();
  return {post,place,scan,close(){
    closing=true;clearInterval(timer);ipcMain.removeListener("notice-action",command);popup?.destroy();
  }};
};
