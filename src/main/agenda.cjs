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
    check(Array.isArray(item.done)&&item.done.every(validDay)&&(!item.reminded||validDay(item.reminded)));
  }
  return rows;
}
module.exports=function createAgenda({home,notify,now=()=>new Date()}){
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
  function command(input){
    const {op,id,revision,day}=input;
    if(op==="list")load();
    else {
      if(!rows)throw Error(problem);
      const version=randomUUID();
      if(op==="add"){
        persist([...rows,{...fields(input),id:randomUUID(),revision:version,done:[]}]);
      }else{
        const item=rows.find(r=>r.id===id);
        if(!item||item.revision!==revision)throw Error("日程已变更，请重新读取");
        if(op==="delete")persist(rows.filter(r=>r!==item));
        else {
          let updated;
          if(op==="complete"){
            check(validDay(day)&&occurs(item,day)&&typeof input.done==="boolean");
            const done=item.done.filter(d=>d!==day);
            if(input.done)done.push(day);
            updated={...item,done};
          }else if(op==="edit"){
            const values=fields(input);
            const moved=item.day!==values.day || item.repeat!==values.repeat;
            updated={...item,...values,done:moved?[]:item.done};
            if(moved||item.at!==values.at||item.lead!==values.lead)delete updated.reminded;
          }else throw Error("未知的日程操作");
          updated.revision=version;
          persist(rows.map(r=>r===item?updated:r));
        }
      }
    }
    return rows.map(({reminded,...row})=>row);
  }

  // The deadline can fall on a different day than the reminder. Compare
  // instants for the lead time and local calendar dates for recurrence.
  function tick(){
    try {
      if(!rows)load();
      const clock=now(), today=dayKey(clock);
      const days=[today,shift(today,1),shift(today,2)];
      for(const row of rows){
        if(row.lead===null)continue;
        for(const day of days){
          if(row.reminded>=day||row.done.includes(day)||!occurs(row,day))continue;
          const date=new Date(day+"T"+row.at+":00");
          const elapsed=clock.getTime()-(date.getTime()-row.lead*60000);
          if(!Number.isFinite(elapsed)||elapsed<0||elapsed>=60000)continue;
          // Persist before notifying. A restart or duplicate tick cannot repeat it.
          persist(rows.map(item=>item===row?{...row,reminded:day}:item));
          try{notify("日程提醒",row.title+" · "+(day===today?"今天":day)+" "+row.at)}catch{}
          break;
        }
      }
    } catch { /* A damaged or contested agenda must never block automatic tasks. */ }
  }
  return {command,tick};
};
