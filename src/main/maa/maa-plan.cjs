"use strict";

const fs = require("node:fs");
const path = require("node:path");

// The MAA remote LinkStart-Combat command cannot identify one Fight among
// multiple configured tasks. Build manual runs from a fresh MaaCore task list.
const names = {
  StartUp: "唤醒游戏", Fight: "刷理智", Infrast: "基建换班",
  Recruit: "公开招募", Mall: "信用购物", Award: "领取奖励",
};
const tasks = {
  StartUp: { client_type: "Official", start_game_enabled: true },
  Infrast: { mode: 0, facility: ["Mfg", "Trade", "Power", "Control", "Reception", "Office", "Dorm"] },
  Recruit: { select: [4, 5], confirm: [3, 4], times: 4, expedite: false },
  Mall: { shopping: true, visit_friends: true, credit_fight: false },
  Award: { award: true },
};

function check(ok, message = "MAA 任务参数无效", planIssue = "parameters") {
  if (!ok) throw Object.assign(Error(message), {planIssue});
}
function object(value, fields) {
  check(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(key => fields.includes(key)));
}
function count(n, min = 1, max = 999) {
  check(Number.isSafeInteger(n) && n >= min && n <= max, "任务数量或倍率超出范围");
  return n;
}
function plan(payload, catalog, mobile = false) {
  object(payload, ["launch", "daily", "tasks", "fight"]);
  if ("launch" in payload) {
    check(Object.keys(payload).length === 1 && ["vm", "maa"].includes(payload.launch));
    return { launch: payload.launch, title: payload.launch === "vm" ? "启动 MuMu 12" : "启动 MAA" };
  }
  if ("daily" in payload) {
    check(!mobile && payload.daily === true && Object.keys(payload).length === 1);
    return { daily: true, title: "完整日常" };
  }
  const selected = payload.tasks;
  check(Array.isArray(selected) && selected.length > 0 && selected.length <= 5 &&
    new Set(selected).size === selected.length && selected.every(key =>
      typeof key === "string" && key !== "StartUp" && Object.hasOwn(names, key)));
  check(selected.includes("Fight") === Object.hasOwn(payload, "fight"));
  const steps = [{ type: "StartUp", params: tasks.StartUp }];
  for (const type of selected) {
    if (type !== "Fight") {
      steps.push({ type, params: tasks[type] });
      continue;
    }
    const f = payload.fight;
    object(f, ["stage", "times", "series", "medicine", "stone", "material"]);
    check(typeof f.stage === "string" && catalog.stages.includes(f.stage), "无法确认指定关卡开放，请刷新后重新选关", "stage");
    const params = {
      stage: f.stage, server: "CN", client_type: "Official",
      medicine: "medicine" in f ? count(f.medicine, 0) : 0,
      medicine_expire_days: 0,
      stone: "stone" in f ? count(f.stone, 0) : 0,
      series: "series" in f ? count(f.series, 0, 10) : 1,
    };
    if ("times" in f) {
      params.times = count(f.times);
      check(params.times >= params.series, "代理倍率不能高于指定次数");
    }
    if ("material" in f) {
      object(f.material, ["id", "count"]);
      check(catalog.materials.some(m => m.id === f.material.id), "无法确认指定材料", "material");
      params.drops = { [f.material.id]: count(f.material.count) };
    }
    steps.push({ type, params });
  }
  const title = steps.slice(1).map(({ type, params }) => type === "Fight"
    ? params.stage + (params.times ? " × " + params.times : "") : names[type]).join(" → ");
  return { title, steps };
}

