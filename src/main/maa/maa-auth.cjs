const path=require('node:path'),fs=require('node:fs'),policy=require('./maa-state.cjs');
const rel=k=>k.split(path.sep).join('/');
const display=k=>String(k).replace(/[\x00-\x1f\x7f]/g,'?').slice(0,190);
function reason(a,approved,baseline){
 if(a.invalid)return a.invalid;
 if(!approved||approved===a.digest)return "";
 if(!baseline||baseline.digest!==approved||!baseline.parts)return 'MAA · 授权策略已升级或缺少文件基线，请复核后重新启用';
 const prior=baseline.parts,now=a.parts;
 const changes=[];
 for(const k of new Set([...Object.keys(prior),...Object.keys(now)])){
   if(prior[k]===now[k])continue;
   const type=!Object.hasOwn(now,k)?'已删除':!Object.hasOwn(prior,k)?'已新增':k.startsWith("app/config/")?'受保护配置变化':'文件内容变化';
   changes.push(display(k)+' · '+type);
   if(changes.length===4)break;
 }
 return 'MAA · '+(changes.join('，')||'校验策略变化')+'，请复核后重新启用';
}
function describe(err){
 // Never forward raw parser messages, tokens, file contents or system command lines.
 const msg=String(err.message||'');
 const safe=msg.match(/^([^\r\n]+?) · (授权未确认|公告格式、大小或链接未通过校验|版本摘要结构、版本号或官方详情地址未通过校验|运行文件属性暂不可读|调试 PNG 无效、超限或写入中|JSON 不完整、含歧义或状态结构不符|路径或链接错误|不允许链接文件|非普通文件或多重硬链接|读取失败或写入中|ID 或 JSON 存在歧义|非法运行例外|必须为完整应用|JSON 无效)$/);
 if(safe)return display(safe[1])+' · '+safe[2];
 if(err.path)return display(path.basename(err.path))+' · 无法读取或正在写入';
 if(msg==='日报路径或日期无效')return 'app/data/DailyReport · 日期或路径无效';
 return 'manifest.json 或应用文件 · 未通过结构及完整性校验';
}
const waitLimit = 3200;
// A decision has no service, scheduling or notification side effects.
// Only a complete read can return an executable plugin with a digest.
function review(read, {grant, baseline, wait, busy, version, paused = false, now = Date.now}) {
  try {
    const plugin = read();
    if (plugin.id !== "maa") throw Error("MAA 目录与清单不匹配");
    return {plugin:{...plugin, problem:reason(plugin,grant,baseline)}, wait:null};
  } catch (error) {
    const data = policy.isRuntimePending(error);
    const matching = data && grant && error.protectedDigest === grant;
    const knownConfig = policy.isConfigPending(error) && grant &&
      baseline?.digest === grant && Object.hasOwn(baseline.parts,error.relative);
    const blocked = {id:"maa", name:"MAA · 明日方舟", widgets:[]};
    if (!paused && (matching || knownConfig)) {
      const time = now();
      if (wait?.grant !== grant) wait = {at:time, busy, grant};
      const left = waitLimit - (time - wait.at);
      if (left > 0) {
        return {wait, retry:Math.min(300,left), plugin:{
          ...blocked, version:version || "复核中", runtimePending:true, invalid:!!knownConfig,
        }};
      }
    } else {
      wait = null;
    }
    const problem = data && grant && !matching && !paused
      ? reason({digest:error.protectedDigest,parts:error.parts},grant,baseline)
      : "MAA · " + describe(error);
    return {wait, plugin:{...blocked, version:"未通过校验", invalid:true, problem}};
  }
}

function unchanged(plugin,event){
 if(!plugin||!plugin.parts||plugin.invalid||!event)return false;
 try{
   const k=rel(event);
   const type=policy.kind(k);
   if(!type)return false;
   // The first frame or daily report is necessarily absent at approval.
   // Always re-scan unknown configuration files and deleted paths.
   if(type==="config"&&!Object.hasOwn(plugin.parts,k))return false;
   let f=plugin.dir;
   for(const segment of k.split('/')){
     if(!segment||segment==='.'||segment==='..')return false;
     f=path.join(f,segment);
     const st=fs.lstatSync(f,{bigint:true});
     if(st.isSymbolicLink())return false;
   }
   const st=fs.lstatSync(f,{bigint:true});
   if(!st.isFile()||st.nlink!==1n)return false;
   const sig=policy.validate(f,k,type,st);
   return sig?sig.toString('hex')===plugin.parts[k]:true;
 }catch{return false}
}
module.exports={waitLimit,review,reason,describe,unchanged};

// A diagnostic baseline alone cannot authorize execution.
module.exports.checkGrant = (file, expected) => {
  try {
    const st = fs.lstatSync(file);
    if (st.isFile() && st.nlink === 1 && policy.parse(fs.readFileSync(file)).root.maa === expected) return;
  } catch { /* An unreadable grant cannot authorize execution. */ }
  throw Error("enabled.json · 授权未确认");
};
