// Local calendar dates. Moving the cursor by a day must also work across DST.
const pad = n => String(n).padStart(2,"0");
export const dayKey = d => [d.getFullYear(),pad(d.getMonth()+1),pad(d.getDate())].join("-");
export const atNoon = day => new Date(day+"T12:00:00");
export function shift(day,days) {
  const d=atNoon(day);
  d.setDate(d.getDate()+days);
  return dayKey(d);
}
export function shiftMonth(day,months) {
  const d=atNoon(day), date=d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth()+months);
  d.setDate(Math.min(date,new Date(d.getFullYear(),d.getMonth()+1,0).getDate()));
  return dayKey(d);
}
export function span(day,view) {
  if(view==="day")return [day];
  const first=view==="month"?day.slice(0,8)+"01":day;
  const start=shift(first,-((atNoon(first).getDay()+6)%7));
  const count=view==="month"?Math.ceil((Number(shift(shiftMonth(first,1),-1).slice(-2))+
    (atNoon(first).getDay()+6)%7)/7)*7:7;
  return Array.from({length:count},(_,i)=>shift(start,i));
}
export const repeats = {none:"不重复",daily:"每天",weekday:"工作日",weekly:"每周",monthly:"每月"};
export const reminders = [0,5,15,30,60,1440];
export function occurs(row,day) {
  if(day<row.day)return false;
  switch(row.repeat){
    case "daily":return true;
    case "weekday":return ![0,6].includes(atNoon(day).getDay());
    case "weekly":return atNoon(day).getDay()===atNoon(row.day).getDay();
    case "monthly":return day.slice(-2)===row.day.slice(-2);
    default:return day===row.day;
  }
}
// An editor carries the series start even when opened from a later occurrence.
// Moving the series explicitly takes precedence over retaining the viewed day.
export function dayAfterSave(day,change,previous){
  if(change.op==="add")return change.day;
  if(change.op!=="edit")return day;
  return change.day===previous?.day&&occurs(change,day)?day:change.day;
}
// Share local calendar semantics with the phone projection. A date without
// a clock stays a date, including when choosing a limited set of assignments.
export function homeworkTiming(row,now) {
  const due=Number.isFinite(row?.due)&&row.due>0&&row.due<32503680000 ? new Date(row.due*1000) : null;
  const dated=typeof row?.dueDay==="string"&&/^20\d\d-\d\d-\d\d$/.test(row.dueDay)&&
    dayKey(atNoon(row.dueDay))===row.dueDay;
  const day=due?dayKey(due):dated?row.dueDay:null;
  const pending=row?.group==="未交";
  const closed=pending&&(row.overdue===true||typeof row.time==="string"&&/已(?:截止|过期|逾期|结束)/.test(row.time));
  const late=closed||pending&&(due?due<now:!!day&&day<dayKey(now));
  return {day,due,late,closed};
}
export function compareHomework(a,b){
  if(a.late!==b.late)return a.late?-1:1;
  if(a.day!==b.day){
    if(!a.day||!b.day)return a.day?-1:1;
    return a.day<b.day?-1:1;
  }
  // On the same day, show precise times first. Keep ties in snapshot order.
  if(a.due==null||b.due==null)return Number(a.due==null)-Number(b.due==null);
  return a.due-b.due;
}
export function homeworkRows(board,now) {
  if(!Array.isArray(board?.rows))return [];
  const today=dayKey(now);
  return board.rows.map((row,i)=>{
    const {day,due,late}=homeworkTiming(row,now);
    const minutes=due?(due-now)/60000:Infinity;
    const done=["已完成","待批阅"].includes(row.group);
    const pending=row.group==="未交";
    const status=pending?(late?"已逾期":minutes<=1440||day===today?"即将截止":"待提交"):
      row.status||row.group||"状态未知";
    return {id:"homework-"+i,type:"homework",title:row.title,day,
      at:due?pad(due.getHours())+":"+pad(due.getMinutes()):"",done,pending,status,
      late,due:due?.getTime(),note:row.course||""};
  }).sort(compareHomework);
}
export function entriesFor(day,personal,homework,tasks,today,backlog=false){
  const entries=[];
  for(const item of personal)if(occurs(item,day)) {
    const done=item.done.includes(day);
    entries.push({type:"personal",id:item.id,title:item.title,at:item.at,day,done,item,
      status:done?"已完成":"待办",note:[item.repeat!=="none"&&repeats[item.repeat],
        item.lead!==null&&(item.lead?"提前 "+item.lead+" 分钟提醒":"准时提醒")].filter(Boolean).join(" · ")});
  }
  for(const item of homework)if(item.day&&(item.day===day ||
    (backlog&&day===today&&item.late&&item.day<today)))entries.push(item);
  for(const task of tasks) {
    const receipt=task.occurrences?.find(r=>r.day===day);
    const recorded=task.last===day, missed=task.missed===day;
    const past=day<today;
    if(!recorded&&!missed&&(past?!receipt:!task.enabled))continue;
    const status=recorded?task.status||"未确认":missed?"已错过":past?receipt.status:"按时启动";
    const done=/^(?:(?:手动补跑)?已启动|已受理)/.test(status);
    // A legacy status can contain the only known time. Never substitute
    // the current schedule for a past launch when that evidence is missing.
    const legacy=status.match(/^(?:手动补跑)?已启动 ((?:[01]\d|2[0-3]):[0-5]\d)$/)?.[1];
    const at=recorded||missed||past?legacy||receipt?.at||(missed?task.at:""):task.at;
    const title=task.target.split(/[\\/]/).pop();
    const maa=/[\\/]maa[\\/]daily\.py$/i.test(task.target);
    entries.push({id:task.id,type:"auto",title:maa?"MAA · 日常任务":title,day,at,done,status,
      note:maa?"MAA 执行结果见运行看板":"定时启动"});
  }
  return entries.sort((a,b)=>(a.at||"99").localeCompare(b.at||"99"));
}
