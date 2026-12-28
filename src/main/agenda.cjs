"use strict";
const {randomUUID}=require("node:crypto");
const {parseArray}=require("./strict-json.cjs");
const {createListStore,validTime}=require("./daily-store.cjs");
const {dayKey,atNoon,shift,occurs,repeats,reminders}=require("./agenda-model.mjs");

const validDay=s=>typeof s==="string" && /^(?:19|20|21)\d\d-\d\d-\d\d$/.test(s) && dayKey(atNoon(s))===s;
function check(ok){if(!ok)throw Error("请核对日程标题、日期、时间和提醒设置")}
function fields({title,day,at,repeat,lead}){
  check(typeof title==="string" && title.trim() && title.length<=100 && !/[\x00-\x1f\x7f]/.test(title));
  check(validDay(day) && (at===""||validTime(at)));
  check(typeof repeat==="string" && Object.hasOwn(repeats,repeat) && (lead===null||(at&&reminders.includes(lead))));
  return {title:title.trim(),day,at,repeat,lead};
}
function decode(bytes){
  const rows=parseArray(bytes),ids=new Set();
  check(rows.length<=3000);
  for(const item of rows){
    fields(item);
    check(typeof item.id==="string" && !!item.id && !ids.has(item.id) && typeof item.revision==="string");
    ids.add(item.id);
    if(item.deliveries!==undefined){
      const dates=new Set();
      check(Array.isArray(item.deliveries));
      for(const d of item.deliveries){
        check(validDay(d.day)&&!dates.has(d.day)&&typeof d.key==="string"&&/^[a-f0-9]{32}$/.test(d.key));
        check(["pending","sending","unknown"].includes(d.state));
        check(d.body===undefined||(typeof d.body==="string"&&d.body.length<=160));
        dates.add(d.day);
      }
    }
    check(Array.isArray(item.done)&&item.done.every(validDay)&&(!item.reminded||validDay(item.reminded)));
  }
  return rows;
}
// This file only records attempts that failed *before* creating an inbox
// item. Never use it as proof that an interrupted send can be repeated.
function decodeDeferred(bytes){
  const entries=parseArray(bytes);
  for(const d of entries){
    check(typeof d?.id==="string"&&typeof d.revision==="string"&&validDay(d.day));
    check(validTime(d.at)&&reminders.includes(d.lead)&&validDay(d.start)&&Object.hasOwn(repeats,d.repeat));
    check(typeof d.key==="string"&&/^[a-f0-9]{32}$/.test(d.key));
  }
  return entries;
}
module.exports=function createAgenda({home,notify,now=()=>new Date(),enqueue=(_key,title,body)=>notify(title,body),received=()=>false}){
  const store=createListStore(home,"agenda.json",decode);
  const fallback=createListStore(home,"agenda-pending.json",decodeDeferred);
  let rows, deferred=[], readOnly=false;
  function defer(entries){
    if(!entries.length)return;
    deferred.push(...entries);
    // Keep the in-memory copy if the entire profile is temporarily unwritable.
    if(!readOnly)try{fallback.save(deferred)}catch{}
  }
  const problem="个人日程无法读取或保存。请检查 agenda.json 和 agenda-pending.json，恢复后重新读取。";
  function load(){
    try {
      rows=store.load();
      // An unreadable backup must not hide the primary calendar. Keep any
      // unsaved attempts in memory until both stores can be reconciled.
      try{
        const saved=fallback.load();
        deferred=deferred.concat(saved);
        readOnly=false;
      }catch{readOnly=true}
      const byId=new Map(rows.map(row=>[row.id,row]));
      deferred=deferred.filter(d=>{
        const row=byId.get(d.id);
        if(!row||row.revision!==d.revision||row.at!==d.at||row.lead!==d.lead||
           row.day!==d.start||row.repeat!==d.repeat||!occurs(row,d.day)||
           row.done.includes(d.day)||row.reminded>=d.day||row.deliveries?.some(r=>r.day===d.day))return false;
        (row.deliveries??=[]).push({day:d.day,key:d.key,state:"pending"});
        return true;
      });
    }catch {rows=undefined;throw Error(problem)}
  }
  function persist(next){
    try {store.save(next);rows=next}
    catch {rows=undefined;throw Error(problem)}
    // Every pending item is now in the primary file or has been explicitly
    // removed. Old fallback entries are harmless after a crash (see load).
    if(deferred.length){
      deferred=[];
      if(!readOnly)try{fallback.save([])}catch{}
    }
  }
  function confirmed(row,delivery){
    // Legacy records have no frozen body. Accept only the two original date
    // formats, since a reboot can occur after midnight.
    const bodies=delivery.body?[delivery.body]:["今天",delivery.day].map(
      date=>row.title+" · "+date+" "+row.at);
    try{return bodies.some(body=>received(delivery.key,"日程提醒",body)===true)}
    catch{return false}
  }
  function record(row,day,delivery){
    const next={...row,deliveries:(row.deliveries||[]).filter(d=>d.day!==day)};
    if(delivery)next.deliveries.push(delivery);
    else if(!row.reminded||row.reminded<day)next.reminded=day;
    persist(rows.map(r=>r.id===row.id?next:r));
    return next;
  }
  function deliver(row,day,registered){
    const previous=row.deliveries?.find(d=>d.day===day);
    if(previous&&previous.state!=="pending")return;
    const key=previous?.key??randomUUID().replaceAll("-","");
    // First commit the intent. An interrupted send can only be reconciled
    // by identifier, never by retrying an unconfirmed delivery.
    const body=row.title+" · "+(day===dayKey(now())?"今天":day)+" "+row.at;
    const intent={day,key,state:"sending",body};
    const staged=record(row,day,intent);
    registered?.();
    let pending;
    try{
      enqueue(key,"日程提醒",body);
    }catch(error){
      if(!confirmed(row,intent))pending={...intent,state:error?.notWritten===true?"pending":"unknown"};
    }
    record(staged,day,pending);
  }
  function command(input){
    const {op,id,revision,day}=input;
    if(op==="reminders"){
      if(!rows)load();
      const blocked=new Set(deferred.map(d=>d.key));
      const warnings=rows.flatMap(row=>(row.deliveries||[]).map(d=>({
        id:row.id,revision:row.revision,day:d.day,title:row.title,at:row.at,
        state:blocked.has(d.key)?"unregistered":d.state==="sending"?"unknown":d.state,
      })));
      return input.withStatus?{warnings,readOnly}:warnings;
    }
    if(op==="list")load();
    else {
      if(!rows)throw Error(problem);
      if(readOnly)throw Error("日程暂为只读，请恢复 agenda-pending.json 后重新读取。");
      const version=randomUUID();
      if(op==="add"){
        persist([...rows,{...fields(input),id:randomUUID(),revision:version,done:[]}]);
      }else{
        const item=rows.find(r=>r.id===id);
        if(!item||item.revision!==revision)throw Error("日程已变更，请重新读取");
        if(op==="retryReminder"||op==="dismissReminder"){
          const delivery=item.deliveries?.find(d=>d.day===day);
          if(!delivery)throw Error("该提醒已处理");
          if(op==="dismissReminder")record(item,day,null);
          else {
            if(delivery.state!=="pending"||item.done.includes(day)||!occurs(item,day)||item.lead===null)
              throw Error("无法安全补发，请核对原提醒");
            deliver(item,day);
          }
        }else if(op==="delete")persist(rows.filter(r=>r!==item));
        else {
          let updated;
          if(op==="complete"){
            check(validDay(day)&&occurs(item,day)&&typeof input.done==="boolean");
            const done=item.done.filter(d=>d!==day);
            if(input.done)done.push(day);
            updated={...item,done};
            if(input.done&&item.deliveries)updated.deliveries=item.deliveries.filter(d=>d.day!==day||d.state!=="pending");
          }else if(op==="edit"){
            const values=fields(input);
            const moved=item.day!==values.day || item.repeat!==values.repeat;
            updated={...item,...values,done:moved?[]:item.done};
            if(moved||item.at!==values.at||item.lead!==values.lead){
              delete updated.reminded;
              delete updated.deliveries;
            }
          }else throw Error("未知的日程操作");
          updated.revision=version;
          persist(rows.map(r=>r===item?updated:r));
        }
      }
    }
    const items=rows.map(({reminded,deliveries,...row})=>row);
    return input.withStatus?{items,readOnly}:items;
  }

  // The deadline can fall on a different day than the reminder. Compare
  // instants for the lead time and local calendar dates for recurrence.
  function tick(){
    const unregistered=new Map();
    try {
      if(!rows||readOnly)load();
      const clock=now(), today=dayKey(clock);
      const days=[today,shift(today,1),shift(today,2)];
      // Collect the full minute before writing the first intent. If a
      // replacement fails, later reminders must remain visible as well.
      const due=new Map();
      for(const row of rows){
        if(row.lead===null)continue;
        for(const day of days){
          if(row.reminded>=day||row.done.includes(day)||!occurs(row,day))continue;
          const date=new Date(day+"T"+row.at+":00");
          const elapsed=clock.getTime()-(date.getTime()-row.lead*60000);
          if(!Number.isFinite(elapsed)||elapsed<0||elapsed>=60000)continue;
          due.set(row.id,day);
          if(!row.deliveries?.some(d=>d.day===day))
            unregistered.set(row.id,{id:row.id,revision:row.revision,day,
              at:row.at,lead:row.lead,start:row.day,repeat:row.repeat});
          break;
        }
      }
      if(readOnly){
        // Never replace the failed backup or send while reconciliation is
        // blocked. Persist only unattempted delivery metadata in the healthy
        // primary file, so the warning also survives a restart mid-outage.
        if(unregistered.size||deferred.length){
          for(const row of rows){
            const entry=unregistered.get(row.id);
            if(entry)(row.deliveries??=[]).push({
              day:entry.day,key:randomUUID().replaceAll("-",""),state:"pending",
            });
          }
          persist(rows);
        }
        return;
      }
      // Once storage recovers, keep late items in the primary list for
      // explicit retry. Do not dispatch reminders beyond the due minute.
      if(deferred.length&&!due.size)persist(rows);
      for(let row of rows){
        if(row.lead===null)continue;
        for(const d of row.deliveries||[]){
          if(d.state==="sending"||d.state==="unknown"){
            if(confirmed(row,d))row=record(row,d.day,null);
            else if(d.state==="sending")row=record(row,d.day,{...d,state:"unknown"});
          }
        }
        const day=due.get(row.id);
        if(day&&!(row.reminded>=day))deliver(row,day,()=>unregistered.delete(row.id));
      }
    }catch{
      // Only entries without a committed intent qualify. A failed writeback
      // after enqueue is reconciled exclusively against the original key.
      defer([...unregistered.values()].map(d=>({...d,key:randomUUID().replaceAll("-","")})));
    }
  }
  return {command,tick};
};
