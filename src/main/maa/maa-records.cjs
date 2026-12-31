const {reportSessions,counts}=require("./maa-state.cjs")
const {parseData}=require("../strict-json.cjs")
const fs=require("node:fs"),path=require("node:path")
function tail(file,limit=1024*1024,offset=0){
 let fd
 try{
   fd=fs.openSync(file,"r")
   const end=fs.fstatSync(fd).size,begin=Math.max(offset>end?0:offset,end-limit,0)
   const buf=Buffer.alloc(end-begin)
   return buf.subarray(0,fs.readSync(fd,buf,0,buf.length,begin)).toString("utf8")
 }catch{return ""}finally{if(fd!==undefined)fs.closeSync(fd)}
}
function folder(layout){
 const valid=d=>['MAA.exe','MaaCore.dll','config/gui.new.json','resource/config.json'].every(f=>fs.existsSync(path.join(d,f)))
 if(layout?.plugins){
   const app=path.join(layout.plugins,'maa','app')
   return valid(app)?app:null
 }
 const root=process.env.FLYOS_ROOT||[path.resolve(__dirname,'..'),path.resolve(__dirname,'../../..')].find(d=>d&&fs.existsSync(path.join(d,'flyos.layout.json')))
 if(!root)return null
 const local=path.join(process.env.FLYOS_MAA_PLUGIN||path.join(root,'plugins','maa'),'app')
 return valid(local)?local:null
}
function config(layout){
 try{
  const dir=folder(layout)
  const c=JSON.parse(fs.readFileSync(path.join(dir,"config/gui.new.json"),"utf8").replace(/^\uFEFF/,""))
  return c.Configurations[c.Current].TaskQueue
 }catch{return null}
}
function plans(layout){
 const t=config(layout)
 if(!t)return null
 const days=['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday']
 return t.filter(x=>x.TaskType==="Fight").map(x=>({
  stages:(x.StagePlan||[]).map(s=>typeof s==="string"?s:s?.Stage).filter(Boolean).map(s=>s==="Annihilation"?"剿灭":s).slice(0,5),
  enabled:!!x.IsEnable,days:x.UseWeeklySchedule?days.map((d,i)=>x.WeeklySchedule?.[d]?"一二三四五六日"[i]:"").filter(Boolean):null
 }))
}
const pad=n=>String(n).padStart(2,"0")
function parseRuns(lines,now,keepLogs){
 let r,rows=[]
 for(const line of lines){
  const m=/^(\d\d-\d\d) (\d\d:\d\d:\d\d) (.+)$/.exec(line)
  if(!m)continue
  const [,md,clock,msg]=m
  let year=now.getFullYear()
  if(md>pad(now.getMonth()+1)+"-"+pad(now.getDate()))year--
  const stamp=year+"-"+md+"T"+clock
  if(msg.startsWith("已读取勾选")||(!r&&msg.startsWith("未完成 ·"))){
   r={id:stamp,date:stamp.slice(0,10),start:clock,steps:[],stages:[],skips:0,recruits:0,sanity:null,logs:[],state:"未确认",verified:false}
   rows.push(r)
  }
  if(msg.startsWith("本轮自选"))r=null
  if(!r)continue
  const pid=/^已连接原版 MAA · PID (\d+)$/.exec(msg)
  if(pid)r.pid=pid[1]
  if(!r.roundId){
    r.end=clock
    r.seconds=Math.max(0,(Date.parse(stamp)-Date.parse(r.id))/1000)
  }
  if(keepLogs){
    const safe=msg.replace(/https?:\/\/\S+/g,"[链接]").replace(/任务Id:.+$/i,"").replace(/[,，]$/,'').replace(/[a-f0-9-]{32,}/gi,"…").slice(0,220)
    r.logs.push(clock+" "+safe)
  }
  const event=/^(开始|完成)任务[:：]\s*(.+)/.exec(msg)
  if(event){
    const [,op,name]=event
    if(op==="开始")r.steps.push({name,start:clock,at:Date.parse(stamp)})
    else{
     const step=r.steps.find(s=>s.name===name&&!s.end)
     if(step){step.end=clock;step.seconds=Math.max(0,(Date.parse(stamp)-step.at)/1000)}
    }
  }
  if(/任务跳过/.test(msg))r.skips++
  if(/^已确认招募/.test(msg))r.recruits++
  const cost=/开始行动.*?-(\d+)\s*理智/.exec(msg)
  if(cost)r.sanity=(r.sanity||0)+Number(cost[1])
  const stage=/^([A-Za-z0-9-]+) 掉落统计/.exec(msg)?.[1]
  if(stage&&!r.stages.includes(stage))r.stages.push(stage)
  if(msg.includes("已收到 MAA 远程回执"))r.verified=true
  if(msg.startsWith("队列结果未确认")){
    r.verified=false
    r.state="未确认"
    r=null
    continue
  }
  const outcome=/^执行结果 · (\d+(?:\.\d+)?) · (已完成|有报错)$/.exec(msg)
  if(outcome&&r.verified&&!r.roundId){
    r.roundId="daily:"+Number(outcome[1])
    r.state=outcome[2]
    r.closingNote="模拟器关闭结果未确认"
  }
  if(/^(队列已结束|队列有报错|未完成 ·)/.test(msg)){
    if(r.roundId){
      if(msg.includes("模拟器已关闭")){r.closed=true;r.closingNote="模拟器已关闭"}
      else if(msg.includes("模拟器关闭失败")){r.closed=false;r.closingNote="模拟器关闭失败，请检查 MuMu"}
      r=null
      continue
    }
    r.state=msg.startsWith("队列已结束")?"已完成":msg.startsWith("队列有报错")?"有报错":"未完成"
    r.closed=msg.includes("模拟器已关闭")
    r=null
  }
 }
 return rows.reverse()
}
function records(text,now=new Date()){
 return parseRuns(text.split(/\r?\n/),now,true).slice(0,30).map(x=>({...x,logs:x.logs.slice(-300)}))
}

