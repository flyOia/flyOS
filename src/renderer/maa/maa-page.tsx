import React from "react"
import {Play,Clock3,PanelsTopLeft,Sunrise,Swords,Building2,Users,ShoppingBag,Gift,Palette,Database,ListChecks,ChevronDown,LayoutDashboard,Radio,ScrollText,Check,ChevronRight,Camera,ScanLine,Smartphone,Send,RefreshCw,Square,Activity,Monitor,ImageIcon,CalendarClock,ArrowUpRight,PackageOpen,Search,Timer,CalendarDays,Maximize2,X,ChevronUp,ChartNoAxesColumn,MountainSnow} from "lucide-react"
import "./maa-mist.css"
import {History,RoundQueue,useQueue} from "./maa-queue"
const Pine=React.memo(function Pine(){
 const ridges=Array.from({length:5},(_,i)=>{
  const y=(x:number)=>Math.round(186+27*i-x*.097+17*Math.sin(x/95+i*2)+8*Math.sin(x/50+i*1.25)+3*Math.cos(x/17+i)+2*Math.cos(x*.76+i))
  const d="M0 320 "+Array.from({length:286},(_,j)=>"L"+j*4+" "+y(j*4)).join(' ')+" V320Z"
  return <g key={i} fill={["#b8ceba","#99b9a6","#78a28d","#4c806e","#2a594e"][i]}>
    <path d={d}/>
    {i>0&&<path d={Array.from({length:360},(_,j)=>{
     const x=j*3.2,h=2+Math.pow(i,1.7)*(0.3+Math.abs(Math.sin(j*j+12*i))*2.7),b=y(x)+4
     return 'M'+x+' '+b+'l'+h*.14+' -'+h*.55+'h-'+h*.07+'l'+h*.14+' -'+h*.55+'l'+h*.16+' '+h*.62+'h-'+h*.075+'l'+h*.16+' '+h*.48+'Z'
    }).join(' ')}/>}
    {i<4&&<ellipse cx={640+i*92} cy={160+i*30} rx="330" ry="25" fill="url(#mistFog)"/>}
  </g>
 })
 return <svg className="mHills" viewBox="0 0 1140 300" preserveAspectRatio="xMaxYMid slice" aria-hidden="true">
  <defs><linearGradient id="mistSky" x1="0" x2=".25" y1="0" y2="1"><stop stopColor="#d7e9df"/><stop offset=".56" stopColor="#fdf3d5"/><stop offset="1" stopColor="#d7e4d7"/></linearGradient>
   <radialGradient id="mistFog"><stop stopColor="#fffbe7" stopOpacity=".58"/><stop offset="1" stopColor="#fffbe7" stopOpacity="0"/></radialGradient>
   <radialGradient id="mistSun"><stop stopColor="#fffbd0"/><stop offset="1" stopColor="#fff0bc" stopOpacity="0"/></radialGradient>
   <g id="mistPine"><path d="M-1 0L0 -96L2 0Z"/>{Array.from({length:11},(_,i)=><path key={i} transform={'translate(0 '+(-102+i*8)+') scale('+(0.38+i*.105)+')'} d="M0 -4 L-5 7 L-3 6 L-12 14 L-8 13 L-17 19 L-10 17 L-12 21 L0 15 L13 20 L9 16 L17 18 L7 11 L11 12 L4 6 L6 7Z"/>)}</g>
  </defs>
  <path d="M0 0H1140V300H0Z" fill="url(#mistSky)"/><circle cx="872" cy="116" r="177" fill="url(#mistSun)"/><circle cx="872" cy="92" r="55" fill="#fffde5"/>
  {ridges}
  <g stroke="#486f5d" fill="none" strokeLinecap="round" strokeWidth="2"><path d="M691 83q9 -3 15 5q6 -9 16 -9M764 59q6 0 10 4q6 -6 12 -5M701 64q5 -1 9 4q4 -6 10 -5"/></g>
  <path fill="#1c4c42" d="M566 315 Q699 274 776 279 T935 257 Q1056 224 1144 222 V310Z"/>
  {Array.from({length:47},(_,i)=>{
   const x=683+i*10+Math.sin(i*11)*5, h=0.18+Math.abs(Math.sin(i*26.7))*0.38+(i>34?(i-34)*.048:0)
   return <use key={i} href="#mistPine" transform={'translate('+x+' '+(301-0.17*(x-689)+8*Math.sin(i/8))+') scale('+h+')'} fill="#1c4c42"/>
  })}
 </svg>
})
const call=(op:string,arg?:any)=>(window as any).fly.call(op,arg)
const api=(op:string,arg:any={})=>call('maaReports',{op,...arg})
const icons={开始唤醒:Sunrise,刷理智:Swords,基建换班:Building2,公开招募:Users,信用购物:ShoppingBag,领取奖励:Gift,SwitchTheme:Palette,更新数据:Database,肉鸽:MountainSnow}
const short=(s:string)=>s.replace("更新数据 (干员识别)","干员识别").replace("更新数据 (仓库识别)","仓库识别").replace("SwitchTheme","切换主题")
const err=e=>String(e?.message||e).replace(/^Error invoking remote method 'fly': (Error: )?/,'')
const dt=(seconds:number)=>seconds>=60?Math.floor(seconds/60)+" 分 "+seconds%60+" 秒":seconds+" 秒"
const fmtDay=(s:string)=>s?s.slice(5).replace("-"," 月 ")+" 日":""
function Loot({loot,open}:{loot:any,open?:()=>void}){
 const items=loot?.items||[]
 return <div className="mCard mLoot">
 <div className="mBetween"><h2><PackageOpen/>作战掉落 <small>{fmtDay(loot?.date)}</small></h2>{open&&<button className="mLink" onClick={open}>查看战报<ChevronRight/></button>}</div>
 {items.length?<div className="mLootList">{items.map(x=><div key={x.id} className="mItem">
 {x.icon?<img src={"data:image/png;base64,"+x.icon} alt=""/>:<span className="mFallback"><PackageOpen/></span>}<div>{x.name}<strong>× {x.qty.toLocaleString("zh-CN")}</strong></div>
 </div>)}</div>:<p className="mFine">{loot?.unconfirmed?"日报暂不可读或内容异常，无法核对当天掉落。":loot?.reportStatus==="absent"?"当日没有日报文件。":"该日的 MAA 作战日报暂无已确认的掉落。"}</p>}
 {!!loot?.excludedSessions&&<small className="mWarn">有 {loot.excludedSessions} 条作战记录与未确认的任务重叠，已排除。</small>}
 </div>
}
function Log({lines,title="运行日志"}){
 const [filter,search]=React.useState(""),[all,show]=React.useState(false)
 const list=(lines||[]).slice().reverse().filter(x=>!all||x.toLowerCase().includes(filter.toLowerCase()))
 return <div className="mLog">
 <div className="mBetween"><h3>{title}</h3>{lines?.length>4&&<button className="mLink" onClick={()=>show(!all)}>{all?"收起":"查看全部"}{all?<ChevronUp/>:<ChevronDown/>}</button>}</div>
 {all&&<label className="mSearch"><Search/><input value={filter} onChange={e=>search(e.target.value)} placeholder="搜索任务、时间或关键词"/></label>}
 <div className="mLines">{list.slice(0,all?undefined:4).map((x,i)=><div className="mLine" key={i}><time>{x.slice(0,8)}</time><div>{x.slice(9).replace(/，任务Id:.+$/,'')}</div></div>)}
 {!list.length&&<small>{all&&filter?"没有匹配的记录":"暂无运行日志"}</small>}</div>
 </div>
}
function Stats({run,loot}){
 const confirmed=loot?.reportStatus==="empty"||loot?.count>0
 const unknown=loot?.unconfirmed||(!confirmed&&!!loot?.excludedSessions)
 const count=unknown?"未确认":confirmed?loot.count+" 次":"—"
 const sanity=unknown?"—":confirmed?loot.sanity:run?.sanity??"—"
 return <div className="mStats">{[["运行时长",run?dt(run.seconds):'—'],["当日作战",count],["消耗理智",sanity]].map(([name,val])=><div key={name}><small>{name}</small><strong>{val}</strong></div>)}</div>
}
function Depot({depot}){
 if(!depot)return null
 const format=(at:number)=>new Date(at).toLocaleString("zh-CN",{month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false})
 return <div className="mCard">
 <div className="mBetween"><h2><PackageOpen/>仓库净增</h2><small>{format(depot.from)} – {format(depot.to)}</small></div>
 {depot.items.length?<div className="mStage">{depot.items.map(x=><span key={x.name}>{x.name}　+{x.qty.toLocaleString("zh-CN")}</span>)}</div>:<p className="mFine">两次都识别到的物品没有净增加。</p>}
 <p className="mFine">仅比较连续两天都识别到的物品。净增已计入作战掉落和期间消耗，不能与掉落相加。</p>
 </div>
}
function Bars({run}){
 const steps=run?.steps?.filter(x=>x.end)||[]
 const max=Math.max(...steps.map(x=>x.seconds),1)
 return steps.length?<div className="mBars"><h3>任务用时</h3>{steps.map((s,i)=><div className="mBar" key={i} title={s.start+" – "+s.end}><div>{short(s.name)}</div><div className="mTrack"><div style={{width:(100*s.seconds/max)+"%",background:s.seconds===max?"#346653":"#8bb199"}}/></div><small>{dt(s.seconds)}</small></div>)}</div>:null
}
function Queue({s,plans,open}){
 const planList=plans?.filter(t=>t.enabled)||[]
 let idx=0
 return <div className="mCard mQueue">
 <div className="mBetween"><h2><ListChecks/>日常配置</h2><button className="mLink" onClick={open}>{s?.checked?.length??"—"} 项勾选<ArrowUpRight/></button></div>
 <div className="mRows">{s?.checked?.map((x,i)=>{
   const Icon=icons[x]||ListChecks,plan=x==="刷理智"?planList[idx++]:null
   return <div key={i} className="mRow">
     <time>{String(i+1).padStart(2,"0")}</time><Icon/><b>{short(x)}</b>
     {plan&&<small>{plan.stages.join(" / ")||"当前关卡"}{plan.days?" · 周"+plan.days.join("、"):""}</small>}
     <Check className="mTick"/>
   </div>
 })}</div>
 <p className="mFine">执行时按 MAA 的勾选顺序及周计划运行。{s?.checked?.includes("肉鸽")?"肉鸽可能长时间运行。":""}</p>
 </div>
}


