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
        dates.add(d.day);
      }
    }
    check(Array.isArray(item.done)&&item.done.every(validDay)&&(!item.reminded||validDay(item.reminded)));
  }
  return rows;
}
module.exports=function createAgenda({home,notify,now=()=>new Date(),enqueue=(_key,title,body)=>notify(title,body),received=()=>false}){
  const store=createListStore(home,"agenda.json",decode);
  let rows;
  const problem="个人日程无法读取或保存。请检查 agenda.json，恢复后重新读取。";
  function load(){
    try {rows=store.load()}
    catch {rows=undefined;throw Error(problem)}
  }
  function persist(next){
    try {store.save(next);rows=next}
    catch {rows=undefined;throw Error(problem)}
  }
  function confirmed(key){
    try{return received(key)===true}catch{return false}
  }
  function record(row,day,delivery){
    const next={...row,deliveries:(row.deliveries||[]).filter(d=>d.day!==day)};
    if(delivery)next.deliveries.push(delivery);
    else if(!row.reminded||row.reminded<day)next.reminded=day;
    persist(rows.map(r=>r.id===row.id?next:r));
    return next;
  }
  function deliver(row,day){
    const previous=row.deliveries?.find(d=>d.day===day);
    if(previous&&previous.state!=="pending")return;
    const key=previous?.key??randomUUID().replaceAll("-","");
    // First commit the intent. An interrupted send can only be reconciled
    // by identifier, never by retrying an unconfirmed delivery.
    const staged=record(row,day,{day,key,state:"sending"});
    let pending;
    try{
      enqueue(key,"日程提醒",row.title+" · "+(day===dayKey(now())?"今天":day)+" "+row.at);
    }catch(error){
      if(!confirmed(key))pending={day,key,state:error?.notWritten===true?"pending":"unknown"};
    }
    record(staged,day,pending);
  }
  function command(input){
    const {op,id,revision,day}=input;
    if(op==="reminders"){
      if(!rows)load();
      return rows.flatMap(row=>(row.deliveries||[]).map(d=>({
        id:row.id,revision:row.revision,day:d.day,title:row.title,at:row.at,
        state:d.state==="sending"?"unknown":d.state,
      })));
    }
    if(op==="list")load();
    else {
      if(!rows)throw Error(problem);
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
    return rows.map(({reminded,deliveries,...row})=>row);
  }

  // The deadline can fall on a different day than the reminder. Compare
  // instants for the lead time and local calendar dates for recurrence.
  function tick(){
    try {
      if(!rows)load();
      const clock=now(), today=dayKey(clock);
      const days=[today,shift(today,1),shift(today,2)];
      for(let row of rows){
        if(row.lead===null)continue;
        for(const d of row.deliveries||[]){
          if(d.state==="sending"||d.state==="unknown"){
            if(confirmed(d.key))row=record(row,d.day,null);
            else if(d.state==="sending")row=record(row,d.day,{...d,state:"unknown"});
          }
        }
        for(const day of days){
          if(row.reminded>=day||row.done.includes(day)||!occurs(row,day))continue;
          const date=new Date(day+"T"+row.at+":00");
          const elapsed=clock.getTime()-(date.getTime()-row.lead*60000);
          if(!Number.isFinite(elapsed)||elapsed<0||elapsed>=60000)continue;
          deliver(row,day);
          break;
        }
      }
    } catch { /* A damaged or contested agenda must never block automatic tasks. */ }
  }
  return {command,tick};
};