// The desktop page is deliberately small. Recovery has to find the original
// receipt even after it leaves the page or the last MiB of the log. Stream
// one stable file snapshot and keep only structured evidence, not log text.
const recoveryCache=new WeakMap()
function* dailyBlocks(fd,size){
 const buf=Buffer.alloc(128*1024)
 for(let at=0;at<size;){
   const n=fs.readSync(fd,buf,0,Math.min(size-at,buf.length),at)
   if(!n)throw Error("日常日志读取中断")
   at+=n
   yield buf.subarray(0,n)
 }
}
function* dailyLines(blocks,hash){
 const decoder=new (require("node:string_decoder").StringDecoder)("utf8")
 let prefix=""
 for(const block of blocks){
   hash.update(block)
   const lines=(prefix+decoder.write(block)).split(/\r?\n/)
   prefix=lines.pop()
   if(prefix.length>1024*1024)throw Error("日常日志行过长")
   yield* lines
 }
 prefix+=decoder.end()
 if(prefix)yield prefix
}
function recoveryRuns(layout){
 const file=path.join(layout.logs,"maa","daily.log")
 const now=new Date()
 const signature=st=>[st.dev,st.ino,st.nlink,st.size,st.mtimeNs,st.ctimeNs,now.toDateString()].join("/")
 let fd
 try{
   const st=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false})
   if(!st)return []
   // A present but unusable log cannot establish that there is no receipt.
   if(!st.isFile()||st.nlink!==1n)throw Error("日常日志不是普通文件或存在多重硬链接")
   const key=signature(st),prior=recoveryCache.get(layout),size=Number(st.size)
   fd=fs.openSync(file,"r")
   const verify=()=>{
     if(signature(fs.fstatSync(fd,{bigint:true}))!==key||
        signature(fs.lstatSync(file,{bigint:true}))!==key)throw Error("日常日志已变化")
   }
   verify()
   // Equal-length replacements can share timestamps on Windows. Reuse
   // parsed evidence only after reading the bytes from this open file.
   const hash=()=>require("node:crypto").createHash("sha256")
   let observed
   if(prior?.key===key){
     const current=hash()
     for(const block of dailyBlocks(fd,size))current.update(block)
     verify()
     observed=current.digest("hex")
     if(observed===prior.digest)return prior.rows
   }
   const parsed=hash()
   const rows=parseRuns(dailyLines(dailyBlocks(fd,size),parsed),now,false)
   verify()
   const digest=parsed.digest("hex")
   if(observed&&digest!==observed)throw Error("日常日志已变化")
   recoveryCache.set(layout,{key,digest,rows})
   return rows
 }finally{if(fd!==undefined)fs.closeSync(fd)}
}
function legacyRun(layout,id){
 const matches=recoveryRuns(layout).filter(run=>run.roundId===id)
 if(matches.length!==1||!matches[0].verified)return null
 return {...matches[0],day:reportDate(matches[0])}
}
// Equal-sized updates can share timestamps on Windows. Use the file
// identity to detect a replacement during a read, never as a content key.
let itemCache
function resourceBytes(file,limit){
 const before=fs.lstatSync(file,{bigint:true})
 if(!before.isFile()||before.nlink!==1n||before.size>limit)throw Error("物品资源无效")
 const bytes=fs.readFileSync(file)
 const after=fs.lstatSync(file,{bigint:true})
 if(!after.isFile()||after.nlink!==1n||BigInt(bytes.length)!==before.size||
    ["dev","ino","size","mtimeNs","ctimeNs"].some(key=>before[key]!==after[key]))
   throw Error("物品资源正在更新")
 return bytes
}
function getItem(dir,id,images=true){
 if(!/^[a-z0-9_-]{1,96}$/i.test(id))return {id:"?",name:"未知物品"}
 const item=itemCache?.data[id]
 let icon
 const filename=item?.icon||id+'.png'
 if(images&&/^[a-z0-9_-]+\.png$/i.test(filename)){
   const file=path.join(dir,'resource','template','items',filename)
   try{icon=resourceBytes(file,160000).toString("base64")}catch{}
 }
 return {id,name:String(item?.name||id).slice(0,32),icon}
}
function loadItems(dir){
 try{
   const bytes=resourceBytes(path.join(dir,'resource','item_index.json'),1024*1024)
   if(!itemCache?.bytes.equals(bytes)){
     const data=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''))
     itemCache={bytes,data}
   }
 }catch{itemCache=null}
}
function readReport(dir,date){
 if(!dir||!/^\d{4}-\d{2}-\d{2}$/.test(date))return {reportStatus:"unavailable"}
 const file=path.join(dir,"data","DailyReport",date+".json")
 let bytes
 try{
   const before=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false})
   if(!before)return {reportStatus:"absent"}
   if(!before.isFile()||before.nlink!==1n||before.size>8388608n)return {reportStatus:"invalid"}
   bytes=fs.readFileSync(file)
   const after=fs.lstatSync(file,{bigint:true})
   if(BigInt(bytes.length)!==before.size||["dev","ino","size","mtimeNs","ctimeNs"].some(k=>before[k]!==after[k]))
     return {reportStatus:"unavailable"}
 }catch{return {reportStatus:"unavailable"}}
 try{
   const sessions=reportSessions(bytes)
   return {sessions,reportStatus:sessions.length?"ready":"empty"}
 }catch{return {reportStatus:"invalid"}}
}
function dayLoot(dir,date,images=true,unconfirmed=[]){
 const {sessions,reportStatus}=readReport(dir,date)
 // An independent GUI session is valid on its own. A session overlapping
 // an unresolved daily run cannot be attributed safely or split by time.
 const kept=unconfirmed.length?(sessions||[]).filter(row=>{
   if(!row.startTime)return !unconfirmed.some(run=>reportDate({id:run.started})<=date&&date<=reportDate({id:run.ended}))
   const start=Date.parse(row.startTime),end=Date.parse(row.endTime)
   return !unconfirmed.some(run=>start<run.ended&&end>run.started)
 }):sessions||[]
 const result=totalLoot(dir,date,kept,images)
 result.excludedSessions=(sessions?.length||0)-kept.length
 if(reportStatus==="unavailable"||reportStatus==="invalid")
   Object.assign(result,{unconfirmed:true,count:null,sanity:null,medicine:null,stones:null})
 return {...result,reportStatus}
}
function totalLoot(dir,date,sessions,images){
 const result={date,count:0,sanity:0,items:[],stages:[],medicine:0,stones:0}
 if(!dir)return result
 loadItems(dir)
 if(!sessions.length)return result
 const drops=new Map(),stages=new Map()
 for(const x of sessions){
   result.count+=x.times
   result.sanity+=x.sanity
   result.medicine+=x.medicinesUsed??0
   result.stones+=x.stonesUsed??0
   if(x.times)stages.set(x.stage,(stages.get(x.stage)||0)+x.times)
   for(const [id,q] of Object.entries(x.drops)){
     if(q)drops.set(id,(drops.get(id)||0)+q)
   }
 }
 result.stages=Array.from(stages,([name,count])=>({name,count}))
 const order=id=>id==='5001'?4:id==='4001'?3:/^\d+$/.test(id)?0:1
 result.items=Array.from(drops,([id,qty])=>({...getItem(dir,id,images),qty})).sort((a,b)=>order(a.id)-order(b.id)||b.qty-a.qty)
 return result
}
function reportDate(r){
 const d=new Date(r.id)
 if(d.getHours()<4)d.setDate(d.getDate()-1)
 return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())
}

