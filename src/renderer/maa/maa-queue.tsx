import React from "react"
import { BarChart3, Check, RefreshCw, ChevronLeft, ChevronRight, ListOrdered, Play, Smartphone, Square } from "lucide-react"
import "./queue.css"

type Round = {
  id: string, source: string, status: string, title: string, step?: string,
  submitted: number, ended?: number, detail?: string, report?: string
}
type Status = {
  sandbox: boolean, reports: boolean, problem: string, version: string, draining: boolean, closing: boolean, opening: boolean,
  saving: boolean, storagePaused: boolean, readFault: boolean, current: Round | null, waiting: Round[], history: Round[],
  stages: string[], materials: {id: string, name: string}[]
}
export const queueCall = (op:string, params = {}) => (window as any).fly.call("maaQueue", {op,...params})
const errorText = (e:any) => String(e?.message||e).replace(/^Error invoking remote method 'fly': (Error: )?/, "")
const taskNames = {Fight: "刷理智", Infrast: "基建换班", Recruit: "公开招募", Mall: "信用购物", Award: "领取奖励"}
const quantities = [["medicine","使用药剂","瓶"], ["stone","使用源石","颗"], ["times","指定次数","次"]] as const
type Task = keyof typeof taskNames
const keys = Object.keys(taskNames) as Task[]

export function useQueue() {
  const [state, set] = React.useState<Status>()
  const [error, fail] = React.useState("")
  React.useEffect(() => {
    let live = true, pending = false
    async function poll() {
      if (!live || document.hidden || pending) return
      pending = true
      try {
        const next = await queueCall("status")
        if (live) {set(next);fail("")}
      } catch(e) {if (live) fail(errorText(e))}
      finally {pending = false}
    }
    poll()
    const timer = setInterval(poll, 1500)
    document.addEventListener("visibilitychange",poll)
    return () => {live=false;clearInterval(timer);document.removeEventListener("visibilitychange",poll)}
  },[])
  return {state,error}
}

