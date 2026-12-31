"use strict";

const offlineHint = "连接已中断，请在电脑上核对是否执行。不会自动重试。";
const expiredHint = "登录已失效，请重新配对。";
const denied = status => status === 401 || status === 403;
const actionLabels = { setStage: "提交明日方舟任务", reserve: "更改空位排队", launch: "启动 MAA 或 MuMu 12" };
const outcomes = { queued:"已提交到电脑队列，请在历史中核对结果", applied:"电脑已更新排队状态",
  launch:"已发送启动请求，请在电脑上核对" };

function validStationNames(data) {
  return Array.isArray(data?.names) && data.names.length > 0 &&
    data.names.every(name => typeof name === "string" && name.trim());
}

const stationKey = (data, i) => data.stationRefs?.[i] || data.names[i];

// Remember the whole ordered list across navigation and iframe recreation.
// Restoring an earlier list cannot make a changed revision safe again.
function trackStations(previous, { digest, data }) {
  if (previous?.digest !== digest) previous = undefined;
  if (!data?.revision) return previous;
  const valid = validStationNames(data);
  if (previous?.revision !== data.revision) {
    const keys = valid ? data.names.map((_, i) => stationKey(data, i)) : [];
    return { digest, revision: data.revision, keys, invalid: !valid };
  }
  if (!valid || previous.keys.length !== data.names.length ||
      previous.keys.some((key, i) => key !== stationKey(data, i))) previous.invalid = true;
  return previous;
}

function canStartQueue(data) {
  return validStationNames(data) && !data.armed && !data.loginRequired && !data.stateUnavailable;
}

function reserveValidator(data, { armed, revision, stations }) {
  if (armed === false) return current => current?.revision === revision;
  if (armed !== true || !revision || !canStartQueue(data) || !Array.isArray(stations) || !stations.length ||
      new Set(stations).size !== stations.length ||
      !stations.every(i => Number.isInteger(i) && i >= 0 && i < data.names.length)) return () => false;
  // Queue revision alone does not identify the stations shown for confirmation.
  const count = data.names.length;
  const targets = stations.map(i => ({ i, name: data.names[i], ref: stationKey(data, i) }));
  return current => current?.revision === revision && canStartQueue(current) && current.names.length === count &&
    targets.every(({ i, name, ref }) => current.names[i] === name && stationKey(current, i) === ref);
}

function quickActions(plugin, queue) {
  const { id, data, actions, status } = plugin;
  if (status !== "ready" || !data) return [];
  if (id === "charger-monitor" && actions.includes("reserve") && data.revision &&
      (data.armed || (!queue?.invalid && canStartQueue(data)))) {
    const payload = { armed:!data.armed, revision:data.revision };
    if (payload.armed) payload.stations = data.names.map((_,i) => i);
    return [{ label:data.armed ? "结束排队" : "开始排队 · 全部关注站点", action:"reserve", payload }];
  }
  if (id === "maa" && actions.includes("launch") && !data.storagePaused && !data.saving && !data.closing && !data.draining && !data.opening &&
      !data.current && !data.waitingCount) return [
    { label:"启动 MAA", action:"launch", payload:{ launch:"maa" } },
    { label:"启动 MuMu 12", action:"launch", payload:{ launch:"vm" } },
  ];
  return [];
}

function actionSummary(plugin, action, payload) {
  if (action === "reserve") {
    if (!payload.armed) return "结束当前排队，停止空位提醒。";
    const stations = payload.stations.map(i => plugin.data.names[i]);
    return "开始排队 · " + stations.join("、") + "\n电脑按原设置通知空位，不会锁定充电口。";
  }
  if (action === "launch") return payload.launch === "vm" ? "单独启动 MuMu 12" : "单独启动 MAA";
  const names = { Fight:"刷理智", Infrast:"基建换班", Recruit:"公开招募", Mall:"信用购物", Award:"领取奖励" };
  const lines = [payload.tasks.map(t => names[t]).join(" → ")];
  const f = payload.fight;
  if (f) {
    lines.push("关卡 " + f.stage + " · " + (f.times ? "最多 " + f.times + " 次" : "次数不限"),
      "药剂上限 " + (f.medicine ?? 0) + " · 源石上限 " + (f.stone ?? 0),
      "代理倍率 " + (f.series === 0 ? "自动" : (f.series ?? 1) + " 倍"));
    if (f.material) lines.push("指定材料 " +
      (plugin.data.materials[plugin.data.materialIds.indexOf(f.material.id)] || f.material.id) + " × " + f.material.count);
  }
  lines.push("最后一轮结束后将关闭模拟器。");
  return lines.join("\n");
}

