import React, {useEffect, useRef, useState} from "react";
import {
  AppWindow, ArrowLeft, ArrowUpRight, Bell, Blocks, BookOpen, ChartNoAxesColumn, ChevronRight,
  Clipboard, CodeXml, FolderOpen, Gamepad2, Globe, Headphones, LayoutGrid, PanelLeft,
  Pin, PinOff, Plus, Power, RefreshCw, Search, ShieldAlert, Smartphone, Sparkles, Terminal, Upload, X, Zap,
} from "lucide-react";
import {filterPlugins} from "./desktop-model.mjs";
import {DisableDialog, useActivity} from "./activity";
import {useRail} from "./rail";
import "./plugins.css";

const call=(op:string,arg?:unknown)=>(window as any).fly.call(op,arg);
const groups=["系统工具","人工智能","生活与学习","网络与设备","游戏","其他插件"];
const metadata:Record<string,[number,typeof Blocks,string]>= {
  ":quick":[0, AppWindow, "从桌面底栏、搜索和全局快捷键打开程序、文件与网址。"],
  "flyos-mobile":[0, Smartphone, "配置手机看板，共享插画和组件，配对或撤销设备。"],
  "ai-quota":[1, ChartNoAxesColumn, "汇总各来源的剩余额度，设置刷新间隔和提醒阈值。"],
  codex:[1,Terminal,"读取本机额度记录，设置电脑上的对话完成通知。"],
  deepseek:[1,Sparkles,"查看 DeepSeek 周额度、用量和任务提醒。"],
  homework:[2,BookOpen,"按课程查看待交作业、截止时间和同步状态。"],
  "charger-monitor":[2,Zap,"查看关注站点的空位变化，开始或结束排队。"],
  "dorm-ddns":[3,Globe,"查看域名同步、记录状态和最近一次成功时间。"],
  flclash:[3,Globe,"查看订阅用量、连接数和流量概况。"],
  soundswitch:[3,Headphones,"查看音频设备及电脑端音频控制的可用状态。"],
  maa:[4,Gamepad2,"管理明日方舟任务队列，查看进度、历史和战报。"],
};
function present(plugin) {
  const [category,Icon,summary] = Object.hasOwn(metadata,plugin.id)
    ? metadata[plugin.id]
    : [5, Blocks, plugin.description || (plugin.detail?"提供独立详情页和首页组件。":"在首页显示插件数据，查看或调整组件位置。")];
  return {...plugin, Icon, category:groups[category], summary};
}
function badge(p) {
  return p.approvalUnavailable?"授权暂不可读":p.updating?"更新中":p.runtimePending?"复核中":p.nativeMismatch?"需更新插件":p.active?"已启用":p.invalid?"校验失败":p.problem?"需要授权":"已停用";
}
function PluginIcon({plugin:p}) {
  const Icon=p.Icon;
  return <i className="pluginIcon">{p.icon?<img src={p.icon} alt=""/>:<Icon/>}</i>;
}
type Props={
  plugins:any[]; activeId?:string; select:(id?:string)=>void; home:()=>void;
  modal:(name:string)=>void; develop:(id?:string)=>void; info:(message:string)=>void;
  rail:ReturnType<typeof useRail>; activity:ReturnType<typeof useActivity>;
  errors:string[]; approvalIssue?:string; pluginRoot:string; quick:boolean; toggleQuick:()=>void; sandbox:boolean;
  quickSettings:React.ReactNode; mobileSettings:React.ReactNode; quotaSettings:React.ReactNode;
  launch:(plugin:any)=>void;
};

