const { contextBridge, ipcRenderer, webUtils } = require("electron");
contextBridge.exposeInMainWorld("fly", {
  call: (...args) => ipcRenderer.invoke("fly", ...args),
  path: (file) => webUtils.getPathForFile(file),
  on: (fn) => ipcRenderer.on("event", (_, data) => fn(data)),
});