function withinRound(run,round,start=Date.parse(run.id)){
 return start>=Math.floor(round.started/1000)*1000&&start+run.seconds*1000<=round.ended
}
// A GUI report spans the game day, whereas a notification describes one
// queue round. Never allocate part of a session, or substitute a day total.
function roundLoot(layout,run,window=run.window){
 const dir=folder(layout)
 const start=window?.started??Date.parse(run.id)
 // Legacy daily.log timestamps only resolve to whole seconds.
 const end=window?.ended??(start+run.seconds*1000+999)
 const missing=()=>({...totalLoot(null,run.day,[],false),unconfirmed:true})
 if(run.queueUnconfirmed||!dir||!Number.isFinite(start)||!Number.isFinite(end)||end<=start||end-start>2*86400000)return missing()
 const first=reportDate({id:start}),last=reportDate({id:end})
 const sessions=[]
 const stamp=value=>typeof value==="string"&&/(?:Z|[+-]\d\d:\d\d)$/.test(value)?Date.parse(value):NaN
 for(let day=first;day<=last;day=new Date(Date.parse(day+"T00:00:00Z")+86400000).toISOString().slice(0,10)){
   const {sessions:rows}=readReport(dir,day)
   if(!rows)return missing()
   for(const session of rows){
     const from=stamp(session?.startTime),to=stamp(session?.endTime)
     if(!Number.isFinite(from)||!Number.isFinite(to)||to<from)return missing()
     if(to<=start||from>=end)continue
     if(from<start||to>end||typeof session.stage!=="string"||!Number.isSafeInteger(session.times)||
       !Number.isSafeInteger(session.sanity)||!session.drops||typeof session.drops!=="object")return missing()
     sessions.push(session)
   }
 }
 if(!sessions.length)return missing()
 const result=totalLoot(dir,first,sessions,true)
 const depot=gains(ledger(layout),last,dir)
 const bounds=window??run.depotWindow??{started:start,ended:end}
 if(depot&&scanWindow(run,depot.to,bounds))result.depot=depot
 return result
}

