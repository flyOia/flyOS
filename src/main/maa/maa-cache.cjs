"use strict";
const {TextDecoder} = require("node:util");
const {parse} = require("../strict-json.cjs");

const channels = ["alpha", "beta", "stable"];
const version = /^v(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}(?:-(?:alpha|beta|rc)\.\d{1,6}(?:\.d\d{1,8}\.g[a-f0-9]{7,40})?)?$/;
function check(ok) {
  if (!ok) throw Error("invalid cache");
}

function summary(raw) {
  const {root} = parse(raw);
  const count = Object.keys(root).length;
  // The API also publishes a second, version-only view keyed by filename.
  check(count === 3 || count === 6);
  for (const channel of channels) {
    const item = root[channel];
    const key = "version/" + channel + ".json";
    check(item && Object.keys(item).length === 2 &&
      typeof item.version === "string" && version.test(item.version) &&
      item.detail === "https://api.maa.plus/MaaAssistantArknights/api/" + key);
    if (count === 6) {
      const mirror = root[key];
      check(mirror && Object.keys(mirror).length === 1 && mirror.version === item.version);
    }
  }
}

// These are the exact destinations used by the WPF notice, including the
// community table. New destinations require host review. Never open a URL.
const destinations = new Set([
  "https://maa.plus/", "https://prts.plus/", "https://mirrorchyan.com/?source=maa-anno",
  "https://penguin-stats.cn/", "https://ark.yituliu.cn/", "https://wiki.arkrec.com/",
  "https://arkrog.com/", "https://map.ark-nights.com/", "https://www.amiyabot.com/",
  "https://arkntools.app/", "https://lungmendragons.com/", "https://www.krooster.com/",
  "https://github.com/MaaAssistantArknights/MaaResource/archive/refs/heads/main.zip",
]);
const project = /^https:\/\/github\.com\/MaaAssistantArknights\/MaaAssistantArknights(?:\/issues(?:\/(?:\d{1,9}|new\/choose))?|\/blob\/dev-v2\/terms-of-service\.md|\?tab=AGPL-3\.0-1-ov-file#readme|\/)?$/;
function allowed(url) {
  check(destinations.has(url) || project.test(url));
  return " ";
}

class PartialNotice extends Error {}
function announcement(raw) {
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const source = decoder.decode(raw, {stream:true});
  try { decoder.decode(); } catch { throw new PartialNotice(); }
  if (/^#{1,4} *$/.test(source)) throw new PartialNotice();
  check(/^#{1,4} +\S/.test(source) && /[\p{L}\p{N}]/u.test(source));
  check(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Cf}\\]|\r(?!\n)|!\s*\[|&(?:#|[a-z]+;)/iu.test(source));
  // Accept a small, closed subset of Markdown and table markup. Strip only
  // links whose complete destination was checked. No reference links, embeds,
  // raw URLs, other HTML, escapes or encoded URL separators are permitted.
  const plain = source
    .replace(/<a href="([^"\s<>]{1,256})">[^<>\r\n]{1,120}<\/a>/g, (_,url) => allowed(url))
    .replace(/<\/?(?:table|tr|td)>|<td colspan="3">/g, " ")
    .replace(/\[[^\[\]<>\r\n]{1,120}\]\(([^()\s<>]{1,256})\)/g, (_,url) => allowed(url));
  if (/\]\([^()\r\n]{0,256}$|<[^<>\r\n]{0,256}$/.test(plain)) throw new PartialNotice();
  check(!/[<>]|\]\s*[(\[:]|\/\/|[a-z][a-z0-9+.-]{0,30}:|%[\da-f]{2}|(?:^|\s)www\./i.test(plain));
}

module.exports = {summary, announcement, PartialNotice};