export function PluginCenter({
  plugins,activeId,select,home,modal,develop,info,rail,activity,errors,approvalIssue,pluginRoot,quick,toggleQuick,
  sandbox,quickSettings,mobileSettings,quotaSettings,launch,
}:Props) {
  const [reading,setReading]=useState(false);
  const problems=errors?.filter(error=>error!==approvalIssue)??[];
  async function retryApprovals(){
    setReading(true);
    try{await call("retryApprovals");info("已重新读取插件授权");}
    catch{info("仍无法读取授权，请检查文件后再试");}
    finally{setReading(false)}
  }
  const [query,search]=useState("");
  const [category,group]=useState("");
  const [state,filter]=useState("");
  const [working,pending]=useState<string[]>([]);
  const [confirm,ask]=useState<ReturnType<typeof useActivity>["runs"][number]>();
  const surface=useRef<HTMLDivElement>(null);
  const lastPosition=useRef(0);
  const catalog=[{id:":quick",name:"快速启动",version:"内置",active:quick,widgets:[]},...plugins].map(present);
  const target=catalog.find(p=>p.id===activeId);
  const shown=filterPlugins(catalog,query,category,state);
  const confirmed=catalog.find(p=>p.id===confirm?.id&&p.active);
  const currentRun=activity.runs.find(r=>r.id===confirm?.id);
  const railEntry=rail.items.find(item=>item.plugin===target?.id);
  const pinned=railEntry&&rail.pinned(railEntry);
  const activeTask=activity.runs.find(r=>r.id===target?.id);

  useEffect(()=>{
    if(surface.current)surface.current.scrollTop=activeId ? 0 : lastPosition.current;
  },[activeId]);
  useEffect(()=>{if (confirm&&!confirmed) ask(undefined);},[confirm,confirmed]);
  async function toggle(p,mode:"idle"|"now"|"after"="idle") {
    if(working.includes(p.id))return;
    if(p.id===":quick"){toggleQuick();return;}
    pending(ids=>[...ids,p.id]);
    if(mode!=="idle"){
      ask(undefined);
      info(mode==="now"?"已请求中止，等待任务确认":"正在等待现有任务完成");
    }
    try {
      if (!p.active) {await call("toggle",p.id);return;}
      const run=await call("disablePlugin",{id:p.id,mode});
      if (run&&mode==="idle") ask(run);
      else if (mode!=="idle") info(p.name+" 已停用");
    } catch(e) {
      info(e.message||"插件操作失败");
    } finally {pending(ids=>ids.filter(id=>id!==p.id));}
  }
  function toggleButton(p){
    if(p.nativeMismatch)return <button className="pluginSwitch primary" disabled={p.approvalUnavailable||p.updating}
      aria-label={"修复 "+p.name} onClick={()=>develop(p.id)}><CodeXml/>修复</button>;
    const run=activity.runs.find(r=>r.id===p.id);
    const action=p.approvalUnavailable?"等待恢复":p.updating?"更新中":p.runtimePending?"复核中":run?.stopping==="now"?"正在中止":run?.stopping==="after"?"完成后停用":
      working.includes(p.id)?"处理中…":p.invalid?"校验失败":p.active?"停用":p.problem?"重新授权":"启用";
    return <button className={p.active?"pluginSwitch":"pluginSwitch primary"}
      disabled={p.approvalUnavailable||p.runtimePending||p.updating||p.invalid||working.includes(p.id)||!!run?.stopping} aria-label={action+" "+p.name}
      onClick={()=>toggle(p)}><Power/>{action}</button>;
  }
  function clear(){search("");group("");filter("");}
  return <div className="pluginShelf" ref={surface}>
    <div className="pluginWrap">
      <nav className="pluginBar" aria-label="插件导航">
        <button onClick={()=>target?select():home()}><ArrowLeft/>{target?"插件管理":"工作台"}</button>
        {sandbox&&<span className="sandboxLabel">开发沙盒</span>}
        <div className="pluginActions">
          {target
            ? target.id!==":quick"&&<button onClick={()=>develop(target.id)}><CodeXml/>调试与诊断</button>
            : <>
              <button onClick={()=>develop()}><CodeXml/>开发者中心</button>
              <button title={pluginRoot} onClick={()=>call("folder")}><FolderOpen/>插件目录</button>
              <button className="primary" disabled={!!approvalIssue} onClick={()=>call("import")}><Upload/>导入插件文件夹</button>
            </>}
        </div>
      </nav>
      {approvalIssue&&<div className="pluginAlert" role="alert">
        <ShieldAlert/><span>{approvalIssue}</span>
        <button disabled={reading} onClick={retryApprovals}><RefreshCw/>{reading?"读取中…":"重新读取授权"}</button>
      </div>}
      {target?<div className="pluginView" key={target.id}>
        <section className="pluginIdentity">
          <PluginIcon plugin={target}/>
          <div><h1>{target.name}</h1><small>{badge(target)} · {target.category} · {target.version}</small></div>
          {toggleButton(target)}
        </section>
        <p>{target.summary}</p>
        {target.problem&&<div className="pluginAlert" role="alert"><ShieldAlert/>{target.problem}</div>}
        {target.canRevoke&&<button onClick={()=>call("revokeMaa")}><ShieldAlert/>停用 MAA 并撤销旧授权</button>}
        {activeTask&&<div className="detailRun">{activeTask.title} · {activeTask.waiting} 项等待</div>}
        <div className="pluginDetails">
          <div className="pluginControls">
            {target.id!==":quick"&&<dl>
              <div><dt>插件 ID</dt><dd>{target.id}</dd></div>
              <div><dt>数据源</dt><dd>{{python:"Python",http:"本机 HTTP",static:"内置数据"}[target.source]||"未识别"}</dd></div>
            </dl>}
            {railEntry&&<>
              <button onClick={()=>rail.toggle(railEntry.id)} aria-pressed={!!pinned}>
                {pinned?<PinOff/>:<Pin/>}{pinned?"取消固定":"固定到侧边栏"}
              </button>
              {target.id!==":quick"&&!railEntry.optional&&<button onClick={railEntry.run}>
                <ArrowUpRight/>打开插件页面
              </button>}
            </>}
            {target.id!==":quick"&&target.active&&<>
              {target.launch&&<button onClick={()=>launch(target)}><AppWindow/>打开应用</button>}
              <button disabled={!!activeTask?.stopping} onClick={async()=>{
                if(target.aiQuota)return modal("refreshQuota");
                const result=await call("refresh",target.id);
                info(result?.ok===false?(result.error||"刷新失败"):"已请求刷新");
              }}><RefreshCw/>刷新数据</button>
              <button onClick={()=>modal("library")}><LayoutGrid/>配置小组件</button>
            </>}
            <button onClick={()=>modal("rail")}><PanelLeft/>管理侧边栏</button>
            <small>停用后隐藏入口，保留偏好和排序。取消固定不影响运行。</small>
          </div>
          <div className="pluginOptions">
            {target.id===":quick"?quickSettings:<>
              {!target.active&&!target.approvalUnavailable&&!target.nativeMismatch&&<div className="pluginBlank"><Power/>
                <strong>{target.runtimePending?"正在复核插件目录和运行文件":target.updating?"正在验证版本":target.invalid?"请先修复校验错误":"启用插件后可使用相关功能"}</strong>
                <small>{target.runtimePending||target.updating?"复核完成前暂停业务操作。":"请先核实来源。插件脚本可能访问当前账户的文件和网络。"}</small>
              </div>}
              {target.id==="codex"&&<CodexPreferences active={target.active} info={info}/>}
              {target.id==="maa"&&target.runtimeReview?.selection&&<MaaRuntimeSettings
                key={JSON.stringify(target.runtimeReview.selection)}
                review={target.runtimeReview} active={target.active} info={info}
                blocked={!!(activeTask||target.approvalUnavailable||target.invalid||target.updating||
                  target.runtimePending||target.canRevoke||working.includes(target.id))}/>}
              {target.aiQuota&&quotaSettings}
              {target.id==="flyos-mobile"&&target.active&&mobileSettings}
              {target.service&&<button aria-pressed={target.service.active}
                onClick={()=>call("pluginService",{id:target.id,active:!target.service.active})}>
                <Bell/>{target.service.label}<small>{target.service.active?"已开启":"已关闭"}</small>
              </button>}
              {target.active&&!target.aiQuota&&target.id!=="flyos-mobile"&&<>
                <h3>可用组件</h3>
                {target.widgets.map(w=><button key={w.key} onClick={()=>modal("library")}>
                  <LayoutGrid/>{w.name}<small>{w.template==="icon"?"快捷入口":w.size}</small><ChevronRight/>
                </button>)}
              </>}
            </>}
          </div>
        </div>
      </div>:<>
        <div className="pluginHeading">
          <h1>插件管理</h1>
          <span>{catalog.filter(p=>p.active).length} 个已启用 · 共 {catalog.length} 个</span>
        </div>
        <div className="pluginFilters">
          <label><Search/>
            <input type="search" placeholder="搜索插件名称、功能或 ID" value={query} aria-label="搜索插件"
              onChange={e=>search(e.target.value)}/>
          </label>
          <select aria-label="插件分类" value={category} onChange={e=>group(e.target.value)}>
            <option value="">全部分类</option>
            {groups.filter(g=>catalog.some(p=>p.category===g)).map(g=><option key={g}>{g}</option>)}
          </select>
          <select aria-label="启用状态" value={state} onChange={e=>filter(e.target.value)}>
            <option value="">全部状态</option><option value="active">已启用</option>
            <option value="off">已停用</option><option value="problem">待处理</option>
          </select>
        </div>
        {!!problems.length&&<details className="pluginErrors">
          <summary>有 {problems.length} 个问题需要处理</summary>
          {problems.map((error,i)=><p key={i}>{error}</p>)}
        </details>}
        {!shown.length&&<div className="pluginBlank"><Search/>找不到匹配的插件
          <button onClick={clear}><X/>清除筛选</button>
        </div>}
        {groups.map(name=>{
          const list=shown.filter(p=>p.category===name);
          return !list.length?null:<section className="pluginGroup" key={name}>
            <h2>{name}<small>{list.length}</small></h2>
            <div className="pluginGrid">
              {list.map(p=>{
                const run=activity.runs.find(t=>t.id===p.id);
                return <article key={p.id} className="pluginCard">
                  <button className="pluginInspect" aria-label={"设置 "+p.name} onClick={()=>{
                    lastPosition.current=surface.current?.scrollTop||0;
                    select(p.id);
                  }}>
                    <PluginIcon plugin={p}/>
                    <strong>{p.name}</strong><ChevronRight/>
                    <span>{p.summary}</span>
                  </button>
                  <footer>
                    <small data-state={p.active?"on":p.problem||p.invalid?"error":"off"}>
                      {run?.stopping?"等待停用":run?"运行中":badge(p)}
                    </small>
                    {toggleButton(p)}
                  </footer>
                </article>;
              })}
            </div>
          </section>;
        })}
        <footer className="pluginFoot">
          <small>插件更新后需重新确认权限。导入前请先核实插件来源。</small>
          <button onClick={()=>modal("library")}><Plus/>配置小组件</button>
        </footer>
      </>}
    </div>
    {confirm&&confirmed&&<DisableDialog run={currentRun||confirm} name={confirmed.name} busy={working.includes(confirmed.id)}
      onClose={()=>ask(undefined)} onStop={mode=>toggle(confirmed,mode)}/>}
  </div>;
}

