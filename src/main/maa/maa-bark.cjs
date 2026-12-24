const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),https=require('node:https')
const {randomBytes}=require('node:crypto')
const {spawn}=require('node:child_process')
const {summary,harvest}=require('./maa-records.cjs')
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
const ps=(script,env)=>program('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop';$env:PSModulePath=Join-Path $PSHOME 'Modules';"+script],null,12000,env)
async function readKey(file){
 const result=await ps("$s=ConvertTo-SecureString ((Get-Content -LiteralPath $env:FLY_BARK_PATH -Raw).Trim());[Console]::Write([Net.NetworkCredential]::new('',$s).Password)",{FLY_BARK_PATH:file})
 const key=result.toString().trim()
 if(!/^[A-Za-z0-9_-]{10,100}$/.test(key))throw Error('Bark 配置无效')
 return key
}
async function privateNetwork(){
 const output=await ps("$idx=@(Get-NetConnectionProfile | Where-Object {$_.NetworkCategory -eq 'Private' -and $_.IPv4Connectivity -ne 'Disconnected'} | ForEach-Object {$_.InterfaceIndex});Get-NetIPAddress -AddressFamily IPv4 | Where-Object {$idx -contains $_.InterfaceIndex -and $_.AddressState -eq 'Preferred' -and !$_.SkipAsSource} | ForEach-Object {Write-Output ($_.IPAddress+'/'+$_.PrefixLength)}")
 return output.toString().trim().split(/\s+/).map(x=>x.split('/')).filter(([ip,len])=>/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)&&+len>=8&&+len<=30).map(([ip,prefix])=>({ip,prefix:+prefix}))[0]
}
function render(r){
 const {date,start,end,state,seconds,steps,stages,sanity,recruits,skips,closed,loot}=r
 return program('python',['-B','-X','utf8',path.join(__dirname,'maa-poster.py')],JSON.stringify({date,start,end,state,seconds,steps,stages,sanity,recruits,skips,closed,loot}))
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
 const {load,save}=require("./maa-report-file.cjs").reportFile(home)
 const log=msg=>{try{fs.appendFileSync(path.join(layout.logs,'maa','bark.log'),new Date().toISOString()+' '+msg+'\n')}catch{}}
 let busy=false,cache,pending
 try{pending=load().pending}catch{log("暂时无法读取战报记录")}
 const shares=new Map()
 let generation=0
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
   for(const link of shares.keys())discard(link)
 }
 function permitted(ticket){
   try{return ticket===generation&&deps.authorized?.()!==false}
   catch{return false}
 }
 const prefs=()=>{
   const s=load(),last=s.last
   if(last?.status==="Bark 已接收 · 等待取图"){
     if(Date.now()-last.at>=(last.lifetime||600000))last.status="取图链接已过期 · 未检测到下载"
     else if(![...shares.values()].some(v=>v.at===last.at&&v.id===last.id))last.status="Bark 已接收 · 取图链接已关闭"
   }
   return {auto:s.auto===true,hasKey:fs.existsSync(keyfile),last,busy}
 }
 const find=id=>{
   const {runs,loot}=summary(layout)
   const record=runs.find(r=>r.id===id)
   if(!record||record.state==='未确认')throw Error('尚无已结束的日常记录')
   return {...record,loot:loot[record.day]}
 }
 const poster=async r=>{
   const tag=r.id+r.end+r.state+JSON.stringify([r.loot.items.map(x=>[x.id,x.qty]),r.loot.depot,r.loot.stages,r.loot.sanity])
   if(cache?.tag!==tag){
    let bytes
    try{bytes=await (deps.render||render)(r)}catch{throw Error("战报生成失败，请检查 Python、Pillow 与微软雅黑字体")}
    cache={tag,bytes}
   }
   return cache.bytes
 }
 async function send(arg){
  if(busy)throw Error('正在推送，请稍候')
  const ticket=generation
  const active=()=>permitted(ticket)
  const screen=arg.op==='screen'
  const r=screen?null:find(arg.id)
  const bytes=screen?remote.snapshot(arg.id):null
  if(screen&&!bytes)throw Error("截图已更换或过期，请重新截图")
  busy=true
  const lifetime=screen?600000:12*3600000
  const entry={at:Date.now(),kind:screen?'模拟器截图':'日常战报',id:arg.id,lifetime}
  let link,fetched=false
  try{
   let key
   try{key=await (deps.key||readKey)(keyfile)}catch{throw Error("未能读取本机 Bark 密钥")}
   const title=screen?'明日方舟 · 模拟器截图':'明日方舟 · '+r.day.slice(5)+' 日常'+r.state
   const loot=screen?null:r.loot
   const earned=screen?'':loot.items.map(t=>t.name+' ×'+t.qty.toLocaleString('en-US')).join('、')
   const net=loot?.depot?.items.map(t=>t.name+' +'+t.qty.toLocaleString('en-US')).join('、')
   const brief=(s,max)=>s.length>max?s.slice(0,max).split('、').slice(0,-1).join('、')+'…（完整清单见 flyOS）':s
   const body=screen?'MuMu 12 · 实例 0':(earned?'作战掉落　'+brief(earned,360):'MAA 日报暂无可确认的作战掉落')+
    (net?'\n仓库净增（含掉落）　'+brief(net,230):'')+'\n'+[
     r.date.slice(5)+' '+r.start.slice(0,5)+'–'+r.end.slice(0,5),
     Math.floor(r.seconds/60)+'分'+r.seconds%60+'秒',
     loot.count?loot.stages.slice(0,5).map(t=>t.name+' ×'+t.count).join(' / '):'',loot.count?loot.sanity+' 理智':'',r.closed?'模拟器已关闭':'请检查运行日志'
    ].filter(Boolean).join(' · ')
   let fallback='未找到专用局域网'
   try{
    const net=await (deps.network||privateNetwork)()
    if(net){
     const buffer=screen?bytes:await poster(r)
     if(shares.size>=6)throw Error('图片链接数量已达上限')
     const share=deps.publish|| (async (net,buf,ttl,read)=>{
       return publish(net,buf,ttl,read,active)
     })
     link=await share(net,buffer,lifetime,()=>{
       if(!active())return
       fetched=true
       try{if(load().last?.at===entry.at)save({last:{...entry,status:'图片已被读取'}})}catch{}
     })
     const timer=setTimeout(()=>shares.delete(link),lifetime).unref()
     shares.set(link,{at:entry.at,id:entry.id,timer})
    }
   }catch{fallback='图片服务不可用'}
   if(screen&&!link)throw Error(fallback+'，未发送截图')
   const message={device_key:key,title,body,group:'明日方舟'}
   if(screen)message.ttl=600
   else message.isArchive='1'
   if(link)message.image=link.url
   // Key lookup, rendering and publishing all yield to the event loop.
   // Check again before the automatic claim or an irreversible POST.
   if(!active()||(screen&&!remote.snapshot(arg.id))){
     throw Object.assign(Error("授权已变化或截图已过期，请重新操作"),{cancelled:true})
   }
   if(arg.automatic){
     const current=load()
     if(!current.auto||current.autoCycle!==arg.cycle){discard(link);return}
     message.level='passive'
   }
   await (deps.post||post)(message)
   if(!link)entry.status="已发纯文字 · "+fallback
   else if(fetched)entry.status="图片已被读取"
   else entry.status=ticket===generation?"Bark 已接收 · 等待取图":"Bark 已接收 · 取图链接已关闭"
   try{save({last:entry})}catch{log("最近一次推送记录未保存")}
   log(entry.kind+' '+entry.status)
   return entry.status
  }catch(e){
   discard(link)
   if(e.cancelled)throw e
   entry.status=e.message
   log(entry.kind+' '+entry.status)
   try{save({last:entry})}catch{log("最近一次推送记录未保存")}
   throw e
  }finally{busy=false}
 }
 return {
  defer(start){
   try{
    if(!Number.isFinite(start)||!load().auto)return
    pending={start,at:Date.now()}
    save({pending})
    log('日常战报待发 · 等待恢复插件授权')
   }catch{log('记录待发战报失败')}
  },
  async resume(){
   if(!pending||busy)return
   const item=pending
   pending=null
   try{
    save({pending:null})
    if(Number.isFinite(item.at)&&Number.isFinite(item.start)&&item.at<=Date.now()&&Date.now()-item.at<86400000&&load().auto)await this.finish(item.start)
    else log('已超过补发时限或关闭推送，可手动发送')
   }catch{log('待发战报未送达，可手动发送')}
  },
  async finish(start){
   try{
    const s=load()
    if(s.autoStart===start)return
    const state=JSON.parse(fs.readFileSync(path.join(home,'state.json'),'utf8'))
    if(state.active||state.started!==start||!/^队列(已结束|有报错)/.test(state.message))return
    const r=summary(layout).runs[0]
    if(!Number.isFinite(start)||!r?.verified||!r.closed||!Number.isFinite(Date.parse(r.id))||Date.parse(r.id)<start*1000-2000||Date.parse(r.id)>start*1000+330000||Date.parse(r.id)>Date.now()+2000)return
    try{harvest(layout,r)}catch{log('本次仓库记录不可用')}
    if(!s.auto||s.last?.id===r.id)return
    pending=null
    save({autoStart:start,pending:null})
    await send({op:'report',id:r.id,automatic:true,cycle:s.autoCycle})
   }catch{log('自动战报未送达，可手动重发')}
  },
  revoke,
  async action({op,id,value}={}){
    if(op==='summary'){
      const data=summary(layout)
      try{return {...data,bark:prefs()}}catch{return {...data,reportProblem:"战报记录不可读，已保留原件"}}
    }
    if(op==='auto'&&typeof value==='boolean'){
      const previous=load()
      const patch={auto:value}
      if(previous.auto!==value)patch.autoCycle=randomBytes(16).toString('hex')
      if(!value)patch.pending=null
      save(patch,previous)
      if(!value)pending=null
      return prefs()
    }
    if(op==='preview')return 'data:image/png;base64,'+(await poster(find(id))).toString('base64')
    if(op==='report'||op==='screen')return send({op,id})
    throw Error("未知战报操作")
  }
 }
}
module.exports={service,render,publish,privateNetwork}

