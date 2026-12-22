const byId = id => document.getElementById(id);
const feedback = byId("feedback"), refresh = byId("refresh");
const number = value => value.toLocaleString("zh-CN");
const send = message => parent.postMessage(message, "*");
let pending, refreshing = false, hint = "等待读取";

function today({ value, goal }) {
  const percent = Math.round(value / goal * 100);
  byId("steps").textContent = number(value);
  byId("goal").textContent = number(goal);
  byId("arc").setAttribute("stroke-dasharray", Math.min(100, percent) + " 100");
  byId("percent").textContent = percent + "%";
}

function details({ week, goal }, updatedAt) {
  const total = week.reduce((a, b) => a + b, 0);
  byId("total").textContent = number(total);
  byId("summary").textContent = "日均 " + number(Math.round(total / 7)) +
    " 步 · " + week.filter(n => n >= goal).length + " 天达标";
  const max = Math.max(goal, ...week);
  byId("chart").replaceChildren(...week.map((value, i) => {
    const item = document.createElement("li"), bar = document.createElement("span");
    const date = new Date(updatedAt);
    date.setDate(date.getDate() - 6 + i);
    bar.style.height = (value / max * 68) + "%";
    if (value < goal) bar.className = "low";
    item.append(String(value), bar, (date.getMonth() + 1) + "/" + date.getDate());
    return item;
  }));
}

byId("open")?.addEventListener("click", () => send({ type: "fly:open" }));
refresh?.addEventListener("click", () => {
  refresh.disabled = true;
  feedback.textContent = "正在请求刷新";
  pending = crypto.randomUUID();
  send({ type: "fly:refresh", requestId: pending });
});

window.addEventListener("message", ({ source, data: message }) => {
  if (source !== parent || !message) return;
  if (message.type === "fly:receipt" && pending && message.requestId === pending) {
    pending = null;
    refresh.disabled = refreshing;
    feedback.textContent = message.ok ? hint : "刷新失败";
    return;
  }
  if (message.type !== "fly:data") return;
  const { data, updatedAt, online } = message;
  refreshing = message.status === "refreshing";
  if (!online) pending = null;
  if (refresh) refresh.disabled = !online || refreshing || !!pending;
  if (updatedAt == null || !Number.isFinite(data?.goal) || data.goal <= 0 || !Number.isFinite(data.value) ||
      !Array.isArray(data.week) || data.week.length !== 7 || !data.week.every(Number.isFinite)) {
    if (refresh) {
      byId("total").textContent = "—";
      byId("summary").textContent = "";
      byId("chart").replaceChildren();
    } else {
      byId("steps").textContent = byId("goal").textContent = byId("percent").textContent = "—";
      byId("arc").setAttribute("stroke-dasharray", "0 100");
    }
    hint = "暂无数据";
  } else {
    if (refresh) {
      details(data, updatedAt);
      hint = "每日目标 " + number(data.goal) + " 步";
    } else {
      today(data);
      hint = data.goal > data.value ? "还差 " + number(data.goal - data.value) + " 步" : "今日已达标";
    }
  }
  if (refreshing) hint = "正在刷新";
  else if (message.status === "stale") hint = "上次成功采样";
  feedback.textContent = online ? hint : "电脑离线";
});

new ResizeObserver(() => send({ type: "fly:resize", height: document.body.offsetHeight }))
  .observe(document.body);
