import {useRail,RailSettings,SideRail,type RailPage} from "./rail";
import {migrateDesktop} from "./desktop-model.mjs";
import {PluginCenter} from "./plugins";
import {ActivityIsland,useActivity} from "./activity";
import {DeveloperCenter} from "./developer";
import {holdSort,moved,ordered,useDisplayOrder} from "./hold-sort";
import {Notepad} from "./notepad";
import {MobileSettings} from "./mobile";
import {CoverEditor,ShareCover,useCover} from "./cover";
import {ImagePlus} from "lucide-react";
import React, { useState, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  AppWindow,
  ArrowUpRight,
  Blocks,
  CalendarDays,
  CalendarClock,
  Bell,
  Plus,
  Check,
  ChevronRight,
  FolderOpen,
  Globe,
  Image,
  LayoutGrid,
  PanelLeft,
  PanelRight,
  Columns3,
  Minus,
  Monitor,
  Pencil,
  Power,
  RefreshCw,
  ArrowUp,
  ArrowDown,
  CodeXml,
  Trash2,
  X,
} from "lucide-react";
import { AgendaCenter } from "./agenda";
import { Plugin } from "./widgets";
import { Paper, useDashboardZoom } from "./paper";
import {usePointerScroll} from "./scroll";
import "./style.css";
import {QuotaPanel,QuotaSettings,useQuotaSettings,isQuotaSource,useMobileQuota} from "../../packages/ai-quota/ui/ai-quota";
const bridge = (window as any).fly,
  call = bridge.call;
