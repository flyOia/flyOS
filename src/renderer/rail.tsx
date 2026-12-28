import React from "react";
import {
  Zap, Gamepad2, Globe, Headphones, Search, Blocks, CalendarClock, CalendarDays,
  GripVertical, Check, Radar, Smartphone, CodeXml, Puzzle, LayoutGrid, Settings,
} from "lucide-react";
import {holdSort,ordered,useDisplayOrder} from "./hold-sort";
import {railOrder,railSelection} from "./desktop-model.mjs";
import "./rail.css";

export type RailPage = boolean | "maa" | "network" | "audio" | "mobile" | "month" | "daily" | "plugins" | "developer" | `plugin:${string}`;
type Entry = {
  id: string; title: string; Icon: typeof Zap; available?: boolean; optional?: boolean;
  page?: RailPage; style?: string; plugin?: string; run: () => void;
};
type Context = {
  plugins: any[]; quick: boolean;
  navigate: (page: RailPage) => void; modal: (panel: string) => void;
  settings: (id: string) => void;
};

export function useRail({plugins,quick,navigate,modal,settings}: Context) {
  const [order,saveOrder] = useDisplayOrder("flyos.railOrder");
  const [hidden,saveHidden] = useDisplayOrder("flyos.railHidden.v1");
  const [added,saveAdded] = useDisplayOrder("flyos.railPinned.v1");
  function pluginEntry(p): Entry {
    function page(id: string, title: string, Icon: typeof Zap, target: RailPage, style?: string): Entry {
      return { id, title, Icon, available: p.active, plugin: p.id, style, page: target, run: () => navigate(target) };
    }
    // Keep the legacy IDs even when the host reports a capability as false
    // while disabled. They are also used by previously saved order and pins.
    switch (p.id) {
      case "charger-monitor":
        if (p.sidebar || !p.active) return page("charger","充电站监控",Zap,true);
        break;
      case "flclash":
        if (p.network || !p.active) return page("network","FlClash 网络看板",Globe,"network");
        break;
      case "maa": return page("maa","MAA · 明日方舟",Gamepad2,"maa");
      case "soundswitch":
        if (p.audio || !p.active) return page("audio","SoundSwitch 音频控制",Headphones,"audio");
        break;
      case "flyos-mobile":
        return {...page("mobile","手机看板与配对",Smartphone,"mobile"), optional:true, run:()=>settings(p.id)};
    }
    const id = `plugin:${p.id}` as const;
    if (p.detail) return page(id,p.widgets.find(w=>w.key===p.detail)?.name || p.name,Radar,id);
    return {id, title:p.name, plugin:p.id, Icon:Puzzle, available:p.active, optional:true, page:id, run:()=>settings(p.id)};
  }
  const catalog: Entry[] = [
    ...plugins.map(pluginEntry),
    {id:"search",title:"搜索应用",Icon:Search,available:quick,plugin:":quick",run:()=>modal("search")},
    {id:"plugins",title:"插件管理",Icon:Blocks,page:"plugins",run:()=>modal("plugins")},
    {id:"daily",title:"每日任务",Icon:CalendarClock,page:"daily",run:()=>modal("daily")},
    {id:"month",title:"本月日历",Icon:CalendarDays,page:"month",run:()=>modal("month")},
    {id:"developer",title:"开发者中心",Icon:CodeXml,page:"developer",run:()=>modal("developer")},
  ];
  const ids = railOrder(order,catalog);
  const items = ordered(catalog,ids,item=>item.id).filter(item=>item.available!==false);
  const pinned = (item: Entry) => !hidden.includes(item.id) && (!item.optional || added.includes(item.id));
  const visible = items.filter(pinned);
  function reorder(next:string[]) { saveOrder(railOrder(ids, catalog, next)); }
  function toggle(id:string) {
    const item = catalog.find(item=>item.id===id);
    if (!item) return;
    const show = !pinned(item);
    saveHidden(show ? hidden.filter(key=>key!==id) : [...hidden,id]);
    if (show && item.optional && !added.includes(id)) saveAdded([...added,id]);
    saveOrder(ids);
  }
  function restore() {
    const active = new Set(items.map(item=>item.id));
    saveHidden(hidden.filter(id=>!active.has(id)));
    saveAdded([...new Set([...added,...items.filter(item=>item.optional).map(item=>item.id)])]);
  }
  return {items,visible,pinned,toggle,reorder,restore};
}

