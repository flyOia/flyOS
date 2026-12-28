"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { read } = require("../plugins.cjs");
const source = path.resolve(__dirname, "../../../packages");
const names = ["ai-quota","charger-monitor","codex","deepseek","dorm-ddns","flclash","flyos-mobile","homework","maa","soundswitch"];

function sources(id) {
  if (id==="hello") return path.resolve(source,"../examples/hello");
  if(names.includes(id))return path.join(source,id);
}
function pins() {
  const result = {};
  for(const id of ["charger-monitor","flclash","ai-quota"]) {
    try {
      const plugin = read(sources(id));
      if(plugin.id===id&&plugin.nativeDigest)result[id]=Object.freeze({
        digest:plugin.digest, nativeDigest:plugin.nativeDigest
      });
    } catch { /* Missing optional integrations stay disabled. */ }
  }
  return Object.freeze(result);
}
function compatible(pins,plugin){
  return !!plugin?.nativeDigest && pins[plugin.id]?.nativeDigest===plugin.nativeDigest;
}

// Don't copy local application installs or credentials found in a checkout.
function safePackage(plugin) {
  for(const key of plugin.all) {
    const file=key.split(path.sep).join("/");
    if(/(^|\/)(?:data|logs|cache|\.env(?:\..*)?|config\.json|credentials\.json|tokens\.json|.*\.(?:db|sqlite\d?|pem|key|pfx|log|dll|exe|local\..*|secret\..*))($|\/)/i.test(file)
      || (plugin.id==="maa" && file.startsWith("app/")))
      throw Error("源码含本机运行数据或私有文件，无法发布");
  }
}
function copyCode(plugin, to) {
  safePackage(plugin);
  fs.mkdirSync(to);
  for (const key of plugin.all) {
    const dest = path.join(to,key);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.copyFileSync(path.join(plugin.dir,key),dest,fs.constants.COPYFILE_EXCL);
  }
  if (read(to).digest!==plugin.digest) throw Error("复制时源码已改变，请重新验证");
}
function installFixtures(root, allowed) {
  for(const id of names) {
    const dest=path.join(root,id);
    if(!fs.existsSync(path.join(sources(id),"manifest.json")) || fs.existsSync(dest))continue;
    const a=read(sources(id));
    if(a.id!==id)throw Error("模拟插件 ID 与目录不一致");
    const temp=fs.mkdtempSync(path.join(root,".fixture-"));
    try {
      copyCode(a,path.join(temp,id));
      fs.renameSync(path.join(temp,id),dest);
      // Only lab fixtures. No access to installed providers, services or launchers.
      allowed[id]=a.digest;
    } finally { fs.rmSync(temp,{recursive:true,force:true}); }
  }
}

function sample(id, fallback={}, now=Date.now()){
  const time = Math.floor(now/1000);
  const view = {available:true,expired:false,counts:{total:3,normal:3,pending:0,abnormal:0},rows:[],generated_at:time};
  const board = {at:time,note:"开发沙盒",rows:[
    {course:"离散数学",title:"集合练习",name:"集合练习",status:"未交",group:"未交",due:time+7200},
    {course:"计算机网络",title:"路由实验",name:"路由实验",status:"未交",group:"未交",due:time+86400}
  ]};
  const weekly = {label:"DeepSeek 周额度剩余",value:61,note:"模拟额度"};
  switch(id){
    case "codex": return {label:"Codex 周额度剩余",value:72,note:"模拟额度"};
    case "deepseek": return {widgets:{weekly,panel:{weekly}}};
    case "ai-quota":{
      const rows=[{id:"codex",name:"Codex",value:72},{id:"deepseek",name:"DeepSeek",value:61,currency:"¥"}];
      return {rows,threshold:20,sources:rows.map(row=>row.id),values:rows.map(row=>row.value),
        units:rows.map(row=>row.currency||"%")};
    }
    case "flclash":return {widgets:{quota:{label:"订阅用量",value:24,count:7,mode:"rule",up:24576,down:296960,used:24*2**30,total:100*2**30,stamp:"08:40",note:"24 / 100 GiB · 模拟连接"}}};
    case "dorm-ddns":return {widgets:{summary:{label:"DDNS",normal:3,abnormal:0,total:3,pending:0,last_success:time,
      subdomains_available:true,subdomains_expired:false,last_success_text:"08:40",root_message:"已同步",
      items:[{label:"子域名",detail:"3 个正常"},{label:"最后成功检查",detail:"08:40"}]},subdomains:view}};
    case "homework":return {widgets:{board,pending:{value:2,unit:"项",note:"最近截止 · 2 小时"}}};
    case "maa":return {sandbox:true,current:{title:"1-7 × 6",step:"作战 2 / 6"},waiting:[],stages:["1-7"],
      widgets:{queue:{label:"1-7 × 6",value:"作战 2 / 6",note:"模拟执行中"}}};
    case "flyos-mobile":return {label:"已配对设备",value:1,unit:"台",note:"模拟设备"};
    case "soundswitch":return {label:"模拟扬声器",value:60,unit:"%"};
    default:return fallback;
  }
}
module.exports={source,sources,names,pins,compatible,copyCode,safePackage,installFixtures,sample};
