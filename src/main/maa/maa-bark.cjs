const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),https=require('node:https')
const {randomBytes,createHash}=require('node:crypto')
const {parse}=require('./maa-state.cjs')
const {spawn}=require('node:child_process')
const runtime=require('node:process')
const {isDeepStrictEqual}=require('node:util')
const {createReportStore,unknown,cancelled,unconfigured,unregistered,conflicting,logUnavailable,waitingImage,readImage,closedImage,expiredImage,reportStatus}=require('./maa-report-store.cjs')
const {summary,harvest,reconcileDepot,roundLoot,legacyRun,withinRound}=require('./maa-records.cjs')
function program(file,args,stdin,timeout=12000,env={}){
 return new Promise((ok,fail)=>{
  const proc=spawn(file,args,{windowsHide:true,env:{...process.env,...env},stdio:['pipe','pipe','ignore']})
  const chunks=[]
  const timer=setTimeout(()=>proc.kill(),timeout)
  proc.stdout.on('data',buf=>chunks.push(buf))
  proc.once('error',()=>fail(Error("本地组件未启动")))
  proc.once('close',code=>{clearTimeout(timer);code===0?ok(Buffer.concat(chunks)):fail(Error("本地组件未就绪"))})
  proc.stdin.on('error',()=>{})
  proc.stdin.end(stdin)
 })
}
const ps=(script,stdin)=>program('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop';$env:PSModulePath=Join-Path $PSHOME 'Modules';"+script],stdin)
const keyDigest=bytes=>createHash("sha256").update(bytes).digest("hex")
async function readKey(file){
 // Decrypt the same bytes we fingerprint. A second path lookup in the
 // child could pick up a different file while PowerShell is starting.
 const encrypted=fs.readFileSync(file)
 const digest=keyDigest(encrypted)
 const result=await ps("$r=[IO.StreamReader]::new([Console]::OpenStandardInput());$s=ConvertTo-SecureString ($r.ReadToEnd().Trim());[Console]::Write([Net.NetworkCredential]::new('',$s).Password)",encrypted)
 const key=result.toString().trim()
 if(!/^[A-Za-z0-9_-]{10,100}$/.test(key))throw Error('Bark 配置无效')
 return {key,digest}
}
async function privateNetwork(){
 const output=await ps("$idx=@(Get-NetConnectionProfile | Where-Object {$_.NetworkCategory -eq 'Private' -and $_.IPv4Connectivity -ne 'Disconnected'} | ForEach-Object {$_.InterfaceIndex});Get-NetIPAddress -AddressFamily IPv4 | Where-Object {$idx -contains $_.InterfaceIndex -and $_.AddressState -eq 'Preferred' -and !$_.SkipAsSource} | ForEach-Object {Write-Output ($_.IPAddress+'/'+$_.PrefixLength)}")
 return output.toString().trim().split(/\s+/).map(x=>x.split('/')).filter(([ip,len])=>/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)&&+len>=8&&+len<=30).map(([ip,prefix])=>({ip,prefix:+prefix}))[0]
}
// Compare the original run's execution evidence only. Other runs may have
// appended to the log, and queue/report bookkeeping may have advanced.
const evidenceFields=["id","roundId","pid","state","end","seconds","steps","stages","sanity","skips","recruits"]
function sameExecution(fresh,prepared){
 if(!fresh?.verified||fresh.queueUnconfirmed||!prepared)return false
 // Legacy workers also recorded the emulator outcome in the same log.
 if(fresh.roundId&&(fresh.closed!==prepared.closed||fresh.closingNote!==prepared.closingNote))return false
 return evidenceFields.every(key=>isDeepStrictEqual(fresh[key],prepared[key]))
}
function posterInput({date,start,end,state,seconds,steps,stages,sanity,recruitment,skips,closed,closingNote,loot}){
 return JSON.stringify({date,start,end,state,seconds,steps,stages,sanity,recruitment,skips,closed,closingNote,loot})
}
function render(r,input=posterInput(r)){
 return program('python',['-B','-X','utf8',path.join(__dirname,'maa-poster.py')],input)
}
const number=addr=>addr.split('.').reduce((n,x)=>(n<<8)+Number(x),0)
async function publish({ip,prefix},buf,lifetime=600000,onRead=()=>{},authorized=()=>true){
 const ext=buf[0]===137?'png':'jpeg'
 const route='/'+randomBytes(24).toString('hex')+'.'+ext
 const server=http.createServer({maxHeaderSize:4096,requestTimeout:5000,headersTimeout:4000},(req,res)=>{
  const peer=req.socket.remoteAddress||''
  if(!['HEAD','GET'].includes(req.method)||!(/^\d+\.\d+\.\d+\.\d+$/.test(peer))||
   (number(peer) >>> (32-prefix))!==(number(ip) >>> (32-prefix))||req.url!==route||Date.now()>=until||!authorized()){
    res.writeHead(404);res.end();return
  }
  res.writeHead(200,{'Content-Type':'image/'+ext,'Cache-Control':'no-store','Content-Length':buf.length,'X-Content-Type-Options':'nosniff','Connection':'close'})
  res.end(req.method==='HEAD'?undefined:buf,()=>{if(req.method==='GET')onRead()})
 })
 const until=Date.now()+lifetime
 server.maxConnections=6
 await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,ip,ok)})
 const close=()=>{clearTimeout(timer);server.close();server.closeAllConnections?.()}
 const timer=setTimeout(close,lifetime)
 timer.unref()
 return {url:'http://'+ip+':'+server.address().port+route,close}
}
let publicServer
const routes=new Map()
function post(json){
 return new Promise((ok,fail)=>{
  const body=Buffer.from(JSON.stringify(json))
  const problem=()=>fail(Error('Bark 未确认接收，请检查网络和密钥'))
  const req=https.request({host:'api.day.app',port:443,path:'/push',method:'POST',headers:{'Content-Type':'application/json; charset=utf-8','Content-Length':body.length},signal:AbortSignal.timeout(15000)},res=>{
   let data=''
   res.setEncoding('utf8')
   res.on('data',chunk=>{if(data.length<8192)data+=chunk})
   res.on('error',problem)
   res.on('end',()=>{try{if(res.statusCode===200&&+JSON.parse(data).code===200)ok();else problem()}catch{problem()}})
  })
  req.on('error',problem)
  req.end(body)
 })
}
function service(layout,remote,deps={}){
 const home=layout.data('maa'),keyfile=path.join(home,'bark.dpapi')
 const store=createReportStore(home)
 const {load,save}=store
 // Only confirmed absence is terminal. A locked key can be read on a later scan.
 const credentials=async()=>deps.key?{key:await deps.key(keyfile)}:readKey(keyfile)
 function keyConfigured(digest){
   if(deps.key)return true
   try{
     const info=fs.lstatSync(keyfile,{throwIfNoEntry:false})
     if(!info)return false
     if(!info.isFile()||(digest&&keyDigest(fs.readFileSync(keyfile))!==digest))return undefined
     return true
   }catch(error){return error.code==="ENOENT"?false:undefined}
 }
 function withKeyStatus(ticket){
   return ticket?.auto===true&&keyConfigured()===false?{...ticket,noKey:true}:ticket
 }
 const log=msg=>{try{fs.appendFileSync(path.join(layout.logs,'maa','bark.log'),new Date().toISOString()+' '+msg+'\n')}catch{}}
 let busy=false,cache,pending
 const shares=new Map()
 let generation=0, resumedGeneration, imageWrites=0
 function saveLast(entry){
   return store.saveLast(entry).catch(()=>log("最近一次推送记录未保存"))
 }
 function otherPublisher(owner){
   const pid=owner?.publisherPid
   if(!Number.isSafeInteger(pid)||pid<=0||pid===runtime.pid)return false
   if(Date.now()>=owner.linkExpiresAt)return false
   try{runtime.kill(pid,0);return true}catch(error){return error.code!=="ESRCH"}
 }
 function receipt(id){
   const status=store.receipt(id)
   if(status!==waitingImage)return status
   const owner=store.imageOwner(id)
   // Do not retire another live process's link, or a receipt whose owner
   // has changed. A restarted local service cannot recover old servers.
   if(owner===null||otherPublisher(owner))return waitingImage
   const share=[...shares.values()].find(s=>s.entry.roundId===id&&(!owner||s.entry.linkId===owner.linkId))
   if(!share)return closedImage
   return Date.now()>=share.until?expiredImage:status
 }
 // On restart there may be many orphaned links. Retire them in one
 // local write, keeping the original delivery order and claim IDs.
 function reconcileImages(state){
   const missing=new Set()
   for(const [id,status] of state.roundResults||[]){
     if(status===waitingImage&&receipt(id)===closedImage)missing.add(id)
   }
   if(!missing.size)return
   const patch={roundResults:state.roundResults.map(pair=>missing.has(pair[0])?[pair[0],closedImage]:pair)}
   if(state.last?.status===waitingImage&&missing.has(state.last.roundId))
     patch.last={...state.last,status:closedImage}
   save(patch,state)
 }
 function settleImage(entry,status){
   if(entry.status!==waitingImage)return
   entry.status=status
   // Before finish() publishes the POST receipt, postRound still owns
   // this entry and will commit its current status, not an earlier copy.
   if(entry.roundId&&(!entry.accepted||store.receipt(entry.roundId)!==waitingImage))return
   imageWrites++
   const write=entry.roundId?store.finish(entry.roundId,status,undefined,entry):store.settleLast(entry)
   void write.catch(()=>log("取图记录未保存")).finally(()=>{
     imageWrites--
     if(!entry.roundId)return
     try{deps.receiptChanged?.()}catch{log("队列稍后同步取图记录")}
   })
 }
 function discard(link){
   const share=shares.get(link)
   if(share){
     shares.delete(link)
     clearTimeout(share.timer)
     try{link.close()}catch{log("取图服务关闭失败，旧链接已失效")}
   }
 }
 function revoke(){
   generation++
   for(const [link,share] of shares){
     discard(link)
     settleImage(share.entry,Date.now()>=share.until?expiredImage:closedImage)
   }
 }
 function permitted(ticket){
   try{return ticket===generation&&deps.authorized?.()!==false}
   catch{return false}
 }
 // Older releases could record a GET after an unsuccessful POST. Keep
 // unconfirmed claims ambiguous unless there is separate acceptance evidence.
 function lastStatus(last){
   if(last.status===readImage&&last.roundId&&last.accepted!==true&&store.receipt(last.roundId)===unknown)return unknown
   return last.status
 }
 const prefs=()=>{
   const s=load(),last=s.last
   if(last)last.status=lastStatus(last)
   if(last?.status===waitingImage){
     if(last.roundId)last.status=reportStatus({id:last.roundId,report:last.status},receipt)
     else if(Date.now()-last.at>=(last.lifetime||600000))last.status=expiredImage
     else if(!otherPublisher(last)&&![...shares.values()].some(v=>v.entry.linkId===last.linkId))last.status=closedImage
   }
   if(last){
     delete last.claimToken
     delete last.linkId
     delete last.publisherPid
     delete last.linkExpiresAt
   }
   return {auto:s.auto===true,recruitScan:s.recruitScan===true,hasKey:fs.existsSync(keyfile),last,busy}
 }
 function reportView(){
   let state
   // Only constrain display and preview when the queue history is unavailable.
   // A later notification can replace "last" while older runs are still visible.
   function depotWindowFor(run){
     try{state??=load()}catch{return}
     const {pendingRounds=[],depotWindows}=state
     const matches=row=>Number.isFinite(row?.started)&&Number.isFinite(row.ended)&&withinRound(run,row)
     const pending=pendingRounds.filter(row=>row.daily&&matches(row))
     if(pending.length===1)return pending[0]
     if(!pending.length&&Array.isArray(depotWindows))
       return depotWindows.find(row=>row?.logId===run.id&&matches(row))
   }
   return summary(layout,undefined,row=>reportStatus(row,receipt),depotWindowFor)
 }
 const find=id=>{
   const {runs}=reportView()
   const record=runs.find(r=>r.id===id)
   if(record?.queueConflict)throw Error(conflicting)
   if(!record||record.state==='未确认')throw Error('尚无已结束的日常记录')
   return {...record,loot:roundLoot(layout,record)}
 }
 const poster=async r=>{
   // Compare the exact render input, including names, icon bytes and receipts.
   const input=posterInput(r)
   const tag=createHash("sha256").update(input).digest("hex")
   if(cache?.tag!==tag){
    let bytes
    try{bytes=await (deps.render?deps.render(r):render(r,input))}catch{throw Error("战报生成失败，请检查 Python、Pillow 与微软雅黑字体")}
    cache={tag,bytes}
   }
   return cache.bytes
 }
 // Invoke the transport synchronously. Even a synchronous failure after
 // entering POST must follow the uncertain-receipt path outside the lock.
 function startRequest(message){
   try{return (deps.post||post)(message)}catch(error){return Promise.reject(error)}
 }
 async function send(arg){
  if(busy)throw Error('正在推送，请稍候')
  const ticket=generation
  const active=()=>permitted(ticket)
  const screen=arg.op==='screen'
  const r=screen?null:arg.record||find(arg.id)
  const bytes=screen?remote.snapshot(arg.id):null
  if(screen&&!bytes)throw Error("截图已更换或过期，请重新截图")
  busy=true
  const lifetime=screen?600000:12*3600000
  const entry={at:Date.now(),kind:screen?'模拟器截图':'日常战报',id:arg.id,lifetime}
  if(arg.roundId)entry.roundId=arg.roundId
  let link,submitted=false
  try{
   const {key,digest}=await credentials().catch(()=>{throw Error("未能读取本机 Bark 密钥")})
   const title=screen?'明日方舟 · 模拟器截图':'明日方舟 · '+r.day.slice(5)+' 日常'+r.state
   const loot=screen?null:r.loot
   const earned=screen?'':loot.items.map(t=>t.name+' ×'+t.qty.toLocaleString('en-US')).join('、')
   const net=loot?.depot?.items.map(t=>t.name+' +'+t.qty.toLocaleString('en-US')).join('、')
   const brief=(s,max)=>s.length>max?s.slice(0,max).split('、').slice(0,-1).join('、')+'…（完整清单见 flyOS）':s
   const body=screen?'MuMu 12 · 实例 0':(loot.unconfirmed?'本轮数据未确认，无法核对作战次数、消耗和掉落':earned?'本轮作战掉落　'+brief(earned,360):'本轮暂无可确认的作战掉落')+
    (net?'\n仓库当日净增（含掉落）　'+brief(net,230):'')+'\n'+[
     r.date.slice(5)+' '+r.start.slice(0,5)+'–'+r.end.slice(0,5),
     Math.floor(r.seconds/60)+'分'+r.seconds%60+'秒',
     loot.count?loot.stages.slice(0,5).map(t=>t.name+' ×'+t.count).join(' / '):'',loot.count?loot.sanity+' 理智':'',
     loot.medicine?'用药 '+loot.medicine:'',loot.stones?'源石 '+loot.stones:'',r.closingNote||(r.closed?'模拟器已关闭':'请检查运行日志')
    ].filter(Boolean).join(' · ')
   let fallback='未找到专用局域网'
   try{
    const net=await (deps.network||privateNetwork)()
    if(net){
     const buffer=screen?bytes:await poster(r)
     if(shares.size>=6)throw Error('图片链接数量已达上限')
     const makeLink=deps.publish|| (async (net,buf,ttl,read)=>{
       return publish(net,buf,ttl,read,active)
     })
     link=await makeLink(net,buffer,lifetime,()=>{
       const share=shares.get(link)
       if(!active()||share?.entry!==entry)return
       settleImage(entry,Date.now()>=share.until?expiredImage:readImage)
     })
     // A GET, expiry or revocation during POST is provisional until acceptance.
     entry.status=waitingImage
     entry.linkId=randomBytes(16).toString("hex")
     entry.publisherPid=runtime.pid
     entry.linkExpiresAt=Date.now()+lifetime
     const timer=setTimeout(()=>{
       shares.delete(link)
       settleImage(entry,expiredImage)
     },lifetime).unref()
     shares.set(link,{entry,until:entry.linkExpiresAt,timer})
    }
   }catch{fallback='图片服务不可用'}
   if(screen&&!link)throw Error(fallback+'，未发送截图')
   const message={device_key:key,title,body,group:'明日方舟'}
   if(r?.recruitment)message.body+="\n公开招募 · "+r.recruitment.lines.join("\n")
   if(screen)message.ttl=600
   else message.isArchive='1'
   if(link)message.image=link.url
   // Key lookup, rendering and publishing all yield to the event loop.
   // Check again before the automatic claim or an irreversible POST.
   if(!active()||(screen&&!remote.snapshot(arg.id))){
     throw Object.assign(Error("授权已变化或截图已过期，请重新操作"),{cancelled:true})
   }
   if(arg.automatic)message.level='passive'
   let postPromise
   const startPost=()=>{
     submitted=true
     postPromise=startRequest(message)
   }
   if(arg.beforePost){
     const skip=arg.beforePost(digest,startPost)
     if(skip){
       discard(link)
       return await skip
     }
   }else{
     if(!keyConfigured(digest))throw Object.assign(Error("Bark 密钥已变化或暂不可读"),{cancelled:true})
     startPost()
   }
   await postPromise
   if(link&&entry.roundId)entry.accepted=true
   if(!link)entry.status="已发纯文字 · "+fallback
   await saveLast(entry)
   log(entry.kind+' '+entry.status)
   return entry
  }catch(e){
   discard(link)
   // Only a submitted automatic report can replace the last POST receipt.
   if(!submitted&&(arg.roundId||e?.cancelled))throw e
   entry.status=submitted&&entry.roundId?unknown:e.message
   log(entry.kind+' '+entry.status)
   await saveLast(entry)
   throw e
  }finally{busy=false}
 }
 // Automatic queue notifications are claimed on disk before posting.
 // A timeout after POST is ambiguous and must never cause an automatic resend.
 let chain=Promise.resolve()
 // A stable read without a unique receipt permits the normal text fallback.
 // An interrupted or changing snapshot cannot justify a delivery decision.
 function dailyRecord(row,prepare=true){
   if(!row.daily||!['成功','失败'].includes(row.status))return null
   try{
     const {runs}=summary(layout,row)
     if(runs.some(entry=>entry.queueConflict))return conflicting
     if(runs.length!==1)return null
     const [entry]=runs
     if(!entry.verified||entry.queueUnconfirmed||entry.state==="未确认")return null
     if(!prepare)return entry
     const record={...entry,closed:row.closed,
       closingNote:row.detail||(row.cleanup==="none"?"未接管模拟器":"模拟器供下一轮复用")}
     try{harvest(layout,record)}catch{log('本次仓库记录不可用')}
     record.loot=roundLoot(layout,entry,row)
     return record
   }catch{return logUnavailable}
 }
 // Registration and final receipts are local transactions. The delivery
 // chain serializes the one external operation and never retries it.
 const active=new Map(), handingOff=new Set()
 function enqueueRound(row,record,ticket,canResume){
   if(active.has(row.id))return active.get(row.id)
   const next=chain.then(()=>postRound(row,record,ticket,canResume)).finally(()=>active.delete(row.id))
   active.set(row.id,next)
   chain=next.catch(()=>{})
   return next
 }
 async function postRound(row,record,ticket,canResume,allowRefresh=true){
   while(busy)await new Promise(resolve=>setTimeout(resolve,100))
   const preparing=generation,legacy=row.id.startsWith("daily:")
   let submitted=false
   function check(s,conflict=false,fallback=false){
     if(s.roundIds?.includes(row.id))return store.receipt(row.id)||"此轮已处理"
     if(store.blocked(row.id))return unknown
     if(!store.eligible(s,ticket,row))return store.close(s,row.id,cancelled)
     const pending=s.pendingRounds?.find(item=>item.id===row.id)
     if(!pending)return unregistered
     if(conflict)return store.holdConflict(row.id,ticket)
     if(fallback&&pending.requireVerifiedRun)return conflicting
     if(fallback&&store.receipt(row.id)===conflicting)return store.holdConflict(row.id,ticket)
     const configured=keyConfigured()
     if(ticket.noKey===true||configured===false)return store.close(s,row.id,unconfigured)
     if(deps.authorized?.()===false)return "等待授权后发送"
     if(!configured)return "战报准备失败，等待重试"
   }
   function beforePost(prepared,digest,startPost){
     let current=load()
     const skip=check(current,false,!prepared)
     if(skip)return skip
     // Rendering and publishing are asynchronous. Revalidate the original
     // receipt before claiming the POST, without harvesting a second time.
     if(legacy||(row.daily&&["成功","失败"].includes(row.status))){
       const fresh=legacy?legacyRecord(row,false):dailyRecord(row,false)
       // Retain a conflict even if authorization was revoked during this read.
       const changed=fresh!==logUnavailable&&(fresh===conflicting||(prepared&&!sameExecution(fresh,prepared)))
       if(!legacy&&changed)return store.holdConflict(row.id,ticket)
       current=load()
       const stop=check(current,false,!prepared)
       if(stop)return stop
       if(fresh===logUnavailable||changed)return store.waitForLog(current,row.id)
       // Evidence appeared while preparing text. Rebuild from it on the next scan.
       if(!prepared&&(fresh||legacy))return store.waitForLog(current,row.id)
     }
     const bounds=prepared?.depotStatus&&prepared.window
     const claim=store.claim(current,row.id,bounds&&{logId:prepared.id,started:bounds.started,ended:bounds.ended})
     // Let any re-entrant work finish before the single locked decision.
     const allowed=permitted(preparing),configured=keyConfigured(digest)
     return claim.verify((latest,conflict)=>{
       if(!store.eligible(latest,ticket,row))return cancelled
       const granted=allowed&&permitted(preparing)
       // Credentials and independent markers do not share the policy lock.
       // Recheck them after the final (potentially re-entrant) grant callback.
       if(store.blocked(row.id))return unknown
       const available=configured&&keyConfigured(digest)
       if(!store.eligible(latest,ticket,row))return cancelled
       if(available===false)return unconfigured
       if(conflict)return conflicting
       if(!granted||preparing!==generation)return "等待授权后发送"
       if(!available)return "战报准备失败，等待重试"
     },()=>{
       submitted=true
       startPost()
     })
   }
   let result
   try{
     let current=load()
     const skip=check(current,record===conflicting)
     if(skip)return skip
     const prepared=record||(legacy?legacyRecord(row):dailyRecord(row))
     if(!record&&(legacy||row.daily)){
       // A slow preparation read can cross the deadline even on a conflict
       // or a missing legacy log, where delivery will never reach beforePost.
       // holdConflict records the observation before its first retryable
       // load and resolves expiry before marking a pending row.
       if(!legacy&&prepared===conflicting)return store.holdConflict(row.id,ticket)
       current=load()
       const stop=check(current)
       if(stop)return stop
     }
     if(legacy&&!prepared)return
     if(prepared===logUnavailable)return store.waitForLog(current,row.id)
     if(!prepared&&store.receipt(row.id)===conflicting)return store.holdConflict(row.id,ticket)
     result=await deliver(row,prepared,beforePost)
   }catch(error){
     if(!submitted){
       // A resume may have joined this in-flight preparation just as the
       // old link was invalidated. Rebuild once, under the original ticket.
       // Only a local, pre-claim cancellation is eligible. Never repeat POST.
       try{
         const skip=check(load())
         if(skip)return skip
         if(allowRefresh&&error?.cancelled&&preparing!==generation&&resumedGeneration===generation&&
            (!canResume||canResume())){
           return postRound(row,null,ticket,canResume,false)
         }
       }catch{ /* Preserve the pending entry until a fresh scan. */ }
       log("战报准备失败，保留待发记录")
       return "战报准备失败，等待重试"
     }
     return store.finish(row.id,unknown)
   }
   return submitted?store.finish(row.id,result.status,undefined,result):result
 }
 async function deliver(row,r,beforePost){
   if(r)return send({op:"report",id:r.id,roundId:row.id,record:r,automatic:true,beforePost:(digest,startPost)=>beforePost(r,digest,startPost)})
   busy=true
   const entry={id:row.id,roundId:row.id,kind:"队列战报",at:Date.now()}
   try{
    const {key,digest}=await credentials()
    const details=[row.source+" · "+row.title,Math.round((row.ended-row.started)/1000)+" 秒"]
    if(row.daily)details.push("本轮数据未确认，无法核对作战次数、消耗和掉落")
    if(row.stats?.stage)details.push("已确认作战 "+row.stats.count+" 次 · 用药 "+row.stats.medicine+" · 源石 "+row.stats.stones)
    if(row.detail)details.push(row.detail)
    const message={device_key:key,title:"明日方舟 · "+row.status,body:details.join("\n"),group:"明日方舟",level:"passive",isArchive:"1"}
    let postPromise
    const skip=beforePost(null,digest,()=>{postPromise=startRequest(message)})
    if(skip)return await skip
    try{
      await postPromise
      entry.status="Bark 已接收"
    }catch{entry.status=unknown}
    await saveLast(entry)
    log("队列战报 "+entry.status)
    return entry
   }finally{busy=false}
 }
 // Keep a live worker's report blocked until its MuMu check ends. After
 // restart the execution is still valid but an unfinished close is unknown.
 const closing=new Set()
 const roundId=start=>"daily:"+start
 const stateFile=path.join(home,"state.json")
 const readState=()=>parse(fs.readFileSync(stateFile)).root
 function capture(start){
   if(start===undefined)return withKeyStatus(store.capture())
   closing.add(roundId(start))
   // A receipt file lost after POST cannot start the same consent cycle.
   try{
     const s=load()
     if(s.auto&&!s.autoCycle)save({autoCycle:randomBytes(16).toString("hex")},s)
     return withKeyStatus(store.capture())
   }catch{return {unverified:true}}
 }
 function outcome(state){
   if(!Number.isFinite(state.started)||!Number.isFinite(state.ended)||!state.reportTicket||
      !["已完成","有报错"].includes(state.execution))return
   const id=roundId(state.started),ticket=withKeyStatus(state.reportTicket)
   // An unconfigured ticket can only be retired, even if its log has rotated.
   if(ticket.noKey!==true){
     const run=legacyRun(layout,id)
     if(!run||run.state!==state.execution)return
   }
   return {id,ended:state.ended,status:state.execution,ticket}
 }
 async function stage(start){
   if(!Number.isFinite(start))return false
   const state=readState()
   if(state.started!==start)return false
   const row=outcome(state)
   if(!row)return false
   closing.add(row.id)
   return (await store.register(row,row.ticket))!==unregistered
 }
 function restore(){
   try{
     const state=readState()
     if(!state.reportTicket||closing.has(roundId(state.started)))return
     const row=outcome(state)
     if(row)store.restore(row,row.ticket)
   }catch{ /* Older workers have no checkpoint. Leave existing pending rows intact. */ }
 }
 function legacyRecord(row,prepare=true){
   if(closing.has(row.id))return
   // A legacy worker has no queue row. A failed read defers only this
   // ticket, allowing independent reports to continue in the same pass.
   try{
     const run=legacyRun(layout,row.id)
     if(!run||run.state!==row.status)return
     return prepare?{...run,loot:roundLoot(layout,run)}:run
   }catch{return logUnavailable}
 }
 let resuming
 return {
  // The updater must also wait for background retries and receipt writes.
  isBusy:()=>busy||!!resuming||active.size>0||imageWrites>0,
  canScanRecruitment(){
    try{return load().recruitScan===true&&deps.authorized?.()===true}catch{return false}
  },
  capture,stage,
  restore:(row,ticket)=>store.restore(row,withKeyStatus(ticket)),
  restoreReceipt:store.restoreReceipt,
  receipt,
  async round(row,authorized,ticket=store.capture(),onRegistered,canResume){
    if(onRegistered)handingOff.add(row.id)
    const terminal=ticket?.auto===false?"未开启自动战报":await store.register(row,withKeyStatus(ticket))
    // Register first. Depot history still applies when notifications are off.
    const record=row.daily&&authorized&&permitted(generation)&&dailyRecord(row)
    if(record===conflicting&&(!terminal||terminal===unregistered))await store.holdConflict(row.id,ticket)
    if(terminal){handingOff.delete(row.id);return terminal}
    if(onRegistered&&!await onRegistered())return unregistered
    handingOff.delete(row.id)
    // A recovery scan can miss a report not yet registered or skip it
    // during the queue checkpoint. Revalidate only after that write succeeds.
    if(!authorized&&!canResume?.())return "等待授权后发送"
    return enqueueRound(row,record,ticket,canResume)
  },
  defer(start){
   if(closing.delete(roundId(start)))return
   try{
    if(!Number.isFinite(start)||!load().auto)return
    pending={start,at:Date.now()}
    save({pending})
    log('日常战报待发 · 等待恢复插件授权')
   }catch{log('记录待发战报失败')}
  },
  resume(recovered){
   if(recovered&&!recovered())return
   const ready=permitted(generation)
   if(ready)resumedGeneration=generation
   // A queue can finish reloading after the current pass read its list.
   // Only that event requests another pass. Ordinary scans share the work.
   if(resuming)return recovered?resuming.then(()=>recovered()?this.resume():undefined):resuming
   const run=async()=>{
    const conflicts=new Set()
    try{
     if(ready)reconcileDepot(layout,conflicts)
    }catch{log("本次仓库记录不可用")}
    try{
     // Keep the first report read inside the host's synchronous grant review.
     const saving=store.holdConflicts(conflicts)
     if(saving)await saving
     store.retireInactive()
     restore()
     const {last}=load()
     if(last?.roundId)store.restoreReceipt(last.roundId,lastStatus(last),last.claimToken)
     await store.flush()
     const current=load()
     try{reconcileImages(current)}catch{log("取图链接状态未保存")}
     pending=current.pending
     const ticket={auto:current.auto,cycle:current.autoCycle}
     for(const row of current.pendingRounds||[]){
       if(store.blocked(row.id))continue
       if(row.id.startsWith("daily:"))await enqueueRound(row,null,row.ticket)
       else if(!handingOff.has(row.id))await enqueueRound(row,null,ticket)
     }
    }catch{log("待发队列战报未送达")}
    if(!pending||busy)return
    const item=pending
    pending=null
    try{
     save({pending:null})
     if(Number.isFinite(item.at)&&Number.isFinite(item.start)&&item.at<=Date.now()&&Date.now()-item.at<86400000&&load().auto)await this.finish(item.start)
     else log('已超过补发时限或关闭推送，可手动发送')
    }catch{log('待发战报未送达，可手动发送')}
   }
   resuming=store.scan(run).finally(()=>{resuming=undefined})
   return resuming
  },
  async finish(start){
   if(closing.delete(roundId(start))){
     try{
       const run=legacyRun(layout,roundId(start))
       if(run)harvest(layout,run)
     }catch{log("本次仓库记录不可用")}
     return this.resume(()=>true)
   }
   try{
    const s=load()
    if(s.autoStart===start)return
    const state=readState()
    if(state.execution||state.active||state.started!==start||!/^队列(已结束|有报错)/.test(state.message))return
    const r=summary(layout).runs[0]
    if(!Number.isFinite(start)||!r?.verified||!r.closed||!Number.isFinite(Date.parse(r.id))||Date.parse(r.id)<start*1000-2000||Date.parse(r.id)>start*1000+330000||Date.parse(r.id)>Date.now()+2000)return
    try{harvest(layout,r)}catch{log('本次仓库记录不可用')}
    if(!s.auto||s.last?.id===r.id)return
    pending=null
    save({autoStart:start,pending:null})
    await send({op:'report',id:r.id,automatic:true,
      beforePost:(digest,startPost)=>store.verifyAndStart(()=>{
        const current=load()
        if(!current.auto||current.autoCycle!==s.autoCycle||deps.authorized?.()===false||!keyConfigured(digest))return cancelled
      },startPost)})
   }catch{log('自动战报未送达，可手动重发')}
  },
  revoke,
  async action({op,id,value}={}){
    if(op==='summary'){
      const data=reportView()
      try{
        const bark=prefs()
        const pendingIds=new Set(load().pendingRounds?.map(row=>row.id))
        for(const run of data.runs)if(run.roundId){
          if(closing.has(run.roundId))run.closingNote="正在核实模拟器关闭结果"
          run.report=receipt(run.roundId)||(active.has(run.roundId)?"等待战报回执":pendingIds.has(run.roundId)?"战报待发":undefined)
        }
        return {...data,bark}
      }catch(e){return {...data,reportProblem:e.message}}
    }
    if(op==="recruitScan"&&typeof value==="boolean"){
      save({recruitScan:value})
      return prefs()
    }
    if(op==='auto'&&typeof value==='boolean'){
      store.setAutomatic(value)
      if(!value)pending=null
      return prefs()
    }
    if(op==='preview')return 'data:image/png;base64,'+(await poster(find(id))).toString('base64')
    if(op==='report'||op==='screen')return (await send({op,id})).status
    throw Error("未知战报操作")
  }
 }
}
module.exports={service,render,publish,privateNetwork}

