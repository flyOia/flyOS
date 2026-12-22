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

export default function StationTrend({data:d}){
  const [hours,setHours]=useState(()=>{const h=Number(localStorage.getItem("flyos.station.hours"));return ranges.includes(h)?h:6});
  const [expanded,expand]=useState("");
  const [name,select]=useState("");
  const [order,saveOrder]=useDisplayOrder("flyos.stationOrder");
  const items=ordered<any>(d.items,order,t=>t.label);
  const current=items.find(t=>t.label===name)||items[0];
  const opened=current?.device && current.device===expanded;
  return <div className={"stationSummary stationTrend"+(opened?" withPower":"")}>
    <div className="stationState"><Zap/>{d.label}
      {d.since>0&&<small>自 {stamp(d.since)} 起</small>}
      <div className="stationRanges" aria-label="趋势时间范围">
        {ranges.map(h=><button key={h} aria-pressed={hours===h} onClick={()=>{setHours(h);localStorage.setItem("flyos.station.hours",String(h))}}>{h===72?"3 天":h+" 小时"}</button>)}
      </div>
    </div>
    {!current?<small>{d.note}</small>:<>
      <div className="stationChoices">
        {items.map((item,i)=>{
          const fresh=Number.isFinite(item.idle)&&Date.now()/1000-item.ts<=420;
          return <button key={item.label} {...(items.length>1?holdSort(item.label,"y",ids=>{select(current.label);saveOrder(ids)}):{})} aria-pressed={item===current} aria-expanded={!!item.device&&expanded===item.device}
            onClick={()=>{select(item.label);expand(expanded===item.device?"":item.device||"")}}>
            <b>{item.label}</b>
            <small>{fresh?stamp(item.ts)+" 采样":item.ts?"采样已过期":"等待采样"}</small>
            <strong>{fresh?item.idle+" / "+item.total+" 空闲":"—"}</strong>
            {item.device&&<ChevronDown size={15}/>}
          </button>
        })}
      </div>
      {opened&&<Power key={expanded} device={expanded}/>}
      <Plot key={current.label+hours} groups={current.trend||[]} end={d.now||Math.floor(Date.now()/1000)} hours={hours}/>
    </>}
  </div>
}

