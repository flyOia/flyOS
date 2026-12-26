"use strict";
// One row per collected operator, and a separate best guarantee per slot.
// Never infer obtained operators from candidates or the number of new permits.
const name = /^[\p{L}\p{N}_ ·.「」'’\-]{1,32}$/u;
const tag = /^[\p{L}\p{N}_ ·\-]{1,24}$/u;
function normalizeRecruitment(data) {
  if (!data || !Array.isArray(data.hired) || data.hired.length > 24 ||
      !Array.isArray(data.pending) || data.pending.length > 64 ||
      !Number.isSafeInteger(data.unread) || data.unread < 0 || data.unread > 100 ||
      typeof data.uncertain !== "boolean") return null;
  const hired = [], slots = new Map();
  for (const item of data.hired) {
    if (!Number.isInteger(item?.stars) || item.stars < 1 || item.stars > 6) return null;
    if (item.name != null && (typeof item.name !== "string" || !name.test(item.name) || !item.name.trim())) return null;
    hired.push({stars:item.stars, ...(item.name ? {name:item.name} : {})});
  }
  for (const row of data.pending) {
    if (!Number.isInteger(row?.slot) || row.slot < 1 || row.slot > 4 ||
        ![5,6].includes(row.stars) || !Array.isArray(row.tags) || !row.tags.length ||
        row.tags.length > 3 || !row.tags.every(t=>typeof t==="string" && tag.test(t) && t.trim()) ||
        new Set(row.tags).size !== row.tags.length) return null;
    const observed=row.observed??row.tags;
    if (!Array.isArray(observed) || observed.length > 5 || !row.tags.every(t=>observed.includes(t)) ||
        !observed.every(t=>typeof t==="string" && tag.test(t) && t.trim())) return null;
    const old=slots.get(row.slot);
    if (!old || row.stars > old.stars || (row.stars === old.stars && row.tags.length < old.tags.length))
      slots.set(row.slot,{slot:row.slot,stars:row.stars,tags:[...row.tags],observed:[...new Set(observed)]});
  }
  return {hired,pending:[...slots.values()].sort((a,b)=>a.slot-b.slot),unread:data.unread,uncertain:data.uncertain};
}
function report(value) {
  const data=normalizeRecruitment(value);
  if (!data) return null;
  const {hired,pending,unread,uncertain}=data;
  const groups=[];
  for(let stars=1;stars<=6;stars++){
    const found=hired.filter(op=>op.stars===stars);
    if(found.length)groups.push({stars,count:found.length,names:found.map(op=>op.name).filter(Boolean)});
  }
  const count=rows=>rows.map(row=>row.stars+"★ × "+row.count).join("　");
  const guarantees=[5,6].map(stars=>({stars,count:pending.filter(x=>x.stars===stars).length}));
  const earned=count(groups)||(unread||uncertain?"未确认":"本轮未领取");
  const lines=["已招募　"+earned];
  for(const group of groups)if(group.names.length)lines.push(group.stars+"★　"+group.names.join("、"));
  if(unread)lines.push("有 "+unread+" 次领取结果未识别");
  lines.push("待手动确认　"+count(guarantees));
  for(const row of pending){
    lines.push(row.slot+" 号位　"+row.stars+"★　"+row.tags.join(" + "));
    const other=row.observed.filter(t=>!row.tags.includes(t));
    if(other.length)lines.push("其他标签　"+other.join("、"));
  }
  if(uncertain)lines.push("部分记录无法核实，请在游戏内确认");
  return {groups,guarantees,pending,unread,uncertain,earned,lines};
}
module.exports={normalizeRecruitment,report};