const modes={strict:"严格",smart:"智能",custom:"自定义"};
type Mode=keyof typeof modes;
type RuntimeReview={
  selection:{mode:Mode;rules?:string[];resources?:boolean};
  rules:{id:string;title:string;detail:string}[];
  history:{at:number;reason:string;busy:boolean}[];
};
function MaaRuntimeSettings({review,active,blocked,info}:{
  review:RuntimeReview;active:boolean;blocked:boolean;info:(text:string)=>void;
}){
  const {selection,rules,history}=review;
  const current=rules.filter(r=>selection.mode==="smart"||selection.rules?.includes(r.id)).map(r=>r.id);
  const [mode,choose]=useState(selection.mode);
  const [custom,setCustom]=useState(current);
  const [optIn,setOptIn]=useState(!!selection.resources);
  const resources=mode!=="strict"&&optIn;
  const resourceChange=resources!==!!selection.resources;
  const [pending,setPending]=useState(false);
  const [error,setError]=useState("");
  const selected=rules.filter(r=>mode==="smart"||mode==="custom"&&custom.includes(r.id)).map(r=>r.id);
  const changed=rules.filter(r=>selected.includes(r.id)!==current.includes(r.id));
  const dirty=mode!==selection.mode||changed.length>0||resourceChange;
  const disabled=pending||blocked;
  async function confirm(){
    setPending(true);
    setError("");
    try{
      const applied=await call("maaPolicy",{mode,...(mode==="custom"?{rules:selected}:{}),...(resources?{resources:true}:{})});
      if(applied)info("已更新 MAA 运行文件规则和授权");
    }catch(e){setError(e.message||"未能更新规则，请重新检查插件状态");}
    finally{setPending(false);}
  }
  return <section className="maaRules" aria-label="MAA 运行文件规则">
    <header><h3>运行文件规则</h3><small>当前为{modes[selection.mode]}模式</small></header>
    <div className="maaModes" role="group" aria-label="选择校验模式">
      {(Object.keys(modes) as Mode[]).map(key=><button key={key} disabled={disabled}
        aria-pressed={mode===key} onClick={()=>choose(key)}>{modes[key]}</button>)}
    </div>
    <small>{mode==="strict"?"所有文件按原文核对。写入日志或更新缓存后可能需要重新授权。":
      mode==="smart"?"宿主按下列规则验证运行数据。合法的日常变化不影响授权。":
      "勾选允许变化的类别。未勾选的文件按原文核对，插件无法添加新规则。"}</small>
    <div className="maaRuleList">
      <label className="maaResourceChoice">
        <input type="checkbox" role="switch" aria-label="资源更新豁免" checked={resources}
          disabled={disabled||mode==="strict"} onChange={event=>setOptIn(event.target.checked)}/>
        <span><strong>资源更新豁免</strong><small>{mode==="strict"?"严格模式下关闭。":
          "仅允许可核验的官方物品索引和物品图标。遇到新版本时从 GitHub 获取公开清单，不上传本机文件。任务逻辑和未知资源仍需复核。"}</small></span>
        <small className={resources?"selected":""}>{resources?"开启":"关闭"}</small>
      </label>
      {rules.map(r=><label key={r.id}>
        {mode==="custom"&&<input type="checkbox" checked={selected.includes(r.id)} disabled={disabled}
          onChange={e=>setCustom(e.target.checked?[...custom,r.id]:custom.filter(id=>id!==r.id))}/>}
        <span>{r.title}<small>{r.detail}</small></span>
        <small className={selected.includes(r.id)?"selected":""}>{selected.includes(r.id)?"按规则验证":"按原文核对"}</small>
      </label>)}
    </div>
    <small>程序、脚本、清单、入口和执行配置始终受保护。无法验证的内容会暂停使用。</small>
    {dirty&&<div className="maaRuleImpact">
      <strong>{mode===selection.mode?"规则变更":"更改为"+modes[mode]+"模式"}</strong>
      {resourceChange&&<small>资源更新豁免将{resources?"开启":"关闭"}</small>}
      {changed.map(r=><small key={r.id}>{r.title}将{selected.includes(r.id)?"按规则验证":"按原文核对"}</small>)}
      <small>更改后需在手机重新核对共享权限。{!active&&"确认后会同时启用 MAA。"}</small>
      <div><button type="button" disabled={pending} onClick={()=>{choose(selection.mode);setCustom(current);setOptIn(!!selection.resources);setError("");}}>还原</button>
        <button className="primary" disabled={disabled} onClick={confirm}>{pending?"确认中…":active?"复核并应用":"复核并启用"}</button></div>
    </div>}
    {blocked&&<small>请等任务结束并处理当前授权或校验问题后再更改规则。</small>}
    {error&&<small role="alert">{error}</small>}
    <details><summary>最近的授权变化 · {history.length} 条</summary>
      {!history.length&&<small>暂无授权失效记录</small>}
      {history.map((item,i)=><p key={i}><small>{new Date(item.at).toLocaleString()} · {item.busy?"任务运行中":"空闲"}</small>{item.reason}</p>)}
    </details>
  </section>;
}