function json(dir, name, fallback) {
  try {
    const file = path.join(dir, name);
    if (fs.statSync(file).size > 32 * 1024 * 1024) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch { return fallback; }
}
function versionNumber(version) {
  const match = /^v?(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\.\d+)?$/.exec(version);
  return match ? Number(match[1]) * 1e6 + Number(match[2]) * 1e3 + Number(match[3]) : 0;
}
function isOpen(activity, now) {
  if (!activity || activity.TimeZone !== 8) return false;
  const at = text => /^20\d\d\/\d\d\/\d\d \d\d:\d\d:\d\d$/.test(text)
    ? Date.parse(text.replaceAll("/", "-").replace(" ", "T") + "+08:00") : NaN;
  return now >= at(activity.UtcStartTime) && now <= at(activity.UtcExpireTime);
}

// CN game day starts at 04:00 UTC+8. CE-6 and LS-6 can fall back to
// other stages on locked accounts and are intentionally not offered.
const weekday = { AP: "0146", CA: "0235", SK: "1356", "PR-A": "0145", "PR-B": "1256", "PR-C": "0346", "PR-D": "0236" };
function catalog(dir, now = Date.now()) {
  const config = json(dir, "config/gui.new.json");
  const gui = config?.Configurations?.[config?.Current]?.Gui;
  const libraries = json(dir, "MAA.deps.json")?.libraries || {};
  const version = Object.keys(libraries).find(k => k.startsWith("MAA/"))?.split("/")[1];
  const available = versionNumber(version);
  if (!available)
    return { stages: [], materials: [], problem: "无法确认 MAA 版本，请检查安装或更新状态" };
  if (gui?.RuntimeSettings?.ClientType !== "Official" ||
      gui.ConnectSettings?.Config !== "MuMuEmulator12" || gui.ConnectSettings?.Address !== "127.0.0.1:16384")
    return { stages: [], materials: [], problem: "请检查 MAA 配置，确认国服官服与 MuMu 12 实例 0" };

  const codes = new Set();
  const meta = json(dir, "cache/gui/StageActivityV2.json")?.Official;
  const navigation = json(dir, "cache/resource/tasks.json");
  const overlay = !!navigation && typeof navigation === "object" && !Array.isArray(navigation);
  if (overlay) {
    for (const group of Object.values(meta?.sideStoryStage || {})) {
      if (!Array.isArray(group?.Stages)) continue;
      for (const row of group.Stages) {
        const minimum = versionNumber(row?.MinimumRequired ?? group.MinimumRequired);
        if (minimum && available >= minimum && isOpen(row?.Activity ?? group.Activity, now) &&
            typeof row?.Value === "string" && /^[A-Z]{2,6}-\d{1,2}$/.test(row.Value) &&
            Object.hasOwn(navigation, row.Value)) codes.add(row.Value);
      }
    }
  }
  const day = String(new Date(now + 4 * 3600000).getUTCDay());
  const allOpen = isOpen(meta?.resourceCollection, now);
  const index = json(dir, "resource/stages.json", []);
  for (const { code } of (Array.isArray(index) ? index : [])) {
    if (typeof code !== "string") continue;
    if (/^(?:(?:[SRT]?\d{1,2}|JT8)-\d{1,2}|OF-(?:1|F3))$/.test(code)) codes.add(code);
    const type = /^(AP|CA|SK)-5$|^(PR-[ABCD])-[12]$/.exec(code);
    if (type && (allOpen || weekday[type[1] || type[2]].includes(day))) codes.add(code);
  }
  const materials = [];
  const itemIndex = json(dir, "resource/item_index.json", {});
  for (const [id, item] of Object.entries(itemIndex)) {
    if (/^3\d{4}$/.test(id) && typeof item?.name === "string" &&
        /^[\p{L}\p{N} ·.「」'’_-]{1,40}$/u.test(item.name)) materials.push({ id, name: item.name });
  }
  return { stages: [...codes], materials, version, overlay, problem: codes.size ? "" : "没有可确认的开放关卡，请检查本机 MAA 资源" };
}

const sandboxCatalog = {
  stages: ["UR-7", "1-7", "R8-11", "AP-5"],
  materials: [{ id: "30012", name: "固源岩" }, { id: "30062", name: "装置" }],
  version: "模拟", problem: "",
};

module.exports = { names, catalog, sandboxCatalog, plan };
