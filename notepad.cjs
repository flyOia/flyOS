const fs = require("node:fs/promises");
const path = require("node:path");
const {randomUUID,createHash} = require("node:crypto");
const {dialog,Menu} = require("electron");
const filters = [{name:"文本文档",extensions:["txt","md","log","csv"]}];
const digest = data => createHash("sha256").update(data).digest("hex");
let current, busy = false;
function check(file){
  if (!filters[0].extensions.includes(path.extname(file).slice(1).toLowerCase()))
    throw Error("请选择 TXT、MD、LOG 或 CSV 文件");
}
async function read(file){
  check(file);
  const stat=await fs.stat(file);
  if(!stat.isFile() || stat.size>1024*1024) throw Error("仅支持 1 MB 以内的文本文件");
  return fs.readFile(file);
}
function bind(file,bytes,eol,bom){
  current={file,hash:digest(bytes),token:randomUUID(),eol,bom};
  return {name:path.basename(file),token:current.token};
}
module.exports=async function note(win,arg){
  if(busy)return {error:"请先完成当前操作"};
  busy=true;
  try{
    if(arg.op==="menu"){
      Menu.buildFromTemplate(["undo","redo","cut","copy","paste","selectAll"].map(role=>({role}))).popup({window:win});
      return;
    }
    if(arg.op==="confirm"){
      const result=await dialog.showMessageBox(win,{type:"question",message:"要保存当前文档的修改吗？",buttons:["保存","不保存","取消"],cancelId:2,defaultId:0});
      return result.response;
    }
    if(arg.op==="open"){
      const r=await dialog.showOpenDialog(win,{filters,properties:["openFile"]});
      if(r.canceled)return null;
      const file=r.filePaths[0], bytes=await read(file);
      let text;
      try{text=new TextDecoder("utf-8",{fatal:true}).decode(bytes)}
      catch{throw Error("无法读取，请先将文件转换为 UTF-8")}
      if(text.includes("\0"))throw Error("无法打开二进制或 UTF-16 文件");
      return {...bind(file,bytes,text.includes("\r\n")?"\r\n":"\n",bytes.subarray(0,3).toString("hex")==="efbbbf"),text:text.replace(/\r\n?/g,"\n")};
    }
    if(arg.op!=="save" || typeof arg.text!=="string")return null;
    const doc=current && arg.token===current.token?current:null;
    let file=doc?.file;
    const name=arg.name || (file?path.basename(file):"未命名.txt");
    if(typeof name!=="string" || name!==path.basename(name) || /[<>:"/\\|?*\x00-\x1f]/.test(name))throw Error("文件名无效");
    check(name);
    const renamed=file && name!==path.basename(file);
    if(!file || arg.as || renamed){
      const r=await dialog.showSaveDialog(win,{filters:[{name:"文本文档",extensions:["txt"]},...filters],defaultPath:file?path.join(path.dirname(file),name):name});
      if(r.canceled)return null;
      file=r.filePath;
    }
    check(file);
    const eol=doc?.eol??"\r\n",bom=doc?.bom??false;
    const bytes=Buffer.from((bom?"\ufeff":"")+arg.text.replace(/\n/g,eol));
    if(bytes.length>1024*1024)throw Error("文件超过 1 MB，请精简后保存");
    const tmp=path.join(path.dirname(file),"."+randomUUID()+".tmp");
    try{
      await fs.writeFile(tmp,bytes,{flag:"wx",flush:true});
      if(doc && !arg.as && !renamed && digest(await read(file))!==doc.hash)
        throw Error("文件已被其他程序修改，请另存为");
      await fs.rename(tmp,file);
    }finally{await fs.unlink(tmp).catch(()=>{})}
    return bind(file,bytes,eol,bom);
  }catch(e){return {error:e.code?"文件操作失败，请检查路径和权限或另存为":e.message}}
  finally{busy=false}
};
