const {reportSessions}=require("./maa-state.cjs")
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
function folder(){
 const valid=d=>['MAA.exe','MaaCore.dll','config/gui.new.json','resource/config.json'].every(f=>fs.existsSync(path.join(d,f)))
 const root=[process.env.FLYOS_ROOT,path.resolve(__dirname,'..'),path.resolve(__dirname,'../../..')].find(d=>d&&fs.existsSync(path.join(d,'flyos.layout.json')))
 if(!root)return null
 const local=path.join(root,'plugins','maa','app')
 return valid(local)?local:null
}
function config(){
 try{
  const dir=folder()
  const c=JSON.parse(fs.readFileSync(path.join(dir,"config/gui.new.json"),"utf8").replace(/^\uFEFF/,""))
  return c.Configurations[c.Current].TaskQueue
 }catch{return null}
}
function plans(){
 const t=config()
 if(!t)return null
 const days=['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday']
 return t.filter(x=>x.TaskType==="Fight").map(x=>({
  stages:(x.StagePlan||[]).map(s=>typeof s==="string"?s:s?.Stage).filter(Boolean).map(s=>s==="Annihilation"?"剿灭":s).slice(0,5),
  enabled:!!x.IsEnable,days:x.UseWeeklySchedule?days.map((d,i)=>x.WeeklySchedule?.[d]?"一二三四五六日"[i]:"").filter(Boolean):null
 }))
}
const pad=n=>String(n).padStart(2,"0")
function records(text,now=new Date()){
 let r,rows=[]
 for(const line of text.split(/\r?\n/)){
  const m=/^(\d\d-\d\d) (\d\d:\d\d:\d\d) (.+)$/.exec(line)
  if(!m)continue
  const [,md,clock,msg]=m
  let year=now.getFullYear()
  if(md>pad(now.getMonth()+1)+"-"+pad(now.getDate()))year--
  const stamp=year+"-"+md+"T"+clock
  if(msg.startsWith("已读取勾选")||(!r&&msg.startsWith("未完成 ·"))){
   r={id:stamp,date:stamp.slice(0,10),start:clock,steps:[],stages:[],skips:0,recruits:0,sanity:null,logs:[],state:"未确认",verified:false}
   rows.unshift(r)
  }
  if(!r)continue
  const pid=/^已连接原版 MAA · PID (\d+)$/.exec(msg)
  if(pid)r.pid=pid[1]
  if(!r.roundId){
    r.end=clock
    r.seconds=Math.max(0,(Date.parse(stamp)-Date.parse(r.id))/1000)
  }
  const safe=msg.replace(/https?:\/\/\S+/g,"[链接]").replace(/任务Id:.+$/i,"").replace(/[,，]$/,'').replace(/[a-f0-9-]{32,}/gi,"…").slice(0,220)
  r.logs.push(clock+" "+safe)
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
  if(msg.startsWith("队列结果未确认")){r.verified=false;r=null;continue}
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
 return rows.slice(0,30).map(x=>({...x,logs:x.logs.slice(-300)}))
}
let itemCache,iconCache=new Map()
function getItem(dir,id,images=true){
 if(!/^[a-z0-9_-]{1,96}$/i.test(id))return {id:"?",name:"未知物品"}
 const item=itemCache?.data[id]
 let icon
 const filename=item?.icon||id+'.png'
 if(images&&/^[a-z0-9_-]+\.png$/i.test(filename)){
   const file=path.join(dir,'resource','template','items',filename)
   try{
     if(!iconCache.has(file)&&fs.statSync(file).size<160000){
       if(iconCache.size>180)iconCache.clear()
       iconCache.set(file,fs.readFileSync(file).toString('base64'))
     }
     icon=iconCache.get(file)
   }catch{}
 }
 return {id,name:String(item?.name||id).slice(0,32),icon}
}
function loadItems(dir){
 try{
   const f=path.join(dir,'resource','item_index.json'),key=f+fs.statSync(f).mtimeMs
   if(itemCache?.key!==key){iconCache.clear();itemCache={key,data:JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''))}}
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
function dayLoot(dir,date,images=true){
 const {sessions,reportStatus}=readReport(dir,date)
 const result=totalLoot(dir,date,sessions||[],images)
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
function harvest(layout,r,dir=folder()){
 if(!dir||!r?.verified||(!r.closed&&r.state!=='已完成')||!r.pid||!r.steps.some(s=>s.end&&/仓库识别/.test(s.name)))return false
 const start=Date.parse(r.id),end=start+r.seconds*1000+1500
 const valid=at=>at>=start&&at<end&&reportDate({id:at})===r.day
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
    const event=JSON.parse(line.split(label)[1])
    if(event.what==='DepotInfo'&&event.details?.done===true){
     const raw=event.details.data
     scan={at,data:typeof raw==='string'?JSON.parse(raw):raw}
     break
    }
   }catch{}
 }
 if(!scan){
   try{
    const d=JSON.parse(fs.readFileSync(path.join(dir,'data','DepotData.json'),'utf8').replace(/^\uFEFF/,''))
    if(d.done===true&&valid(Date.parse(d.syncTime)))scan={at:Date.parse(d.syncTime),data:d.data}
   }catch{}
 }
 if(!scan)return false
 const data=Object.fromEntries(Object.entries(scan.data||{}).filter(([k,n])=>/^[a-z0-9_-]{1,96}$/i.test(k)&&Number.isSafeInteger(n)&&n>=0))
 if(!Object.keys(data).length)return false
 const snapshot=openLedger(layout)
 const days=snapshot.value??{}
 if(days[r.day]?.at>=scan.at)return false
 days[r.day]={at:scan.at,data}
 const keys=Object.keys(days).filter(k=>/^\d{4}-\d\d-\d\d$/.test(k)).sort().slice(-31)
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
   const {name}=getItem(dir,id)
   if(name!==id&&name!=='未知物品')items.push({name,qty:n-before})
 }
 return {from:yesterday.at,to:today.at,items}
}

function summary(layout){
 const runs=records(tail(path.join(layout.logs,"maa","daily.log")))
 const events=tail(path.join(layout.logs,"scheduler.log"),65536).trim().split(/\r?\n/).filter(Boolean)
 const heartbeat=events.filter(x=>x.includes("调度心跳")).at(-1)?.slice(0,19)
 const dir=folder(),loot={},days=ledger(layout)
 for(const run of runs){
   run.day=reportDate(run)
   if(!loot[run.day]){
     loot[run.day]=dayLoot(dir,run.day)
     if(dir)loot[run.day].depot=gains(days,run.day,dir)
   }
 }
 return {runs,heartbeat,plans:plans(),loot}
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
module.exports={summary,config,records,begin,outcome,dayLoot,reportDate,harvest,gains}