type Rail = ReturnType<typeof useRail>;
export function SideRail({rail,current,home,settings}: {
  rail: Rail; current: RailPage; home: () => void; settings: () => void;
}) {
  const root=React.useRef<HTMLDivElement>(null);
  const marker=React.useRef<HTMLSpanElement>(null);
  const ids=rail.visible.map(v=>v.id).join(",");
  const selected=railSelection(current,rail.visible);
  React.useLayoutEffect(()=>{
    const host=root.current!, cursor=marker.current!;
    const nav=host.querySelector("nav")!;
    const active=host.querySelector<HTMLButtonElement>('[aria-current="page"]');
    const position=(instant=false)=>{
      if(!active){cursor.hidden=true;return;}
      const box=host.getBoundingClientRect(), item=active.getBoundingClientRect();
      const clip=nav.getBoundingClientRect();
      const visible=!nav.contains(active)||(item.top>=clip.top-1&&item.bottom<=clip.bottom+1);
      if(instant||cursor.hidden)cursor.style.transition="none";
      cursor.hidden=!visible;
      cursor.style.transform="translateY("+((item.top-box.top)*host.offsetHeight/box.height)+"px)";
      if(cursor.style.transition){void cursor.offsetHeight;cursor.style.removeProperty("transition")}
    };
    if(active&&nav.contains(active)){
      const clip=nav.getBoundingClientRect(), box=active.getBoundingClientRect();
      if(box.top<clip.top-1||box.bottom>clip.bottom+1)
        active.scrollIntoView({block:"nearest",inline:"nearest",behavior:"instant"});
    }
    position();
    const sync=()=>position(true);
    nav.addEventListener("scroll",sync,{passive:true});
    const observer=new ResizeObserver(()=>position());
    observer.observe(host);
    observer.observe(nav);
    return ()=>{nav.removeEventListener("scroll",sync);observer.disconnect()};
  },[selected,ids]);
  return <div className="rail" ref={root}>
    <button aria-current={!selected?"page":undefined} title="小组件首页" aria-label="小组件首页" className={!selected?"selected":""} onClick={home}>
      <LayoutGrid/>
    </button>
    <nav className="railEntries" aria-label="侧边栏">
      {rail.visible.map(({id,title,Icon,run,page,style})=>
        <button key={id} type="button" title={title} aria-label={title}
          aria-current={page===selected?"page":undefined}
          className={[style,page===selected?"selected":""].filter(Boolean).join(" ")}
          {...holdSort(id,"y",rail.reorder,"rail")} onClick={run}><Icon/></button>)}
    </nav>
    <button aria-label="设置" title="设置" aria-current={selected==="settings"?"page":undefined}
      className={selected==="settings"?"selected":""} onClick={settings}><Settings/></button>
    <span ref={marker} className="railMarker" aria-hidden="true"/>
  </div>;
}

export function RailSettings({rail,done}:{rail:Rail,done:()=>void}){
  return <>
    <div className="railSummary"><span>显示 {rail.visible.length} / {rail.items.length}</span>
      <button onClick={rail.restore} disabled={rail.items.length===rail.visible.length}>全部显示</button>
    </div>
    <small>首页和设置固定显示。长按拖动可调整顺序，隐藏入口不会停用插件。</small>
    <section className="railOptions" aria-label="侧边栏显示项目">
      {rail.items.map(item=>{
        const {id,title,Icon}=item;
        return <div key={id} {...holdSort(id,"y",rail.reorder,"railSettings")}>
          <GripVertical size={16} aria-hidden="true"/><Icon size={18} aria-hidden="true"/>
          <span>{title}</span>
          <button role="switch" aria-checked={rail.pinned(item)} aria-label={title} data-no-sort
            onClick={()=>rail.toggle(id)}><i/></button>
        </div>;
      })}
    </section>
    <small>停用插件会暂时隐藏入口，重新启用后保留原位置和固定偏好。</small>
    <button className="primary" onClick={done}><Check/>完成</button>
  </>;
}