export default function MaaPage({data,tasks,dailyIssue,settings,panel}){
 const {state:queue,error:queueError}=useQueue()
 const sandbox=!!queue?.sandbox
 const s=data?.maa, call=(window as any).fly.call
 const schedules=tasks.filter(t=>t.target.replaceAll("\\","/").toLowerCase().endsWith("/plugins/maa/daily.py"))
 const today=new Date().toLocaleDateString("sv-SE")
 const task=schedules.find(t=>t.enabled&&t.missed===today&&t.last!==today)??schedules[0]
 const missed=task?.enabled&&task.missed===today&&task.last!==today&&!s?.active
 const blocked=!!dailyIssue&&missed
 const [note,set]=React.useState("")
 async function run(){
   if(blocked)return
   const intent=missed?{kind:"makeup",id:task.id,day:today,at:task.at,changed:task.changed,revision:task.revision}:{kind:"manual"}
   set("正在请求启动…")
   try{
     const reply=await call("maaRun",intent)
     set(reply?.dailyIssue?"任务已受理，每日记录暂未保存。请核对队列，不要重复提交。":
       reply?.existing?"本次任务已受理，请查看原队列记录":"已提交完整日常，请查看双端队列")
   }catch(e){set(String(e))}finally{setTimeout(()=>set(""),10000)}
 }

 const [dock,showDock]=React.useState(false)
 const [hint,hintSet]=React.useState("")
 const area=React.useRef<HTMLDivElement>(null)
 React.useLayoutEffect(()=>{
   if(!dock||panel||!area.current)return
   const el=area.current
   let live=true,last=""
   function sync(){
     const r=el.getBoundingClientRect(), box=[r.x,r.y,r.width,r.height]
     if(last===box.join()||r.height<100)return
     last=box.join()
     call("maaDock",box).then(ok=>{if(live&&ok)hintSet("已连接原版 MAA")}).catch(e=>{if(live){hintSet(String(e.message));showDock(false)}})
   }
   const timer=setInterval(()=>call("maaAttached").then(active=>{if(live&&!active){hintSet("原版窗口已分离");showDock(false)}}),1000)
   const resize=new ResizeObserver(sync)
   resize.observe(el);sync()
   window.addEventListener("resize",sync)
   return ()=>{live=false;clearInterval(timer);resize.disconnect();window.removeEventListener("resize",sync);call("maaDock",null).catch(()=>{})}
 },[dock,panel])
 const [page,setPage]=React.useState(0)
 const [detail,show]=React.useState<any>(null),[toast,notify]=React.useState(""),[failure,fail]=React.useState("")
 const timer=React.useRef<any>(null),box=React.useRef<HTMLDivElement>(null)
 const reports=React.useRef<HTMLDivElement>(null)
 function showReports(){
   setPage(0)
   requestAnimationFrame(()=>reports.current?.scrollIntoView({
     behavior:matchMedia("(prefers-reduced-motion: reduce)").matches?"instant":"smooth",block:"start"
   }))
 }
 function notice(msg){clearTimeout(timer.current);notify(msg);timer.current=setTimeout(()=>notify(""),6500)}
 async function refresh(){
   if(!queue?.reports||sandbox)return
   try{const r=await api("summary");show(r);fail("")}catch{fail("暂时无法读取日常战报，请检查 MAA 远程服务")}
 }
 React.useEffect(()=>{refresh();const poll=setInterval(()=>{if(!document.hidden&&!dock)refresh()},s?.active?6000:30000);return ()=>clearInterval(poll)},[s?.active,s?.started,dock,page,sandbox,queue?.reports,queue?.history[0]?.id,queue?.history[0]?.report])
 React.useEffect(()=>()=>clearTimeout(timer.current),[])
 function select(i){setPage(i);box.current?.scrollTo({top:0})}
 const open=()=>{if(sandbox)return notice("沙盒不启动真实程序");hintSet("正在连接 MAA…");showDock(true)}


 if(dock)return <div className="maaDock">
   <style>{`
   .paperRoot .maaDock{width:100%;flex:1;min-height:0;container-type:size;background:#fafaf7;display:grid;place-items:center;overflow:hidden}
   .maaDock .maaSlot{position:relative;width:min(96cqw,max(920px,76cqw));height:min(100cqh - 104px,max(600px,78cqh));display:grid;place-items:center;color:#718071;font-size:14px}
   .paperRoot .maaDock .maaBack{position:absolute;left:0;bottom:calc(100% + clamp(8px,3cqh,30px));background:white;border:1px solid #dce2d9;color:#435f46;border-radius:10px;padding:8px 15px;font-size:14px}
   .paperRoot .maaDock .maaBack:hover{background:#eef2ea}
   `}</style>
   <div ref={area} className="maaSlot">
     <button className="maaBack" onClick={()=>{showDock(false);hintSet("")}}>←　返回看板</button>
     {hint==="正在连接 MAA…"?"正在载入原版窗口…":"MAA 嵌入窗口"}
   </div>
 </div>


 const latest=detail?.runs?.[0],active=!!queue?.current||!!s?.active
 const failed=s?.error||data?.error||(!active&&s?.message&&/未完成|报错|中断/.test(s.message))
 const unsent=task?.last===today&&typeof task.status==="string"&&task.status.startsWith("MAA 定时轮未下发")?task.status:""
 const scheduledFailure=task?.last===today&&(task?.status==="启动失败"||!!unsent)
 const retried=scheduledFailure&&latest?.date===today&&latest.verified&&latest.state==="已完成"&&latest.start.slice(0,5)>=task.at
 const taskFailed=scheduledFailure&&!active&&!retried
 const live=latest?.steps?.filter(t=>!t.end)?.at(-1)
 const subtitle=sandbox?"开发沙盒 · 仅模拟":active?"任务执行中":missed?"今日未触发":taskFailed||failed?"需要检查":latest?.state==="已完成"?(retried?"定时启动失败 · 手动执行已完成":"队列已结束"):"日常计划"
 const headline=queue?.saving?(queue.readFault?"正在读取队列":"正在保存队列"):queue?.storagePaused?"队列已暂停":queue?.current?.step||(taskFailed&&unsent?"定时轮未下发":!active&&queue?.history[0]?queue.history[0].title+" · "+queue.history[0].status:missed?"已错过今天 "+task.at+" 的日常":taskFailed?"定时任务启动失败":active?(live?short(live.name)+"进行中":"日常执行中"):failed?"日常未完整执行":latest?.state==="已完成"?(latest.date===today?"今日日常已完成":"上次日常已完成"):s?.message||"等待日常任务")
 const next=task?.enabled?((task.last===today||task.missed===today||new Date().toTimeString().slice(0,5)>task.at)?"明天 ":"今天 ")+task.at:""
 const tabs=[["运行与战报",LayoutDashboard],["远程控制",Radio],["历史统计",ChartNoAxesColumn]] as const
 return <div className="mMist" ref={box}>
 <div className="mWrap">
   <div className="mBetween mNav">
    <div className="mTabs">{tabs.map(([label,Icon],i)=><button key={label} aria-pressed={page===i} onClick={()=>select(i)}><Icon/>{label}</button>)}</div>
    <button onClick={settings} className="mClock" title={"调度器最近心跳 · "+(detail?.heartbeat||"等待记录")}><Clock3/>{task?(task.enabled?"每天 ":"已暂停 ")+task.at:"设置每日任务"}<ChevronRight/></button>
   </div>
   {(queueError||failure)&&<div className="mProblem">{queueError||failure}</div>}
   {dailyIssue&&<div className="mProblem" role="alert">每日记录暂不可用，补跑已暂停。请在每日任务中重新读取配置。
     <button className="mLink" onClick={settings}>检查每日任务</button></div>}
   {page===0?<><div className="mHero">
    <Pine/>
    <div className="mHeroText">
      <div className={"mKicker"+(failed||taskFailed||missed?" mWarn":"")}><i/>{subtitle}{latest&&!missed&&!active&&!taskFailed&&<small>{fmtDay(latest.date)} · {latest.end}</small>}</div>
      <h1>{headline}</h1>
      <div className="mMeta">{queue?.current?queue.current.title+" · 等待 "+queue.waiting.length+" 轮":blocked?"补跑前需要核对原任务。":missed?"不会自动补跑。手动补跑将按当前勾选执行。":failed||active||taskFailed?(taskFailed?unsent||"请检查插件权限和远程连接":s?.error||data?.error||s?.message):
      <>MAA {s?.version}　/　{s?.profile||"读取中"}　/　MuMu 12 · 实例 0</>}</div>
      <div className="mActions">
        <button className="mPrimary" disabled={blocked||!!note||!queue||queue.draining||queue.storagePaused||queue.saving||!sandbox&&!s?.checked?.length} onClick={run}><Play/>{blocked?"补跑已暂停":missed?"手动补跑":dailyIssue?"独立执行日常":active?"排入完整日常":"执行完整日常"}</button>
        {!sandbox&&<button className="mWhite" onClick={open} title="在这里嵌入 MAA"><PanelsTopLeft/>嵌入 MAA</button>}
      </div>
    </div>
   </div>
   {(note||hint)&&<p className="mHint">{note||hint}</p>}
   {queue&&<RoundQueue state={queue} notice={notice}/>}
   {!sandbox&&<><div className="mPair">
     <Queue s={s} plans={detail?.plans} open={open}/>
     <div className="mCard">
       <div className="mBetween"><h2><Timer/>日常日志</h2><small>{s?.time}</small></div>
       <Log lines={active?s?.lines:latest?.logs||s?.lines}/>
     </div>
   </div>
   <div ref={reports} style={{marginTop:18}}>{detail&&<Reports data={detail} refresh={refresh} notice={notice}/>}</div></>}
   </>:page===1?sandbox?<p className="mHint">开发沙盒不会连接模拟器或发送截图。请在「运行与战报」中模拟任务。</p>:
   <Remote active={active} open={open} notice={notice}/>:<History recent={queue?.history[0]?.id}/>}
   <div className="mBottom"><div><CalendarClock/>{next?"下次执行 · "+next:"自动执行未启用"}　{task?.enabled?"电脑需保持唤醒，flyOS 需运行":""}</div>{detail&&<button onClick={showReports}><Smartphone/>{detail?.bark?.auto?"Bark 自动战报已开启":"Bark 战报设置"}<ChevronRight/></button>}</div>
 </div>
 {toast&&<button className="mToast" role="status" onClick={()=>notify("")}>{toast}<X/></button>}
 </div>
}


