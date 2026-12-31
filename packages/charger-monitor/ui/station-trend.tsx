import {holdSort,ordered,useDisplayOrder} from "../../../src/renderer/hold-sort";
import React,{useState} from "react";
import {Zap,ChevronDown,RefreshCw} from "lucide-react";
import "./station-trend.css";

type Point=[number,number];
const stamp=(t:number,day=false)=>{
  const d=new Date(t*1000);
  return (day?(d.getMonth()+1)+"/"+d.getDate()+" ":"")+d.toTimeString().slice(0,5);
};
const ranges=[6,24,72];
function Plot({groups,end,hours}:{groups:Point[][];end:number;hours:number}){
  const [hover,setHover]=useState<number|null>(null);
  const start=end-hours*3600;
  const lines=groups.map(g=>g.filter(([t])=>t>=start&&t<=end)).filter(g=>g.length);
  const points=lines.flat();
  if(!points.length)return <div className="stationBlank">这段时间暂无采样</div>;
  const peak=Math.max(...points.map(p=>p[1]));
  const step=Math.max(1,Math.ceil(peak/4));
  const count=Math.max(2,Math.ceil(peak/step));
  const x=(t:number)=>100*(t-start)/(end-start);
  const y=(n:number)=>100-100*n/(count*step);
  const last=points.at(-1)!;
  const active=hover===null?null:points.reduce((a,b)=>Math.abs(x(b[0])-hover)<Math.abs(x(a[0])-hover)?b:a);
  return <div className="stationPlot" role="img" aria-label={"空位趋势，最高 "+peak+" 个，最近采样 "+last[1]+" 个"}
    onPointerMove={e=>{const r=e.currentTarget.getBoundingClientRect();setHover(100*(e.clientX-r.left)/r.width)}}
    onPointerLeave={()=>setHover(null)}>
    {Array.from({length:count+1},(_,i)=><div className="stationGuide" key={i} style={{top:y(i*step)+"%"}}><span>{i*step}</span></div>)}
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      {lines.map((line,i)=>{
        const path=line.map(([t,n],j)=>(j?"L":"M")+x(t)+" "+y(n)).join(" ");
        return <g key={i}>
          <path d={path+" L"+x(line.at(-1)![0])+" 100 L"+x(line[0][0])+" 100Z"} fill="#688564" opacity=".10"/>
          <path d={path} fill="none" stroke="#526e50" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke"/>
        </g>
      })}
    </svg>
    {lines.filter(g=>g.length===1).map((g,i)=><i key={i} style={{left:x(g[0][0])+"%",top:y(g[0][1])+"%"}}/>)}
    <i style={{left:x(last[0])+"%",top:y(last[1])+"%"}}/>
    <div className="stationAxis">{[0,1,2,3,4].map(i=>{
      const t=start+i*(end-start)/4;
      return <span key={i}>{hours===72?stamp(t,true).slice(0,-3)+"时":stamp(t)}</span>
    })}</div>
    {active&&<div className="stationCursor" style={{left:x(active[0])+"%"}}>
      <i style={{top:y(active[1])+"%"}}/>
      <output style={x(active[0])>50?{right:6}:{left:6}}>{stamp(active[0],true)} · 空闲 {active[1]} 个</output>
    </div>}
  </div>
}

