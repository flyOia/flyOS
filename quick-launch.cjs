const {BrowserWindow,screen}=require("electron");
const path=require("node:path");
module.exports=async function quickLaunch(confirm,conflict,yieldLayer){
  const prompt=new BrowserWindow({
    width:380,height:106,show:false,frame:false,transparent:true,resizable:false,
    minimizable:false,maximizable:false,fullscreenable:false,skipTaskbar:true,alwaysOnTop:true,
    webPreferences:{preload:path.join(__dirname,"quick-preload.cjs"),sandbox:true,contextIsolation:true,nodeIntegration:false}
  });
  prompt.setMenu(null);
  let timeout, entries=[];
  function cancel(){
    clearTimeout(timeout);
    if(!prompt.isDestroyed())prompt.hide();
  }
  function show(index){
    const selected=entries[index];
    if(!selected)return;
    const {x,y,width,height}=screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    prompt.setBounds({x:x+Math.round((width-380)/2),y:y+Math.round(height*.32),width:380,height:106});
    prompt.webContents.send("selection",index+1,selected.name);
    prompt.showInactive();
    clearTimeout(timeout);
    timeout=setTimeout(cancel,1000);
  }
  prompt.webContents.setWindowOpenHandler(()=>({action:"deny"}));
  prompt.webContents.on("will-navigate",e=>e.preventDefault());
  await prompt.loadFile(path.join(__dirname,"quick.html"));
  let child, closed=false, retry;
  function sync(){
    if(!child)return;
    const mask=entries.reduce((m,item,i)=>item?m|(1<<(i+1)):m,0);
    child.stdin.write(JSON.stringify({mask,targets:entries.map(e=>e?.match)})+"\n");
  }
  function start(){
    const proc=child=require("node:child_process").spawn("python",["-B","-u","-X","utf8",path.join(__dirname,"quick_keys.py")],
      {windowsHide:true,stdio:["pipe","pipe","ignore"]});
    proc.stdin.on("error",()=>{});
    proc.on("error",()=>{});
    require("node:readline").createInterface({input:proc.stdout}).on("line",line=>{
      if(closed||child!==proc)return;
      if(line==="switch"){yieldLayer();return;}
      if(line==="focused"||line==="cancel"){cancel();return;}
      if(line.startsWith("open:")){
        cancel();
        const item=entries[Number(line.slice(5))-1];
        if(item)confirm(item.id);
        return;
      }
      if(line.startsWith("!"))conflict([...line.slice(1)].map(n=>"Alt+"+n));
      else if(entries[Number(line)-1])show(Number(line)-1);
    });
    proc.once("close",()=>{
      if(closed)return;
      child=null;
      cancel();
      if(entries.length)conflict(entries.map((_,i)=>"Alt+"+(i+1)));
      retry=setTimeout(start,15000);
    });
    sync();
  }
  start();
  return {update(items){
    cancel();
    entries=items.slice(0,9);
    sync();
  },close(){
    closed=true;
    clearTimeout(retry);
    child?.stdin.end();
    cancel();
    if(!prompt.isDestroyed())prompt.destroy();
  }};
};
