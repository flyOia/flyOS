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
 const safe=msg.match(/^([^\r\n]+?) · (JSON 不完整、含歧义或状态结构不符|路径或链接错误|不允许链接文件|非普通文件或多重硬链接|读取失败或写入中|ID 或 JSON 存在歧义|非法运行例外|必须为完整应用|JSON 无效)$/);
 if(safe)return display(safe[1])+' · '+safe[2];
 if(err.path)return display(path.basename(err.path))+' · 无法读取或正在写入';
 if(msg==='日报路径或日期无效')return 'app/data/DailyReport · 日期或路径无效';
 return 'manifest.json 或应用文件 · 未通过结构及完整性校验';
}
function unchanged(plugin,event){
 if(!plugin||!plugin.parts||plugin.invalid||!event)return false;
 try{
   const k=rel(event);
   if(!plugin.runtimeFiles.includes(event)&&!Object.hasOwn(plugin.parts,k))return false;
   const type=policy.kind(k);
   if(!type)return false;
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
module.exports={reason,describe,unchanged};