function Zoom({src,close}){
 React.useEffect(()=>{const key=e=>{if(e.key==="Escape")close()};window.addEventListener("keydown",key);return ()=>window.removeEventListener("keydown",key)},[close])
 return <div className="mZoom" role="dialog" aria-label="图片预览" onClick={close}><button aria-label="关闭预览" autoFocus><X/></button><img src={src} alt="图片预览"/></div>
}
function Recruitment({value}){
 if(!value)return null
 return <section className="mCard mRecruit" aria-label="公开招募">
   <div className="mBetween"><h2><Users/>公开招募</h2><small>本轮日常</small></div>
   <h3>已招募</h3>
   {value.groups.length?value.groups.map(group=><div className="mRecruitRow" key={group.stars}>
     <strong>{group.stars}★ × {group.count}</strong>
     <span>{group.names.join("、")||"未识别名字"}</span>
   </div>):<p className="mFine">{value.earned}</p>}
   {!!value.unread&&<p className="mFine">有 {value.unread} 次领取结果未识别</p>}
   <h3>待手动确认</h3>
   <div className="mRecruitCounts">{value.guarantees.map(row=>
     <strong key={row.stars} data-active={!!row.count}>{row.stars}★ × {row.count}</strong>)}</div>
   {value.pending.map(row=><div className="mRecruitRow" key={row.slot}>
     <strong>{row.slot} 号位 · {row.stars}★</strong><span>{row.tags.join(" + ")}
       {row.observed.length>row.tags.length&&<small style={{display:"block"}}>其他标签　{row.observed.filter(tag=>!row.tags.includes(tag)).join("、")}</small>}
     </span>
   </div>)}
   <p className="mFine">{value.uncertain?"部分记录无法核实，请在游戏内确认。":"每个招募位仅计最高保底星级，未计入已招募。"}</p>
 </section>
}
function Reports({data,refresh,notice}){
 const [id,pick]=React.useState(""),[image,img]=React.useState(""),[problem,fail]=React.useState(""),[busy,setBusy]=React.useState(false),[zoom,expand]=React.useState(false)
 const runs=(data?.runs||[]).filter(x=>x.state!=="未确认"),run=runs.find(r=>r.id===id)||runs[0]
 const bark=data?.bark,loot=data?.loot?.[run?.day]
 React.useEffect(()=>{
   let live=true
   img("");fail("")
   if(run)api("preview",{id:run.id}).then(x=>live&&img(x)).catch(e=>live&&fail(err(e)))
   return ()=>{live=false}
 },[run?.id,run?.state,run?.closingNote,run?.closed,JSON.stringify(run?.recruitment),loot?.previewRevision,loot?.reportStatus,loot?.count,loot?.depot?.to])
 async function change(op){
   setBusy(true)
   try{
    const result=await api(op,["auto","recruitScan"].includes(op)?{value:!bark?.[op]}:{id:run?.id})
    notice(op==="recruitScan"?(result.recruitScan?"已开启本机公招识别":"已关闭本机公招识别"):op==="auto"?(result.auto?"每轮结束后将推送战报":"已关闭战报推送，MAA 原生通知不变"):result)
    await refresh()
   }catch(e){notice(err(e))}finally{setBusy(false)}
 }
 return <>
 <div className="mPair mReport">
  <div className="mColumn">
    <div className="mCard">
    <div className="mBetween"><h2><CalendarDays/>日常记录</h2>
    {!!runs.length&&<select className="mSelect" aria-label="选择运行记录" value={run.id} onChange={e=>pick(e.target.value)}>{runs.map(x=><option value={x.id} key={x.id}>{x.date.slice(5)}　{x.start} · {x.state}</option>)}</select>}</div>
    {run?<><Stats run={run} loot={loot}/><div className="mBetween mSub"><small>{run.start} – {run.end}</small><small>{run.closingNote||(run.closed?"模拟器已关闭":"未确认关闭")}{run.report&&" · "+run.report}{run.skips?" · 跳过 "+run.skips+" 项":""}</small></div>
      {run.depotStatus&&<p className="mFine">仓库识别 · {run.depotStatus}</p>}
      {!!loot?.stages?.length&&<div className="mStage">{loot.stages.map(x=><span key={x.name}>{x.name} × {x.count}</span>)}{loot.medicine>0&&<span>用药 {loot.medicine}</span>}{loot.stones>0&&<span>源石 {loot.stones}</span>}</div>}</>:<p className="mFine">日常结束后在这里查看战报。</p>}
    </div>
    {run&&<><Recruitment value={run.recruitment}/><Loot loot={loot}/><Depot depot={loot?.depot}/><div className="mCard"><Bars run={run}/><Log lines={run.logs}/></div></>}
  </div>
  <div className="mColumn mBark">
   <div className="mCard"><div className="mBetween"><h2><Smartphone/>Bark 战报</h2><button role="switch" aria-checked={!!bark?.auto} aria-label="每轮结束后自动发送" className="mSwitch" disabled={!bark||busy} onClick={()=>change("auto")}><i/></button></div>
    <p className="mFine">{data?.reportProblem?"暂时无法核对推送设置":bark?.auto?"每轮结束后自动发送":"仅手动发送"}。文字战报在 Bark 归档，不设过期时间。图片链接最长有效 12 小时，需电脑和服务在线。过期后可选择历史战报重发。MAA 原生通知独立保留。</p>
    <div className="mBetween mRecruitOption"><h3>本机识别公招结果</h3>
      <button type="button" role="switch" aria-checked={!!bark?.recruitScan} aria-label="本机识别公招结果"
        className="mSwitch" disabled={!bark||busy} onClick={()=>change("recruitScan")}><i/></button></div>
    <p className="mFine">开启后，日常领取期间通过本机 ADB 读取模拟器画面，使用 Windows 中文 OCR 核对干员。截图不保存、不上传。识别结果会出现在本轮战报中。待选标签无需开启。</p>
    {data?.reportProblem?<small className="mWarn">{data.reportProblem}</small>:!bark?.hasKey&&<small>未找到本地 Bark 密钥。</small>}
    {bark?.last&&<div className="mReceipt"><small>{new Date(bark.last.at).toLocaleString("zh-CN")} · {bark.last.kind}</small><div>{bark.last.status}</div></div>}
    <div className="mActions"><button className="mPrimary" onClick={()=>change("report")} disabled={!run||!bark?.hasKey||busy||bark?.busy}><Send/>{busy||bark?.busy?"处理中…":"发到 Bark"}</button>
      {image&&<button className="mWhite" onClick={()=>expand(true)}><Maximize2/>放大战报</button>}</div>
   </div>
   {run&&<div className="mCard mPoster">{image?<button onClick={()=>expand(true)} aria-label="查看战报大图"><img src={image} alt="日常战报"/></button>:<small>{problem||"正在生成战报…"}</small>}</div>}
   <p className="mFine">物品和作战次数来自 MAA 当日作战日报，任务用时取自所选队列。基建与领奖没有明细时，不计入掉落。</p>
  </div>
 </div>
 {zoom&&image&&<Zoom src={image} close={()=>expand(false)}/>}</>
}
const commands={HeartBeat:"查询状态",CaptureImageNow:"立即截图",StopTask:"停止任务"}
const syms={HeartBeat:Activity,CaptureImageNow:Camera,StopTask:Square}
function Remote({active,open,notice}){
 const [info,set]=React.useState<any>({history:[]}),[image,img]=React.useState(""),[zoom,expand]=React.useState(false),[busy,processing]=React.useState(""),[error,problem]=React.useState("")
 const known=React.useRef(""),seq=React.useRef(0)
 const ready=info.vm==="ready",pending=(t)=>["等待领取","已下发"].includes(t.state),working=active||info.history.some(t=>t.type.startsWith("LinkStart")&&pending(t))
 async function update(type=""){
  const version=++seq.current
  try{
   if(type)processing(type)
   const r=await call("maaRemote",{type,known:known.current})
   if(version===seq.current){
    if(r.image!==undefined){known.current=r.imageId;img(r.image)}
    set(r)
   }
   if(type)problem("")
  }catch(e){problem(err(e))}finally{if(type)processing("")}
 }
 React.useEffect(()=>{if(busy)return;update();const timer=setInterval(()=>{if(!document.hidden)update()},2200);return ()=>clearInterval(timer)},[busy])
 async function send(){
  processing("screen")
  try{notice(await api("screen",{id:info.imageId}))}catch(e){notice(err(e))}finally{processing("")}
 }
 const command=k=>{
  const name=commands[k],Icon=syms[k]||icons[name]||ListChecks
  return <button key={k} title={name} className={k==="StopTask"?"mStop":"mWhite"}
   disabled={!!busy||!info.online||(!ready&&k==="CaptureImageNow")||(working&&k==="StopTask")||info.history.some(t=>pending(t)&&t.type===k)}
   onClick={()=>update(k)}>
   <Icon/>{busy===k?"请求中…":name}
  </button>
 }
 return <>
 <div className="mPair mRemote">
  <div className="mColumn">
    <div className="mCard">
     <div className="mBetween"><h2><Radio/>远程控制</h2><button className="mLink" disabled={!!busy} onClick={()=>update()}><RefreshCw/>刷新</button></div>
     <div className="mDevice"><Monitor/><div><b>MAA</b><small>{info.online?"远程接口已连接":"等待原版程序上线"}</small></div>{!info.online?<button className="mLink" onClick={open}>打开MAA<ChevronRight/></button>:<span className="mPill">在线</span>}</div>
     <div className="mDevice"><Smartphone/><div><b>MuMu 12 · 实例 0</b><small>{{off:"模拟器未启动",boot:"模拟器启动中",adb:"等待 ADB 连接",ready:"Android 与 ADB 就绪",error:"模拟器检测失败"}[info.vm]||"正在检测…"}</small></div>
     {info.vm==="off"&&<button className="mLink" disabled={!!busy||!!active} onClick={()=>update("launchVm")}>启动模拟器<ChevronRight/></button>}{ready&&<span className="mPill">已连接</span>}</div>
     <div className="mControls">{["HeartBeat","StopTask"].map(command)}</div>
     {(info.error||error)&&<p className="mProblem">{info.error||error}</p>}
    </div>
    <p className="mFine">任务启动和停止统一在「运行与战报」处理。这里可查看电脑远程连接，捕获画面或停止 MAA 中独立启动的任务。</p>
  </div>
  <div className="mColumn">
   <div className="mCard"><div className="mBetween"><h2><ScanLine/>模拟器画面</h2>{image&&<small>{new Date(info.captured).toLocaleTimeString("zh-CN")} 截图</small>}</div>
    {image?<button className="mScreen" aria-label="放大截图" onClick={()=>expand(true)}><img src={image} alt="最近一次模拟器截图"/></button>:
    <div className="mScreen"><ImageIcon/><small>{ready?"点击「立即截图」查看游戏画面":"连接模拟器后即可截图"}</small></div>}
    <div className="mActions">{command("CaptureImageNow")}<button className="mWhite" disabled={!image||!!busy} onClick={send}><Send/>发到 Bark</button></div>
    {image&&<small>仅发送上方截图，持有临时链接的人可在 10 分钟内查看。</small>}
   </div>
   <div className="mCard"><h2><ScrollText/>指令记录</h2>
    {!info.history.length?<p className="mFine">暂无指令</p>:<div className="mHistory">{info.history.map(t=><div key={t.id} className="mLine"><time>{new Date(t.time).toLocaleTimeString("zh-CN")}</time><b>{commands[t.type]}</b><small className={/失败|报错|停止|未执行|过期/.test(t.detail||t.state)?"mProblem":""}>{t.detail||t.state}</small></div>)}</div>}
   </div>
  </div>
 </div>
 {zoom&&image&&<Zoom src={image} close={()=>expand(false)}/>}</>
}