type Port={port:string,state:string,watts:number|null,updated?:string};
function Power({device}:{device:string}){
  const [data,set]=useState<{items?:Port[],sampled?:number,error?:string}>({});
  const [loading,busy]=useState(true);
  const [rev,refresh]=useState(0);
  React.useEffect(()=>{
    let active=true,timer;
    async function read(){
      busy(true);
      try{
        const next=await (window as any).fly.call("stationPower",device);
        if(active)set(next||{error:"端口暂无数据"});
      }catch{if(active)set({error:"暂时无法读取功率"})}
      finally{if(active){busy(false);timer=setTimeout(read,30000)}}
    }
    read();
    return ()=>{active=false;clearTimeout(timer)};
  },[device,rev]);
  const charging=(data.items||[]).filter(p=>p.state==="充电中");
  const total=charging.every(p=>p.watts!=null)?Math.round(charging.reduce((sum,p)=>sum+p.watts!,0)*10)/10:null;
  return <div className="stationPower">
    <div className="powerHead">
      <b>端口功率</b>
      {data.items&&<span>{charging.length} 个充电中 · {total==null?"总功率未知":total+" W"}</span>}
      <small>{loading?"检测中…":data.sampled?stamp(data.sampled)+" 更新":""}</small>
      <button aria-label="刷新端口功率" title="刷新端口功率" disabled={loading} onClick={()=>refresh(n=>n+1)}><RefreshCw size={14}/></button>
    </div>
    {data.error&&<small role="status">{data.error}</small>}
    <div className="powerGrid">{data.items?.map(p=>
      <div key={p.port} data-busy={p.state==="充电中"} data-off={["停用","已屏蔽"].includes(p.state)}
        title={p.port+" 号 · "+p.state+(p.updated?" · 设备上报 "+p.updated:"")}>
        <span>{p.port}</span><b>{p.watts==null?"—":p.watts+" W"}</b>
        <small>{p.state}</small>
      </div>)}</div>
  </div>
}

function StationQueue({data:d}){
  const [selected,select]=useState<number[]>(()=>d.armed ? d.selected : d.items.map((_,i)=>i));
  const [pending,setPending]=useState(false);
  const [message,setMessage]=useState("");
  async function reserve(){
    if (pending || !d.revision || (!d.armed && (d.loginRequired || d.stateUnavailable))) return;
    const stations=d.armed ? undefined : selected;
    setPending(true);
    try {
      await (window as any).fly.call("chargerReserve",{armed:!d.armed,revision:d.revision,stations});
      setMessage("电脑已更新，正在同步排队状态");
    } catch {
      setMessage("未能确认，请刷新站点并检查监控配置。");
      setPending(false);
    }
  }
  return <div className="stationQueue">
    <div className="stationWatch" aria-label="排队范围">
      {d.items.map((item,i)=><label key={i}>
        <input type="checkbox" checked={selected.includes(i)} disabled={d.armed||pending}
          onChange={e=>select(e.target.checked ? [...selected,i] : selected.filter(n=>n!==i))}/>
        {item.label}
      </label>)}
    </div>
    <button disabled={pending||(!d.armed&&(!selected.length||d.loginRequired||d.stateUnavailable))} onClick={reserve}>
      {d.armed?"结束排队":"开始排队"}
    </button>
    <small role="status">{d.stateUnavailable?"排队状态文件暂不可读，已暂停新排队和提醒":d.loginRequired?"站点授权失效，请更新令牌并等待重新验证":message|| (d.sandbox?"模拟排队不会发送通知":"空位提醒不会锁定充电口")}</small>
  </div>
}

