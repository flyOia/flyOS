const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const schema = require("../schemas/mobile.schema.json");

const rules = schema.properties;
const entry = new RegExp(schema.$defs.entry.pattern);
const asset = new RegExp(rules.assets.items.pattern);
const field = new RegExp(rules.fields.items.pattern);
const actionOwner = { setStage: "maa", launch: "maa", reserve: "charger-monitor" };
const mime = { css: "text/css", js: "text/javascript", png: "image/png",
  jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };
const manifest = path.join("mobile", "manifest.json");
const MiB = 1024 * 1024;

function check(ok, message) {
  if (!ok) throw Error("mobile/manifest.json · " + message);
}

// 业务插件应主动提供脱敏字段。额外拦截内部字段、常见凭据名和服务目录。
const sensitive = /password|passwd|secret|token|credential|cookie|authorization|session|privatekey|apikey|config|debug|service|authkey/i;
function publicField(key) {
  const name = key.replaceAll("_", "");
  return field.test(key) && !sensitive.test(name) &&
    !/^(auth|key|headers?|digest|prototype|constructor|dir|path|stack|error|log|raw|env)$/i.test(name);
}

function publicPath(name, pattern) {
  return pattern.test(name) && !sensitive.test(name.replace(/[-_]/g, "")) &&
    !/(^|\/)(con|prn|aux|nul|com[1-9]|lpt[1-9]|data|logs?|cache|env|keys?|auth|server|private)[./]/i.test(name);
}

function array(value, key, valid) {
  check(Array.isArray(value) && value.length <= rules[key].maxItems &&
    new Set(value).size === value.length &&
    value.every(x => typeof x === "string" && valid(x)), key + " 格式、数量、去重或权限检查失败");
}

function validate(id, m) {
  check(m && typeof m === "object" && !Array.isArray(m) &&
    m.apiVersion === rules.apiVersion.const, "需要 apiVersion 1");
  check(Object.keys(m).every(k => Object.hasOwn(rules, k)), "存在未知字段");
  check(m.page !== undefined || m.widget !== undefined, "至少声明一个 page 或 widget");
  for (const k of ["page", "widget"]) {
    if (m[k] !== undefined) check(typeof m[k] === "string" && publicPath(m[k], entry), k + " 路径无效");
  }
  array(m.fields, "fields", publicField);
  if (m.assets !== undefined) array(m.assets, "assets",
    x => x.length <= rules.assets.items.maxLength && publicPath(x, asset));
  if (m.actions !== undefined) array(m.actions, "actions",
    x => rules.actions.items.enum.includes(x) && actionOwner[x] === id);
}

// 对比宿主计算授权摘要时记录的文件哈希。服务仅使用通过校验的内存副本。
function snapshot(plugin, relative, limit) {
  const expected = plugin.mobileHashes?.get(relative);
  check(expected, relative + " 未纳入宿主校验");
  let file = path.resolve(plugin.dir);
  for (const part of relative.split(path.sep)) {
    check(fs.lstatSync(file).isDirectory(), "目录不能是链接");
    file = path.join(file, part);
  }
  check(fs.lstatSync(file).isFile(), "仅支持无链接的普通文件");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1, "仅支持无链接的普通文件");
    check(stat.size > 0 && stat.size <= limit, relative + " 为空或超出大小限制");
    const bytes = Buffer.alloc(stat.size);
    check(fs.readSync(fd, bytes) === stat.size &&
      createHash("sha256").update(bytes).digest("hex") === expected, relative + " 已变化，请重新校验");
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function expand(bytes, urls) {
  let html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  let size = bytes.length;
  if (html.includes("{{fly:ui}}")) {
    const ui = path.resolve(__dirname, "../ui");
    const kit = "<style>" + fs.readFileSync(path.join(ui, "card.css"), "utf8") +
      "</style><script>" + fs.readFileSync(path.join(ui, "card.js"), "utf8") + "</script>";
    html = html.replace("{{fly:ui}}", () => kit);
    check(!html.includes("{{fly:ui}}"), "每页仅可引用一次公共组件");
    size += Buffer.byteLength(kit);
  }
  const output = html.replace(/\{\{asset:([^{}]+)\}\}/g, (tag, ref) => {
    const url = urls.get(ref);
    check(url, "HTML 引用了未声明的资源");
    size += url.length - tag.length;
    check(size <= 4 * MiB, "HTML 展开后超过 4 MiB");
    return url;
  });
  check(!output.includes("{{asset:"), "资源占位符不完整");
  return Buffer.from(output);
}

function readMobile(plugin) {
  if (!plugin.all.includes(manifest)) return null;
  const json = snapshot(plugin, manifest, 16 * 1024);
  let m;
  try {
    m = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json));
  } catch {
    throw Error("mobile/manifest.json · 需要 UTF-8 JSON");
  }
  validate(plugin.id, m);
  const { page = null, widget = null, fields, assets = [], actions = [] } = m;
  const files = new Map(), urls = new Map();
  let left = 4 * MiB;
  for (const name of new Set([...assets, page, widget])) {
    if (!name) continue;
    const bytes = snapshot(plugin, path.join("mobile", "public", name), Math.min(left, MiB));
    left -= bytes.length;
    if (name.endsWith(".html")) files.set(name, expand(bytes, urls));
    else {
      const type = mime[path.extname(name).slice(1)];
      urls.set(name, "data:" + type + ";base64," + bytes.toString("base64"));
      files.set(name, bytes);
    }
  }
  return { page, widget, fields, assets, actions, files };
}

function scalar(value) {
  return value === null || typeof value === "boolean" || typeof value === "string" || Number.isFinite(value);
}

function projectData(fields, data) {
  const result = {};
  if (!data || typeof data !== "object" || Array.isArray(data)) return result;
  for (const key of fields) {
    if (!publicField(key) || !Object.hasOwn(data, key)) continue;
    const value = data[key];
    if (scalar(value)) result[key] = value;
    else if (Array.isArray(value) && value.every(scalar)) result[key] = value.slice();
  }
  return result;
}

module.exports = { readMobile, projectData };
