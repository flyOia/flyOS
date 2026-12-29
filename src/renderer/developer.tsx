import React, {useEffect, useRef, useState} from "react";
import {ArrowLeft, ArrowUpRight, Check, ChevronRight, Clipboard, CodeXml, FileCode2, History,
  Monitor, PackageCheck, RefreshCw, Search, ShieldCheck, Smartphone, Terminal, TriangleAlert} from "lucide-react";
import {Plugin} from "./widgets";
import {ComponentGallery} from "./component-gallery";
import "./developer.css";

const call=(data:object)=>(window as any).fly.call("developer",data);
const clock=(t:number)=>t?new Date(t).toLocaleString("zh-CN",{hour12:false}):"暂无";
const tabs=["运行诊断","双端预览","版本管理","Codex 交接"];
const scenarios=["正常","空数据","电脑离线","登录失效","加载中","刷新失败"];

type Row={id:string;name:string;health:string;version:string;diagnostic?:string;digest?:string;time?:number;ms?:number;error?:string;
  active:boolean;nativeMismatch?:boolean;interval:number;revision?:{number:number;hint:string}};
type Release={id:string;key:string;installed?:boolean;version:string;time:number;digest:string;dataVersion:number;note:string;checks?:string[]};
type Snapshot={items:Row[];sandbox:boolean;updating:boolean};
type Detail=Row&{manifest?:any;reading?:string;diagnostic:string;versions:any;history:any[];handoff:string;handoffShortened?:boolean;preview?:any;
  canPublish?:boolean;validation?:string;sourceDigest?:string};