type Entry = {
  id: string;
  name: string;
  kind: "app" | "plugin";
  target?: string;
  icon?: string;
  plugin?: string;
  key?: string;
};
type Config = { version: 2; entries: Entry[] };
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
function Desk({ boot }) {
  const [layoutIssue, setLayoutIssue] = useState(!!boot.layoutIssue);
  const [cfg, setCfg] = useState<Config>(() => migrateDesktop(boot)),
    [charging, setCharging] = useState<any>(false),
    [panel, open] = useState(""),
    [query, search] = useState(""),
    [sel, select] = useState(""),
    [toast, msg] = useState(""),
    [now, time] = useState(new Date()),
    [stats, stat] = useState<any>(),
    [tasks,setTasks] = useState<any[]>(boot.tasks),
    [dailyIssue,setDailyIssue] = useState(boot.dailyIssue||""),
    [fullScreen,setFullScreen]=useState(boot.fullScreen),
    [shortcuts,setShortcuts] = useState(boot.shortcuts),
    [at,setAt] = useState("08:00"),
    [file,setFile] = useState(""),
    [auto, login] = useState(boot.auto),
    [plugins, reg] = useState<any[]>(boot.plugins),
    [samples, feed] = useState(boot.samples),
    [errors, issues] = useState(boot.errors),
    [approvalIssue, setApprovalIssue] = useState(boot.approvalIssue || ""),
    [url, setUrl] = useState(""),
    [name, setName] = useState(""),
    [sorting, sort] = useState(false);
  const [workspace,setWorkspace]=useState<""|"plugins"|"developer"|"month"|"daily">("");
  const [detail,setDetail]=useState("");
  const [fromCenter,remember]=useState(false);
  const [quick,setQuick]=useState(()=>localStorage.getItem("flyos.quick")!=="off");
  const [icons,setIcons]=useState<Record<string,{target:string;previous?:string;icon?:string}>>({});
  const activity=useActivity();
  const mobileEnabled=plugins.some(p=>p.id==="flyos-mobile"&&p.active);
  const appearance=useCover(now,activity.runs.length>0,mobileEnabled);
  const [editPhone,setPhone]=useState(false);
  function openCenter(id=""){
    open(""); sort(false); setCharging(false);
    setDetail(id); setWorkspace("plugins");
  }
  function develop(id=""){
    remember(workspace==="plugins");
    open(""); sort(false); setCharging(false);
    setDetail(id); setWorkspace("developer");
  }
  function back(){
    if(workspace==="developer"&&fromCenter)openCenter(detail);
    else if(workspace==="plugins"&&detail)openCenter();
    else navigate(false);
  }
  function toggleQuick(){
    localStorage.setItem("flyos.quick",quick?"off":"on");
    setQuick(!quick);
    sort(false);
  }
  function editCover(phone=false) {
    setPhone(phone);
    if(appearance.ready)open("cover");else info(appearance.error||"正在读取插画设置");
  }
  const [taskOrder,saveTaskOrder]=useDisplayOrder("flyos.taskOrder");
  const [quotaCfg,saveQuota]=useQuotaSettings();
  const ai=plugins.find(p=>p.aiQuota);
  const [wallet,setWallet]=useState<any>(null);
  const [refreshNo,refreshWallet]=useState(0);
  const lastRefreshNo=useRef(0);
  const [walletEpoch,resetWallet]=useState(0);
  const queryWallet=ai?.active && plugins.some(p=>p.id==="deepseek"&&p.active)
    && (quotaCfg.visible||mobileEnabled) && !quotaCfg.manual && !quotaCfg.hidden.includes("deepseek");
  useEffect(()=>{
    if(!queryWallet){setWallet(null);return}
    let alive=true;
    const read=(background=true)=>call("wallet",{background}).then(b=>{if(alive)setWallet(b)}).catch(()=>{if(alive)setWallet({error:"余额刷新失败"})});
    read(refreshNo===lastRefreshNo.current);
    lastRefreshNo.current=refreshNo;
    const timer=setInterval(read,quotaCfg.interval*1000);
    return ()=>{alive=false;clearInterval(timer)};
  },[queryWallet,quotaCfg.interval,refreshNo,walletEpoch]);
  const quotaSamples=React.useMemo(()=>({...samples,wallet}),[samples,wallet]);
  useMobileQuota(quotaCfg,plugins,quotaSamples,now);
  useEffect(()=>{call("quotaInterval",ai?.active ? quotaCfg.interval : 90)},[ai?.active,quotaCfg.interval]);
  const noteTimer = useRef<any>(null),
    past = useRef<Config[]>([]),
    future = useRef<Config[]>([]);
  const entries = React.useMemo(()=>cfg.entries.map(t=>t.plugin==="flclash" && t.key==="quota" && t.name==="订阅用量" ? {...t,name:"FlClash 总览"} : t),[cfg.entries]),
    active = entries.find((e) => e.id === sel);
  const provider = (t: Entry) => plugins.find((p) => p.id === t.plugin);
  const widgetFor = (t: Entry) => provider(t)?.widgets.find(w => w.key === t.key);
  const apps = entries.filter(e => e.kind === "app" || widgetFor(e)?.template === "icon");
  const isHomework = (id,key) => id === "homework" && ["board","pending"].includes(key);
  const pins = entries.filter(e => !isHomework(e.plugin,e.key) && e.kind === "plugin" && widgetFor(e) && widgetFor(e).template !== "icon");
  type Side="left"|"right";
  const [layout,updateLayout]=useState(()=>{
    const oldLeft=localStorage.getItem("widgetsSide")==="left";
    const legacy=localStorage.getItem("homeWidget")||"";
    const defaults={homework:oldLeft?"right":"left",defaultSide:oldLeft?"left":"right",
      left:oldLeft?legacy:"homework",right:oldLeft?"homework":legacy,positions:{} as Record<string,string>};
    try{return {...defaults,...JSON.parse(localStorage.getItem("flyos.columns.v1")||"{}")}}catch{return defaults}
  });
  function setLayout(next){
    localStorage.setItem("flyos.columns.v1",JSON.stringify(next));
    updateLayout(next);
  }
  const sideOf=(id:string)=>id==="homework"?layout.homework:layout.positions[id]||layout.defaultSide;
  const home={id:"homework",name:"作业提醒",kind:"plugin"} as Entry;
  const editor={id:"builtin-notepad",name:"记事本",kind:"plugin"} as Entry;
  const columns=(["left","right"] as const).map(side=>{
    const tabs=ordered([home,...pins,editor].filter(t=>sideOf(t.id)===side),layout.tabOrder?.[side]||[],t=>t.id);
    const current=tabs.find(t=>t.id===layout[side])??tabs[0];
    const reorderTabs=(ids:string[])=>setLayout({...layout,[side]:current?.id,tabOrder:{...layout.tabOrder,[side]:ids}});
    return {side,tabs,current,reorderTabs,select:(id:string)=>setLayout({...layout,[side]:id}),
      surface:current===editor?<Notepad/>:current&&current!==home?<Plugin t={current} plugin={provider(current)} widget={widgetFor(current)} sample={samples[current.plugin!]}/>:null};
  });
  function placeWidget(p,w,side:Side|"off"){
    const hw=!p && w.key==="homework";
    const existing=!p?(hw?home:editor):entries.find(t=>t.plugin===p.id&&t.key===w.key);
    const entry:Entry=existing||{id:crypto.randomUUID(),kind:"plugin",name:w.name,plugin:p.id,key:w.key};
    const next={...layout,positions:{...layout.positions}};
    if(hw)next.homework=side;
    else if(!p)next.positions[editor.id]=side;
    else if(side==="off"){
      if(existing)change(entries.filter(t=>t!==existing));
    }else{
      if(!existing)change([...entries,entry]);
      next.positions[entry.id]=side;
    }
    if(side!=="off")next[side]=entry.id;
    setLayout(next);
  }
  const hasCharger = plugins.some((p) => p.sidebar);
  const network=plugins.find(p=>p.network);
  const audioEnabled=plugins.some(p=>p.audio && p.active);
  const maa=plugins.find(p=>p.id==="maa");
  const detailPages=plugins.filter(p=>p.active && p.detail && p.widgets?.some(w=>w.key===p.detail && w.template==="html"))
    .map(p=>({id:p.id,title:p.widgets.find(w=>w.key===p.detail)?.name||p.name}));
  const zoom=useDashboardZoom();
  usePointerScroll();
  const rail=useRail({plugins,quick,navigate,modal,settings:openCenter});
  function navigate(value: any) {
    setWorkspace("");
    setDetail("");
    open("");
    sort(false);
    setCharging(value);
  }
  useEffect(() => {
    if(charging==="maa"){if(!maa?.active)setCharging(false);return}
    if(charging==="audio"){if(!audioEnabled)setCharging(false);return}
    if(typeof charging==="string" && charging.startsWith("plugin:")){
      if(!detailPages.some(p=>"plugin:"+p.id===charging))setCharging(false);
      return;
    }
    if (charging==="network" ? !network?.active : !hasCharger) setCharging(false);
  }, [maa?.active,hasCharger,network?.active,charging,audioEnabled,plugins]);
  function info(s) {
    msg(s);
    clearTimeout(noteTimer.current);
    noteTimer.current = setTimeout(() => msg(""), 3000);
  }
  function change(next: Entry[]) {
    past.current = [...past.current.slice(-24), cfg];
    future.current = [];
    setCfg({ version: 2, entries: next });
  }
  function undo(redo = false) {
    const a = redo ? future : past,
      b = redo ? past : future;
    if (!a.current.length) return;
    b.current.push(cfg);
    setCfg(a.current.pop()!);
    open("");
  }
  function patch(t, values) {
    change(entries.map((x) => (x === t ? { ...t, ...values } : x)));
  }
  function remove(t) {
    change(entries.filter((x) => x !== t));
    open("");
    info("已移除 · Ctrl + Z 撤销");
  }
  function modal(p, t?: Entry) {
    if(p==="daily"||p==="month"){
      open(""); sort(false); setCharging(false); setDetail(""); setWorkspace(p);
      return;
    }
    if(p==="plugins")return openCenter();
    if(p==="developer")return develop();
    if(p==="quota")return openCenter("ai-quota");
    if(p==="cover")return editCover();
    if(!quick&&["addQuick","search"].includes(p))return openCenter(":quick");
    if(p==="refreshQuota"){
      const sources=plugins.filter(a=>a.active && a.quotaSource && !quotaCfg.hidden.includes(a.id) &&
        a.id!=="deepseek");
      if(queryWallet)refreshWallet(n=>n+1);
      for(const a of sources)call("refresh",a.id);
      info(sources.length||queryWallet?"正在刷新 AI 额度":"没有可刷新的自动来源");
      return;
    }
    select(t?.id || "");
    open(p);
    search("");
    setName(t?.name || "");
    setUrl(t?.target || "");
  }
  function add(a) {
    change([...entries, { id: crypto.randomUUID(), kind: "app", ...a }]);
    open("");
    info("已添加 " + a.name);
  }
  async function addApp(path?: string) {
    const a = await call("add", path);
    if (!a) return;
    if (a.plugin) modal("library");
    else add(a);
  }
  function launch(t) {
    if (t.kind === "app") call("open", t.target);
    else if (provider(t)?.active && provider(t).launch)
      call("plugin", t.plugin);
    else modal("item", t);
  }
  // Resolve missing artwork on older shortcuts without rewriting their saved
  // target, user-selected icon, or undo history.
  useEffect(()=>{
    let live=true;
    async function load(){
      for (const entry of entries){
        if(!live)return;
        const {target,icon:previous}=entry;
        const cache=icons[entry.id];
        if(entry.kind!=="app"||!target||!/\.(exe|lnk|app)$/i.test(target)||
          previous&&(!/\.lnk$/i.test(target)||previous.length>131072)||
          cache?.target===target&&cache.previous===previous)continue;
        const icon=await call("appIcon",{target,previous}).catch(()=>undefined);
        if(live)setIcons(before=>({...before,[entry.id]:{target,previous,icon}}));
      }
    }
    if(quick&&!boot.sandbox)void load();
    return ()=>{live=false};
  },[entries,quick]);
  const illustrated=apps.map(a=>{
    const cache=icons[a.id];
    const image=cache&&cache.target===a.target&&cache.previous===a.icon?cache.icon:null;
    return {...a,icon:image||a.icon||provider(a)?.icon};
  });
  const quickList=JSON.stringify((quick?apps.slice(0,9):[]).map(({id,name})=>({id,name})));
  useEffect(()=>{call("quickItems",JSON.parse(quickList))},[quickList]);
  const shortcutHandler=useRef((id:string)=>{});
  shortcutHandler.current=(id)=>{
    const item=apps.find(t=>t.id===id);
    if(item && shortcuts && quick)launch(item);
  };
  function reorder(i, j) {
    if(!apps[i]||!apps[j]||i===j)return;
    const sorted=moved(apps,i,j);
    const appSet=new Set(apps);
    let index=0;
    change(entries.map(t=>appSet.has(t)?sorted[index++]:t));
  }
  function locationFor(p,w) {
    if (p.sidebar && w.key==="stations") return "rail";
    if (p.aiQuota) return "quota";
    return w.template==="icon"?"launch":"slot";
  }
  function library() {
    const groups = [
      {id:"rail",label:"左侧栏",Icon:PanelLeft},
      {id:"launch",label:"底部 · 快速启动",Icon:AppWindow},
      {id:"quota",label:"右上 · AI 额度",Icon:PanelRight},
    ];
    const choices=[{p:null as any,w:{name:"学习通作业提醒",key:"homework"} as any,entry:home},{p:null,w:{name:"记事本",key:"notepad"} as any,entry:editor}];
    const rows: {place:string; key:string; name:string; terms:string; action:string; run:()=>void}[]=[];
    for(const d of detailPages) rows.push({place:"rail",key:"plugin:"+d.id,name:d.title,terms:"DDNS 子域名 DNS 状态 只读",action:"打开",run:()=>navigate("plugin:"+d.id)});
    for(const p of plugins.filter(p=>p.active)){
      if(p.audio) rows.push({place:"rail",key:p.id+"/sidebar",name:p.name,terms:"耳机 声音 麦克风 音量",action:"打开",run:()=>navigate("audio")});
      if(p.id==="maa" && p.active) rows.push({place:"rail",key:"maa/sidebar",name:p.name,terms:"明日方舟 MuMu",action:"打开",run:()=>navigate("maa")});
      if(p.network) rows.push({place:"rail",key:p.id+"/sidebar",name:p.name,terms:"网络",action:"打开",run:()=>navigate("network")});
      for(const w of p.widgets){
        if(p.id==="homework" && w.key==="pending")continue;
        if(ai && isQuotaSource(p,w))continue;
        if(isHomework(p.id,w.key))continue;
        const place=locationFor(p,w);
        const entry=entries.find(t=>t.plugin===p.id && t.key===w.key);
        if(place==="slot"){choices.push({p,w,entry});continue}
        const action=place==="rail"?"打开":place==="quota"?(quotaCfg.visible?"配置":"添加"):entry?"已添加":"添加";
        rows.push({place,key:p.id+"/"+w.key,name:w.name,
          terms:[p.name,w.name,p.aiQuota?plugins.filter(q=>q.quotaSource).map(q=>q.name).join(" ")+" 周额度":""].join(" "),action,run:()=>view(p,w)});
      }
    }
    const term=query.trim().toLowerCase();
    const rank=new Map(columns.flatMap(c=>c.tabs).map((t,i)=>[t.id,i]));
    const visibleChoices=choices.sort((a,b)=>(rank.get(a.entry?.id)??Infinity)-(rank.get(b.entry?.id)??Infinity)).filter(({p,w,entry})=>[p?.name,w.name,entry?.name,entry===editor?"文本文档 TXT Notepad":"", "首页 左栏 右栏"].join(" ").toLowerCase().includes(term));
    const sections=groups.map(({id,label,Icon})=>{
      const visible=rows.filter(r=>r.place===id && (label+" "+r.name+" "+r.terms).toLowerCase().includes(term));
      if(!visible.length)return null;
      return <section key={id} className="widgetGroup" aria-label={label}>
        <h3><Icon size={16}/>{label}</h3>
        {visible.map(row=><button key={row.key} onClick={row.run} className="widgetChoice">
          <span>{row.name}</span>
          <small>{row.action==="添加"?<Plus/>:row.action==="已添加"?<Check/>:null}{row.action}</small>
        </button>)}
      </section>;
    });
    return <>
      {!!visibleChoices.length&&<section className="widgetGroup columnPicker">
        <h3><Columns3 size={16}/>首页布局</h3>
        <div className="slotPreview">{columns.map(({side,tabs,current})=>
          <div key={side}><small>{side==="left"?"左栏":"右栏"}{tabs.length>1?" · "+tabs.length+" 项":""}</small>
            <b title={current?.name}>{current?.name||"留空"}</b></div>)}</div>
        <p>选择位置后自动保存。长按同栏组件拖动排序，点击首页标签切换。</p>
        {visibleChoices.map(({p,w,entry})=>{
          const at=entry?sideOf(entry.id):"off";
          const col=columns.find(c=>c.side===at);
          const drag=col&&col.tabs.length>1&&!term?holdSort(entry.id,"y",col.reorderTabs,at):{};
          return <div {...drag} className="placeRow" key={(p?.id||"home")+"/"+w.key}>
            <span title={p?.name}>{entry?.id==="homework"?w.name:entry?.name||w.name}</span>
            <div data-no-sort>{(["left","right","off"] as const).map((side,i)=>{
              const label=["左栏","右栏","隐藏"][i];
              return <button key={side} aria-label={w.name+" · "+label} aria-pressed={at===side}
                onClick={()=>placeWidget(p,w,side)}>{label}</button>
            })}</div>
          </div>
        })}
        <button className="primary" onClick={()=>navigate(false)}><Check/>完成</button>
      </section>}
      {sections.some(Boolean)?sections:visibleChoices.length?null:<small className="noWidgets">{term?"没有匹配的组件或位置":"暂无可用组件，请先启用插件"}</small>}
      <button className="manageLibrary" onClick={()=>modal("plugins")}><Blocks/>管理与导入插件<ChevronRight/></button>
    </>;
  }
  function view(p, w) {
    if (isHomework(p.id,w.key)) {
      navigate(false);
      call("refresh",p.id);
      return;
    }
    const place=locationFor(p,w);
    if (place==="rail") {
      navigate(true);
      return;
    }
    const old = entries.find((t) => t.plugin === p.id && t.key === w.key);
    const entry: Entry = old || {
      id: crypto.randomUUID(),
      kind: "plugin",
      plugin: p.id,
      key: w.key,
      name: w.name,
    };
    navigate(false);
    if(place==="launch"&&!quick){openCenter(":quick");info("请先启用快速启动");return;}
    if (!old && place==="launch")
      change([...entries, entry]);
    if (place==="quota") {
      if(!quotaCfg.visible){
        saveQuota({...quotaCfg,visible:true});
        info("已将 AI 额度添加到右上角");
      }else modal("quota");
      return;
    }
    if (place==="launch") {
      open("");
      info("已在快速启动中显示");
      return;
    }
    placeWidget(p,w,"right");
    info(old ? "已切换到该组件" : "已添加到首页");
  }
  useEffect(() => {
    const error = (e: any) => {
      info(e.reason?.message || "操作失败");
      e.preventDefault();
    };
    window.addEventListener("unhandledrejection", error);
    bridge.on((e) => {
      if(e.widgetHome)navigate(false);
      if(e.walletInvalidated){setWallet(null);resetWallet(n=>n+1)}
      if(e.walletRead)setWallet(e.walletRead);
      if (e.quick)shortcutHandler.current(e.quick);
      if (e.tasks)setTasks(e.tasks);
      if (typeof e.dailyIssue==="string")setDailyIssue(e.dailyIssue);
      if (typeof e.fullScreen==="boolean")setFullScreen(e.fullScreen);
      if (typeof e.shortcuts==="boolean")setShortcuts(e.shortcuts);
      if (e.plugins) {
        reg(e.plugins);
        issues(e.errors);
        setApprovalIssue(e.approvalIssue || "");
      }
      if (e.sample) feed((v) => ({ ...v, [e.sample]: e.data }));
    });
    let old;
    async function sample() {
      const s = await call("stats");
      if (old && old[1] !== s.cpu[1])
        s.percent = clamp(
          Math.round(100 * (1 - (s.cpu[0] - old[0]) / (s.cpu[1] - old[1]))),
          0,
          100,
        );
      old = s.cpu;
      stat(s);
    }
    sample();
    const a = setInterval(() => time(new Date()), 1000),
      b = setInterval(sample, 3000);
    return () => {
      clearInterval(a);
      clearInterval(b);
    };
  }, []);
  useEffect(() => {
    if (layoutIssue) return;
    call("save", cfg).catch(() => setLayoutIssue(true));
  }, [cfg, layoutIssue]);

  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.defaultPrevented||document.querySelector("dialog:modal"))return;
      if (e.key === "Escape") {
        if(panel)open("");
        else if(workspace)back();
        else setCharging(false);
        sort(false);
        return;
      }
      if (
        (e.target as HTMLElement).closest("input,textarea,select") ||
        !e.ctrlKey
      )
        return;
      const k = e.key.toLowerCase();
      if (k === "e") {
        if(quick){navigate(false);sort(!sorting);}
        else openCenter(":quick");
      } else if (k === "k") modal("search");
      else if (k === "z") undo(e.shiftKey);
      else if (k === "y") undo(true);
      else if (k === "a" && e.shiftKey) modal("addQuick");
      else if (k === "w" && e.shiftKey) modal("library");
      else return;
      e.preventDefault();
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  const titles = {
    cover: "首页插画",
    month: "本月日历",
    library: "配置小组件",
    settings: "设置",
    rail: "配置侧边栏",
    daily: "每日任务",
    item: active?.name,
    widget: active?.name,
    search: "快速启动",
    addQuick: "添加到快速启动",
    url: "添加网址",
  };
  const quickActions = <>
    <button onClick={()=>addApp()}><AppWindow/>添加应用或文件</button>
    <button onClick={async()=>{const a=await call("addFolder"); if(a) add(a)}}><FolderOpen/>添加文件夹</button>
    <button onClick={()=>modal("url")}><Globe/>添加网址</button>
  </>;
  const quickSettings=<div className="quickSettings">
    <h3>快捷项 · {apps.length}</h3>
    {quickActions}
    <button disabled={!quick} onClick={()=>{navigate(false);sort(true);}}><Pencil/>编辑快捷启动</button>
    <button disabled={!quick} onClick={async()=>setShortcuts(await call("shortcuts",!shortcuts))}>
      <AppWindow/>全局快速启动<small>{shortcuts?"已开启":"已关闭"}</small>
    </button>
    <small>按住 Alt，在 1 秒内连按两次同一个数字打开，Esc 取消。停用插件后保留所有快捷项。</small>
    {illustrated.map((item,i)=><div key={item.id} className="quickEntry">
      <button onClick={()=>modal("item",apps[i])}>
        {item.icon?<img alt="" src={item.icon}/>:<AppWindow/>}<span>{item.name}</span>
      </button>
      <button disabled={!i} aria-label={"上移 "+item.name} onClick={()=>reorder(i,i-1)}><ArrowUp/></button>
      <button disabled={i===apps.length-1} aria-label={"下移 "+item.name} onClick={()=>reorder(i,i+1)}><ArrowDown/></button>
    </div>)}
  </div>;
  const automaticTasks=(
    <>
      <small>按本机时间每天启动一次。看板隐藏到托盘后仍会运行，退出或休眠期间错过的任务不会补跑。</small>
      {dailyIssue ? (
        <>
          <p role="alert">{dailyIssue}</p>
          <button onClick={async()=>{await call("dailyRetry");info("已重新读取每日任务")}}>
            <RefreshCw/>重新读取每日任务
          </button>
        </>
      ) : (
        <>
          <button onClick={async()=>{const path=await call("dailyPick");if(path)setFile(path)}}>
            <FolderOpen/>选择程序或脚本
          </button>
          {file && <small>{file}</small>}
          <input type="time" aria-label="每日启动时间" value={at} onChange={e=>setAt(e.target.value)}/>
          <button disabled={!file||!at} className="primary" onClick={async()=>{
            await call("dailyEdit",{op:"add",target:file,at});setFile("");info("已添加每日任务");
          }}><Plus/>添加每日任务</button>
          {!tasks.length && <small>暂无任务</small>}
        </>
      )}
      {dailyIssue&&tasks.length>0&&<small>下方为上次成功读取的配置，恢复前暂停调度和编辑。</small>}
      {tasks.length>1&&<small>长按任务名称拖动排序，仅调整显示顺序。</small>}
      {ordered(tasks,taskOrder,t=>t.id).map(t=><section {...holdSort(t.id,"y",saveTaskOrder)} key={t.id} className="dailyTask">
        <strong>{t.target.split(/[\\/]/).pop()}</strong>
        <small>{t.target}</small>
        <div className="line" data-no-sort>
          <input type="time" disabled={!!dailyIssue} aria-label="调整时间" value={t.at} onChange={e=>{
            if(e.target.value)call("dailyEdit",{op:"time",id:t.id,at:e.target.value})
          }}/>
          <button disabled={!!dailyIssue} onClick={()=>call("dailyEdit",{op:"toggle",id:t.id})}>{t.enabled?"暂停":"启用"}</button>
          <button title="删除任务" disabled={!!dailyIssue} onClick={()=>call("dailyEdit",{op:"delete",id:t.id})}><Trash2/></button>
        </div>
        <small>{t.enabled?"每日 "+t.at:"已暂停"}{t.last?" · "+t.last+" "+t.status:""}</small>
      </section>)}
    </>
  );
  const current:RailPage=workspace==="month"||workspace==="daily"?workspace:workspace==="developer"?"developer":detail==="flyos-mobile"?"mobile":
    detail&&rail.items.some(r=>r.plugin===detail&&r.optional)?`plugin:${detail}`:"plugins";
  return (
    <main
      className="paperHome"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const f = e.dataTransfer.files[0];
        if (f && panel!=="cover" && quick && !workspace) addApp(bridge.path(f));
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        if (!panel&&!workspace) modal("settings");
      }}
    >
      <div className="workspace">
        <div className="paperRoot workspaceRail" style={{zoom}}><div className="linear">
          <SideRail rail={rail} current={workspace?current:charging} home={()=>navigate(false)} settings={()=>modal("settings")}/>
        </div></div>
        {workspace?<div className="workspaceContent">
          {workspace==="month"||workspace==="daily"?
            <AgendaCenter page={workspace} now={now} tasks={tasks} dailyIssue={dailyIssue}
              homework={plugins.some(p=>p.id==="homework"&&p.active)?samples.homework:null}
              openPage={modal} home={()=>navigate(false)} automation={automaticTasks}/>:
            workspace==="developer"?<DeveloperCenter initialId={detail||undefined} onBack={back}/>:
            <PluginCenter plugins={plugins} activeId={detail} select={openCenter} home={()=>navigate(false)}
              modal={modal} develop={develop} info={info} rail={rail} activity={activity}
              errors={errors} approvalIssue={approvalIssue} pluginRoot={boot.pluginRoot} quick={quick} toggleQuick={toggleQuick}
              sandbox={boot.sandbox} quickSettings={quickSettings}
              launch={plugin=>plugin.sidebar?navigate(true):launch({kind:"plugin",plugin:plugin.id})}
              mobileSettings={<MobileSettings now={now.getTime()} sandbox={boot.sandbox}>
                <ShareCover appearance={appearance} edit={()=>editCover(true)}/>
              </MobileSettings>}
              quotaSettings={<QuotaSettings cfg={quotaCfg} plugins={plugins} samples={quotaSamples} modal={modal}
                save={next=>{saveQuota(next);info("AI 额度设置已保存")}}/>}
            />}
        </div>:<Paper
        zoom={zoom} quick={quick} sandbox={boot.sandbox}
        tasks={tasks} dailyIssue={dailyIssue} charging={typeof charging==="string" && charging.startsWith("plugin:") && detailPages.some(p=>"plugin:"+p.id===charging) ? charging : charging==="maa"?(maa?.active?"maa":false):charging==="audio"?(audioEnabled?"audio":false):charging==="network" ? (network?.active?"network":false) : charging && hasCharger}
        shortcuts={shortcuts}
        hasCharger={hasCharger}
        navigate={navigate}
        now={now}
        stats={stats}
        samples={samples}
        plugins={plugins}
        quotaPanel={<QuotaPanel cfg={quotaCfg} plugins={plugins} samples={quotaSamples} modal={modal} now={now}/>}
        columns={columns}
        cover={appearance.cover}
        apps={illustrated}
        modal={modal}
        launch={launch}
        hideKey={boot.hideKey}
        hide={() => call("hide")}
        reorder={reorder}
        panel={panel}
        sorting={sorting}
        sort={sort}
      />}
      </div>
      <ActivityIsland {...activity} plugins={plugins} onOpen={id=>{
        const link=rail.items.find(item=>item.plugin===id);
        if(link)link.run();else if(plugins.some(p=>p.id===id))openCenter(id);else modal("daily");
      }}/>
      {panel && (
        <div
          className="overlay"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) open("");
          }}
        >
          <aside className={panel === "widget" ? "detail" : panel==="cover"?"coverSheet":panel==="settings"?"settingsSheet":""}>
            <header>
              {titles[panel]}
              <button aria-label="关闭" onClick={() => open("")}>
                <X />
              </button>
            </header>
            {panel==="rail" && <RailSettings rail={rail} done={()=>workspace?open(""):modal("settings")}/>}
            {panel === "addQuick" && quickActions}
            {["library", "search"].includes(panel) && (
              <input
                autoFocus
                placeholder={panel==="library"?"搜索组件或位置":"搜索名称"}
                value={query}
                onChange={(e) => search(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && panel === "search") {
                    const a = apps.find((a) =>
                      a.name.toLowerCase().includes(query.toLowerCase()),
                    );
                    if (a) {
                      launch(a);
                      open("");
                    }
                  }
                }}
              />
            )}
            {panel==="cover" && <CoverEditor appearance={appearance} phone={editPhone}
              cancel={()=>editPhone?open(""):modal("settings")} save={async value=>{
                await appearance.save(value);
                if(editPhone)open("");else navigate(false);
                info("首页插画已保存");
              }}/>}
            {panel === "search" &&
              illustrated
                .filter((a) =>
                  a.name.toLowerCase().includes(query.toLowerCase()),
                )
                .map((t) => (
                  <button
                    key={t.id}
                    onClick={() => {
                      launch(t);
                      open("");
                    }}
                  >
                    {t.icon?<img width="20" height="20" src={t.icon} alt=""/>:<AppWindow/>}
                    {t.name}
                    <ArrowUpRight />
                  </button>
                ))}

            {panel === "library" && library()}
            {panel === "widget" && active && (
              <>
                <div className="content">
                  <Plugin
                    t={active}
                    plugin={provider(active)}
                    widget={provider(active)?.widgets.find(
                      (w) => w.key === active.key,
                    )}
                    sample={samples[active.plugin!]}
                  />
                </div>
                <button onClick={() => call("refresh", active.plugin)}>
                  <RefreshCw />
                  刷新数据
                </button>
                {provider(active)?.sidebar ? (
                  <button onClick={()=>navigate(true)}><ArrowUpRight/>打开充电站监控</button>
                ) : provider(active)?.launch && (
                  <button onClick={() => launch(active)}>
                    <ArrowUpRight />
                    打开应用
                  </button>
                )}
                <button onClick={() => {remove(active);}}>
                  <Trash2 />从首页移除
                </button>
                <button onClick={() => modal("library")}>
                  <LayoutGrid />
                  返回小组件
                </button>
              </>
            )}
            {panel === "settings" && (
              <>
                <h3>首页</h3>
                <button onClick={()=>modal("cover")}><ImagePlus/>首页插画<small>{appearance.theme.automatic?"按情景切换":appearance.cover?"重新裁剪":"默认山景"}</small></button>
                <button onClick={()=>modal("library")}><LayoutGrid/>配置小组件<ChevronRight/></button>
                <button onClick={()=>modal("rail")}><PanelLeft/>配置侧边栏<ChevronRight/></button>
                <button onClick={()=>call("fullscreen")}><Monitor/>全屏显示<small>F11 · {fullScreen?"已开启":"已关闭"}</small></button>
                <button onClick={()=>navigate(false)}><LayoutGrid/>显示小组件首页<small>Ctrl + Win + Alt</small></button>
                <h3>系统与插件</h3>
                <button onClick={()=>modal("plugins")}><Blocks/>插件管理<ChevronRight/></button>
                <button onClick={()=>modal("developer")}><CodeXml/>开发者中心<ChevronRight/></button>
                <button onClick={()=>modal("daily")}><CalendarClock/>每日任务{dailyIssue&&<small>配置异常，调度已暂停</small>}<ChevronRight/></button>
                {!boot.sandbox&&<>
                  <button onClick={()=>call("testNotice")}><Bell/>测试右上角通知</button>
                  <button onClick={async()=>login(await call("login",!auto))}><Monitor/>登录后自动启动<small>{auto?"已开启":"已关闭"}</small></button>
                </>}
                <button onClick={()=>{open("");call("hide")}}><Minus/>隐藏到托盘<small>{boot.hideKey||"快捷键被占用"}</small></button>
                <button className="quitFly" onClick={()=>call("quit")}><Power/>退出 flyOS</button>
              </>
            )}
            {panel === "url" && (
              <>
                <input
                  autoFocus
                  placeholder="名称"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
                <input
                  placeholder="https://"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
                <button
                  onClick={() => {
                    try {
                      const u = new URL(url);
                      if (!["http:", "https:"].includes(u.protocol))
                        throw Error();
                      add({ name: name.trim() || u.hostname, target: u.href });
                    } catch {
                      info("请输入有效的 HTTP 或 HTTPS 网址");
                    }
                  }}
                >
                  添加
                </button>
              </>
            )}
            {panel === "item" && active && (
              <>
                <button
                  onClick={() => {
                    open("");
                    launch(active);
                  }}
                >
                  <ArrowUpRight />
                  打开
                </button>
                <input
                  aria-label="名称"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && name.trim()) {
                      patch(active, { name: name.trim() });
                      open("");
                    }
                  }}
                />
                <button
                  disabled={!name.trim()}
                  onClick={() => {
                    patch(active, { name: name.trim() });
                    open("");
                  }}
                >
                  <Check />
                  保存名称
                </button>
                <button
                  onClick={async () => {
                    const icon = await call("image");
                    if (icon) patch(active, { icon });
                  }}
                >
                  <Image />
                  更换图标
                </button>
                {active.kind==="app"&&active.target&&!boot.sandbox&&/\.(exe|lnk|app)$/i.test(active.target)&&
                  <button onClick={async()=>{
                    const icon=await call("appIcon",active.target);
                    if(icon){patch(active,{icon});info("已更新应用图标");}
                    else info("未找到可用图标，已保留原图标");
                  }}><RefreshCw/>重新提取应用图标</button>}
                <button onClick={() => remove(active)}>
                  <Trash2 />
                  移除快捷入口
                </button>
              </>
            )}
          </aside>
        </div>
      )}
      {toast ? <div className="toast">{toast}</div> : layoutIssue && <div className="toast" role="alert">
        {boot.layoutIssue ? "未能读取原桌面布局。" : "桌面布局保存失败。"}
        当前改动仅临时保留，请检查 desktop.json 的内容和占用情况。
        <button onClick={() => location.reload()}>放弃临时改动并重新加载</button>
      </div>}
    </main>
  );
}
call("init").then((boot) =>
  createRoot(document.getElementById("root")!).render(<Desk boot={boot} />),
);
