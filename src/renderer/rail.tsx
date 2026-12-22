import React from "react";
import {Zap,Gamepad2,Globe,Headphones,Footprints,Search,Blocks,CalendarClock,CalendarDays,GripVertical,Check,Radar} from "lucide-react";
import {holdSort,ordered,useDisplayOrder} from "./hold-sort";
import "./rail.css";

type Page = boolean | "maa" | "network" | "audio" | `plugin:${string}`;
type Entry = {
  id:string; title:string; Icon:typeof Zap; available?:boolean;
  page?:Page; style?:string; run:()=>void;
};
type Context = {
  maa?:{active:boolean;problem?:string}; hasCharger:boolean; network?:{active:boolean}; audioEnabled:boolean;
  details?:{id:string;title:string}[];
  navigate:(page:Page)=>void; modal:(panel:string)=>void;
};

export function useRail({maa,hasCharger,network,audioEnabled,details,navigate,modal}:Context){
  const [order,saveOrder]=useDisplayOrder("flyos.railOrder");
  const [hidden,saveHidden]=useDisplayOrder("flyos.railHidden.v1");
  const catalog:Entry[]=[
    {id:"charger",title:"充电站监控",Icon:Zap,available:hasCharger,page:true,style:"chargeButton",run:()=>navigate(true)},
    {id:"network",title:"FlClash 网络看板",Icon:Globe,available:!!network,page:"network",style:"flRail",run:async()=>{
      if(network?.active || await (window as any).fly.call("toggle","flclash"))navigate("network");
    }},
    {id:"maa",title:maa?.active?"MAA · 明日方舟":"MAA · 已停用，查看插件管理",Icon:Gamepad2,available:!!maa,page:"maa",run:()=>maa?.active?navigate("maa"):modal("plugins")},
    {id:"audio",title:"SoundSwitch 音频控制",Icon:Headphones,available:audioEnabled,page:"audio",run:()=>navigate("audio")},
    ...(details||[]).map(item=>({id:"plugin:"+item.id,title:item.title,Icon:Radar,page:("plugin:"+item.id) as Page,run:()=>navigate(("plugin:"+item.id) as Page)})),
    {id:"search",title:"搜索应用",Icon:Search,run:()=>modal("search")},
    {id:"plugins",title:"插件管理",Icon:Blocks,run:()=>modal("plugins")},
    {id:"daily",title:"每日任务",Icon:CalendarClock,run:()=>modal("daily")},
    {id:"month",title:"查看月历",Icon:CalendarDays,run:()=>modal("month")},
  ];
  // Earlier versions stored translated button titles instead of stable IDs.
  const ids=order.map(key=>catalog.find(item=>item.title===key)?.id??key);
  const all=ordered(catalog,ids,item=>item.id);
  const items=all.filter(item=>item.available!==false);
  const visible=items.filter(item=>!hidden.includes(item.id));
  function reorder(next:string[]){
    // Keep hidden and temporarily unavailable entries in their previous slots.
    let i=0;
    saveOrder(all.map(item=>next.includes(item.id)?next[i++]:item.id));
  }
  function toggle(id:string){
    saveHidden(hidden.includes(id)?hidden.filter(key=>key!==id):[...hidden,id]);
  }
  return {items,visible,hidden,toggle,reorder,restore:()=>saveHidden([])};
}

type Rail=ReturnType<typeof useRail>;
export function RailButtons({rail,current}:{rail:Rail,current:Page}){
  return <nav className="railEntries" aria-label="侧边栏">
    {rail.visible.map(({id,title,Icon,run,page,style})=>
      <button key={id} type="button" title={title} aria-label={title}
        aria-current={page===current?"page":undefined}
        className={[style,page===current?"selected":""].filter(Boolean).join(" ")}
        {...holdSort(id,"y",rail.reorder,"rail")} onClick={run}><Icon/></button>)}
  </nav>;
}

export function RailSettings({rail,done}:{rail:Rail,done:()=>void}){
  return <>
    <div className="railSummary"><span>显示 {rail.visible.length} / {rail.items.length}</span>
      <button onClick={rail.restore} disabled={!rail.hidden.length}>全部显示</button>
    </div>
    <small>首页和设置固定显示。长按拖动可调整顺序，隐藏入口不会停用插件。</small>
    <section className="railOptions" aria-label="侧边栏显示项目">
      {rail.items.map(({id,title,Icon})=>{
        const checked=!rail.hidden.includes(id);
        return <div key={id} {...holdSort(id,"y",rail.reorder,"railSettings")}>
          <GripVertical size={16} aria-hidden="true"/><Icon size={18} aria-hidden="true"/>
          <span>{title}</span>
          <button role="switch" aria-checked={checked} aria-label={title} data-no-sort
            onClick={()=>rail.toggle(id)}><i/></button>
        </div>;
      })}
    </section>
    <small>找不到入口？请在插件管理中启用支持侧边栏的插件。</small>
    <button className="primary" onClick={done}><Check/>完成</button>
  </>;
}
