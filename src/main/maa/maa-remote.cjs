const records=require('./maa-records.cjs')
function singleTaskWarning(type){
 const map={'LinkStart-Combat':'Fight','LinkStart-Base':'Infrast','LinkStart-WakeUp':'StartUp','LinkStart-Recruiting':'Recruit','LinkStart-Mall':'Mall','LinkStart-Mission':'Award'}
 const key=map[type]
 if(!key)return ''
 try{
   const tasks=records.config()
   if(!tasks)return ''
   const items=tasks.filter(t=>t.TaskType===key||t.$type===key+'Task')
   if(items.length===1)return ''
   return '当前有 '+items.length+' 条'+(key==='Fight'?'刷理智':'同类')+'配置，MAA 远程单项执行要求恰好 1 条。请打开MAA，在目标任务的右键菜单中选择「单次运行」。'
 }catch{return ''}
}
const denied=(reason,message)=>Object.assign(Error(message),{reason})
const execute=require('node:util').promisify(require('node:child_process').execFile)
const shellDir=process.env.ProgramFiles&&require('node:path').join(process.env.ProgramFiles,'YXArkNights-12.0','shell')
async function run(file,args,timeout=4000){
 if(!shellDir||process.platform!=="win32")throw Error("MuMu 12 仅支持 Windows")
 const {stdout}=await execute(require('node:path').join(shellDir,file+'.exe'),args,{windowsHide:true,timeout})
 return stdout.trim()
}
async function instance(){
 const v=JSON.parse(await run('MuMuManager',['info','-v','0']))
 if(v.error_code!==0||String(v.index)!=='0'||v.name!=='明日方舟-MuMu模拟器12'||
    ![true,false,1,0].includes(v.is_process_started))throw Error('实例不匹配')
 return v
}
async function inspect(){
 const v=await instance()
 if(!v.is_process_started)return 'off'
 if(!v.is_android_started)return 'boot'
 const addr='127.0.0.1:16384'
 try{
   const boot=()=>run('adb',['-s',addr,'shell','getprop','sys.boot_completed'])
   let result
   try{result=await boot()}catch{
     await run('adb',['connect',addr])
     result=await boot()
   }
   return result==='1'?'ready':'adb'
 }catch{return 'adb'}
}
async function shutdown(){
 if((await instance()).is_process_started){
   await run('MuMuManager',['control','-v','0','shutdown'],60000)
   for(let i=0;i<30;i++){
     await new Promise(ok=>setTimeout(ok,2000))
     if(!(await instance()).is_process_started){launchUntil=0;vm='off';return true}
   }
   throw Error('MuMu 未能关闭')
 }
 launchUntil=0;vm='off'
 return true
}
let checking,launchUntil=0,launching=false,vm='checking',checked=0
function probe(){
 if(!checking)checking=inspect().then(state=>{
   vm=state==='off'&&Date.now()<launchUntil?'boot':state
   if(state!=='off')launchUntil=0
 }).catch(()=>vm='error').finally(()=>{checked=Date.now();checking=null})
 return checking
}
async function launch(){
 if(launching||Date.now()<launchUntil)return
 launching=true
 try{
   await probe()
   if(vm==='error')throw Error('无法识别方舟模拟器实例')
   if(vm!=='off')return
   launchUntil=Date.now()+30000
   vm='boot'
   await run('MuMuManager',['control','-v','0','launch'],60000)
 }catch{launchUntil=0;vm='error';throw Error('启动失败，请检查 MuMu 实例 0')}
 finally{launching=false;checked=0}
}
const http=require('node:http'),{randomUUID}=require('node:crypto')
module.exports=({user,device,port},allowed,captureGrant,withReview=check=>check())=>{
 const claimChecks=new WeakMap()
 const types=['HeartBeat','StopTask','CaptureImageNow','LinkStart',...['Combat','Recruiting','Base','Mission','Mall','WakeUp'].map(v=>'LinkStart-'+v)]
 const logStarts=new WeakMap()
 let captured=0,seen=0,history=[],image='',imageId='',error='',generation=0
 function refresh(){
   const now=Date.now()
   for(const t of history){
     if(t.state==='等待领取'&&now-t.time>8000)t.state='已过期'
     if(t.state==='已下发'&&now-t.time>(t.type.startsWith('LinkStart')?86400000:60000))t.state='未收到回执'
   }
   return now-seen<6000
 }
 function canDeliver(){
   // A poll can be the first observation of a partial write, before any file event.
   for(const task of history){
     if(task.state!=="等待领取")continue
     const start=task.type.startsWith("LinkStart")
     const decision=claimChecks.get(task)?.()??"deny"
     if(decision!=="allow"){
       // A config rewrite can already have cancelled a dashboard command
       // via revoke(). A suspended runtime file alone leaves it pending.
       if(decision!=="wait"){
         if(start||task===owner?.heartbeat)task.state=decision==="timeout"?"复核超时":"授权失效"
         else task.state="已取消"
       }
       return false
     }
     if(start)logStarts.set(task,records.begin())
   }
   return allowed()
 }
 const server=http.createServer(async(req,res)=>{
   const send=(code,obj={})=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(obj))}
   try{
     if(req.method!=='POST'||req.headers.origin||!['/maa/getTask','/maa/reportStatus'].includes(req.url))return send(404)
     const parts=[];let size=0
     for await(const part of req){
       if((size+=part.length)>(req.url.endsWith('getTask')?65536:64*1024*1024))return send(413)
       parts.push(part)
     }
     const b=JSON.parse(Buffer.concat(parts).toString())
     if(b.user!==user||b.device!==device)return send(403)
     refresh()
     if(req.url.endsWith('getTask')){
       seen=Date.now()
       const tasks=[]
       if(!withReview(canDeliver))return send(200,{tasks})
       // Reading the plugin, log metadata or grants can cross the pickup limit.
       refresh()
       for(const t of history.slice().reverse())if(t.state==='等待领取'){
         t.state='已下发';tasks.push({id:t.id,type:t.type})
       }
       return send(200,{tasks})
     }
     const t=history.find(x=>x.id===b.task&&x.state==='已下发')
     if(!t)return send(404)
     t.state=b.status==='SUCCESS'?'已回执':'失败'
     if(b.status==='SUCCESS'){
       if(t.type.startsWith('LinkStart'))t.detail=records.outcome(logStarts.get(t))||'已回执 · 结果未确认'
       if(t.type==='HeartBeat')t.state=b.payload?'远程任务运行中':'无远程任务'
       if(t.type==='StopTask')t.state='停止请求已接收'
       if(t.type==='CaptureImageNow'){
         const raw=String(b.payload||'').replace(/^data:image\/[^;]+;base64,/,'')
         const mime=raw.startsWith('iVBOR')?'png':raw.startsWith('/9j/')?'jpeg':''
         if(mime){captured=Date.now();image='data:image/'+mime+';base64,'+raw;imageId=t.id;t.state='截图已返回'}
         else t.state='未获取到画面'
       }
     }
     send(200)
   }catch{send(400)}
 })
 server.on('error',e=>error='本机接口异常 '+e.code)
 server.listen(port,'127.0.0.1')
 let owner=null
 const pending=t=>['等待领取','已下发'].includes(t.state)
 const running=()=>history.some(t=>pending(t)&&t.type.startsWith("LinkStart"))
 const api=async ({type,known}={},token=null,verify)=>{
   const original=generation
   if(type?.startsWith("LinkStart")&&owner&&owner!==token)throw Error("自动队列已占用 MAA")
   if(!allowed())throw denied('auth','请先启用 MAA 插件')
   if(captured&&Date.now()-captured>600000){image='';imageId='';captured=0}
   // An unclaimed heartbeat must not consume the later start's review deadline.
   const queueHeartbeat=token&&type==="HeartBeat"
   const check=types.includes(type) &&
     (type.startsWith("LinkStart") ? token?.check ?? captureGrant() : captureGrant())
   const warning=singleTaskWarning(type)
   if(warning)throw Error(warning)
   if(type==='launchVm'){await launch();type=''}
   if(type&&(type.startsWith('LinkStart')||type==='CaptureImageNow')){
     // An in-flight dashboard probe can predate the worker's ADB handshake.
     // Wait for it, then sample again. Never retry LinkStart itself.
     if(type.startsWith('LinkStart')&&checking)await checking
     await probe()
     if(vm!=='ready')throw denied('vm','模拟器尚未连接，指令未下发')
     // A debug frame may have started writing during the asynchronous probe.
     // Recheck before registration. The handler also checks before handing it out.
     if(verify&&!await verify())throw denied("auth","MAA 授权已变化")
   }else if(Date.now()-checked>2500)probe()
   const online=refresh()
   if(type){
     // A configuration rewrite during probe() may have retired image
     // access without retiring this reservation. Require fresh verification.
     const verifiedStart=type==="LinkStart"&&verify&&token&&!token.registered
     if((token&&(owner!==token||token.revoked))||(original!==generation&&!verifiedStart)||!allowed())
       throw denied("auth","MAA 未通过授权校验")
     if(!types.includes(type)||!online)throw Error('MAA 未连接或指令无效')
     if(type.startsWith("LinkStart")&&owner&&owner!==token)throw Error("自动队列已占用 MAA")
     if(history.some(t=>pending(t)&&(t.type===type||(type.startsWith('LinkStart')&&t.type.startsWith('LinkStart')))))throw Error('已有任务等待回执')
     history.unshift({id:randomUUID(),type,time:Date.now(),state:'等待领取'})
     claimChecks.set(history[0],check)
     if(queueHeartbeat)token.heartbeat=history[0]
     history=history.filter((t,i)=>i<25||pending(t))
     if(token)return history[0]
   }
   return {vm:Date.now()-checked>10000?"checking":vm,online,error,history,captured,imageId,image:known===imageId?undefined:image}
 }

 api.revoke=(timedOut=false,keepReservation=false)=>{
   // A fresh grant cannot adopt a pending command or an earlier image.
   // Keep tracking results of tasks that were already dispatched.
   // Only an unsubmitted queue reservation can survive a verified
   // temporary config write. Prior revocation is final for this owner.
   if(owner&&(!keepReservation||timedOut||owner.registered))
     owner.revoked??=timedOut?"reviewTimeout":"auth"
   generation++
   image='';imageId='';captured=0
   for(const t of history){
     // Keep only this reservation's read-only preflight, with its original
     // ID and expiry. Dashboard commands and registered starts never qualify.
     if(t===owner?.heartbeat&&pending(t)){
       if(owner.revoked)t.state=owner.revoked==="reviewTimeout"?"复核超时":"授权失效"
     }else if(t.type.startsWith("LinkStart")&&t.state==="等待领取")
       t.state=timedOut?"复核超时":"授权失效"
     else if(t.state==='等待领取'||(t.type==='CaptureImageNow'&&t.state==='已下发'))t.state='已取消'
   }
 }
 api.snapshot=id=>{
   if(!allowed()||!id||id!==imageId||Date.now()-captured>600000||!image)return null
   return Buffer.from(image.split(',')[1],'base64')
 }
 api.reserve=()=>{
   refresh()
   if(!allowed())throw denied('auth','MAA 插件不可用')
   if(error)throw denied('remote',error)
   if(owner||running())throw Error("已有 MAA 任务正在执行")
   const token=owner={check:captureGrant()}
   let task
   return {
     async request(op,verify){
       if(owner!==token)throw Error("任务已释放")
       if(token.revoked&&op!=="status")throw denied("auth","MAA 授权已变化")
       const online=refresh()
       if(op==="online")return online
       if(op==="heartbeat"){
         const beat=await api({type:"HeartBeat"},token)
         for(let i=0;i<30&&pending(beat);i++)await new Promise(resolve=>setTimeout(resolve,500))
         if(beat.state==="复核超时"||token.revoked==="reviewTimeout")
           throw denied("reviewTimeout","心跳复核超时")
         if(owner!==token||token.revoked||beat.state==="授权失效")throw denied("auth","MAA 授权已变化")
         return beat.state
       }
       if(op==="start"&&!task){
         task=await api({type:"LinkStart"},token,verify)
         token.registered=true
         return task.id
       }
       if(op==="status"&&task)return task.state
       if(op==="stop"&&task){
         if(task.state==="等待领取"){task.state="已取消";return true}
         if(task.state!=="已下发")return false
         return (await api({type:"StopTask"},token)).state
       }
       throw Error("无效的队列请求")
     },
     release(){
       if(owner!==token)return
       if(token.heartbeat&&pending(token.heartbeat))token.heartbeat.state="已取消"
       if(task?.state==="等待领取")task.state="已取消"
       if(task?.state==="已下发")task.state="未确认完成"
       owner=null
     }
   }
 }
 return api
}
module.exports.launch=launch
module.exports.shutdown=shutdown