async function api(endpoint, body, syncClock) {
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
  syncClock?.(Number(response.headers?.get?.("X-Flyos-Now")));
  if ((endpoint !== "pair" && response.status === 401) || (endpoint === "state" && response.status === 403))
    throw Object.assign(Error(expiredHint), { status: response.status });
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
function createClient(view, transport = api, listen = () => new EventSource("/api/events"), monoNow = () => performance.now()) {
  let generation = 0, stream, timer, delay = 1000, online = false, stopped = true;
  let session = 0, deviceId, pairing = false, clock, clockSeq = 0;

  // A phone clock adjustment must not change request order or elapsed time.
  function clockSample(hostNow, seq) {
    if (Number.isSafeInteger(hostNow) && hostNow > 0) return { seq, hostNow, mono: monoNow() };
  }

  function syncClock(sample) {
    if (sample && (!clock || sample.seq >= clock.seq)) clock = sample;
  }

  function request(endpoint, body, onClock = syncClock) {
    const current = generation, owner = session, seq = ++clockSeq;
    return transport(endpoint, body, now => {
      if (generation === current && session === owner) onClock(clockSample(now, seq));
    });
  }

  function changeSession() {
    session++;
    delay = 1000;
    deviceId = clock = undefined;
    view.clear?.();
  }

  function acceptDevice(snapshot) {
    // Another tab may have replaced the shared cookie while SSE was down.
    const id = snapshot.device?.id;
    if (deviceId !== undefined && id !== deviceId) changeSession();
    deviceId = id;
  }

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
    pairing = false;
    changeSession();
    view.signedOut(reason, cause);
  }

  function offline() {
    if (stopped || pairing) return;
    reset();
    view.status("offline");
    timer = setTimeout(() => connect(), delay);
    delay = Math.min(20_000, delay * 2);
  }

  async function connect(pair) {
    // The pair response sets the cookie. Never read the old one in parallel.
    if (pairing) return;
    const wasOnline = online;
    reset();
    if (pair) {
      pairing = true;
      changeSession();
    }
    stopped = false;
    const current = generation;
    let activeSession = session;
    // A reconnect supersedes ordinary results, but a denial still applies
    // across connections for the same device.
    function stateFailed(error, owner) {
      if (session !== owner) return;
      if (denied(error.status)) end(expiredHint);
      else if (generation === current) offline();
    }
    if (pair) view.status("pairing");
    else if (wasOnline) view.status("connecting");
    try {
      // Associate the response clock with the device in this snapshot.
      let timing;
      const snapshot = await request(pair ? "pair" : "state", pair, sample => { timing = sample; });
      if (generation !== current) return;
      pairing = false;
      acceptDevice(snapshot);
      activeSession = session;
      syncClock(timing);
      view.render(snapshot, { connected: true });
      let revision = snapshot.device?.revision;
      stream = listen();
      function heartbeat(event) {
        if (generation !== current) return;
        if (event?.data) {
          try { syncClock(clockSample(JSON.parse(event.data)?.now, ++clockSeq)); } catch {}
        }
        clearTimeout(timer);
        timer = setTimeout(offline, 25_000);
      }
      heartbeat();
      stream.addEventListener("ping", heartbeat);
      stream.addEventListener("state", event => {
        if (generation !== current) return;
        heartbeat();
        try {
          const next = JSON.parse(event.data);
          acceptDevice(next);
          view.render(next);
          if (revision !== next.device?.revision) {
            revision = next.device?.revision;
            // Renew the browser credential after a desktop extension, without replaying any action.
            const owner = session;
            void request("state").catch(error => stateFailed(error, owner));
          }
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
      if (generation === current && pairing)
        end(error.status ? error.message + "。" : "配对结果未确认，请检查登录状态。");
      else stateFailed(error, activeSession);
    }
  }

  async function post(endpoint, body) {
    if (!online) throw Error("已离线，无法操作");
    const current = generation, activeSession = session;
    try {
      const result = await request(endpoint, body);
      // The server may already have confirmed logout over SSE. A late HTTP
      // response must not sign out a subsequently established session.
      if (endpoint === "logout") {
        if (session === activeSession) end("已退出登录。");
        return result;
      }
      if (session !== activeSession || generation !== current) throw Error(offlineHint);
      return result;
    } catch (error) {
      if (session !== activeSession) throw Error(offlineHint);
      if (error.status === 401) {
        end(expiredHint);
        throw error;
      }
      if (error.status === 403) throw error;
      if (generation !== current) throw Error(offlineHint);
      if (error.status) throw error;
      offline();
      throw Error(offlineHint);
    }
  }

  return {
    connect, end, offline, post,
    resume() { if (!stopped) return connect(); },
    get online() { return online; },
    get session() { return session; },
    get now() { return clock && Math.round(clock.hostNow + Math.max(0, monoNow() - clock.mono)); },
  };
}

function frameData({ plugin, detail, queue }, { online, now }) {
  let actions = online ? plugin.actions : [];
  if (queue?.invalid && !plugin.data?.armed) actions = actions.filter(action => action !== "reserve");
  return {
    type: "fly:data", data: plugin.data, updatedAt: plugin.updatedAt, now,
    status: plugin.status, error: plugin.error, detail,
    online, actions,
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

// A reconnect can precede the image error. Coalesce reconnects into one
// retry for this request only, and ignore callbacks once it is superseded.
const pendingCovers = new WeakMap();
const shownCovers = new WeakMap();

function revokeShownCover(cover) {
  const src = shownCovers.get(cover);
  if (!src) return;
  shownCovers.delete(cover);
  URL.revokeObjectURL(src);
}

function clearPendingCover(cover) {
  const request = pendingCovers.get(cover);
  if (!request) return;
  pendingCovers.delete(cover);
  clearTimeout(request.timer);
  request.controller.abort();
  if (request.src) {
    URL.revokeObjectURL(request.src);
    request.src = null;
  }
}

async function loadCover(cover, landscape, artwork, end) {
  const request = { retry: false, controller: new AbortController() };
  pendingCovers.set(cover, request);
  request.timer = setTimeout(() => request.controller.abort(), 20_000);
  request.timer?.unref?.();
  let loaded = false;
  let loadedSrc = null;
  try {
    // An <img> error alone cannot distinguish a refusal from a temporary outage.
    const response = await fetch(artwork, {
      credentials: "same-origin", referrerPolicy: "no-referrer", cache: "no-store",
      redirect: "error", signal: request.controller.signal,
    });
    if (pendingCovers.get(cover) !== request) return;
    if (denied(response.status)) {
      clearPendingCover(cover);
      return end?.(expiredHint);
    }
    if (response.ok) {
      const blob = await response.blob();
      if (pendingCovers.get(cover) !== request) return;
      request.src = URL.createObjectURL(blob);
      cover.src = request.src;
      await cover.decode();
      if (pendingCovers.get(cover) !== request) return;
      loaded = true;
      loadedSrc = request.src;
      request.src = null;
    }
  } catch {
    // Network and decode failures use the same single reconnect opportunity.
  }
  if (pendingCovers.get(cover) !== request) return;
  clearPendingCover(cover);
  if (!loaded) cover.removeAttribute("src");
  if (!loaded && request.retry) return loadCover(cover, landscape, artwork, end);
  if (loaded) {
    revokeShownCover(cover);
    shownCovers.set(cover, loadedSrc);
  }
  cover.hidden = !loaded;
  landscape.toggleAttribute("hidden", loaded);
}

function renderCover(cover, landscape, tab, shared, connected = false, end) {
  const artwork = tab === "home" && typeof shared === "string" &&
    /^\/api\/cover\/[a-f0-9-]{36}\.webp$/.test(shared) && shared;
  // The image src is a short-lived blob URL. Compare the shared version instead.
  if (!artwork || cover.dataset.artwork !== artwork) {
    clearPendingCover(cover);
    revokeShownCover(cover);
    cover.hidden = true;
    cover.removeAttribute("src");
    if (artwork) {
      cover.dataset.artwork = artwork;
      loadCover(cover, landscape, artwork, end);
    } else delete cover.dataset.artwork;
  } else if (connected) {
    const pending = pendingCovers.get(cover);
    if (pending) pending.retry = true;
    else if (cover.hidden) loadCover(cover, landscape, artwork, end);
  }
  landscape.toggleAttribute("hidden", tab !== "home" || !cover.hidden);
}

function mount() {
  const $ = id => document.getElementById(id);
  const board = $("board"), gate = $("gate"), dialog = $("confirm"), cards = new Map();
  const client = createClient({ status, render, clear: clearSession, signedOut });
  const menu = $("shortcuts"), cover = $("cover");
  let snapshot, token, noticeTimer, stale = false, menuCard;
  let queue, pendingStart;

  function fitCover() {
    if (cover.hidden) return;
    // Measure the space at the top of the document even when the user has scrolled.
    const top = cover.getBoundingClientRect().top + window.scrollY;
    const available = document.querySelector("nav").getBoundingClientRect().top - top - 10;
    const limit = Math.floor(Math.min(available, window.innerHeight * .46));
    cover.style.setProperty("--cover-max", limit + "px");
  }

  window.addEventListener("resize", fitCover);
  // Revealing the decoded image also changes the heading and short-screen layout.
  new MutationObserver(fitCover).observe(cover, { attributeFilter: ["hidden"] });
  // Only the body's padding may change when the safe area moves. Defer the
  // measurement because fitting the image can itself resize the body.
  const sizes = new ResizeObserver(() => requestAnimationFrame(fitCover));
  for (const el of document.querySelectorAll("body, header, #offline, .heading, nav"))
    sizes.observe(el, { box: "border-box" });

  function notice(text, owner = client.session) {
    if (owner !== client.session) return;
    clearTimeout(noticeTimer);
    $("notice").textContent = text;
    $("notice").hidden = false;
    noticeTimer = setTimeout(() => { $("notice").hidden = true; }, 4500);
  }

  function ask(title, details, validateStart) {
    if (dialog.open || dialog.onclose || !client.online || document.hidden) return Promise.resolve(false);
    $("question").textContent = title;
    $("params").textContent = details;
    dialog.returnValue = "";
    pendingStart = validateStart;
    dialog.showModal();
    return new Promise(resolve => {
      dialog.onclose = () => {
        dialog.onclose = null;
        pendingStart = null;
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
    if (!client.online && menu.open) menu.close();
    for (const card of cards.values()) update(card);
    fitCover();
  }

  function clearSession() {
    snapshot = null;
    queue = undefined;
    stale = false;
    clearTimeout(noticeTimer);
    if (dialog.open) dialog.close("no");
    if (menu.open) menu.close();
    menuCard = null;
    for (const card of cards.values()) card.element.remove();
    cards.clear();
    renderCover(cover, $("landscape"), "out");
    $("unavailable").textContent = "";
    $("choices").replaceChildren();
    $("shortcutTitle").textContent = "";
    $("name").textContent = $("expiry").textContent = $("title").textContent = $("subtitle").textContent = "";
    $("notice").textContent = $("question").textContent = $("params").textContent = "";
    $("notice").hidden = true;
    board.hidden = true;
  }

  function signedOut(reason, cause) {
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
    element.querySelector(".more").disabled = !client.online;
    if (menu.open && menuCard === card && card.menuState !== JSON.stringify(quickActions(plugin, card.queue))) menu.close();
    if (!frame) return;
    frame.inert = !client.online;
    if (card.loaded) frame.contentWindow?.postMessage(frameData(card, client), "*");
  }

  async function refresh(card) {
    const { button, plugin } = card;
    if (button.disabled || card.session !== client.session) throw Error("当前无法刷新");
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      await client.post("refresh", { id: plugin.id });
      notice("已请求更新" + plugin.name, card.session);
    } finally {
      button.removeAttribute("aria-busy");
      button.disabled = !client.online || card.plugin.status === "refreshing";
    }
  }

  async function requestAction(card, action, requestId, payload, source) {
    const { plugin, queue: revision } = card;
    const title = actionLabels[action];
    const starting = action === "reserve" && payload.armed === true;
    const validReserve = action === "reserve" && reserveValidator(plugin.data, payload);
    const valid = () => client.online && !document.hidden && cards.get(plugin.id) === card &&
      (!source || card.frame?.contentWindow === source) &&
      card.plugin.digest === plugin.digest && card.plugin.actions.includes(action) &&
      (!starting || (revision === card.queue && !revision?.invalid)) &&
      card.plugin.status === "ready" && (!validReserve || validReserve(card.plugin.data));
    if (!title || !valid()) throw Error("操作已失效，请刷新");
    const summary = (plugin.data?.sandbox ? "模拟操作\n" : "") + actionSummary(plugin, action, payload);
    const confirmed = await ask("确认" + title + "？", summary, starting ? valid : null);
    if (starting && revision?.invalid) throw Error("站点列表已变更，请等待电脑更新后重新选站");
    if (!confirmed) throw Error("未确认操作");
    if (!valid()) throw Error("状态已变更，请重新确认");
    const result = await client.post("action", { id:plugin.id, action, requestId, payload });
    const message = outcomes[result.outcome] || "已提交，请核对电脑状态";
    notice(message, card.session);
    return message;
  }

  function shortcuts(card) {
    if (!client.online || dialog.open || menu.open || document.hidden) return;
    menuCard = card;
    const actions = quickActions(card.plugin, card.queue);
    card.menuState = JSON.stringify(actions);
    const root = $("choices");
    $("shortcutTitle").textContent = card.plugin.name;
    root.replaceChildren();
    function choice(text, run) {
      const button = document.createElement("button");
      button.textContent = text;
      button.onclick = async () => {
        menu.close();
        try { await run(); } catch(error) { notice(error.message, card.session); }
      };
      root.append(button);
    }
    for (const { label, action, payload } of actions) {
      choice(label, () => requestAction(card, action, crypto.randomUUID(), payload));
    }
    if (card.plugin.page) choice("查看详情", () => { location.hash = "plugin/" + card.plugin.id; });
    if (!card.button.disabled) choice("刷新数据", () => refresh(card));
    menu.showModal();
  }

  function bindMenu(card, link) {
    const more = card.element.querySelector(".more");
    more.hidden = false;
    more.setAttribute("aria-label", card.plugin.name + "快捷菜单");
    more.onclick = () => shortcuts(card);
    // Handle only the header, never the iframe, its controls or scrolling.
    let timer, start, held = false;
    const stop = () => { clearTimeout(timer); start = null; };
    link.onpointerdown = event => {
      stop();
      held = false;
      if (!event.isPrimary || event.button !== 0) return;
      start = event;
      timer = setTimeout(() => {
        if (!start || !link.isConnected) return;
        held = true;
        shortcuts(card);
      }, 500);
    };
    link.onpointermove = event => {
      if (start && Math.hypot(start.clientX-event.clientX, start.clientY-event.clientY) > 9) stop();
    };
    link.onpointerup = link.onpointercancel = link.onpointerleave = stop;
    link.oncontextmenu = event => { event.preventDefault(); shortcuts(card); };
    link.onclick = event => { if (held) { event.preventDefault(); held = false; } };
  }

  function createCard(plugin, detail, src) {
    const element = $("card").content.firstElementChild.cloneNode(true);
    const link = element.querySelector("a"), button = element.querySelector("button");
    const card = { element, button, plugin, detail, src, session: client.session };
    if (detail) link.replaceChildren(element.querySelector("small"));
    else {
      link.querySelector("span").textContent = plugin.name;
      if (plugin.page || !src) link.href = "#plugin/" + plugin.id;
      bindMenu(card, link);
    }
    button.setAttribute("aria-label", "刷新" + plugin.name);
    button.onclick = () => refresh(card).catch(error => notice(error.message, card.session));
    if (src) {
      const frame = card.frame = document.createElement("iframe");
      frame.title = plugin.name + (detail ? "详情" : "小组件");
      frame.setAttribute("sandbox", "allow-scripts");
      frame.referrerPolicy = "no-referrer";
      if (detail) frame.className = "detail";
      frame.onload = () => {
        if (card.session !== client.session) return;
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

  function render(state, { navigation = false, connected = false } = {}) {
    snapshot = state;
    const { plugins, device } = state;
    const charger = plugins.find(plugin => plugin.id === "charger-monitor");
    if (charger) queue = trackStations(queue, charger);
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
    renderCover(cover, $("landscape"), tab, state.cover, connected, client.end);
    $("unavailable").hidden = !state.unavailable || !!detail;
    $("unavailable").textContent = state.unavailable
      ? state.unavailable + " 个已授权插件暂停共享。请在电脑上检查插件状态和设备权限。" : "";
    $("title").textContent = detail?.name || { home: "今日看板", plugins: "全部插件", device: "本机授权" }[tab];
    $("subtitle").textContent = tab === "home"
      ? new Date().toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" })
      : (tab === "device" ? "当前设备" : "已授权 " + plugins.length + " 个插件");
    $("device").hidden = tab !== "device";
    $("name").textContent = device.name;
    $("expiry").textContent = device.expiresAt === null ? "长期有效" : "有效期至 " + new Date(device.expiresAt).toLocaleString("zh-CN");
    $("empty").hidden = tab === "device" || !!plugins.length;

    const visible = detail ? [detail] : tab === "device" ? [] : plugins;
    for (const [id, card] of cards) {
      const plugin = visible.find(p => p.id === id);
      if ((stale && !navigation) || !plugin || plugin.digest !== card.plugin.digest || card.detail !== !!detail ||
          card.src !== frameUrl(plugin)) {
        if (dialog.open) dialog.close("no");
        if (menu.open) menu.close();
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
      if (plugin === charger) card.queue = queue;
      update(card);
    }
    if (dialog.open && pendingStart && !pendingStart()) dialog.close("no");
    if (!navigation) stale = false;
    fitCover();
  }

  window.addEventListener("message", async event => {
    const msg = frameRequest(cards, event);
    if (!msg) return;
    const { card, type, requestId, action, payload } = msg;
    const { id } = card.plugin;
    if (type === "fly:resize") { card.frame.height = msg.height; return; }
    if (type === "fly:open") {
      if (client.online && card.plugin.page) location.hash = "plugin/" + id;
      return;
    }
    const receipt = { type: "fly:receipt", requestId, ok: false };
    try {
      if (type === "fly:refresh") await refresh(card);
      else {
        receipt.message = await requestAction(card, action, requestId, payload, event.source);
      }
      receipt.ok = true;
    } catch (error) {
      receipt.error = error.message;
      notice(error.message, card.session);
    }
    if (card.session === client.session && cards.get(id) === card)
      card.frame?.contentWindow?.postMessage(receipt, "*");
  });

  $("dismiss").onclick = () => menu.close();
  menu.onclose = () => { menuCard = null; };
  $("accept").onclick = () => dialog.close("yes");
  $("cancel").onclick = () => dialog.close("no");
  $("logout").onclick = async () => {
    const owner = client.session;
    if (!await ask("退出这台手机？", "退出后需要重新扫码配对。") || owner !== client.session) return;
    try { await client.post("logout", {}); }
    catch (error) { notice(error.message, owner); }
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
    } else if (snapshot) render(snapshot, { navigation: true });
    else if (!token) client.connect();
    window.scrollTo(0, 0);
  }
  window.addEventListener("hashchange", navigate);
  navigate();
}

if (typeof module !== "undefined") module.exports = { api, createClient, frameData, frameRequest, sampleLabel, quickActions, actionSummary, renderCover };
else mount();