function RoundRow({row}:{row:Round}) {
  const when = new Date(row.ended || row.submitted)
  return <div className="mqRow">
    <div><b>{row.title}</b><small>{row.source} · {when.toLocaleString("zh-CN", {month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"})}
      {row.detail && " · " + row.detail}{row.report && " · " + row.report}</small></div>
    <span className={["失败","未确认"].includes(row.status) ? "mWarn" : ""}>{row.ended && row.step ? row.status+" · "+row.step : row.step || row.status}</span>
  </div>
}

export function RoundQueue({state,notice}:{state:Status,notice:(note:string)=>void}) {
  const [selected, select] = React.useState<Task[]>([])
  const [stage, choose] = React.useState("")
  const [enabled, enable] = React.useState<Record<string,boolean>>({})
  const [values, edit] = React.useState({times:1, medicine:1, stone:1, series:1, count:1})
  const [material, setMaterial] = React.useState("")
  const [busy, pending] = React.useState(false)
  const [stopping, stop] = React.useState("")
  const fight = selected.includes("Fight")
  const saving = state.saving || state.storagePaused
  const blocked = !!state.problem || saving || state.draining || state.opening || busy
  const target = state.materials.find(m=>m.id===material)
  const times = enabled.times ? values.times : undefined
  const series = enabled.series ? values.series : 1
  const medicine = enabled.medicine ? values.medicine : 0
  const stone = enabled.stone ? values.stone : 0
  const invalid = fight && (!state.stages.includes(stage) || enabled.material && !target || times && times<series)
  const preview = selected.map(key=>key==="Fight" ? (stage||"请选择关卡")+(times?" × "+times:"") : taskNames[key])
  async function submit(launch?:string) {
    pending(true)
    try {
      const params = {stage, medicine, stone, series, ...(enabled.times?{times}:{}),
        ...(enabled.material?{material:{id:material, count:values.count}}:{})}
      const payload = launch ? {launch} : {tasks:selected, ...(fight?{fight:params}:{})}
      await queueCall("submit",{payload,requestId:crypto.randomUUID()})
      notice(launch ? (state.sandbox?"已模拟启动":"已请求启动") : "已提交到队列，执行结果见本轮记录")
      if (!launch) {
        enable({...enabled, medicine:false, stone:false})
      }
    } catch(e) {notice(errorText(e))}
    finally {pending(false)}
  }
  async function retryStorage() {
    pending(true)
    try {
      await queueCall("retryStorage")
      notice(state.readFault ? "已重新读取队列和历史记录" : state.waiting.length ? "已保存，等待中的任务将按原顺序继续" : "已保存本轮结果")
    } catch(e) {notice(errorText(e))}
    finally {pending(false)}
  }
  async function cancel() {
    stop(state.current.id)
    try {await queueCall("cancel",{id:state.current.id});notice("已请求停止，正在等待执行回执")}
    catch(e) {notice(errorText(e));stop("")}
  }
  function option(key:string,label:string) {
    return <label><input type="checkbox" checked={!!enabled[key]}
      onChange={e=>enable({...enabled,[key]:e.target.checked})}/>{label}</label>
  }
  function quantity(key:string,disabled:boolean,label:string) {
    return <input type="number" aria-label={label} disabled={disabled} min={1} max={999} step={1}
      value={values[key]||""} required onChange={e=>edit({...values,[key]:Number(e.target.value)})}/>
  }
  return <div className="mPair mqPair">
    <form className="mCard mqForm" onSubmit={e=>{e.preventDefault();if(!blocked&&selected.length&&!invalid)submit()}}>
      <div className="mBetween"><h2><ListOrdered/>自选任务</h2><small>{state.sandbox?"开发沙盒 · 仅模拟":"按勾选顺序执行"}</small></div>
      <div className="mqChecks">
        {keys.map(key=><button type="button" key={key} aria-pressed={selected.includes(key)}
          onClick={()=>select(selected.includes(key)?selected.filter(t=>t!==key):[...selected,key])}>
          {selected.includes(key)&&<Check/>}{taskNames[key]}</button>)}
      </div>
      {fight&&<>
        <label className="mqField">关卡指定
          <select required value={stage} onChange={e=>choose(e.target.value)}>
            <option value="">选择开放关卡</option>{state.stages.map(code=><option key={code}>{code}</option>)}
          </select>
        </label>
        <details className="mqAdvanced">
          <summary>高级选项</summary>
          {quantities.map(([key,label,unit])=><div key={key} className="mqField">
            {option(key,label)}{quantity(key,!enabled[key],label+ "数量")}{unit}
          </div>)}
          <div className="mqField">
            {option("material","指定材料")}
            <select aria-label="目标材料" disabled={!enabled.material} required value={material} onChange={e=>setMaterial(e.target.value)}>
              <option value="">选择材料</option>
              {state.materials.map(m=><option value={m.id} key={m.id}>{m.name}</option>)}
            </select>
            {quantity("count",!enabled.material,"材料数量")} 个
          </div>
          <div className="mqField">
            {option("series","代理倍率")}
            <select aria-label="本轮代理倍率" disabled={!enabled.series} value={values.series}
              onChange={e=>edit({...values,series:Number(e.target.value)})}>
              {Array.from({length:11},(_,i)=><option key={i} value={i}>{i?i+" 倍":"自动"}</option>)}
            </select>
          </div>
        </details>
      </>}
      <div className="mqBudget">
        {selected.length?"唤醒游戏 → "+preview.join(" → "):"选择本轮任务"}
        {fight&&<><small>本轮上限　药剂 {medicine} 瓶 · 源石 {stone} 颗 · {times?times+" 次":"次数不限"} · {series?series+" 倍":"自动倍率"}</small>
          {enabled.material&&<small>掉落目标　{target?.name||"请选择材料"} × {values.count}</small>}
          {times<series&&<small className="mWarn">代理倍率超过指定次数</small>}</>}
      </div>
      <small>自选任务使用独立配置。基建自动换班，公招最多 4 次，信用购物不额外作战。最后一轮结束将关闭 MuMu，包括已打开的实例。</small>
      {state.problem&&!saving&&<p className="mProblem">{state.problem}</p>}
      <div className="mActions"><button className="mPrimary" disabled={blocked||!selected.length||!!invalid}>
        <Play/>{state.draining?"停用中":state.current?"加入队列":"一键执行"}</button>
        <button type="button" className="mWhite" disabled={busy||saving||state.draining||!!state.current||state.opening} onClick={()=>submit("maa")}>启动 MAA</button>
        <button type="button" className="mWhite" disabled={busy||saving||state.draining||!!state.current||state.opening} onClick={()=>submit("vm")}>启动 MuMu</button>
      </div>
    </form>
    <section className="mCard">
      <div className="mBetween"><h2><Smartphone/>双端队列</h2><small>等待 {state.waiting.length} 轮</small></div>
      {saving&&<div className="mqRecovery" role="status">
        <strong>{state.saving?(state.readFault?"正在重新读取队列…":"正在重试保存队列…"):"队列已暂停"}</strong>
        <p>{state.saving?(state.readFault?"正在核对历史记录和请求编号，核对完成前不会下发任务。":"正在保存执行状态，不会重新执行任务或发送战报。"):state.problem}</p>
        {!state.saving&&<>
          <small>{state.current?"请等待当前轮次结束并核对回执，再恢复保存。":"请保留当前窗口和队列文件。核对已完成的记录后再继续，已执行的任务不会重跑。"}</small>
          <button type="button" className="mPrimary" disabled={busy||!!state.current||state.opening||state.closing} onClick={retryStorage}>
            <RefreshCw/>{state.readFault?"重新读取队列":state.waiting.length?"重试保存并继续":"重试保存结果"}
          </button>
        </>}
      </div>}
      {state.current?<><RoundRow row={state.current}/>
        {!state.current.ended&&!state.closing&&state.current.step!=="核对战报"&&<button className="mStop" disabled={stopping===state.current.id} onClick={cancel}>
          <Square/>{stopping===state.current.id?"等待停止回执":"停止本轮"}</button>}</>:!saving&&<p className="mFine">暂无正在执行的任务</p>}
      <div className="mqHistory">{state.waiting.map(row=><RoundRow row={row} key={row.id}/>)}</div>
      <h3 className="mqHeading">最近记录</h3>
      <div className="mqHistory">{state.history.map(row=><RoundRow row={row} key={row.id}/>)}</div>
      {!state.history.length&&<small>电脑、手机和定时任务的结果都将保存在这里。</small>}
    </section>
  </div>
}

function Totals({title,items,blank}:{title:string,items:{name:string,qty:number}[],blank?:string}) {
  return <div className="mqTotals"><h3>{title}</h3>
    {items.length?<div className="mStage">{items.map(({name,qty},i)=><span key={i}>{name} × {qty.toLocaleString("zh-CN")}</span>)}</div>:
      <small>{blank||"此时段暂无记录"}</small>}</div>
}
export function History({recent}:{recent?:string}) {
  const [period, change] = React.useState("week")
  const [offset, move] = React.useState(0)
  const [data, set] = React.useState<any>()
  const [revision, refresh] = React.useReducer(n=>n+1,0)
  const [problem, fail] = React.useState("")
  React.useEffect(()=>{
    let live = true
    set(null)
    fail("")
    queueCall("stats",{period,offset}).then(r=>live&&set(r)).catch(e=>live&&fail(errorText(e)))
    return ()=>{live=false}
  },[period,offset,recent,revision])
  const partial = !!(data?.incompleteDays?.length || data?.invalidRuns || data?.excludedSessions)
  const unknown = partial && !data.count
  return <div className="mCard mqStats">
    <div className="mBetween">
      <h2><BarChart3/>历史统计</h2>
      <div className="mTabs">{[["week","按周"],["month","按月"]].map(([key,label])=>
        <button key={key} aria-pressed={period===key} onClick={()=>{change(key);move(0)}}>{label}</button>)}</div>
      <div className="mBetween">
        <button aria-label="上一个时段" disabled={offset>=52} onClick={()=>move(offset+1)}><ChevronLeft/></button>
        <span>{data?data.from+" – "+data.to:"读取中"}</span>
        <button aria-label="下一个时段" disabled={!offset} onClick={()=>move(offset-1)}><ChevronRight/></button>
      </div>
    </div>
    {problem&&<p className="mProblem">{problem}</p>}
    {data&&<>
      <div className="mStats">
        <div><small>{partial?"已核实作战":"作战"}</small><strong>{unknown?"—":data.count+" 次"}</strong></div>
        <div><small>执行用时</small><strong>{Math.floor(data.seconds/60)} 分 {data.seconds%60} 秒</strong></div>
        <div><small>消耗理智</small><strong>{unknown?"—":data.sanity}{!unknown&&data.missingCost?" 以上":""}</strong></div>
      </div>
      <div className="mStage">
        <span>MAA 日报 {(data.incompleteDays.length||data.excludedSessions)&&!data.guiCount?"未确认":data.guiCount+" 次"}</span>
        <span>自选回执 {data.invalidRuns&&!data.customCount?"未确认":data.customCount+" 次"}</span>
        <span>药剂 × {unknown?"—":data.medicine}</span><span>源石 × {unknown?"—":data.stones}</span>
      </div>
      {partial&&<div className="mProblem" role="status">
        <strong>统计不完整，仅汇总已核实的数据。</strong>
        {!!data.incompleteDays.length&&<p>暂不可读或内容异常的日报　{data.incompleteDays.join("、")}</p>}
        {!!data.excludedSessions&&<p>与未确认任务重叠或无法判定归属的作战记录有 {data.excludedSessions} 条，已排除。</p>}
        {!!data.invalidRuns&&<p>已排除 {data.invalidRuns} 条异常自选回执。</p>}
        <button className="mLink" onClick={refresh}><RefreshCw/>重新读取统计</button>
      </div>}
      <Totals title="任务结果" items={data.results}/>
      <Totals title="关卡次数" items={data.stages} blank={unknown?"暂无可核实的场次":undefined}/>
      <Totals title="作战掉落" items={data.drops} blank={unknown?"暂无可核实的掉落":undefined}/>
      <Totals title="仓库净增" items={data.net} blank={data.scans?"未识别到增加":"暂无连续两天的仓库扫描"}/>
      <p className="mFine">按游戏日凌晨 4 点换日。MAA 同一天的作战日报仅计算一次，另加独立自选任务回执。仓库净增单独比较相邻两次日扫描，已含掉落，不计入作战总量。</p>
    </>}
  </div>
}
