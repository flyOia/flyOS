import React, {useEffect, useMemo, useRef, useState} from "react";
import {
  ArrowLeft, ArrowUpRight, Bell, BookOpen, CalendarDays, Check, ChevronLeft, ChevronRight,
  CircleCheck, Clock3, ListTodo, Pencil, Plus, RefreshCw, Timer, Trash2, X,
} from "lucide-react";
import {atNoon,dayAfterSave,dayKey,entriesFor,homeworkRows,reminders,repeats,shift,shiftMonth,span} from "../main/agenda-model.mjs";
import "./agenda.css";

type Personal = {
  id?:string; revision?:string; title:string; at:string; day:string;
  repeat:string; lead:number|null; done?:string[];
};
type Props = {
  page:"month"|"daily"; now:Date; tasks:any[]; dailyIssue:string; homework:any;
  openPage:(page:string)=>void; home:()=>void; automation:React.ReactNode;
};
const types={personal:"个人日程",homework:"学习通",auto:"自动任务"};
const views={month:"月",week:"周",day:"日"};
const week=["一","二","三","四","五","六","日"];
const dayLabel=(day:string)=>atNoon(day).toLocaleDateString("zh-CN",{month:"long",day:"numeric",weekday:"short"});
const call=(arg:object)=>(window as any).fly.call("agenda",arg);
const dragType="application/x-flyos-personal-event";
const eventKey=(r:any)=>r.type+"-"+r.id;

type Reminder={id:string;revision:string;day:string;title:string;at:string;state:"pending"|"unknown"|"unregistered"};
function ReminderWarnings({items,readOnly,onStatus}:{items:Personal[];readOnly:boolean;onStatus:(value:boolean)=>void}){
  const [warnings,show]=useState<Reminder[]>([]);
  const [error,warn]=useState("");
  const [busy,lock]=useState(false);
  const request=useRef(0);
  async function refresh(){
    const token=++request.current;
    try{
      const status=await call({op:"reminders",withStatus:true});
      if(token===request.current){
        show(status.warnings);
        onStatus(status.readOnly);
      }
    }catch{
      if(token===request.current)warn("提醒记录暂时无法读取，请核对日程文件。");
    }
  }
  useEffect(()=>{
    void refresh();
    const timer=setInterval(refresh,5000);
    return ()=>{clearInterval(timer);request.current++};
  },[items]);
  async function act(row:Reminder,op:string){
    if(busy||readOnly)return;
    lock(true);warn("");
    try{await call({op,id:row.id,revision:row.revision,day:row.day})}
    catch{warn("此提醒无法处理，请核对日程和收件箱。")}
    finally{await refresh();lock(false)}
  }
  if(!warnings.length&&!error)return null;
  return <div className="agReminders" aria-live="polite">
    {warnings.map(r=><div key={r.id+r.day} className="agAlert">
      <span>{r.title} · {r.day} {r.at} · {r.state==="unregistered"?"提醒登记失败，请解除日程文件占用后重试":r.state==="pending"?"提醒未写入收件箱":"提醒是否已入箱尚未确认，请先核对，系统不会重发"}</span>
      {r.state!=="unknown"&&<button disabled={busy||readOnly} onClick={()=>act(r,"retryReminder")}>重试提醒</button>}
      <button disabled={busy||readOnly} onClick={()=>act(r,"dismissReminder")}>已知晓</button>
    </div>)}
    {error&&<div className="agAlert">{error}<button onClick={()=>{warn("");void refresh()}}>重新读取</button></div>}
  </div>;
}