function Dot({status}:{status:string}){
  return <span className="devStatus" data-tone={status==="正常"?"ok":["等待采样","未启用","复核中"].includes(status)?"quiet":"alert"}>{status}</span>;
}
function Copy({value,label="复制报告"}:{value:string;label?:string}){
  const [result,set]=useState("");
  async function copy(){
    try{await (window as any).fly.call("copyText",value);set("已复制");}
    catch{set("复制失败，请手动选择");}
    setTimeout(()=>set(""),2400);
  }
  return <button onClick={copy}>{result?<Check/>:<Clipboard/>}{result||label}</button>;
}
function Report({d,refresh,busy}:{d:Detail;refresh:()=>void;busy:boolean}){
  const m=d.manifest;
  return <>
    <div className="devLine"><h3>采样状态</h3><button onClick={refresh} disabled={busy||!d.active}><RefreshCw/>刷新采样</button></div>
    <div className="devMeasures">
      <div><small>最近采样</small><b>{clock(d.time)}</b></div>
      <div><small>采样耗时</small><b>{d.ms!=null?d.ms+" ms":"—"}</b></div>
      <div><small>刷新周期</small><b>{d.interval} 秒</b></div>
    </div>
    {d.error&&<p className="devError">{d.error}</p>}
    {m&&<><h3>清单与权限</h3><dl>
      <dt>运行入口</dt><dd><code>{m.entry}</code>{m.refresh&&" · "+m.refresh}</dd>
      <dt>插件权限</dt><dd>{m.permissions.join(" · ")}</dd>
      <dt>手机操作</dt><dd>{m.actions.join(" · ")||"无"}</dd>
      <dt>公开字段</dt><dd>{m.fields.join("、")||"无"}</dd>
      <dt>桌面小组件</dt><dd>{m.widgets.map(w=>w.name).join("、")}</dd>
    </dl><details><summary>插件文件 · {m.fileCount} 项</summary>
      <pre>{m.files.join("\n")}{m.fileCount>m.files.length?"\n仅列出前 400 项":""}</pre></details></>}
    {!!d.history?.length&&<><h3>MAA 授权历史</h3><p>仅保存在本机。重新授权后保留最近 80 条记录。</p>
      {d.history.map((h,i)=><details key={i}><summary>{clock(h.at)} · {h.busy?"任务执行中":"空闲"} · {h.diff[0]?.change}</summary>
        {h.diff.map((change,j)=><div className="devChange" key={j}><code>{change.file}</code>{change.change} · {change.rule}</div>)}
      </details>)}</>}
    {d.reading&&<details><summary>最近一次采样 · 仅本机查看</summary><pre>{d.reading}</pre></details>}
    <div className="devLine"><h3>脱敏诊断报告</h3><Copy value={d.diagnostic}/></div>
    <pre>{d.diagnostic}</pre><p>仅复制上方检查结果。采样原文、设备标识和本机文件路径不会写入报告。</p>
  </>;
}
function Frame({url,event,title}:{url:string;event:object;title:string}){
  const ref=useRef<HTMLIFrameElement>(null);
  const sync=()=>ref.current?.contentWindow?.postMessage(event,"*");
  // A status poll alone should not reset controls inside either preview.
  const content=JSON.stringify({...event,updatedAt:undefined});
  useEffect(sync,[url,content]);
  return <iframe ref={ref} sandbox="allow-scripts" title={title} src={url} onLoad={sync}/>;
}
function Preview({d,select,showKit}:{d:Detail;select:(k:string)=>void;showKit:()=>void}){
  const [scenario,set]=useState(0),[width,size]=useState(375),[page,toggle]=useState(false);
  const mobilePane=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    function handle(e:MessageEvent){
      if(e.source===mobilePane.current?.querySelector("iframe")?.contentWindow && e.data?.type==="fly:open")toggle(true);
    }
    window.addEventListener("message",handle);
    return ()=>window.removeEventListener("message",handle);
  },[]);
  const p=d.preview;
  if(!p)return <p>启用后可查看模拟预览，或在开发沙盒中打开插件源码。</p>;
  const {mobile,widget:w,data}=p;
  const detail=!!mobile?.page&&(page||!mobile.widget);
  const error=["","暂无数据","电脑离线，已停用操作","登录失效，请重新授权","正在读取数据","刷新失败，显示上次数据"][scenario];
  const waiting=scenario===1||scenario===4, denied=scenario===3;
  const online=scenario!==2&&!denied;
  const status=denied?"error":waiting?"waiting":scenario===5?"stale":"ready";
  const event={type:"fly:data",status,online,actions:[],detail,updatedAt:Date.now(),error};
  const desktop=waiting||denied?null:data?.widgets?.[w.key]??data;
  const phone=waiting||denied?null:mobile?.data;
  return <>
    <div className="devTools">
      <label>场景<select value={scenario} onChange={e=>set(+e.target.value)}>{scenarios.map((s,i)=><option key={s} value={i}>{s}</option>)}</select></label>
      <label>桌面组件<select value={w.key} onChange={e=>select(e.target.value)}>{d.manifest.widgets.map(w=><option key={w.key} value={w.key}>{w.name}</option>)}</select></label>
      <label>手机宽度<select value={width} onChange={e=>size(+e.target.value)}>{[320,375,430,768].map(n=><option key={n} value={n}>{n} px</option>)}</select></label>
    </div>
    <p>两端共用模拟数据。预览只展示页面，停用设备操作与外部请求。</p>
    {error&&<p className={scenario>=2&&scenario!==4?"devError":"devHint"}>{error}</p>}
    <div className="devPreviews">
      <div><h3><Monitor/>电脑 · {w.name}</h3>
        <div className="devSample">
          {!desktop?<p>{error}</p>:w.html?<Frame url={w.html} title="电脑组件" event={{...event,data:desktop}}/>:
            <Plugin t={{name:w.name}} widget={w} plugin={{active:true,id:d.id}} sample={data}/>}
        </div>
      </div>
      <div><div className="devLine"><h3><Smartphone/>手机</h3>
        {mobile?.page&&mobile?.widget&&<button onClick={()=>toggle(!detail)}>{detail?"小组件":"查看详情"}<ArrowUpRight/></button>}</div>
        {mobile?<div className="devScroll"><div ref={mobilePane} className="devPhone" style={{width}}>
          <b>{d.name}</b>
          <Frame url={detail?mobile.page:mobile.widget} title="手机组件" event={{...event,data:phone}}/>
        </div></div>:<p className="devHint">此插件没有声明手机组件。可在 mobile/manifest.json 增加入口。</p>}
      </div>
    </div>
    <details><summary>查看两端数据</summary><pre>{JSON.stringify({desktop,mobile:phone},null,2).slice(0,10000)}</pre></details>
    <button className="kitOpen" onClick={showKit}><CodeXml/>组件库与状态示例<ArrowUpRight/></button>
  </>;
}

