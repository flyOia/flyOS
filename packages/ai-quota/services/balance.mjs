import {createHash} from "node:crypto";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {readFileSync} from "node:fs";
const dir=join(process.env.LOCALAPPDATA,"Programs","DeepSeek Harness","resources","app","dsh","node_modules","@deepseek-ai");
const load=name=>import(pathToFileURL(join(dir,name,"lib","index.js")).href);
const finish=data=>process.stdout.write(JSON.stringify(data)+'\n',()=>process.exit());
if(!process.permission || process.permission.has('fs.write'))process.exit(1);
const {Context}=await load("cordis");
const ctx=new Context();
const version=JSON.parse(readFileSync(join(dir,"dsh","package.json"),"utf8")).version;
const timeout=setTimeout(()=>finish({error:"余额查询超时"}),13000)
for(const name of ["dsh-credentials-local","dsh-authorization","dsh-deepseek-account"]){
 const {default:service}=await load(name);
 ctx.plugin(service,name==="dsh-credentials-local"?{watch:false}:name==="dsh-authorization"?{}:{desktopPlatform:"win32",balanceTimeoutMs:8500});
}
ctx.inject(["deepseekAccount"],async scope=>{
 try{
 const client={version,locale:"zh-CN",timezoneOffsetSeconds:-new Date().getTimezoneOffset()*60};
 const [b,profile]=await Promise.all([scope.deepseekAccount.getBalance(client),scope.deepseekAccount.getProfile(client).catch(()=>null)]);
 const id=profile?.value?.id;
 const account=id?createHash("sha256").update("flyos:wallet:"+String(id)).digest("hex").slice(0,32):null;
 if(b==null)return finish({error:"请登录 Harness"});
 if(b.status!=="ready")return finish({error:"账户查询失败"});
 const clean=arr=>(arr||[]).filter(w=>["CNY","USD"].includes(w.currency)&&Number.isFinite(+w.balance)).map(w=>({currency:w.currency,balance:+w.balance}));
 finish({account,normal:clean(b.value),bonus:clean(b.bonusWallets),time:Date.now()});
 }catch{finish({error:"余额读取失败"})}
});