function Editor({draft,save,close,busy,error}:{
  draft:Personal;save:(arg:any)=>void;close:()=>void;busy:boolean;error:string;
}){
  const dialog=useRef<HTMLDialogElement>(null);
  const [value,set]=useState(draft);
  const [deleting,remove]=useState(false);
  const patch=(edit:Partial<Personal>)=>set(old=>({...old,...edit}));
  useEffect(()=>{
    const el=dialog.current!;
    el.showModal();
    return ()=>el.close();
  },[]);
  const series=draft.id&&draft.repeat!=="none";
  return <dialog ref={dialog} className="agendaEditor" aria-labelledby="agendaEditorName"
    onCancel={e=>{e.preventDefault();if(!busy)close()}}>
    <form onSubmit={e=>{e.preventDefault();if(!busy)save({...value,op:value.id?"edit":"add"})}}>
      <div className="agRow">
        <h2 id="agendaEditorName">{draft.id?"编辑日程":"新建日程"}</h2>
        <button type="button" disabled={busy} aria-label="关闭编辑" onClick={close}><X/></button>
      </div>
      <label>标题<input autoFocus required maxLength={100} value={value.title} placeholder="要完成什么？"
        onChange={e=>patch({title:e.target.value})}/></label>
      <div className="agFields">
        <label>{value.repeat==="none"?"日期":"开始日期"}<input required type="date" min="1900-01-01" max="2199-12-31"
          value={value.day} onChange={e=>patch({day:e.target.value})}/></label>
        <label>时间（留空为待办）<input type="time" value={value.at} onChange={e=>patch({at:e.target.value,lead:e.target.value?value.lead:null})}/></label>
        <label>重复<select value={value.repeat} onChange={e=>patch({repeat:e.target.value})}>
          {Object.entries(repeats).map(([id,label])=><option key={id} value={id}>{String(label)}</option>)}
        </select></label>
        <label>桌面提醒<select disabled={!value.at} value={value.lead??""}
          onChange={e=>patch({lead:e.target.value===""?null:Number(e.target.value)})}>
          <option value="">不提醒</option>
          {reminders.map(n=><option key={n} value={n}>{n===0?"准时":n===1440?"提前一天":"提前 "+n+" 分钟"}</option>)}
        </select></label>
      </div>
      {value.repeat==="monthly"&&<small>当月没有对应日期时跳过该月。</small>}
      {series&&<small>编辑与删除影响整组日程，勾选完成只影响当天。更改开始日期或重复规则会重置完成记录。</small>}
      {error&&<p role="alert">{error}</p>}
      {deleting?<div className="agRow">
        <span>删除{series?"整组":"这条"}日程？</span>
        <button type="button" disabled={busy} onClick={()=>remove(false)}>取消</button>
        <button type="button" className="agDanger" disabled={busy} onClick={()=>save({op:"delete",id:draft.id,revision:draft.revision})}>确认删除</button>
      </div>:<div className="agRow">
        {draft.id&&<button type="button" className="agDanger" disabled={busy} onClick={()=>remove(true)}><Trash2/>删除</button>}
        <button className="agPrimary" disabled={busy||!value.title.trim()}><Check/>保存日程</button>
      </div>}
    </form>
  </dialog>;
}

