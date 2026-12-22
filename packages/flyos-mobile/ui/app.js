"use strict";

const offlineHint = "连接已中断，请在电脑上核对是否执行。不会自动重试。";
const actionLabels = { setStage: "指定明日方舟刷关任务", reserve: "预约充电站" };

async function api(endpoint, body) {
  const response = await fetch("/api/" + endpoint, {
    credentials: "same-origin",
    referrerPolicy: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    ...(body && {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.ok === false) {
    const error = new Error(result?.error || (endpoint === "action" ? offlineHint : "请求失败，请稍后再试"));
    error.status = response.status;
    throw error;
  }
  if (endpoint === "state" || endpoint === "pair") {
    if (!result?.device || !Array.isArray(result.plugins)) throw Error("看板数据无效");
  } else if (result?.ok !== true || (endpoint === "action" && result.requestId !== body.requestId)) {
    throw Error("操作回执无效");
  }
  return result;
}

// A new connection always starts with a fresh read. Never enqueue a POST or
// let a late response from a closed connection restore a revoked session.
function createClient(view, request = api, listen = () => new EventSource("/api/events")) {
  let generation = 0, stream, timer, delay = 1000, online = false, stopped = true;

  function reset() {
    generation++;
    clearTimeout(timer);
    stream?.close();
    stream = null;
    online = false;
  }

  function end(reason, cause) {
    reset();
    stopped = true;
    view.signedOut(reason, cause);
  }

  function offline() {
    if (stopped) return;
    reset();
    view.status("offline");
    timer = setTimeout(() => connect(), delay);
    delay = Math.min(20_000, delay * 2);
  }

  async function connect(pair) {
    const wasOnline = online;
    reset();
    stopped = false;
    const current = generation;
    if (pair) view.status("pairing");
    else if (wasOnline) view.status("connecting");
    try {
      const snapshot = await request(pair ? "pair" : "state", pair);
      if (generation !== current) return;
      view.render(snapshot);
      stream = listen();
      function heartbeat() {
        if (generation !== current) return;
        clearTimeout(timer);
        timer = setTimeout(offline, 25_000);
      }
      heartbeat();
      stream.addEventListener("ping", heartbeat);
      stream.addEventListener("state", event => {
        if (generation !== current) return;
        heartbeat();
        try {
          view.render(JSON.parse(event.data));
        } catch {
          offline();
          return;
        }
        delay = 1000;
        if (!online) {
          online = true;
          view.status("online");
        }
      });
      stream.addEventListener("revoked", event => {
        if (generation !== current) return;
        let reason;
        try { reason = JSON.parse(event?.data || "{}").reason; } catch {}
        if (reason === "logout") end("已退出登录。");
        else if (reason === "replaced") end("此浏览器已重新配对。检查登录状态即可使用新的授权。", reason);
        else if (reason === "expired") end("登录已过期，请重新配对。");
        else end("电脑已撤销授权，请重新配对。");
      });
      stream.onerror = () => { if (generation === current) offline(); };
    } catch (error) {
      if (generation !== current) return;
      if (pair && error.status) end(error.message + "。");
      else if (error.status === 401) end("登录已失效，请重新配对。");
      else offline();
    }
  }

  async function post(endpoint, body) {
    if (!online) throw Error("已离线，无法操作");
    const current = generation;
    try {
      const result = await request(endpoint, body);
      // The server may already have confirmed logout over SSE. A late HTTP
      // response must not sign out a subsequently established session.
      if (endpoint === "logout") {
        if (generation === current) end("已退出登录。");
        return result;
      }
      if (generation !== current) throw Error(offlineHint);
      return result;
    } catch (error) {
      if (generation !== current) throw Error(offlineHint);
      if (error.status === 401) end("登录已失效，请重新配对。");
      if (error.status) throw error;
      offline();
      throw Error(offlineHint);
    }
  }

  return {
    connect, end, offline, post,
    resume() { if (!stopped) return connect(); },
    get online() { return online; },
  };
}

function frameRequest(cards, event) {
  if (!event.source || event.origin !== "null" || !event.data) return;
  const card = Array.from(cards.values()).find(c => c.frame?.contentWindow === event.source);
  if (!card) return;
  const { type, action, requestId, payload } = event.data;
  // Ignore any plugin ID in the message. The sandboxed source identifies it.
  if (type === "fly:action") {
    if (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId)
        || !card.plugin.actions.includes(action) || !payload || typeof payload !== "object"
        || Array.isArray(payload)) return;
    try {
      const json = JSON.stringify(payload);
      if (new TextEncoder().encode(json).length > 8192) return;
      return { card, type, requestId, action, payload: JSON.parse(json) };
    } catch { return; }
  }
  if (type === "fly:resize" && Number.isFinite(event.data.height)) {
    const [min, max] = card.detail ? [240, 1800] : [90, 480];
    return { card, type, height: Math.max(min, Math.min(max, Math.ceil(event.data.height))) };
  }
  if (type === "fly:refresh" || type === "fly:open") return { card, type, requestId };
}

function sampleLabel(plugin) {
  const date = plugin.updatedAt == null ? null : new Date(plugin.updatedAt);
  const time = date?.toLocaleTimeString("zh-CN", { hour12: false });
  const day = date && date.toDateString() !== new Date().toDateString() ? date.toLocaleDateString("zh-CN") + " " : "";
  const message = plugin.status === "refreshing" ? "正在刷新" : plugin.error;
  if (!time) return message || "等待电脑采样";
  return (message ? message + " · " : "") + "更新于 " + day + time;
}

function mount() {
  const $ = id => document.getElementById(id);
  const board = $("board"), gate = $("gate"), dialog = $("confirm"), cards = new Map();
  const client = createClient({ status, render, signedOut });
  let snapshot, token, noticeTimer, stale = false;

  function notice(text) {
    clearTimeout(noticeTimer);
    $("notice").textContent = text;
    $("notice").hidden = false;
    noticeTimer = setTimeout(() => { $("notice").hidden = true; }, 4500);
  }

  function ask(title, details) {
    if (dialog.open || dialog.onclose || !client.online || document.hidden) return Promise.resolve(false);
    $("question").textContent = title;
    $("params").textContent = details;
    dialog.returnValue = "";
    dialog.showModal();
    return new Promise(resolve => {
      dialog.onclose = () => {
        dialog.onclose = null;
        $("question").textContent = $("params").textContent = "";
        resolve(dialog.returnValue === "yes");
      };
    });
  }

  function status(state) {
    $("status").dataset.state = state;
    $("status").textContent = {
      online: "电脑在线", offline: "连接中断", pairing: "正在配对", out: "未配对", connecting: "正在连接",
    }[state];
    $("offline").hidden = state !== "offline";
    if (state === "offline") stale = true;
    $("logout").disabled = !client.online;
    if (!client.online && dialog.open) dialog.close("no");
    for (const card of cards.values()) update(card);
  }

  function signedOut(reason, cause) {
    snapshot = null;
    for (const card of cards.values()) card.element.remove();
    cards.clear();
    $("name").textContent = $("title").textContent = $("subtitle").textContent = "";
    $("notice").textContent = $("question").textContent = $("params").textContent = "";
    $("notice").hidden = true;
    board.hidden = true;
    gate.hidden = false;
    $("pairForm").hidden = !token;
    $("check").hidden = !!token;
    const replaced = cause === "replaced";
    $("gateTitle").textContent = token ? "配对这台手机" : replaced ? "登录已更新" : "扫描二维码登录";
    $("hint").textContent = token
      ? "请核对二维码来自自己的电脑，并在 2 分钟内确认。配对后，这台手机可以查看已授权的插件。"
      : replaced ? reason : (reason || "") + "在电脑的「插件管理」里打开 flyOS Mobile，生成新二维码，再用手机相机扫码。";
    status("out");
    if (replaced) $("status").textContent = "等待确认";
  }

  function update(card) {
    const { plugin, frame, button, element } = card;
    const stamp = element.querySelector("small");
    stamp.textContent = sampleLabel(plugin);
    if (!card.src) stamp.textContent += " · " + (plugin.actions.map(a => actionLabels[a]).join("、") || "只读");
    stamp.classList.toggle("error", !!plugin.error);
    button.disabled = !client.online || plugin.status === "refreshing" || button.hasAttribute("aria-busy");
    button.classList.toggle("refreshing", plugin.status === "refreshing");
    if (!frame) return;
    frame.inert = !client.online;
    if (card.loaded) frame.contentWindow?.postMessage({
      type: "fly:data", data: plugin.data, updatedAt: plugin.updatedAt,
      status: plugin.status, error: plugin.error,
      online: client.online, actions: client.online ? plugin.actions : [],
    }, "*");
  }

  async function refresh(card) {
    const { button, plugin } = card;
    if (button.disabled) throw Error("当前无法刷新");
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      await client.post("refresh", { id: plugin.id });
      notice("已请求更新" + plugin.name);
    } finally {
      button.removeAttribute("aria-busy");
      button.disabled = !client.online || card.plugin.status === "refreshing";
    }
  }

  function createCard(plugin, detail, src) {
    const element = $("card").content.firstElementChild.cloneNode(true);
    const link = element.querySelector("a"), button = element.querySelector("button");
    const card = { element, button, plugin, detail, src };
    if (detail) link.replaceChildren(element.querySelector("small"));
    else {
      link.querySelector("span").textContent = plugin.name;
      if (plugin.page || !src) link.href = "#plugin/" + plugin.id;
    }
    button.setAttribute("aria-label", "刷新" + plugin.name);
    button.onclick = () => refresh(card).catch(error => { if (snapshot) notice(error.message); });
    if (src) {
      const frame = card.frame = document.createElement("iframe");
      frame.title = plugin.name + (detail ? "详情" : "小组件");
      frame.setAttribute("sandbox", "allow-scripts");
      frame.referrerPolicy = "no-referrer";
      if (detail) frame.className = "detail";
      frame.onload = () => {
        // A WindowProxy survives navigation. Do not keep using it to deliver
        // a plugin's data to another document.
        if (card.loaded) {
          card.frame = null;
          frame.remove();
          return;
        }
        card.loaded = true;
        update(card);
      };
      frame.src = src;
      element.append(frame);
    }
    $("cards").append(element);
    cards.set(plugin.id, card);
    return card;
  }

  function render(state, navigation = false) {
    snapshot = state;
    const { plugins, device } = state;
    gate.hidden = true;
    board.hidden = false;
    const route = location.hash;
    const detail = plugins.find(p => route === "#plugin/" + p.id);
    const tab = route === "#device" ? "device" : route === "#plugins" || detail ? "plugins" : "home";
    if (!detail && route.startsWith("#plugin/")) history.replaceState(null, "", "#home");
    for (const link of document.querySelectorAll("nav a")) {
      if (link.hash === "#" + tab) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    $("back").hidden = !detail;
    if (!detail) $("back").href = "#" + tab;
    $("landscape").hidden = tab !== "home";
    $("title").textContent = detail?.name || { home: "今日看板", plugins: "全部插件", device: "本机授权" }[tab];
    $("subtitle").textContent = tab === "home"
      ? new Date().toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" })
      : (tab === "device" ? "当前设备" : "已授权 " + plugins.length + " 个插件");
    $("device").hidden = tab !== "device";
    $("name").textContent = device.name;
    $("empty").hidden = tab === "device" || !!plugins.length;

    const visible = detail ? [detail] : tab === "device" ? [] : plugins;
    for (const [id, card] of cards) {
      const plugin = visible.find(p => p.id === id);
      if ((stale && !navigation) || !plugin || plugin.digest !== card.plugin.digest || card.detail !== !!detail ||
          card.src !== frameUrl(plugin)) {
        if (dialog.open) dialog.close("no");
        card.element.remove();
        cards.delete(id);
      }
    }
    function frameUrl(plugin) {
      return detail ? plugin.page || plugin.widget : tab === "home" ? plugin.widget : null;
    }
    for (const plugin of visible) {
      const card = cards.get(plugin.id) || createCard(plugin, !!detail, frameUrl(plugin));
      card.plugin = plugin;
      update(card);
    }
    if (!navigation) stale = false;
  }

  window.addEventListener("message", async event => {
    const msg = frameRequest(cards, event);
    if (!msg) return;
    const { card, type, requestId, action, payload } = msg;
    const { id, name } = card.plugin;
    if (type === "fly:resize") { card.frame.height = msg.height; return; }
    if (type === "fly:open") {
      if (client.online && card.plugin.page) location.hash = "plugin/" + id;
      return;
    }
    const receipt = { type: "fly:receipt", requestId, ok: false };
    try {
      if (type === "fly:refresh") await refresh(card);
      else {
        const label = actionLabels[action];
        if (!label || !(await ask("确认" + label + "？", name + "\n" + JSON.stringify(payload, null, 2))))
          throw Error("未确认操作");
        if (cards.get(id) !== card || card.frame?.contentWindow !== event.source ||
            !card.plugin.actions.includes(action)) throw Error("操作已失效");
        await client.post("action", { id, action, requestId, payload });
        notice("操作已确认");
      }
      receipt.ok = true;
    } catch (error) {
      receipt.error = error.message;
      if (snapshot) notice(error.message);
    }
    if (cards.get(id) === card) card.frame?.contentWindow?.postMessage(receipt, "*");
  });

  $("accept").onclick = () => dialog.close("yes");
  $("cancel").onclick = () => dialog.close("no");
  $("logout").onclick = async () => {
    if (!await ask("退出这台手机？", "退出后需要重新扫码配对。")) return;
    try { await client.post("logout", {}); }
    catch (error) { if (snapshot) notice(error.message); }
  };
  $("pairForm").onsubmit = event => {
    event.preventDefault();
    const name = $("deviceName").value.trim();
    if (!name || /[\u0000-\u001f\u007f]/.test(name)) return notice("请输入有效的设备名称");
    if (!token) return;
    gate.hidden = true;
    client.connect({ token, name });
    token = null;
  };
  $("check").onclick = () => { status("connecting"); client.connect(); };
  $("retry").onclick = () => client.resume();
  window.addEventListener("offline", client.offline);
  window.addEventListener("online", client.resume);
  window.addEventListener("pageshow", event => { if (event.persisted) client.resume(); });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && snapshot) client.resume();
  });

  function navigate() {
    const pair = new URLSearchParams(location.hash.slice(1)).get("pair");
    if (pair !== null) {
      history.replaceState(null, "", location.pathname);
      token = pair;
      client.end();
    } else if (snapshot) render(snapshot, true);
    else if (!token) client.connect();
    window.scrollTo(0, 0);
  }
  window.addEventListener("hashchange", navigate);
  navigate();
}

if (typeof module !== "undefined") module.exports = { api, createClient, frameRequest, sampleLabel };
else mount();
