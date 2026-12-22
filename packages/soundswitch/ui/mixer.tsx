import React,{useEffect,useState,useRef} from "react"
import {AudioLines,Mic,Headphones,Volume2,VolumeX,RefreshCw,X,ChevronRight,Search} from "lucide-react"
import AudioPanel from "./audio"
import "./mixer.css"
function Fader({level,send,label,busy}){
 const [value,set]=useState<number|null>(null),held=useRef(false)
 function finish(n){held.current=false;set(null);send(n)}
 return <div className="mxFader"><input aria-label={label} type="range" min={0} max={100} value={value??level} disabled={busy}
 onPointerDown={e=>{held.current=true;e.currentTarget.setPointerCapture(e.pointerId)}}
 onPointerCancel={()=>{held.current=false;set(null)}}
 onPointerUp={e=>finish(+e.currentTarget.value)}
 onChange={e=>held.current?set(+e.target.value):finish(+e.target.value)}/><b>{value??level}%</b></div>
}
export default function Mixer(){
 const [data,set]=useState<any>(),[query,search]=useState(""),[error,warn]=useState(""),[busy,lock]=useState(false)
 const writing=useRef(false),token=useRef(0),reading=useRef(false)
 async function run(q:any={op:"mix"}){
   const write=q.op!=="mix"
   if(writing.current||(!write&&reading.current))return
   const id=++token.current
   if(write){writing.current=true;lock(true)}else reading.current=true
   try{
     const r=await (window as any).fly.call("audio",q)
     if(id!==token.current)return
     if(r.error)throw Error(r.error)
     set(r)
     if(write||r.mix.warnings.length)warn(r.mix.warnings.join(" · "))
   }catch(e){if(id===token.current)warn((e as Error).message)}
   finally{if(write){writing.current=false;lock(false)}else reading.current=false}
 }
 useEffect(()=>{
   run()
   const timer=setInterval(()=>{if(!document.hidden)run()},3000)
   return ()=>clearInterval(timer)
 },[])
 const {apps=[],rows=[],copies=[]}=data?.mix||{}
 const devices=data?.devices||[]
 const device=id=>devices.find(d=>d.id===id)?.name||"设备已断开"
 const live=pid=>rows.some(r=>r.pid===pid&&r.playing)
 const list=apps.filter(a=>(a.name+" "+a.pid).toLowerCase().includes(query.toLowerCase())).sort((a,b)=>Number(live(b.pid))-Number(live(a.pid))||a.name.localeCompare(b.name))
 return <div className="mxPage"><div className="mxWrap">
 <details className="mxDefaults"><summary><ChevronRight/>系统默认设备 <span>{devices.find(d=>d.active&&!d.flow)?.name}</span></summary><AudioPanel/></details>
 <div className="mxHeading"><h2>应用混音器</h2><span>{apps.length} 个进程</span>
 <label><Search/><input placeholder="搜索程序或 PID" value={query} onChange={e=>search(e.target.value)}/></label>
 <button aria-label="刷新应用" disabled={busy} onClick={()=>{warn("");run()}}><RefreshCw/></button></div>
 <div className="mxHelp">选择应用首选设备，部分程序需重新开始播放或通话。麦克风音量由同一设备上的应用共享。</div>
 {copies.length>0&&<div className="mxNotice">正在复制 {copies.length} 路音频 · 退出 flyOS 后停止<button disabled={busy} onClick={()=>run({op:"stopAll"})}>全部停止</button></div>}
 {error&&<div className="mxNotice" role="alert">{error}<button aria-label="关闭提示" onClick={()=>warn("")}><X/></button></div>}
 {!data&&!error&&<p>正在读取音频会话…</p>}
 {data&&!list.length&&<p>{query?"没有匹配的程序":"打开程序并播放声音或使用麦克风后，它会出现在这里。"}</p>}
 {list.map(a=>{
   const sessions=rows.filter(r=>r.pid===a.pid),outputs=sessions.filter(r=>!r.flow),inputs=sessions.filter(r=>r.flow)
   const extra=copies.filter(c=>c.pid===a.pid)
   const act=(op,id="",value=0,flow=0,key="")=>run({op,pid:a.pid,stamp:a.stamp,id,value,flow,key})
   const available=devices.filter(d=>!d.flow&&!extra.some(c=>c.id===d.id)&&!outputs.some(r=>r.playing&&r.id===d.id)&&d.id!==(a.output||devices.find(x=>!x.flow&&x.active)?.id))
   return <section className="mxApp" key={a.stamp+a.pid}>
    <div className="mxName"><AudioLines/><strong>{a.name}</strong><small>PID {a.pid}</small><em className={live(a.pid)?"on":""}>{live(a.pid)?"使用中":"空闲"}</em></div>
    <div className="mxGrid">{[0,1].map(flow=>{
      const pref=flow?a.input:a.output, label=flow?"麦克风":"主输出"
      const options=devices.filter(d=>d.flow===flow)
      return <div key={flow} className="mxChannel">
        <label>{flow?<Mic/>:<Headphones/>}{label}
         <select aria-label={a.name+label} value={pref} disabled={busy} onChange={e=>act("route",e.target.value,0,flow)}>
           <option value="">跟随系统默认</option>
           {pref&&!options.some(d=>d.id===pref)&&<option disabled value={pref}>首选设备已断开</option>}
           {options.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}
         </select>
        </label>
        {flow?inputs.filter(r=>r.playing).map(r=><div key={r.key} className="mxLine">正在使用 {device(r.id)} · 共享音量 {r.level}%</div>):outputs.map(r=><div key={r.key}>
         <div className="mxLine">{r.playing?"正在播放":"空闲会话"} · {device(r.id)}</div>
         <div className="mxControls"><button disabled={busy} aria-label={r.mute?"取消静音":"静音"} aria-pressed={r.mute} onClick={()=>act("sessionMute",r.id,+!r.mute,0,r.key)}>{r.mute?<VolumeX/>:<Volume2/>}</button>
         <Fader busy={busy} label={a.name+device(r.id)} level={r.level} send={v=>act("sessionLevel",r.id,v,0,r.key)}/></div>
        </div>)}
        {flow===1&&!inputs.some(r=>r.playing)&&<div className="mxLine">当前未使用麦克风</div>}
        {!flow&&!outputs.length&&<div className="mxLine">暂无播放会话</div>}
       </div>
    })}</div>
    {extra.map(c=><div className="mxCopy" key={c.id}><span>额外输出 · {device(c.id)}</span><Fader busy={busy} level={c.gain} label={"复制增益"+device(c.id)} send={v=>act("copyGain",c.id,v)}/><button disabled={busy} aria-label="停止此输出" onClick={()=>act("removeCopy",c.id)}><X/></button></div>)}
    {!!outputs.length&&!!available.length&&<select className="mxAdd" aria-label={"添加额外输出 "+a.name} value="" disabled={busy} onChange={e=>act("addCopy",e.target.value,50)}>
      <option value="" disabled>＋ 添加额外输出</option>
      {available.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}
    </select>}
   </section>
 })}
 </div></div>
}
