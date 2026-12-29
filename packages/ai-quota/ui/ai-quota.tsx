import React, {useState,useMemo} from "react";
import {ChartNoAxesColumn, Settings2, RefreshCw, Check, ArrowUp, ArrowDown, Blocks} from "lucide-react";
import { Plugin } from "../../../src/renderer/widgets";
import "./ai-quota.css";
import {holdSort} from "../../../src/renderer/hold-sort";

const key="flyOS.ai-quota.v1";
const defaults={visible:true,chart:true,reset:true,threshold:20,order:[] as string[],hidden:[] as string[],
  manual:false,value:"",until:"",interval:90};
export function useQuotaSettings(){
  const [cfg,set]=useState(()=>{
    try{return {...defaults,...JSON.parse(localStorage.getItem(key)||"{}")}}catch{return defaults}
  });
  return [cfg,(next)=>{localStorage.setItem(key,JSON.stringify(next));set(next)}] as const;
}
export function isQuotaSource(p,w){
  return w.key==="weekly" && w.template==="progress" && p.quotaSource;
}
function sources(cfg,plugins,samples,time){
  const ids=[...new Set<string>([...cfg.order,...plugins.filter(p=>p.quotaSource).map(p=>p.id),"deepseek"])].filter(id=>id==="deepseek"||plugins.some(p=>p.id===id&&p.quotaSource));
  return ids.map(id=>{
    const p=plugins.find(p=>p.id===id);
    const name=id==="deepseek"?"DeepSeek":p?.name||id;
    const manual=id==="deepseek" && cfg.manual;
    const raw=samples[id];
    const d=manual?{value:cfg.value===""?null:Number(cfg.value),reset:Date.parse(cfg.until)}:raw?.widgets?.weekly??raw;
    if(id==="deepseek"&&!manual){
      const b=samples.wallet;
      const error=!p?.active?"请启用 DeepSeek":b?.error||(!Number.isFinite(b?.balance)?"等待余额采样":"");
      const currency=b?.currency==="USD"?"$":"¥";
      const detail=error?"":[Number.isFinite(b.bonus)?"赠金 "+currency+b.bonus.toFixed(2):"",
        new Date(b.time).toLocaleTimeString("zh-CN")+" 更新",!b.history?.length?"暂无法记录曲线":""].filter(Boolean).join(" · ");
      return {id,name,notice:error||"充值余额 "+currency+b.balance.toFixed(2),detail,manual,
        currency,value:error?null:b.balance,history:error?[]:b.history,reset:null};
    }
    const notice=(!manual&&!p)?"未接入":(!manual&&!p.active)?"已停用":
      !d?"读取中":d.error||(!manual&&raw?.error)?"读取失败":
      d.reset && d.reset<=time?(manual?"手动记录已到期":"等待新周期"):
      !Number.isFinite(d.value)||d.value<0||d.value>100?"暂无记录":"";
    const fiveHour=p?.active&&d?.fiveHour ? (d.fiveHour.reset>time && Number.isFinite(d.fiveHour.value) ? d.fiveHour : {notice:"等待新记录"}) : undefined;
    return {id,name,notice,detail:"",fiveHour,manual,value:notice?null:d.value,reset:d?.reset,
      history:!notice&&Array.isArray(d?.history)?d.history.filter(a=>Array.isArray(a)&&Number.isFinite(a[0])&&Number.isFinite(a[1])).slice(-2000):[]};
  });
}
// The desktop page owns display preferences and wallet reads. Project only
// selected numeric totals, even while the dashboard itself is unmounted.
export function useMobileQuota(cfg,plugins,samples,now:Date){
  const active=plugins.some(p=>p.aiQuota&&p.active);
  const selected=active ? sources(cfg,plugins,samples,now.getTime())
    .filter(r=>!cfg.hidden.includes(r.id)&&(r.manual||plugins.some(p=>p.id===r.id&&p.active)))
    .map(r=>({id:r.id,manual:!!r.manual,value:r.value,unit:r.currency||"%",
      walletTime:r.currency?samples.wallet?.time:undefined,
      failed:r.notice==="读取失败"||!!(r.currency&&samples.wallet?.error)})) : [];
  const payload=JSON.stringify(selected);
  React.useEffect(()=>{
    void (window as any).fly.call("mobileQuota",JSON.parse(payload)).catch(()=>{});
  },[payload]);
}

