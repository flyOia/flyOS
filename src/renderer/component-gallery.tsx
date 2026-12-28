/// <reference types="vite/client" />
import React,{useLayoutEffect,useRef,useState} from "react";
import {createPortal} from "react-dom";
import {Monitor,RotateCcw,Smartphone} from "lucide-react";
import cardStyles from "../../packages/flyos-mobile/ui/card.css?raw";
import {readingExample,sampleGoals,sampleStates} from "./kit-model.mjs";
import "./component-gallery.css";

// Only the shipped style sheet is used. No embedded plugin code, message
// bridge, mobile action handlers or real sample data enter these previews.
const phoneSheet=cardStyles.replace(":root",":host").replace(/\bbody\s*\{/,".kitSurface {");
function Phone({children}:{children:React.ReactNode}){
  const element=useRef<HTMLDivElement>(null);
  const [root,mount]=useState<ShadowRoot|null>(null);
  useLayoutEffect(()=>{
    const host=element.current!;
    mount(host.shadowRoot??host.attachShadow({mode:"open"}));
  },[]);
  return <div className="kitPhone" ref={element}>
    {root&&createPortal(<>
      <style>{phoneSheet}</style>
      <style>{`
        :host {display:block;min-width:0}
        .kitSurface {display:grid;gap:17px;padding:0}
        .kitCard {min-height:144px;display:grid;gap:9px;align-content:center}
        .kitCard h3 {overflow-wrap:anywhere;flex:1}
        .kitCard big {font-size:26px}
        .kitCard .row {flex-wrap:wrap}
        .kitForm {display:grid;gap:12px;min-width:0}
        .kitForm>label:not(.kitCheck) {display:grid;gap:4px}
        .kitForm input[type=text],.kitForm select {width:100%;box-sizing:border-box}
        input,select {user-select:text}
        .kitCheck {font-size:14px}
        .kitValue {display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
        .kitCard button {justify-self:start}
        .kitStatus {min-height:45px;display:grid;gap:6px;align-content:center}
        @media(prefers-reduced-motion:reduce){progress:indeterminate{animation:none}}
      `}</style>
      {children}
    </>,root)}
  </div>;
}

const desktopColors=[["纸面","#fffefa"],["正文","#323330"],["强调","#52634f"],["提示","#d87650"]];
const mobileColors=[["纸面","--paper"],["正文","--ink"],["强调","--moss"],["提示","--rust"]];
function swatch(token:string){
  return token.startsWith("#")?token:cardStyles.match(new RegExp(token+":\\s*(#[a-fA-F0-9]+)"))?.[1];
}
function Palette({phone}:{phone:boolean}){
  return <ul className="kitPalette" aria-label={phone?"手机配色":"桌面配色"}>
    {(phone?mobileColors:desktopColors).map(([label,color])=>
      <li key={label}><i style={{background:swatch(color)}} data-token={phone?color:undefined}/>
        <span>{label}<code>{color}</code></span></li>)}
  </ul>;
}

export function ComponentGallery(){
  const [state,choose]=useState<keyof typeof sampleStates>("ready");
  const [title,rename]=useState("今日阅读");
  const [target,resize]=useState(30);
  const [progress,toggle]=useState(true);
  const [width,setWidth]=useState(375);
  const sample=readingExample(state,title,target,progress);
  function reset(){choose("ready");rename("今日阅读");resize(30);toggle(true);setWidth(375)}
  function surface(phone:boolean){
    const device=phone?"手机":"电脑";
    return <div className="kitSurface">
      <article className="kitCard tint" data-view={state} aria-label={device+"示例卡片"}>
        <div className="row">
          <h3>{sample.title}</h3><small>每日目标 {sample.target} 分钟</small>
        </div>
        <div className="kitStatus" role="status">
          {sample.value!==null?<div className="kitValue">
            <big>{sample.value} 分钟</big>
            {sample.progress!==null&&<small>{sample.progress}%</small>}
          </div>:<p role={state==="error"?"alert":undefined} className={state==="error"?"warn":"muted"}>{sample.message}</p>}
          {sample.progress!==null&&<progress aria-label={device+"阅读进度"} value={sample.progress} max={100}/>}
          {state==="loading"&&<progress aria-label={device+"正在加载"}/>}
          {state==="error"&&<button type="button" onClick={()=>choose("ready")}>重试示例</button>}
        </div>
      </article>
      <div className="kitForm" role="group" aria-label={device+"示例表单"}>
        <label>卡片标题<input type="text" maxLength={40} value={title} onChange={e=>rename(e.target.value)}/></label>
        <label>每日目标<select value={target} onChange={e=>resize(Number(e.target.value))}>
          {sampleGoals.map(value=><option key={value} value={value}>{value} 分钟</option>)}
        </select></label>
        <label className="kitCheck"><input type="checkbox" checked={progress} onChange={e=>toggle(e.target.checked)}/>显示进度</label>
      </div>
    </div>;
  }
  return <section className="kitGallery" aria-label="双端组件库">
    <div className="kitToolbar">
      <div role="group" aria-label="示例状态" className="kitStates">
        {Object.entries(sampleStates).map(([key,label])=>
          <button key={key} aria-pressed={state===key} data-sample-state={key}
            onClick={()=>choose(key as keyof typeof sampleStates)}>{String(label)}</button>)}
      </div>
      <label>手机宽度<select value={width} onChange={e=>setWidth(Number(e.target.value))}>
        {[320,375,430].map(v=><option key={v} value={v}>{v} px</option>)}
      </select></label>
      <button className="kitReset" onClick={reset}><RotateCcw/>重置示例</button>
    </div>
    <p>在任一侧修改表单，两端会同步预览。示例只在本页生效。</p>
    <div className="kitCompare" style={{"--phone-width":width+"px"} as React.CSSProperties}>
      <section className="kitDesktop">
        <h2><Monitor/>桌面端</h2><small>Segoe UI · 微软雅黑 UI · 15 px</small>
        <Palette phone={false}/>
        {surface(false)}
      </section>
      <section>
        <h2><Smartphone/>手机端</h2><small>系统字体 · 苹方 · 15 px</small>
        <Palette phone/>
        <Phone>{surface(true)}</Phone>
      </section>
    </div>
    <details><summary>开发接入说明</summary>
      <p>桌面组件使用 <code>src/renderer/widgets.tsx</code>，示例表单与预览数据分离。手机页面在 HTML 中引用一次 <code>{"{{fly:ui}}"}</code>，样式见 <code>packages/flyos-mobile/ui/card.css</code>。</p>
      <p>保留有效的 0，缺少数据时显示空状态。只在收到授权的操作后请求执行，断线时停用操作并保留最近读数。</p>
    </details>
  </section>;
}