// Only compare completed scans on adjacent game days. Never treat a missing
// item as zero, or add a net change to the corresponding combat drop.
function openLedger(layout){
 const file=path.join(layout.data('maa'),'depot-history.json')
 return require("../json-snapshot.cjs").openSnapshot(file,days=>
   days && typeof days==="object" && !Array.isArray(days) &&
   Object.entries(days).every(([date,row])=>/^\d{4}-\d\d-\d\d$/.test(date) &&
     Number.isFinite(row?.at) && row.data && typeof row.data==="object" && !Array.isArray(row.data)))
}
// Only the read-only report view may omit an unavailable depot comparison.
function ledger(layout){
 try{return openLedger(layout).value ?? {}}catch{return {}}
}
const scanned=r=>r.steps?.some(s=>s.end&&/仓库识别/.test(s.name))
const endOfRun=run=>Date.parse(run.id)+run.seconds*1000
const scanBounds=run=>run.window??run.depotWindow
const scanStart=(run,bounds=scanBounds(run))=>Math.max(Date.parse(run.id),bounds?.started??-Infinity)
function scanWindow(run,at,bounds=scanBounds(run)){
 const end=endOfRun(run)
 // The log resolves to seconds. Its tolerance cannot extend the queue's
 // exact interval or carry a scan across the 04:00 game-day boundary.
 return at>=scanStart(run,bounds)&&at<=(bounds?.ended??Infinity)&&at<end+1500&&
   (at<=end||reportDate({id:at})===reportDate({id:end}))
}
function sameOutcome(run,row){
 return run.state==="已完成"&&row.status==="成功" || run.state==="有报错"&&row.status==="失败"
}
// A receipt can survive expiry or cancellation of push notifications. Recover
// only an independently verified, unique daily run. A newer scan always wins.
function reconcileDepot(layout,conflicts=new Set()){
 const runs=recoveryRuns(layout)
 // Collect evidence before any scan filters or ledger I/O. A newer depot
 // entry, a stopped task or a missing scan cannot resolve a report conflict.
 const owners=new Map()
 let history
 for(const run of runs){
   if(run.roundId||!run.verified||run.state==="未确认")continue
   if(!history){
     try{
       history=require("./queue-state.cjs").readState(path.join(layout.data("maa"),"maa-queue.json"))
         ?.history.filter(row=>row.daily&&Number.isFinite(row.started)&&Number.isFinite(row.ended))
     }catch{ /* Standalone runs have their own verifiable receipts. */ }
     if(!history?.length)break
   }
   const start=Date.parse(run.id)
   const candidates=history.filter(row=>withinRound(run,row,start))
   if(candidates.length!==1)continue
   const [row]=candidates
   if(sameOutcome(run,row))owners.set(run,row)
   else if(["成功","失败"].includes(row.status))conflicts.add(row.id)
 }
 const dir=folder(layout)
 if(!dir||!runs.some(scanned))return
 const days=openLedger(layout).value??{}
 for(const source of runs){
   if(!scanned(source)||!source.verified||!["已完成","有报错"].includes(source.state))continue
   const r={...source,day:reportDate(source)}
   const prior=days[r.day]?.at
   const sameDay=reportDate({id:endOfRun(r)})===r.day
   // withinRound rounds the queue start down to a second. Only a prior
   // scan in that first second might precede the exact start.
   if(sameDay&&prior>=Date.parse(r.id)+1000)continue
   if(r.roundId){
     const start=Number(r.roundId.slice(6))*1000
     if(!Number.isFinite(start)||Math.abs(Date.parse(r.id)-start)>330000||
        runs.filter(other=>other.roundId===r.roundId).length!==1)continue
   }else{
     const row=owners.get(source)
     if(!row||runs.filter(run=>!run.roundId&&withinRound(run,row)).length!==1)continue
     r.window=row
     r.closed=row.closed
   }
   const start=scanStart(r)
   if(sameDay&&prior>=start)continue
   if(harvest(layout,r,dir)&&sameDay)days[r.day]={at:start}
 }
}
function harvest(layout,r,dir=folder(layout)){
 if(!dir||!r?.verified||r.queueUnconfirmed||(!r.closed&&r.state!=='已完成')||!r.pid||!scanned(r))return false
 const valid=at=>scanWindow(r,at)
 let scan
 // MAA may keep DepotData.json in memory until the GUI exits.
 const lines=tail(path.join(dir,'debug','asst.log'),4*1024*1024).split(/\r?\n/)
 const label='Assistant::append_callback | SubTaskExtraInfo '
 for(let i=lines.length-1;i>=0;i--){
   const line=lines[i]
   if(!line.includes('DepotInfo')||!line.includes('[Px'+r.pid+']')||!line.includes(label))continue
   const at=Date.parse(line.slice(1,24).replace(' ','T'))
   if(!valid(at))continue
   try{
    const event=parseData(Buffer.from(line.slice(line.indexOf(label)+label.length)))
    if(event.what==='DepotInfo'&&event.details?.done===true){
     const raw=event.details.data
     scan={at,data:typeof raw==='string'?parseData(Buffer.from(raw)):raw}
     break
    }
   }catch{}
 }
 if(!scan){
   try{
    const d=parseData(resourceBytes(path.join(dir,'data','DepotData.json'),8388608))
    if(d.done===true&&valid(Date.parse(d.syncTime)))scan={at:Date.parse(d.syncTime),data:d.data}
   }catch{}
 }
 // A scan is a complete replacement, not a patch. Filtering a bad entry
 // would erase its previous count and make an incomplete scan look valid.
 if(!scan||!counts(scan.data))return false
 const ids=Object.keys(scan.data)
 if(!ids.length||ids.some(id=>id.length>96))return false
 const data=scan.data
 const snapshot=openLedger(layout)
 const days=snapshot.value??{}
 const day=reportDate({id:scan.at})
 if(days[day]?.at>=scan.at)return false
 days[day]={at:scan.at,data}
 const keys=Object.keys(days).filter(k=>/^\d{4}-\d\d-\d\d$/.test(k)).sort().slice(-400)
 snapshot.save(Object.fromEntries(keys.map(k=>[k,days[k]])))
 return true
}
function gains(days,date,dir){
 const previous=new Date(Date.parse(date+'T00:00:00Z')-86400000).toISOString().slice(0,10)
 const today=days[date],yesterday=days[previous]
 if(!today?.data||!yesterday?.data)return null
 const items=[]
 for(const [id,n] of Object.entries(today.data)){
   const before=yesterday.data[id]
   if(!Number.isSafeInteger(n)||!Number.isSafeInteger(before)||n<=before)continue
   const {name}=getItem(dir,id,false)
   if(name!==id&&name!=='未知物品')items.push({name,qty:n-before})
 }
 return {from:yesterday.at,to:today.at,items}
}