export function QuotaPanel({cfg,plugins,samples,modal,now}){
  const p=plugins.find(p=>p.aiQuota&&p.active);
  const time=now.getTime();
  const expired=[...plugins.filter(s=>s.quotaSource).map(s=>samples[s.id]?.widgets?.weekly?.reset??samples[s.id]?.reset),
    ...plugins.filter(s=>s.quotaSource).map(s=>samples[s.id]?.fiveHour?.reset),cfg.manual?Date.parse(cfg.until):undefined].map(t=>Number.isFinite(t)&&time>=t).join(",");
  const sample=useMemo(()=>({
    rows:sources(cfg,plugins,samples,time).filter(r=>!cfg.hidden.includes(r.id)),
    chart:cfg.chart,reset:cfg.reset,threshold:cfg.threshold
  }),[cfg,plugins,samples,expired]);
  if(!p||!cfg.visible)return null;
  return <section className="dkstats aiPanel">
    <h2><ChartNoAxesColumn/>AI 额度<span/>
      <button title="刷新 AI 额度" aria-label="刷新 AI 额度" onClick={()=>modal("refreshQuota")}><RefreshCw/></button>
      <button title="AI 额度设置" aria-label="AI 额度设置" onClick={()=>modal("quota")}><Settings2/></button>
    </h2>
    <Plugin t={{name:p.name}} plugin={p} widget={p.widgets[0]} sample={sample}/>
  </section>;
}

export function QuotaSettings({cfg,plugins,samples,save,modal}){
  const [draft,set]=useState(cfg);
  const patch=o=>set(d=>({...d,...o}));
  const rows=sources(draft,plugins,samples,Date.now());
  const enabled=rows.filter(r=>!draft.hidden.includes(r.id));
  const invalid=draft.visible&&!enabled.length?"请至少选择一个来源":
    draft.manual&&!draft.hidden.includes("deepseek")&&(draft.value===""||!Number.isFinite(+draft.value)||+draft.value<0||+draft.value>100||!(Date.parse(draft.until)>Date.now()))?"请填写 0 到 100 的百分比和未来的重置时间":"";
  function move(i,step){
    const order=rows.map(r=>r.id);
    [order[i],order[i+step]]=[order[i+step],order[i]];
    patch({order});
  }
  function toggle(label,field){
    return <label className="aiLine">{label}<input type="checkbox" checked={draft[field]} onChange={e=>patch({[field]:e.target.checked})}/></label>
  }
  return <>
    <div className="aiForm">
      {toggle("在首页右上角显示","visible")}
      <h3>数据来源<small className="sortHint">长按拖动排序</small></h3>
      {rows.map((r,i)=><div className="aiSource" {...holdSort(r.id,"y",order=>patch({order}))} key={r.id}>
        <label><input type="checkbox" checked={!draft.hidden.includes(r.id)} onChange={e=>patch({hidden:e.target.checked?draft.hidden.filter(id=>id!==r.id):[...draft.hidden,r.id]})}/>
          <div>{r.name}<small>{r.notice||((r.manual?"手动记录":"本地数据")+" · 剩余 "+r.value+"%")}</small>{r.detail&&<small>{r.detail}</small>}</div></label>
        <button data-no-sort aria-label={"上移 "+r.name} disabled={!i} onClick={()=>move(i,-1)}><ArrowUp/></button>
        <button data-no-sort aria-label={"下移 "+r.name} disabled={i===rows.length-1} onClick={()=>move(i,1)}><ArrowDown/></button>
      </div>)}
      {!draft.hidden.includes("deepseek")&&<>
        <label className="aiLine">DeepSeek 来源<select value={draft.manual?"manual":"auto"} onChange={e=>patch({manual:e.target.value==="manual"})}><option value="auto">Harness 账户余额</option><option value="manual">手动填写周额度</option></select></label>
        {draft.manual?<div className="aiManual">
          <label>剩余百分比<input aria-label="剩余百分比" type="number" min="0" max="100" step="any" value={draft.value} onChange={e=>patch({value:e.target.value})}/></label>
          <label>重置时间<input aria-label="重置时间" type="datetime-local" value={draft.until} onChange={e=>patch({until:e.target.value})}/></label>
        </div>:<small>启用 DeepSeek 后，首页或手机看板会使用本机已登录的 Harness 账户查询余额。取消勾选此来源可停用 AI 额度中的查询。</small>}
      </>}
      <h3>显示与刷新</h3>
      {toggle("显示剩余额度曲线","chart")}
      {toggle("显示重置时间","reset")}
      <label className="aiLine">低额度变色阈值<select value={draft.threshold} onChange={e=>patch({threshold:+e.target.value})}>
        {[5,10,15,20,25,30,50].map(n=><option key={n} value={n}>{n}%</option>)}
      </select></label>
      <label className="aiLine">自动刷新间隔<select value={draft.interval} onChange={e=>patch({interval:+e.target.value})}>
        {[30,60,90,180,300,600].map(n=><option key={n} value={n}>{n<120?n+" 秒":n/60+" 分钟"}</option>)}
      </select></label>
      <small>低额度阈值适用于百分比。Harness 余额和赠金单独显示，保留近 7 天的本机余额记录。</small>
    </div>
    {invalid&&<small role="alert">{invalid}</small>}
    <button className="primary" disabled={!!invalid} onClick={()=>save(draft)}><Check/>保存设置</button>
    <button onClick={()=>set(defaults)}><RefreshCw/>恢复默认设置</button>
    <button onClick={()=>modal("plugins")}><Blocks/>管理数据源插件</button>
  </>;
}