function Versions({d,sandbox,busy,run}:{d:Detail;sandbox:boolean;busy:boolean;run:(data:object)=>void}){
  const v=d.versions;
  const [note,edit]=useState("");
  const command=(r:Release,rollback:boolean)=>run({op:"change",key:r.key,digest:r.digest,rollback});
  function release(r:Release,rollback=false) {
    const same=r.installed??(d.digest===r.digest), match=d.manifest?.dataVersion===r.dataVersion;
    const compatible=(!d.nativeMismatch&&d.id!=="flyos-mobile")||r.digest===v.host?.digest;
    return <div className="devRelease" key={r.key}>
      <div><strong>{r.version}</strong> · <small>{r.key==="host"?"当前宿主":clock(r.time)}</small><code>{r.digest.slice(0,16)}</code>
        <p>{r.note||"未填写版本说明"}</p>{r.checks&&<small>{r.checks.join(" · ")}</small>}
        {!compatible?<p className="devError">此版本需要匹配的宿主构建</p>:!match&&<p className="devError">数据版本不同，无法切换</p>}</div>
      <button disabled={busy||v.updating||same||!match||!compatible} onClick={()=>command(r,rollback)}>
        {rollback?<History/>:<PackageCheck/>}{same?"已安装":r.key==="host"?"安装宿主附带版":rollback?"回退":sandbox?"同步到沙盒":"更新"}</button>
    </div>;
  }
  return <>
    <h3>当前安装</h3><p>版本 {d.version} · {d.active?"已启用":"未启用"}</p><code className="devDigest">{d.digest||"未通过校验"}</code>
    {v.status&&<p role="status" className={["failed","rolledBack","unconfirmed"].includes(v.status.phase)?"devError":"devHint"}>{v.status.message}</p>}
    {["charger-monitor","ai-quota"].includes(d.id)&&<>
      <h3>宿主附带版</h3>
      {d.nativeMismatch&&<p className="devError">当前安装与宿主不匹配，已暂停使用。安装附带版前会备份原件和本机数据。</p>}
      {v.host?release(v.host):<p className="devError">找不到匹配的附带版本，请检查宿主安装。</p>}
    </>}
    {d.id==="flyos-mobile"&&<>
      <h3>手机服务与宿主版本</h3>
      <p>手机服务只运行随当前宿主提供的代码。安装副本与宿主不一致时，可以在这里修复。备份需要对应的宿主版本才能运行。</p>
      {v.host?release(v.host):<p className="devError">宿主缺少可用的手机服务，请检查安装。</p>}
    </>}
    {sandbox&&d.canPublish&&<>
      <h3>从沙盒生成验证版本</h3><p>核对源码清单、文件摘要与模拟数据，保存在本机供日常版选择。请先检查双端预览。</p>
      <div className="devTools"><input aria-label="版本说明" maxLength={280} placeholder="填写变更和实测范围" value={note} onChange={e=>edit(e.target.value)}/>
        <button disabled={!note.trim()||!d.sourceDigest||busy} className="accent" onClick={()=>run({op:"publish",note,digest:d.sourceDigest})}><ShieldCheck/>验证并保存</button></div>
    </>}
    <h3>沙盒验证版本</h3><p>影响当前插件、依赖它的卡片和手机授权。确认后等待相关任务结束，备份并重启服务。检查失败会自动恢复。</p>
    {v.reports.length?v.reports.map(r=>release(r)):<p className="devHint">暂无版本。使用 npm run sandbox 启动开发沙盒，验证后可在这里查看。</p>}
    <h3>可恢复版本</h3><p>回退前会检查数据兼容性，保留当前用户数据。</p>
    {v.backups.length?v.backups.map(r=>release(r,true)):<p className="devHint">完成第一次更新后，旧版将在此保留。</p>}
  </>;
}
function Handoff({d}:{d:Detail}){
  const [task,set]=useState("");
  const [original,showOriginal]=useState<string>();
  const [problem,fail]=useState(false);
  async function readOriginal(){
    fail(false);
    try{showOriginal(await call({op:"handoff",id:d.id}))}
    catch{fail(true)}
  }
  const ctx=[d.handoff,"",task.trim()&&"本次任务\n"+task.trim(),"",
    d.manifest&&"入口与接口\n"+[d.manifest.entry,...d.manifest.actions].join(" · "),"",d.diagnostic].filter(s=>typeof s==="string").join("\n");
  return <>
    <h3>准备开发上下文</h3><p>选择插件并填写本次任务，检查下面的交接记录和脱敏结果。内容仅在本机生成。</p>
    <textarea value={task} onChange={e=>set(e.target.value)} maxLength={3000} placeholder="例如，检查首页与详情的零值显示" aria-label="本次任务"/>
    <div className="devLine"><h3><Terminal/>上下文预览</h3><Copy value={ctx} label="复制上下文"/></div>
    <pre>{ctx}</pre>
    {d.handoffShortened&&<details onToggle={e=>{
      if(e.currentTarget.open&&original===undefined)void readOriginal();
    }}>
      <summary>查看完整交接记录（仅供查阅，不随上下文复制）</summary>
      {problem?<p role="alert" className="devError">暂时无法读取交接记录，请收起后重试。</p>:
        <pre>{original??"正在读取…"}</pre>}
    </details>}
  </>;
}