type Station={
  label:string; device?:string|number; ts?:number; idle?:number; total?:number; trend?:Point[][];
  forecast?:{low:number;high:number;confidence:string;days:number};
};
const maxHostSec=4_102_444_800;
const validSec=(v:unknown):v is number=>typeof v==="number"&&Number.isFinite(v)&&v>0&&v<=maxHostSec;
function useStations(rows:Station[],now:number){
  const [order,saveOrder]=useDisplayOrder("flyos.stationOrder");
  const keys=new Set<string>(), byLabel=new Map<string,string|null>();
  const refNow=Math.max(validSec(now)?now:0,Date.now()/1000);
  const stations=rows.map((item,i)=>{
    const device=String(item.device??"");
    let key=device?"device:"+device:"row:"+i+":"+item.label;
    if(keys.has(key))key="duplicate:"+i+":"+device;
    keys.add(key);
    byLabel.set(item.label,byLabel.has(item.label)?null:key);
    const hasTs=validSec(item.ts);
    const fresh=Number.isFinite(item.idle)&&Number.isFinite(item.total)&&hasTs&&
      item.ts<=refNow&&refNow-item.ts<=420;
    return {...item,device,key,hasTs,fresh};
  });
  // Migrate unambiguous names before a later rename can lose the saved order.
  // Drop ambiguous legacy labels, but keep absent station IDs in their slot.
  const migrated=[...new Set(order.map(id=>keys.has(id)?id:byLabel.get(id)===null?null:(byLabel.get(id)||id))
    .filter((id):id is string=>!!id))];
  const prevKey=order.join("\0"), nextKey=migrated.join("\0");
  React.useEffect(()=>{
    if(nextKey!==prevKey)saveOrder(migrated);
  },[nextKey,prevKey]);
  function reorder(visible:string[]){
    const set=new Set(visible);
    const full=[...migrated,...visible.filter(id=>!migrated.includes(id))];
    let i=0;
    saveOrder(full.map(id=>set.has(id)?visible[i++]:id));
  }
  return [ordered(stations,migrated,item=>item.key),reorder] as const;
}

export default function StationTrend({data:d}){
  const [hours,setHours]=useState(()=>{const h=Number(localStorage.getItem("flyos.station.hours"));return ranges.includes(h)?h:6});
  const [expanded,expand]=useState("");
  const [selectedKey,select]=useState("");
  const [items,saveOrder]=useStations(d.items,d.now);
  const current=items.find(item=>item.key===selectedKey)||items[0];
  const opened=Boolean(current?.device && current.key===expanded);
  return <div className={"stationSummary stationTrend"+(opened?" withPower":"")}>
    <div className="stationState"><Zap/>{d.label}
      {d.since>0&&<small>自 {stamp(d.since)} 起</small>}
      <div className="stationRanges" aria-label="趋势时间范围">
        {ranges.map(h=><button key={h} aria-pressed={hours===h} onClick={()=>{setHours(h);localStorage.setItem("flyos.station.hours",String(h))}}>{h===72?"3 天":h+" 小时"}</button>)}
      </div>
    </div>
    {!current?<small>{d.note}</small>:<>
      <div className="stationChoices">
        {items.map(item=>
          <button key={item.key} {...(items.length>1?holdSort(item.key,"y",ids=>{select(current.key);if(expanded&&expanded!==current.key)expand("");saveOrder(ids)}):{})}
            aria-pressed={item===current} aria-expanded={item.device?opened&&item===current:undefined}
            onClick={()=>{select(item.key);expand(item.device&&!(opened&&item===current)?item.key:"")}}>
            <b>{item.label}</b>
            <small>{item.fresh?stamp(item.ts)+" 采样":item.hasTs?"采样已过期":"等待采样"}</small>
            <strong>{item.fresh?item.idle+" / "+item.total+" 空闲":"—"}</strong>
            {item.device&&<ChevronDown size={15}/>}
          </button>
        )}
      </div>
      {d.revision && <StationQueue key={d.revision} data={d}/>}
      {current.fresh && current.idle===0 && current.forecast &&
        Number.isFinite(current.forecast.low) && Number.isFinite(current.forecast.high) &&
        current.forecast.low>=0 && current.forecast.high>=current.forecast.low &&
        typeof current.forecast.confidence==="string" && current.forecast.confidence.trim().length>0 &&
        Number.isFinite(current.forecast.days) && current.forecast.days>0 && <small className="stationForecast">
        同时段预计等候 {current.forecast.low}–{current.forecast.high} 分钟 · 可信度{current.forecast.confidence} · 样本 {current.forecast.days} 天
      </small>}
      {opened&&<Power key={current.key} device={current.device}/>}
      <Plot key={current.key+":"+hours} groups={current.trend||[]} end={validSec(d.now)?d.now:Math.floor(Date.now()/1000)} hours={hours}/>
    </>}
  </div>
}

