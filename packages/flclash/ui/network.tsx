import React,{useState,useEffect,useRef} from "react"
import {ArrowUpRight,ArrowDown,ArrowUp,Activity,Globe,Network as Nodes,Layers,Server,MemoryStick,Monitor,Shield,Route,RefreshCw,FileText,Search,Radio} from "lucide-react"
import "./network.css"
const call=(...args:any[])=>(window as any).fly.call(...args)
function bytes(n:number){
 if(!Number.isFinite(n))return "—"
 let k=0
 while(n>=1024 && k<4){n/=1024;k++}
 return n.toFixed(k===0?0:n>=100?1:2)+" "+["B","KiB","MiB","GiB","TiB"][k]
}
const modes={rule:"规则",global:"全局",direct:"直连"}
function timeLabel(seconds){
 if(!Number.isFinite(seconds))return "—"
 return [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(x=>String(x).padStart(2,"0")).join(":")
}
function Traffic({title,up,series,total}){
 const values=series.map(x=>up?x.tx:x.rx)
 const peak=values.length?Math.max(...values):null
 const current=values.at(-1)
 const [num,unit]=bytes(current).split(" ")
 const pts=values.map((n,i)=>[300-(values.length-1-i)*300/23,60-54*n/Math.max(1,peak)])
 const line=pts.map(([x,y],i)=>i?'C'+((pts[i-1][0]+x)/2)+' '+pts[i-1][1]+' '+((pts[i-1][0]+x)/2)+' '+y+' '+x+' '+y:'M'+x+' '+y).join(" ")
 return <article className={"nfTraffic "+(up?"nfUp":"nfDown")}>
 <div className="nfTitle">{up?<ArrowUp/>:<ArrowDown/>}{title}<small>峰值 {peak==null?"—":bytes(peak)+"/s"}</small></div>
 <div className="nfBig">{num} <em>{unit?unit+"/s":""}</em></div>
 <small>累计 {bytes(total)}</small>
 <svg className="nfPlot" viewBox="0 0 300 66" preserveAspectRatio="none" aria-label="最近一分钟采样">
 {[20,40,60].map(y=><path key={y} d={"M0 "+y+" H300"} stroke="currentColor" opacity=".13" strokeDasharray="3 5"/>)}
 {pts.length>0&&<><path d={line+" L300 66 L"+pts[0][0]+" 66 Z"} fill="currentColor" opacity=".13"/><path d={line} stroke="currentColor" strokeWidth="2" fill="none" vectorEffect="non-scaling-stroke"/><circle cx="298" cy={pts.at(-1)[1]} r="3" fill="currentColor"/></>}
 </svg></article>
}
function Atlas(){
 return <svg viewBox="0 0 180 180" className="nfAtlas" aria-hidden="true">
 <g transform="rotate(-21 90 90)" fill="none" stroke="currentColor" strokeWidth="1.3">
 <circle cx="90" cy="90" r="65" fill="#e2e8da"/><ellipse cx="90" cy="90" rx="34" ry="65"/>
 <path d="M25 90H155 M90 25V155 M34 57 Q90 76 146 57 M34 123 Q90 104 146 123"/>
 <ellipse cx="90" cy="90" rx="88" ry="25" transform="rotate(-12 90 90)" strokeWidth="2"/>
 <circle cx="147" cy="58" r="5" fill="#ce764b" stroke="#fffefa" strokeWidth="2"/><circle cx="22" cy="120" r="3" fill="currentColor"/>
 </g></svg>
}
function useNetwork(enabled=true,detect=true){
 const [data,set]=useState<any>({}),[busy,lock]=useState(""),[msg,say]=useState(""),[filter,find]=useState("")
 const [tab,switchTab]=useState("live"),[exit,showIp]=useState<any>({})
 const [manual,refreshIp]=useState(0)
 // A group list can arrive in any order. Only routing changes invalidate the probe.
 const route=enabled&&detect&&data.at ? JSON.stringify([data.mode,data.profile,data.mixed,data.tun,data.system,data.local,
   data.routeNodes??data.groups?.map(g=>[g.name,g.node]).sort(),data.generation]) : ""
 useEffect(()=>{
   if(!route)return
   let stopped=false,running=false,timer:number,failures=0,due=0
   function schedule(ms:number){
     window.clearTimeout(timer)
     due=Date.now()+ms
     timer=window.setTimeout(probe,ms)
   }
   async function probe(){
     if(stopped||running||document.hidden)return
     running=true
     showIp(prev=>({...prev,loading:true,error:false}))
     try{
       const answer=await call("flExitIp")
       if(stopped)return
       if(!answer?.ip)throw Error("No exit address")
       showIp({ip:answer.ip,region:answer.region})
       failures=0
       schedule(60000)
     }catch{
       if(stopped)return
       showIp(prev=>({...prev,loading:false,error:true}))
       schedule(Math.min(60000,10000*2**Math.min(3,failures++)))
     }finally{running=false}
   }
   function resume(){if(!document.hidden&&Date.now()>=due)probe()}
   document.addEventListener("visibilitychange",resume)
   schedule(300)
   return ()=>{stopped=true;window.clearTimeout(timer);document.removeEventListener("visibilitychange",resume)}
 },[route,manual])
 const last=useRef<any>(null),serial=useRef(0),pending=useRef(false)
 async function update(mode=""){
   if(pending.current)return
   const id=++serial.current
   if(mode){pending.current=true;lock(mode);say("")}
   try{
     if(mode){
       const result=await call("flMode",mode)
       if(result.error){say(result.error);return}
     }
     const d=await call("flRead")
     if(id!==serial.current)return
     const old=last.current
     if(old && d.at>old.at && d.at-old.at<10 && d.down>=old.down && d.up>=old.up){
       d.rx=(d.down-old.down)/(d.at-old.at)
       d.tx=(d.up-old.up)/(d.at-old.at)
       d.history=[...(old.history||[]),{tx:d.tx,rx:d.rx}].slice(-24)
     }
     d.generation=(old?.generation??0)+(d.uptime<old?.uptime?1:0)
     if(old && d.mode!==old.mode)say("")
     last.current=d.error?null:d
     set(d)
     if(mode)say(d.mode===mode?"已切换至"+modes[mode]:"未确认切换，请刷新")
   }catch{if(id===serial.current)set({error:"连接失败，请检查 Python 和 FlClash"})}
   finally{if(mode){pending.current=false;lock("")}}
 }
 useEffect(()=>{
 if(!enabled){last.current=null;set({});showIp({});say("");return}
 update();const t=setInterval(()=>{if(!document.hidden)update()},2500)
 return ()=>{clearInterval(t);serial.current++}},[enabled])
 return {data,busy,msg,exit,refreshIp,update,say,tab,switchTab,filter,find}
}
export default function Network({quota}){
 const {data,busy,msg,exit,refreshIp,update,say,tab,switchTab,filter,find}=useNetwork()
 const live=tab==="live"
 const rows=(live?data.detail||[]:data.rows||[]).filter(r=>[r.addr,r.route,r.source].join(" ").toLowerCase().includes(filter.trim().toLowerCase()))
 const mem=data.appMem+data.coreMem
 const state=v=>v==null?"—":v?"已开启":"已关闭"
 const days=data.expire?Math.ceil((data.expire-Date.now()/1000)/86400):null
 return <div className="flNet"><div className="nfWrap">
 <div className="nfBoard">
 <article className="nfStatus">
 <Atlas/>
 <div className="nfTitle"><Activity/>运行状态 <span className={data.at?"nfLive":"nfOff"}>{data.at?"●  运行中":data.error?"未连接":"连接中"}</span></div>
 <button className="nfIp" onClick={()=>refreshIp(v=>v+1)} disabled={exit.loading||!data.at} title="通过本机代理访问 Cloudflare 检测出口 IP">
 {exit.ip|| (!data.at?"等待连接":exit.error?"稍后自动重试":"检测中…")}<RefreshCw size={16}/></button>
 <small>{exit.region?exit.region+" · ":""}{!data.at?"离线 · 上次检测":exit.loading?"正在更新出口…":exit.error?"检测失败 · 自动重试中":"Cloudflare 出口 · "+(modes[data.mode]||"—")+"模式"}</small>
 <div className="nfFoot"><div>内核运行时间<b>{timeLabel(data.uptime)}</b></div><div>活动连接<b>{data.count??"—"}</b></div>
 <button onClick={()=>call("plugin","flclash").catch(()=>say("无法启动 FlClash"))}>打开 FlClash <ArrowUpRight size={16}/></button></div>
 </article>
 <Traffic title="上传" up={true} series={data.history||[]} total={data.up}/>
 <Traffic title="下载" up={false} series={data.history||[]} total={data.down}/>
 <article className="flMode"><div className="nfTitle"><Route/>出站模式</div>
 {Object.entries(modes).map(([k,v])=><button key={k} aria-pressed={data.mode===k} disabled={!data.mode||!!busy||data.mode===k} onClick={()=>update(k)} title="切换内核模式，重载后以客户端设置为准">{busy===k?"切换中…":v}</button>)}</article>
 <article className="nfSwitch"><Monitor/><div>系统代理<small>端口 {data.mixed||"—"}</small></div><span data-off={data.system!=="已开启"}>{data.system||"—"}</span></article>
 <article className="nfSwitch"><Shield/><div>虚拟网卡<small>TUN</small></div><span data-off={!data.tun}>{state(data.tun)}</span></article>
 {(data.error||msg)&&<div className="nfNotice" role="status">{data.error||msg}</div>}
 <article><div className="nfTitle"><Nodes/>内网 IP</div>
 <div className="nfValue">{data.local||"—"}</div><div className="nfPair">局域网代理<b>{state(data.lan)}</b></div><div className="nfPair">目标数量<b>{data.rows?.length??"—"}</b></div></article>
 <article><div className="nfTitle"><FileText/>配置<small>{days==null?"":days>0?"剩余 "+days+" 天":"已到期"}</small></div>
 <div className="nfValue" title={data.profile}>{data.profile||"—"}</div>
 {quota?.total?<><div className="nfPair" title={"订阅快照 "+quota.stamp}><b>{quota.value}%</b>{(quota.used/2**30).toFixed(1)} / {+(quota.total/2**30).toFixed(1)} GiB</div><progress value={quota.value} max="100"/></>:<small>{quota?.note||"暂无订阅快照"}</small>}</article>
 <article><div className="nfTitle"><Radio/>服务状态</div>
 <div className="nfPair nfService">内核接口<b>{data.at?"在线":"—"}</b></div><div className="nfPair nfService">最近采样<b>{data.at?new Date(data.at*1000).toLocaleTimeString("zh-CN",{hour12:false}):"—"}</b></div></article>
 <article><div className="nfTitle"><MemoryStick/>内存信息</div><div className="nfValue">{bytes(mem)}</div>
 <div className="nfMemory"><i style={{width:mem?100*data.appMem/mem+"%":"0%"}}/></div>
 <div className="nfPair"><span>应用 {bytes(data.appMem)}</span><span>内核 {bytes(data.coreMem)}</span></div></article>
 </div>
 <div className="nfBottom">
 <section><div className="nfTabs"><button aria-pressed={live} onClick={()=>switchTab("live")}>实时连接 {data.count??"—"}</button><button aria-pressed={!live} onClick={()=>switchTab("ip")}>目标用量 {data.rows?.length??"—"}</button>
 <label><Search size={15}/><input placeholder="筛选 IP 或域名" value={filter} onChange={e=>find(e.target.value)}/></label></div>
 <div className="nfList">
 <div className={"nfRow nfHead "+(live?"":"nfSum")}>{(live?["来源","目标","出口","下载","上传"]:["目标 IP / 域名","连接","下载","上传","合计"]).map(t=><span key={t}>{t}</span>)}</div>
 {rows.map((r,i)=><div key={i} className={"nfRow "+(live?"":"nfSum")}>{(live?[r.source,r.addr,r.route,bytes(r.down),bytes(r.up)]:[r.addr,r.count,bytes(r.down),bytes(r.up),bytes(r.down+r.up)]).map((v,j)=><span key={j} title={String(v)}>{v}</span>)}</div>)}
 {!rows.length&&<p>{filter?"没有匹配项":"暂无活动连接"}</p>}</div></section>
 <section><div className="nfTitle"><Layers/>策略组 <small>{data.groups?.length??"—"}</small></div><div className="nfList">
 {data.groups?.map(g=><div className="nfGroup" key={g.name}><span>{g.name.slice(0,1)}</span><div><b>{g.name}</b><small title={g.node}>{g.node}</small></div></div>)}
 {!data.groups?.length&&<p>暂无策略组</p>}</div></section>
 </div></div></div>
}


const tileContext=React.createContext<ReturnType<typeof useNetwork>|null>(null)
export function NetworkTiles({visible,children}){
 const net=useNetwork(visible.length>0,visible.includes("quota")||visible.includes("status"))
 return <tileContext.Provider value={net}>{children}</tileContext.Provider>
}
export function NetworkTile({kind,quota}){
 const net=React.useContext(tileContext)
 if(!net)return null
 const {data:d,busy,msg,exit,refreshIp,update}=net
 const all=kind==="quota"
 const active=!!d.at
 const days=d.expire?Math.ceil((d.expire-Date.now()/1000)/86400):null
 const label=v=>v==null?"—":v?"开启":"关闭"
 const fmt=n=>(n/2**30).toFixed(1).replace(/\.0$/,"")
 const status=!active?d.error?"未连接":"连接中":exit.loading?"更新中":exit.error?"自动重试中":"运行中"
 return <div className={"netTile "+(all?"ntAll":"ntSingle")}>
 {(all||kind==="status")&&<div className="ntTop">
 <div className="ntAddress"><div className="ntLine"><Activity/>运行状态 <i className={active?"ntOnline":""}>{status}</i>
 <button title="重新检测出口 IP" aria-label="重新检测出口 IP" onClick={()=>refreshIp(x=>x+1)} disabled={!active||exit.loading}><RefreshCw/></button></div>
 <strong title={exit.ip}>{exit.ip||(!active?"—":exit.error?"稍后自动重试":"检测中…")}</strong>
 <small>{!active&&exit.ip?"上次检测 · ":exit.region?exit.region+" · ":""}{timeLabel(d.uptime)} · {d.count??"—"} 个连接</small></div>
 <div className="ntRates"><small><ArrowUp/>{bytes(d.tx)}{d.tx!=null?"/s":""}</small><small><ArrowDown/>{bytes(d.rx)}{d.rx!=null?"/s":""}</small></div>
 </div>}
 {(all||kind==="mode")&&<div className="ntMode">
 <div className="ntLine"><Route/>出站模式</div>
 {Object.entries(modes).map(([k,v])=><button key={k} aria-pressed={d.mode===k} disabled={!d.mode||!!busy||d.mode===k} onClick={()=>update(k)} title="切换内核出站模式">{busy===k?"切换中":v}</button>)}
 </div>}
 {kind==="mode"&&<small>{d.profile||"—"} · {d.mode==="rule"?"按配置规则分流":d.mode==="global"?"使用全局代理":d.mode==="direct"?"直接连接":"等待内核"}</small>}
 {(all||kind==="local"||kind==="profile")&&<div className="ntPair">
 {(all||kind==="local")&&<div><div className="ntLine"><Nodes/>内网 IP</div>
 <b title={d.local}>{d.local||"—"}</b>
 <small>局域网代理 · {label(d.lan)}</small>
 {!all&&<small>虚拟网卡 {label(d.tun)} · 端口 {d.mixed||"—"}</small>}</div>}
 {(all||kind==="profile")&&<div><div className="ntLine"><FileText/>配置 <small>{days==null?"":days>0?"剩余 "+days+" 天":"已到期"}</small></div>
 <b title={d.profile}>{d.profile||"—"}</b>
 {quota?.total?<><small className="ntUsage" title={"订阅快照 "+quota.stamp}>{fmt(quota.used)} / {fmt(quota.total)} GiB <em>{quota.value}%</em></small>
 <progress max={100} value={quota.value} aria-label="订阅用量"/>
 {!all&&<small>剩余 {fmt(Math.max(0,quota.total-quota.used))} GiB · {quota.stamp} 更新</small>}</>:<small>{quota?.note||"暂无额度信息"}</small>}</div>}
 </div>}
 {(d.error||msg)&&<small role="status">{d.error||msg}</small>}
 </div>
}
