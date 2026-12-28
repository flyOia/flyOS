// Pure sample data. The gallery cannot dispatch a plugin operation.
export const sampleStates = {
  ready:"正常", zero:"零值", empty:"空数据", loading:"加载中", error:"读取失败",
};
export const sampleGoals = [20,30,45,60];
export function readingExample(state, name, goal, showProgress) {
  const title = name.trim() || "未命名计划";
  const target = sampleGoals.includes(goal) ? goal : 30;
  const value = state==="ready" ? 18 : state==="zero" ? 0 : null;
  const message = {
    empty:"暂无阅读记录", loading:"正在读取记录…", error:"读取失败，请稍后重试。",
  }[state];
  return {title, target, value, message, progress:showProgress && value!==null ?
    Math.round(100*value/target) : null};
}