export function DeveloperCenter({initialId,onBack}:{initialId?:string;onBack:()=>void}){
  const [gallery,showKit]=useState(false);
  const kitButton=useRef<HTMLButtonElement>(null);
  function closeGallery(){
    showKit(false);
    requestAnimationFrame(()=>kitButton.current?.focus());
  }
  const [id,choose]=useState(initialId||""),[tab,open]=useState(0),[filter,search]=useState("");
  const [summary,show]=useState<Snapshot>({items:[],sandbox:false,updating:false});
  const [detail,set]=useState<Detail|null>(null),[error,warn]=useState(""),[busy,lock]=useState(false);
  const [key,widget]=useState(""),[nonce,reload]=useState(0);
  const current=summary.items.find(p=>p.id===id);
  const initialSelection=useRef(initialId);
  useEffect(()=>{
    if(!current||!initialSelection.current)return;
    if(current.id===initialSelection.current&&current.nativeMismatch)open(2);
    initialSelection.current=undefined;
  },[current]);
  const next=()=>reload(i=>i+1);
  useEffect(()=>{
    if(gallery)return;
    let done=false,timer;
    async function update(){
      try{
        const s:Snapshot=await call({op:"list"});
        if(done)return;
        show(s);
        if(!s.items.some(i=>i.id===id)&&s.items.length)choose(s.items[0].id);
        if(id&&s.updating){
          const versions=await call({op:"versions",id});
          if(!done)set(d=>d?.id===id?{...d,versions}:d);
        }
      }catch{if(!done)warn("运行状态读取失败");}
      if(!done)timer=setTimeout(update,1600);
    }
    update();
    return ()=>{done=true;clearTimeout(timer)};
  },[id,nonce,gallery]);
  useEffect(()=>{
    if(gallery||!current)return;
    let live=true;
    call({op:"inspect",id,key}).then(d=>{if(live)set(d)}).catch(()=>{if(live)warn("检查插件时出错，请重新读取")});
    return ()=>{live=false};
  },[id,key,nonce,gallery,current?.digest,current?.active,current?.revision?.number,tab===0?current?.time:0]);
  async function perform(data:any){
    lock(true);warn("");
    try{
      if(data.op==="sample")await (window as any).fly.call("refresh",id);
      else await call({...data,id});
    }catch(e){warn(String(e.message||e).replace(/^.*Error: /,"").slice(0,220));}
    finally{lock(false);next();}
  }
  const d=detail?.id===id&&current?{...detail,...current}:null;
  const items=summary.items.filter(p=>(p.id+" "+p.name).toLowerCase().includes(filter.toLowerCase()));
  if(gallery)return <div className="devCenter" key="gallery" onKeyDown={e=>{
    if(e.key==="Escape"){e.stopPropagation();e.preventDefault();closeGallery()}
    else if(e.ctrlKey||e.metaKey)e.stopPropagation();
  }}><div className="devBody kitBody">
    <div className="devLine devHead"><button autoFocus aria-label="关闭组件库" onClick={closeGallery}><ArrowLeft/>返回开发者中心</button></div>
    <h1><CodeXml/>组件库与状态示例</h1>
    <ComponentGallery/>
  </div></div>;
  return <div className="devCenter" key="center"><div className="devBody">
    <div className="devLine devHead"><button onClick={onBack}><ArrowLeft/>返回</button>
      <span>{summary.sandbox?"开发沙盒 · 模拟服务":"日常版"}</span>
      <button ref={kitButton} className="kitOpen" aria-label="组件库" onClick={()=>showKit(true)}><CodeXml/>组件库</button>
      <button onClick={()=>{warn("");next()}}><RefreshCw/>重新读取</button></div>
    <h1><CodeXml/>开发者中心</h1>
    {error&&<div role="alert" className="devError"><TriangleAlert/>{error}</div>}
    <div className="devGrid">
      <nav aria-label="插件健康中心">
        <label><Search/><input placeholder="查找插件" aria-label="查找插件" value={filter} onChange={e=>search(e.target.value)}/></label>
        <div>{items.map(r=><button key={r.id} aria-pressed={r.id===id} onClick={()=>{choose(r.id);widget("");warn("")}}>
          <div><b>{r.name}</b><Dot status={r.health}/></div><ChevronRight/></button>)}</div>
        {!items.length&&<p>{filter?"没有匹配的插件":"请先安装插件"}</p>}
      </nav>
      <section>{d&&<>
        <div className="devLine"><h2>{d.name}</h2><code>{d.id} · {d.version}</code><Dot status={d.health}/></div>
        <div className="devTabs">{tabs.map((title,i)=><button key={title} aria-pressed={tab===i} onClick={()=>open(i)}>{title}</button>)}</div>
        {d.validation&&<p className="devError">{d.validation}</p>}
        {d.revision&&<p className="devHint"><FileCode2/>{d.revision.hint}</p>}
        {tab===0&&<Report d={d} busy={busy} refresh={()=>perform({op:"sample"})}/>}
        {tab===1&&<Preview key={id} d={d} select={widget} showKit={()=>showKit(true)}/>}
        {tab===2&&<Versions key={id} d={d} sandbox={summary.sandbox} busy={busy} run={perform}/>}
        {tab===3&&<Handoff key={id} d={d}/>}
      </>}</section>
    </div>
  </div></div>;
}
