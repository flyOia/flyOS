import React,{useState,useEffect,useRef} from "react"
import {Headphones,Mic,MicOff,Volume2,VolumeX,ChevronDown,RefreshCw,ArrowUpRight,Speaker} from "lucide-react"
import "./audio.css"
type Device={flow:number,id:string,name:string,active:boolean,level?:number,mute?:boolean}
export default function AudioPanel(){
  const [devices,set]=useState<Device[]|null>(null),[error,warn]=useState(""),[busy,lock]=useState(false)
  const [draft,preview]=useState<{id:string,value:number}|null>(null)
  const seq=useRef(0),writing=useRef(false),drag=useRef(false)
  async function run(op="read",id?:string,value?:number|boolean){
    if(writing.current||drag.current)return
    const token=++seq.current
    if(op!=="read"){writing.current=true;lock(true)}
    try{
      const data=await (window as any).fly.call("audio",{op,id,value})
      if(token!==seq.current)return
      if(data.error)throw Error(data.error)
      if(data.devices)set(data.devices)
      warn("")
    }catch(e){if(token===seq.current)warn((e as Error).message)}
    finally{if(token===seq.current){writing.current=false;lock(false);preview(null)}}
  }
  useEffect(()=>{
    run()
    const tick=()=>{if(!document.hidden)run()}
    const timer=setInterval(tick,3500)
    document.addEventListener("visibilitychange",tick)
    return ()=>{clearInterval(timer);document.removeEventListener("visibilitychange",tick)}
  },[])
  return <div className="ssAudio">
    {!devices&&!error&&<div className="ssWait">正在读取音频设备…</div>}
    {devices&&[0,1].map(flow=>{
      const list=devices.filter(x=>x.flow===flow),d=list.find(x=>x.active)
      const label=flow?"麦克风":"声音输出", Icon=flow?Mic:/耳机|head/i.test(d?.name||"")?Headphones:Speaker
      const Mute=flow?(d?.mute?MicOff:Mic):(d?.mute?VolumeX:Volume2)
      const level=d&&draft?.id===d.id?draft.value:d?.level
      const action=d?.mute?"取消静音":"静音"
      return <div className={'ssBand'+(d?.mute?' muted':'')} key={flow}>
        <div className="ssTitle"><Icon/>{label}{d?.mute&&<em>已静音</em>}<strong>{level??"–"}<small>%</small></strong></div>
        <div className="ssDevice"><select aria-label={label} disabled={busy||!list.length} title={d?.name} value={d?.id||""} onChange={e=>run("select",e.target.value)}>
          {!d&&<option disabled value="">{list.length?"选择默认设备":"未连接设备"}</option>}
          {list.map(x=><option key={x.id} value={x.id}>{x.name}</option>)}
        </select><ChevronDown/></div>
        <div className="ssLevel">
          <button disabled={busy||d?.mute==null} title={action} aria-label={label+action} aria-pressed={!!d?.mute} onClick={()=>run("mute",d.id,!d.mute)}><Mute/></button>
          <input type="range" aria-label={label+"音量"} min="0" max="100" value={level??0} disabled={busy||level==null}
            style={{"--amount":(level??0)+"%"} as React.CSSProperties}
            onPointerDown={e=>{drag.current=true;seq.current++;e.currentTarget.setPointerCapture(e.pointerId)}}
            onChange={e=>{const value=Number(e.target.value);preview({id:d.id,value});if(!drag.current)run("level",d.id,value)}}
            onPointerUp={e=>{drag.current=false;run("level",d.id,Number(e.currentTarget.value))}}
            onPointerCancel={()=>{drag.current=false;preview(null)}}/>
        </div>
      </div>
    })}
    {error&&<div role="alert">{error}</div>}
    <div className="ssTools"><button disabled={busy} title="打开 SoundSwitch 设置" onClick={()=>run("settings")}>SoundSwitch <ArrowUpRight/></button>
    <button disabled={busy} onClick={()=>run()}><RefreshCw/>{busy?"处理中…":"刷新"}</button></div>
  </div>
}
