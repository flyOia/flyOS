const fs=require('fs'), path=require('path'), {spawn}=require('child_process');
let worker, pending, idle, queue=Promise.resolve();
function close(){
  clearTimeout(idle);
  const child=worker;
  worker=null;
  child?.kill();
  pending?.({error:'音频服务已停止，请刷新'});
}
function request(q,enabled){
  const ops=['route','sessionLevel','sessionMute','addCopy','removeCopy','copyGain'];
  if(ops.includes(q?.op)){
    if(!Number.isInteger(q.pid)||q.pid<=0||typeof q.stamp!=='string'||!/^\d+$/.test(q.stamp)||
      typeof q.id!=='string'||q.id.length>180||![0,1].includes(q.flow)||
      !Number.isInteger(q.value)||q.value<0||q.value>100||typeof q.key!=='string'||q.key.length>4096)
      throw Error('无效的混音操作');
  }else
  if(!['read','mix','stopAll','select','mute','level'].includes(q?.op) ||
    (!['read','mix','stopAll'].includes(q.op) && (typeof q.id!=='string'||q.id.length>180)) ||
    (q.op==='mute' && typeof q.value!=='boolean') ||
    (q.op==='level' && (!Number.isInteger(q.value)||q.value<0||q.value>100)))
    throw Error('无效的音频操作');
  clearTimeout(idle);
  if(!worker){
    const shell=[path.join(process.env.ProgramFiles,'PowerShell/7/pwsh.exe'),
      path.join(require('os').homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/native/powershell/pwsh.exe'),
    ].find(fs.existsSync);
    if(!shell)return {error:'未找到 PowerShell 7'};
    const c=worker=spawn(shell,['-NoLogo','-NoProfile','-NonInteractive','-File',path.join(__dirname,'audio.ps1')],{windowsHide:true,stdio:['pipe','pipe','ignore']});
    function fail(){if(worker===c){worker=null;c.kill();pending?.({error:'无法连接音频库，请检查 SoundSwitch 和 PowerShell 版本'})}}
    c.once('error',fail);c.once('exit',fail);c.stdin.on('error',fail);
    require('readline').createInterface({input:c.stdout}).on('line',line=>{
      if(worker!==c)return;
      try{pending?.(JSON.parse(line))}catch{fail()}
    });
  }
  return new Promise(resolve=>{
    const timer=setTimeout(()=>{pending({error:'音频操作超时，请刷新'});close()},14000);
    pending=data=>{
      clearTimeout(timer); pending=null;
      const copies=data.mix?.copies?.length;
      if(copies || (data.error && worker?.mirroring)){
        if(worker)worker.mirroring=true;
        idle=setTimeout(()=>{if(worker && enabled())exports.run({op:'mix'},enabled).catch(close);else close()},5000);
      }else{
        if(worker)worker.mirroring=false;
        idle=setTimeout(close,12000);
      }
      resolve(data);
    };
    worker.stdin.write(JSON.stringify(q)+'\n');
  });
}
exports.run=(q,enabled)=>{
  const task=queue.then(()=>enabled()?request(q,enabled):{error:'音频插件未启用'});
  queue=task.catch(()=>{});
  return task;
};
exports.close=close;
