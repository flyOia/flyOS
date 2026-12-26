"use strict";
// Authority comes from the host release or the official HTTPS tree, never
// from a manifest or a file installed by MAA. Fetch metadata only.
const fs=require("node:fs"),crypto=require("node:crypto");
const {parse,MissingJSONInput}=require("../strict-json.cjs");
const {validateFrame}=require("./maa-png.cjs");
const origin="https://api.github.com/repos/MaaAssistantArknights/MaaResource/git/trees/main?recursive=1";
const index="app/resource/item_index.json";
const icon=/^app\/resource\/template\/items\/[a-zA-Z0-9_-]{1,96}\.png$/;
const key=/^[a-zA-Z0-9_-]{1,96}$/;
const eligible=name=>name===index||icon.test(name);
const limit=name=>name===index?1024*1024:160000;
const validSha=s=>typeof s==="string"&&/^[0-9a-f]{40}$/.test(s);
const check=ok=>{if(!ok)throw Error("官方物品资源清单未通过校验")};
function inventory(doc){
  check(doc?.truncated===false&&validSha(doc.sha)&&Array.isArray(doc.tree));
  const files=Object.create(null);
  for(const item of doc.tree){
    const name="app/"+item?.path;
    if(!eligible(name))continue;
    check(item.type==="blob"&&item.mode==="100644"&&Number.isSafeInteger(item.size)&&
      item.size>0&&item.size<=limit(name)&&validSha(item.sha)&&!Object.hasOwn(files,name));
    files[name]=[item.size,item.sha];
  }
  check(Object.hasOwn(files,index)&&Object.keys(files).length<=4096);
  return {revision:doc.sha,files};
}
async function download(){
  const response=await fetch(origin,{redirect:"error",credentials:"omit",
    signal:AbortSignal.timeout(2600),headers:{"User-Agent":"flyOS-MAA-asset-review"}});
  check(response.ok&&response.url===origin);
  const chunks=[];
  let total=0;
  for await(const bytes of response.body){
    total+=bytes.length;
    check(total<=6*1024*1024);
    chunks.push(bytes);
  }
  return inventory(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}
function validateIndex(raw){
  const entries=Object.entries(parse(raw).root);
  check(entries.length>0&&entries.length<=4096);
  const fields=new Set(["name","icon","classifyType","sortId","description","usage","formula","rarity"]);
  const text=(v,n)=>typeof v==="string"&&v.length<=n&&!/[<>\0]|:\/\//.test(v);
  for(const [id,row] of entries){
    check(key.test(id)&&row&&Object.keys(row).every(k=>fields.has(k)));
    check(text(row.name,100)&&row.name.length&&text(row.icon,100)&&icon.test("app/resource/template/items/"+row.icon));
    check(text(row.classifyType,60)&&Number.isSafeInteger(row.sortId));
    for(const field of ["description","usage"])check(row[field]===null||text(row[field],2048));
    if(Object.hasOwn(row,"rarity"))check(Number.isInteger(row.rarity)&&row.rarity>=0&&row.rarity<=6);
    if(Object.hasOwn(row,"formula"))check(row.formula&&typeof row.formula==="object"&&!Array.isArray(row.formula)&&
      Object.entries(row.formula).every(([item,n])=>key.test(item)&&Number.isSafeInteger(n)&&n>0));
  }
}
// Git blob IDs are compared to a host-obtained directory listing at the
// identical path. Full plugin grants continue to use SHA-256.
function inspect(file,name,st,prior){
  if(!eligible(name)||!st.isFile()||st.nlink!==1n||st.size>limit(name))return null;
  if(!st.size)throw new MissingJSONInput();
  const bytes=fs.readFileSync(file);
  const end=fs.lstatSync(file,{bigint:true});
  check(end.isFile()&&end.nlink===1n);
  if(!["size","dev","ino","ctimeNs","mtimeNs"].every(k=>end[k]===st[k])||bytes.length!==Number(st.size))
    throw new MissingJSONInput();
  // Equal-length writes can share a timestamp. Only reuse the parsed
  // structure and official blob ID after comparing the actual bytes.
  const digest=crypto.createHash("sha256").update(bytes).digest("hex");
  if(prior?.digest===digest)return prior;
  if(name===index)validateIndex(bytes);
  else {
    try{validateFrame(bytes)}
    catch(error){
      if(require("./maa-state.cjs").incomplete("frame",bytes))throw new MissingJSONInput();
      throw error;
    }
  }
  return {size:bytes.length,sha:crypto.createHash("sha1").update("blob "+bytes.length+"\0").update(bytes).digest("hex"),
    digest};
}
function verifier(initial,fetchTree=download){
  let current,prior,fetching,started;
  function matches(table,path,item){
    const entry=table?.files[path];
    return !!entry&&entry[0]===item.size&&entry[1]===item.sha;
  }
  function verify(path,item,online=false){
    if(!item||!eligible(path))return "unknown";
    if([current,prior,initial].some(tree=>matches(tree,path,item)))return "verified";
    if(!online)return "unknown";
    if(!fetching&&(started===undefined||Date.now()-started>=60000)){
      started=Date.now();
      fetching=fetchTree().then(tree=>{
        if(tree.revision!==current?.revision){prior=current;current=tree}
      }).catch(()=>{}).finally(()=>{fetching=undefined});
    }
    return fetching?"pending":"unknown";
  }
  // The same in-flight lookup can be awaited by a foreground request.
  // It carries no authorization. The caller must re-read the complete grant.
  verify.pending=()=>fetching?{done:fetching,started}:null;
  return {verify};
}
const official=verifier(require("./maa-item-hashes.json"));
function writing(error){
  return error instanceof MissingJSONInput||["EBUSY","EACCES","EPERM","EAGAIN","EINTR","ENOENT"].includes(error.code);
}
module.exports={eligible,inspect,inventory,download,verifier,writing,verify:official.verify};