function summary(layout,target,reportFor=row=>row.report,depotWindowFor){
 const runs=target?recoveryRuns(layout)
   .filter(run=>!run.roundId&&withinRound(run,target)).map(run=>({...run})):
   records(tail(path.join(layout.logs,"maa","daily.log")))
 const events=tail(path.join(layout.logs,"scheduler.log"),65536).trim().split(/\r?\n/).filter(Boolean)
 const heartbeat=events.filter(x=>x.includes("调度心跳")).at(-1)?.slice(0,19)
 const dir=folder(layout),loot={},days=ledger(layout)
 let rounds=[]
 try{
   rounds=require("./queue-state.cjs").parseQueue(fs.readFileSync(path.join(layout.data("maa"),"maa-queue.json")))
     .history.filter(row=>row.daily&&row.started)
 }catch{}
 const unconfirmed=rounds.filter(row=>row.status==="未确认")
 for(const run of runs){
   const matches=run.roundId?[]:rounds.filter(row=>withinRound(run,row))
   if(target&&matches.length&&(matches.length!==1||matches[0].id!==target.id))return {runs:[]}
   if(matches.some(row=>row.status==="未确认"))run.queueUnconfirmed=true
   if(run.verified&&run.state!=="未确认"&&
      ((target&&!sameOutcome(run,target))||(matches.length===1&&!sameOutcome(run,matches[0])))){
     run.queueUnconfirmed=true
     run.queueConflict=true
   }
   // A pending report can outlive its queue history. Its original interval
   // still applies when the history entry is missing or cannot be read.
   const owner=target??(matches.length===1?matches[0]:null)
   if(owner)run.window={started:owner.started,ended:owner.ended}
   if(matches.length===1){
     const [match]=matches
     run.closed=match.closed
     run.closingNote=match.cleanup==="pending"?"模拟器收尾待确认":match.detail
     run.report=reportFor(match)
     if(run.verified&&run.state==="已完成"&&match.status==="成功"&&match.recruitment&&
        runs.filter(other=>!other.roundId&&withinRound(other,match)).length===1)
       run.recruitment=require("./maa-recruit.cjs").report(match.recruitment)
   }
   run.day=reportDate(run)
   if(scanned(run)){
     // A read-only receipt may restrict depot attribution without changing
     // combat sessions, the execution outcome or delivery eligibility.
     if(!owner&&!run.roundId&&!matches.length){
       const bounds=depotWindowFor?.(run)
       if(bounds)run.depotWindow={started:bounds.started,ended:bounds.ended}
     }
     const times=[days[run.day]?.at,days[reportDate({id:endOfRun(run)})]?.at]
     run.depotStatus=!run.verified||run.queueUnconfirmed?"本轮未确认":
       times.some(at=>scanWindow(run,at))?"已入库":times.some(at=>at>scanStart(run))?"当天已有更新记录":"尚未入库，请核对本轮扫描和历史文件"
   }
   if(!loot[run.day]){
     loot[run.day]=dayLoot(dir,run.day,true,unconfirmed)
     if(dir)loot[run.day].depot=gains(days,run.day,dir)
     // React should refresh the preview even when only a name or icon changed.
     loot[run.day].previewRevision=require("node:crypto").createHash("sha256")
       .update(JSON.stringify(loot[run.day])).digest("hex")
   }
 }
 return {runs,heartbeat,plans:plans(layout),loot}
}
function begin(){
 try{
  const file=path.join(folder(),"debug","gui.log")
  return {file,offset:fs.statSync(file).size}
 }catch{return null}
}
function outcome(start){
 if(!start)return ""
 const rows=tail(start.file,512*1024,start.offset).split(/\r?\n/).filter(x=>x.includes("[TaskQueueViewModel]"))
 if(rows.some(x=>/应用保活/.test(x)))return "连接失败 · 请关闭应用保活"
 if(rows.some(x=>/未选择任务/.test(x)))return "未执行 · 未选择任务"
 if(rows.some(x=>/\[ERR\]|任务出错|任务出现错误/.test(x)))return "任务报错 · 请查看 MAA"
 if(rows.some(x=>/任务已全部完成/.test(x)))return "日志确认完成"
 if(rows.some(x=>/已停止/.test(x)))return "已停止"
 return ""
}
// The queue is also a persistence boundary. Old or malformed worker
// receipts must not contribute a subset of their fields to a later total.
function validCombatStats(row,limits){
 const count=n=>Number.isSafeInteger(n)&&n>=0&&n<=2147483647
 const id=value=>typeof value==="string"&&/^[a-zA-Z0-9_-]{1,96}$/.test(value)
 if(!row||!count(row.count)||!id(row.stage)||!row.count||
    (row.sanity!==undefined&&row.sanity!==null&&!count(row.sanity))||
    !count(row.medicine)||row.medicine>999||!count(row.stones)||row.stones>999||
    !row.drops||typeof row.drops!=="object"||Array.isArray(row.drops)||
    !Object.entries(row.drops).every(([k,v])=>id(k)&&count(v)))return false
 return !limits||(row.stage===limits.stage&&row.count<=(limits.times??2147483647)&&
   row.medicine<=limits.medicine&&row.stones<=limits.stone)
}
// The GUI writes one cumulative DailyReport per game day, independent of
// how many queued runs finished. Read each file once. Direct MaaCore runs
// use a separate data directory and provide per-round callback totals.
function statistics(layout, history, period = "week", offset = 0, sandbox = false, now = Date.now()) {
 if (!["week", "month"].includes(period) || !Number.isInteger(offset) || offset < 0 || offset > 52)
   throw Error("统计日期无效")
 const day = new Date(reportDate({id:now})+"T00:00:00Z")
 if (period==="month") day.setUTCMonth(day.getUTCMonth()-offset,1)
 else day.setUTCDate(day.getUTCDate()-(day.getUTCDay()+6)%7-7*offset)
 const from = day.toISOString().slice(0,10)
 if (period==="month") day.setUTCMonth(day.getUTCMonth()+1)
 else day.setUTCDate(day.getUTCDate()+7)
 const to = new Date(+day-86400000).toISOString().slice(0,10)
 const dir = path.join(layout.plugins,"maa","app")
 const depot = sandbox ? {} : ledger(layout)
 const stages=new Map(), drops=new Map(), net=new Map(), results=new Map()
 const unconfirmed=history.filter(row=>row.daily&&row.status==="未确认"&&Number.isFinite(row.started))
 const stats = {from,to, period, count:0, seconds:0, medicine:0, stones:0, sanity:0, missingCost:false, days:0, scans:0,
   guiCount:0,customCount:0,incompleteDays:[],excludedSessions:0,invalidRuns:0}
 const add = (table,k,n) => {
   if (typeof k==="string" && Number.isSafeInteger(n) && n>0) table.set(k,(table.get(k)||0)+n)
 }
 function total(row) {
   for (const k of ["count","medicine","stones","sanity"]) {
     if (Number.isSafeInteger(row[k]) && row[k]>=0) stats[k]+=row[k]
   }
   if (row.count && row.sanity==null) stats.missingCost=true
 }
 for (let t=Date.parse(from+"T00:00:00Z");t<+day&&!sandbox;t+=86400000) {
   const date=new Date(t).toISOString().slice(0,10)
   const loot=dayLoot(dir,date,false,unconfirmed)
   if(loot.unconfirmed)stats.incompleteDays.push(date)
   stats.excludedSessions+=loot.excludedSessions
   if (loot.count) { stats.days++; stats.guiCount+=loot.count }
   total(loot)
   for (const row of loot.stages) add(stages,row.name,row.count)
   for (const item of loot.items) add(drops,item.id,item.qty)
   const delta=gains(depot,date,dir)
   if (delta) stats.scans++
   for (const item of delta?.items||[]) add(net,item.name,item.qty)
 }
 for (const run of history) {
   const date=reportDate({id:run.started||run.submitted})
   if (date<from||date>to) continue
   add(results,run.status,1)
   if (run.started && run.ended>=run.started) stats.seconds+=Math.round((run.ended-run.started)/1000)
   // Older queues could persist counters even when callback ownership was unresolved.
   if (!run.stats || run.status!=="成功" || (run.daily&&!sandbox)) continue
   if (run.stats.stage==null&&run.stats.count===0) continue
   if (!validCombatStats(run.stats)) { stats.invalidRuns++; continue }
   stats.customCount+=run.stats.count
   total(run.stats)
   add(stages,run.stats.stage,run.stats.count)
   for(const [id,qty] of Object.entries(run.stats.drops||{})) add(drops,id,qty)
 }
 const items = table => [...table].map(([name,qty])=>({name,qty})).sort((a,b)=>b.qty-a.qty)
 return {...stats,stages:items(stages),net:items(net),results:items(results),
   drops:items(drops).map(({name,qty})=>({qty,name:sandbox?(name==="30012"?"固源岩":name):getItem(dir,name,false).name}))}
}
module.exports={summary,legacyRun,reconcileDepot,config,records,begin,outcome,dayLoot,roundLoot,withinRound,reportDate,harvest,gains,statistics,validCombatStats}