export function AgendaCenter({page,now,tasks,dailyIssue,homework,openPage,home,automation}:Props){
  const calendar=page==="month";
  const today=dayKey(now);
  const [day,select]=useState(today);
  const [view,changeView]=useState<keyof typeof views>("month");
  const [personal,setPersonal]=useState<Personal[]>([]);
  const [kind,setKind]=useState("all"),[status,setStatus]=useState("all");
  const [assignmentFilter,filterAssignments]=useState("全部");
  const [draft,edit]=useState<Personal|null>(null);
  const [error,warn]=useState(""),[busy,setBusy]=useState(false);
  const [loadedOnce,loaded]=useState(false);
  const [readOnly,setReadOnly]=useState(false);
  const ready=loadedOnce&&!readOnly;
  const saving=useRef(false);
  const [hover,dragTo]=useState("");
  const [moving,drag]=useState<Personal|null>(null);
  const [move,confirmMove]=useState<Personal|null>(null);
  const [message,say]=useState("");
  const board=homework?.widgets?.board??homework;
  const minute=Math.floor(now.getTime()/60000);
  const assignments=useMemo(()=>homeworkRows(board,now),[board,minute]);
  const days=useMemo(()=>span(day,calendar?view:"week"),[day,calendar,view]);
  const rows=useMemo(()=>{
    const all=new Map<string,any[]>();
    for(const date of days)all.set(date,entriesFor(date,personal,assignments,tasks,today,!calendar));
    return all;
  },[days,personal,assignments,tasks,today,calendar]);
  const items=rows.get(day)||[];
  const visible=calendar?items:items.filter(r=>(kind==="all"||kind===r.type)&&
    (status==="all"||r.done===(status==="done")));
  const completed=items.filter(r=>r.done).length;
  const undated=assignments.filter(r=>!r.day && (calendar||assignmentFilter==="全部"||assignmentFilter===r.status));
  const due=assignments.filter(r=>r.pending&&r.day&&!r.late).slice(0,6);
  const date=atNoon(day);
  const header=calendar&&view==="month"?date.getFullYear()+" 年 "+(date.getMonth()+1)+" 月":
    calendar&&view==="week"?days[0].slice(5).replace("-","/")+" – "+days[6].slice(5).replace("-","/"):dayLabel(day);
  const boardNote=!board?"未接入学习通":board.error?"作业暂时无法读取":board.snapshotMissing?"等待首次同步":
    board.stale?"作业为上次同步的记录":"";
  async function save(arg:any){
    if(saving.current)return;
    saving.current=true;setBusy(true);warn("");
    try{
      const next=await call({...arg,withStatus:true});
      setPersonal(next.items);setReadOnly(next.readOnly);loaded(true);
      if(arg.op!=="list"){
        edit(null);confirmMove(null);
        const previous=arg.op==="edit"?personal.find(item=>item.id===arg.id):undefined;
        select(current=>dayAfterSave(current,arg,previous));
        if(arg.op==="add"){setKind("all");setStatus("all")}
        say(arg.op==="delete"?"日程已删除":"日程已保存");
      }
    }catch(err){
      warn(String((err as Error).message||"日程未保存").replace(/^.*?Error: /,""));
    }finally{saving.current=false;setBusy(false)}
  }
  useEffect(()=>{void save({op:"list"})},[]);
  useEffect(()=>{if(!message)return;const timer=setTimeout(()=>say(""),1800);return ()=>clearTimeout(timer)},[message]);
  function change(n:number){
    select(calendar&&view==="month"?shiftMonth(day,n):shift(day,n*(calendar&&view==="week"?7:1)));
  }
  function create(at=""){
    warn("");edit({title:"",day,at,repeat:"none",lead:null});
  }
  function dragProps(item?:Personal){
    if(!item||!ready)return {};
    return {draggable:!busy,onDragStart:(e:React.DragEvent)=>{
      e.dataTransfer.setData(dragType,item.id!);e.dataTransfer.effectAllowed="move";drag(item);
    },onDragEnd:()=>{drag(null);dragTo("")}};
  }
  function dropProps(target:string,at?:string){
    const key=target+(at||"");
    return {
      "data-over":hover===key||undefined,
      onDragOver:(e:React.DragEvent)=>{
        if(!moving||!e.dataTransfer.types.includes(dragType))return;
        e.preventDefault();e.dataTransfer.dropEffect="move";dragTo(key);
      },
      onDragLeave:(e:React.DragEvent)=>{if(!e.currentTarget.contains(e.relatedTarget as Node))dragTo("")},
      onDrop:(e:React.DragEvent)=>{
        e.preventDefault();e.stopPropagation();dragTo("");drag(null);
        if(!moving||e.dataTransfer.getData(dragType)!==moving.id)return;
        const update={...moving,day:target,at:at??moving.at};
        if(update.day===moving.day&&update.at===moving.at)return;
        if(moving.repeat==="none")void save({...update,op:"edit"});
        else confirmMove(update);
      }
    };
  }
  function timeline(list:any[]){
    if(!list.length)return <div className="agBlank"><CircleCheck/><span>{items.length?"没有符合筛选条件的任务":"当天暂无安排"}</span>
      <button disabled={!ready} onClick={()=>create()}>添加待办</button></div>;
    return <ol className="agTimeline">{list.map(r=><li key={eventKey(r)} data-type={r.type}
      className={r.done?"agDone":""} {...dragProps(r.item)}>
      <time>{r.late&&r.day!==day?r.day.slice(5):r.at||(r.type==="auto"?"未记录":"全天")}</time>
      {r.item?<button className="agTick" aria-pressed={r.done} aria-label={(r.done?"撤回完成 ":"完成 ")+r.title}
        disabled={!ready||busy} onClick={()=>save({op:"complete",id:r.id,revision:r.item.revision,day,done:!r.done})}>
        {r.done&&<Check/>}</button>:<i className="agSource">{r.type==="homework"?<BookOpen/>:<Timer/>}</i>}
      <div><strong>{r.title}</strong><small><span className={r.late?"agDanger":""}>{r.status}</span>
        {r.note&&" · "+r.note}</small></div>
      {r.item&&<button className="agEdit" disabled={!ready||busy} aria-label={"编辑 "+r.title} onClick={()=>{warn("");edit(r.item)}}><Pencil/></button>}
    </li>)}</ol>;
  }
  const picker=<div className="agPicker">
    <button aria-label="上一时段" onClick={()=>change(-1)}><ChevronLeft/></button>
    <label><input aria-label="选择日期" type="date" min="1900-01-01" max="2199-12-31" value={day}
      onChange={e=>{if(e.target.value&&e.target.validity.valid)select(e.target.value)}}/>{header}</label>
    <button aria-label="下一时段" onClick={()=>change(1)}><ChevronRight/></button>
    <button onClick={()=>select(today)}>今天</button>
  </div>;
  return <div className="agenda" data-page={page}>
    <div className="agTop">
      <button onClick={home} aria-label="返回工作台"><ArrowLeft/></button>
      <h1>{calendar?"本月日历":"每日任务"}</h1>
      <button onClick={()=>openPage(calendar?"daily":"month")}>{calendar?<ListTodo/>:<CalendarDays/>}{calendar?"每日任务":"本月日历"}</button>
      <button className="agPrimary" disabled={!ready||busy} onClick={()=>create()}><Plus/>新建日程</button>
    </div>
    {readOnly&&<div role="alert" className="agAlert">
      备用提醒记录无法读取，日程暂为只读。请保留并检查 agenda-pending.json，恢复后核对未发送的提醒。
      <button disabled={busy} onClick={()=>save({op:"list"})}><RefreshCw/>重新读取日程</button>
    </div>}
    <ReminderWarnings items={personal} readOnly={readOnly} onStatus={setReadOnly}/>
    {error&&!draft&&<div role="alert" className="agAlert">{error}<button onClick={()=>save({op:"list"})}><RefreshCw/>重新读取</button></div>}
    {move&&<div role="alert" className="agAlert">整组日程改从 {move.day} {move.at} 开始，完成记录将重置。
      <button onClick={()=>confirmMove(null)}>取消</button><button disabled={!ready||busy} onClick={()=>save({...move,op:"edit"})}>确认移动</button></div>}
    <div className="agLayout">
      <section className="agMain">
        <div className="agTools">{picker}
          {calendar?<div className="agSegments">{Object.entries(views).map(([key,label])=>
            <button aria-pressed={key===view} key={key} onClick={()=>changeView(key as keyof typeof views)}>{label}</button>)}</div>:
            <div className="agProgress"><span title="自动任务按启动回执计数，执行结果请查看对应插件">已完成 {completed} / {items.length}</span>
              <progress max={items.length||1} value={completed}/></div>}
        </div>
        {calendar?<div className="agLegend">{Object.entries(types).map(([key,label])=>
          <span data-type={key} key={key}><i/>{label}</span>)}</div>:null}
        {calendar&&view==="day"?<div className="agHours">
          {Array.from({length:24},(_,h)=>String(h).padStart(2,"0")+":00").map(at=>
            <div key={at} {...dropProps(day,at)}><button onClick={()=>create(at)} disabled={!ready}>{at}</button>
              <div>{items.filter(r=>r.at&&r.at.slice(0,2)===at.slice(0,2)).map(r=>
                <span key={eventKey(r)} data-type={r.type} className="agEvent" {...dragProps(r.item)}>{r.at}　{r.title}</span>)}</div>
            </div>)}
        </div>:<div className={"agGrid ag-"+(calendar?view:"strip")} key={days[0]+view}>
          {week.map(s=><div key={s} className="agWeekday">{s}</div>)}
          {days.map(d=>{
            const entries=rows.get(d)||[];
            const limit=view==="month"?3:entries.length;
            return <div className="agCell" key={d} data-chosen={day===d||undefined} data-today={d===today||undefined}
              data-outside={calendar&&view==="month"&&day.slice(0,7)!==d.slice(0,7)||undefined} {...dropProps(d)}>
              <button aria-label={d+"，"+entries.length+" 项"} aria-pressed={day===d} onClick={()=>select(d)}>
                <time>{Number(d.slice(-2))}</time>
                {calendar?entries.slice(0,limit).map(r=>
                  <span key={eventKey(r)} className="agEvent" title={r.title} data-type={r.type}
                    {...dragProps(r.item)}>{r.at&&view==="week"?r.at+" ":""}{r.title}</span>):
                  <small>{entries.length?entries.length+" 项":" "}</small>}
                {calendar&&entries.length>limit&&<small>另有 {entries.length-limit} 项</small>}
              </button>
            </div>;
          })}
        </div>}
        {!calendar&&<>
          <div className="agFilters">
            <div className="agSegments">{Object.entries({all:"全部",...types}).map(([key,label])=>
              <button key={key} aria-pressed={kind===key} onClick={()=>setKind(key)}>{label}</button>)}</div>
            <select aria-label="完成状态" value={status} onChange={e=>setStatus(e.target.value)}>
              <option value="all">全部状态</option><option value="todo">未完成</option><option value="done">已完成</option>
            </select>
          </div>
          <h2><Clock3/>当天时间轴</h2>
          {timeline(visible)}
        </>}
      </section>
      <div className="agSide">
        {calendar?<><h2>{dayLabel(day)}<small>{items.length} 项</small></h2>{timeline(items)}
          <h2><Bell/>即将截止</h2>
          {!due.length&&<small>没有即将截止的作业</small>}
          {due.map(r=><button key={r.id} className="agDue" onClick={()=>select(r.day)}>
            <span>{r.title}<small>{r.day.slice(5)} {r.at} · {r.note||"学习通"}</small></span><ArrowUpRight/></button>)}
        </>:<>
          <h2><BookOpen/>学习通作业</h2>
          <small>提交状态由学习通同步。今天的时间轴也会列出已逾期作业。</small>
          <div className="agCounts">{["待提交","即将截止","已逾期"].map(s=>
            <button key={s} aria-pressed={assignmentFilter===s} onClick={()=>filterAssignments(assignmentFilter===s?"全部":s)}>
              <strong>{assignments.filter(r=>r.status===s).length}</strong>{s}</button>)}</div>
          <div className="agAssignments">
            {assignments.filter(r=>r.pending&&r.day&&(assignmentFilter==="全部"||assignmentFilter===r.status)).map(r=>
              <button key={r.id} className="agDue" onClick={()=>{select(r.day);setKind("homework");setStatus("todo")}}>
                <span>{r.title}<small className={r.late?"agDanger":""}>{r.day.slice(5)} {r.at||"时刻待定"} · {r.status}</small></span>
                <ArrowUpRight/>
              </button>)}
          </div>
        </>}
        {undated.length>0&&<details className="agAuto agUndated" open={undated.some(r=>r.pending)||undefined}>
          <summary><Clock3/>时间待定<small>{undated.length} 项</small></summary>
          <small>缺少明确截止日期，不计入当天进度。</small>
          <div className="agAssignments">{undated.map(r=>
            <div key={r.id} className="agDue"><span>{r.title}
              <small className={r.late?"agDanger":""}>{r.status}{r.note&&" · "+r.note}</small>
            </span></div>)}</div>
        </details>}
        {boardNote&&<small>{boardNote}</small>}
        {dailyIssue&&<p role="alert" className="agDanger">{dailyIssue}</p>}
        {!calendar&&<details className="agAuto" open={!!dailyIssue||undefined}>
          <summary><Timer/>程序与 MAA 定时任务<small>{tasks.length} 项</small></summary>
          <div>{automation}</div>
        </details>}
      </div>
    </div>
    <span role="status" className="agSaved">{message}</span>
    {draft&&<Editor draft={draft} busy={busy} error={error} save={save} close={()=>{edit(null);warn("")}}/>}
  </div>;
}
