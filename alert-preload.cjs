const {ipcRenderer}=require("electron");
const el=s=>document.querySelector(s);
let current;
ipcRenderer.on("notice",(_,a)=>{
  if(current!==a.id)el("section").scrollTop=0;
  current=a.id;
  el("header b").textContent=a.app;
  el("time").textContent=new Date(a.time).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"});
  el("strong").textContent=a.title;
  el("section div").textContent=a.body;
  el("span").textContent=a.total>1?(a.index+1)+" / "+a.total:"待确认";
  for(const op of ["prev","next","ack"]){
    const btn=el("#"+op);
    btn.hidden=op!=="ack"&&a.total===1;
    btn.onclick=e=>{if(e.detail<2)ipcRenderer.send("notice-action",a.id,op)};
  }
});
