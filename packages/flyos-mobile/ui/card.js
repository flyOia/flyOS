"use strict";
// Optional mobile v1 helpers. This code runs only inside an opaque iframe.
const fly = (() => {
  const send = message => parent.postMessage(message, "*");
  const $ = id => document.getElementById(id);
  const node = (root, tag, content, className) => {
    const element = document.createElement(tag);
    if (content != null) element.textContent = content;
    if (className) element.className = className;
    root.append(element);
    return element;
  };
  function date(ms) {
    return ms ? new Date(ms).toLocaleString("zh-CN", {
      month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false,
    }) : "暂无记录";
  }
  function meter(root, value, label) {
    if (!Number.isFinite(value)) return;
    const progress = node(root, "progress");
    progress.max = 100;
    progress.value = value;
    progress.setAttribute("aria-label", label);
  }

  let render, state, pending, feedback;
  const can = action => state?.online && state.status === "ready" && !pending && state.actions.includes(action);
  function draw() {
    if (!state) return;
    document.body.className = state.detail ? "detail" : "widget";
    $("content").hidden = !state.data;
    $("loading").hidden = !!state.data;
    $("loading").textContent = state.error || "等待电脑采样";
    if (state.data) render(state.data, state);
  }
  function action(action, payload) {
    if (!can(action)) return;
    pending = crypto.randomUUID();
    feedback.textContent = "等待确认";
    feedback.className = "";
    draw();
    send({ type:"fly:action", requestId:pending, action, payload });
  }
  function mount(callback) {
    render = callback;
    node(document.body, "small", "等待电脑采样").id = "loading";
    feedback = node(document.body, "p");
    feedback.id = "feedback";
    feedback.setAttribute("role", "status");
    $("content").hidden = true;
    window.addEventListener("message", e => {
      if (e.source !== parent) return;
      if (e.data?.type === "fly:data") {
        state = e.data;
        if (!state.online && pending) {
          pending = null;
          feedback.className = "warn";
          feedback.textContent = "连接中断，请查看电脑状态。不会自动重发。";
        }
      } else if (e.data?.type === "fly:receipt" && pending && e.data.requestId === pending) {
        pending = null;
        feedback.className = e.data.ok ? "" : "warn";
        feedback.textContent = e.data.ok ? e.data.message || "已提交，请核对电脑状态" : e.data.error || "操作未确认";
      } else return;
      draw();
    });
    new ResizeObserver(() => send({ type:"fly:resize", height:document.body.offsetHeight + 3 })).observe(document.body);
  }
  return { $, node, date, meter, mount, can, action, draw, open: () => send({ type:"fly:open" }) };
})();
