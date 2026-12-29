// Use the installed Harness account service. The child runs without filesystem write access.
const {execFile}=require('node:child_process');
const path=require('node:path'), fs=require('node:fs');
function sample(signal){
 return new Promise(resolve=>{
  const node=path.join(process.env.ProgramFiles,'nodejs','node.exe');
  execFile(fs.existsSync(node)?node:'node.exe',['--permission','--allow-fs-read=*',path.join(__dirname,'balance.mjs')],
   {windowsHide:true,signal,timeout:16000,maxBuffer:65536,env:{...process.env,NODE_OPTIONS:'',NODE_PATH:''}},
   (error,out)=>{
    try{ if(!error)return resolve(JSON.parse(out.trim().split('\n').at(-1))) }catch{}
    resolve({error:'请检查 Harness 和 Node.js'});
   });
 });
}
function record(home,b){
 if(b.error)return b;
 const wallet=b.normal.find(w=>w.currency==='CNY')??b.normal[0];
 if(!wallet)return {error:'未返回充值余额'};
 const {currency,balance}=wallet;
 const bonus=b.bonus.find(w=>w.currency===currency)?.balance;
 let history=[];
 if(b.account && /^[a-f0-9]{32}$/.test(b.account)){
  const f=path.join(home,'balance-'+b.account+'-'+currency+'.json');
  try{history=JSON.parse(fs.readFileSync(f,'utf8')).filter(([t,v])=>Number.isFinite(t)&&Number.isFinite(v)&&t>b.time-7*86400000&&t<b.time)}catch{}
  history.push([b.time,balance]);
  history=history.slice(-8000);
  fs.writeFileSync(f+'.tmp',JSON.stringify(history));fs.renameSync(f+'.tmp',f);
 }
 return {currency,balance,bonus,time:b.time,history};
}
// The host owns sharing, revocation and the final authorization check.
module.exports=sample;
module.exports.record=record;