function CodexPreferences({active,info}) {
  const [notice,set]=useState<any>();
  const [busy,pending]=useState(false);
  useEffect(()=>{
    let live=true;
    call("codexNotice",{op:"status"}).then(value=>{if(live)set(value);});
    return ()=>{live=false};
  },[active]);
  return <section className="codexPreferences">
    <h3>对话完成通知</h3>
    <label>
      <input type="checkbox" disabled={!active||!notice||busy} checked={!!notice?.enabled}
        onChange={async e=>{
          pending(true);
          try{set(await call("codexNotice",{op:"set",enabled:e.target.checked}));}
          finally{pending(false);}
        }}/>
      在这台电脑上提醒
    </label>
    <small>每轮对话完成时显示一条本机提醒。通知不包含对话内容，也不会发往手机。</small>
    {notice?.error&&<small role="alert">{notice.error}</small>}
    {notice?.sandbox&&<small>沙盒只保存测试偏好，不监听真实对话。</small>}
    {active&&notice?.enabled&&notice.config&&<>
      <small>将下方配置放在 Codex 的 config.toml 顶层并重启 Codex。若已有 notify，请保留当前配置，避免重复定义。</small>
      <code>{notice.config}</code>
      <button onClick={async()=>{await call("copyText",notice.config);info("已复制 Codex 通知配置");}}>
        <Clipboard/>复制通知配置
      </button>
    </>}
  </section>;
}
