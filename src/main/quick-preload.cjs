require("electron").ipcRenderer.on("selection",(_,n,name)=>{
  document.querySelector("b").textContent="Alt + "+n;
  document.querySelector("strong").textContent=name;
});
