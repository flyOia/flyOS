"use strict";

const path = require("node:path");
// Use the existing strict UTF-8 and JSON parser. In particular duplicate
// keys must not silently convert an explicit disable into another decision.
const {parse} = require("./strict-json.cjs");

const unreadable = "无法读取插件授权文件 enabled.json。插件已暂停，请检查文件占用、访问权限和内容，再重新读取。";

function read(io, file, initial = false) {
  const stat = io.lstatSync(file, {throwIfNoEntry:false});
  if (!stat) {
    // Only a confirmed absence on the very first attempt permits defaults.
    // A staged save or recovery journal is evidence of an existing profile.
    const home = path.dirname(file);
    const artifacts = [file+".tmp",path.join(home,"maa-authorized-files.json.previous"),
      path.join(home,"pending-plugin-update.json"),path.join(home,"pending-maa-activation.json")];
    if (initial && !artifacts.some(name => io.lstatSync(name,{throwIfNoEntry:false}))) return null;
    throw Error(unreadable);
  }
  if (!stat.isFile() || stat.nlink !== 1) throw Error(unreadable);
  const {root} = parse(io.readFileSync(file));
  for (const [id, grant] of Object.entries(root)) {
    if (!/^[a-z][a-z0-9_-]{0,47}$/.test(id) ||
        !(grant === false || typeof grant === "string" && /^[0-9a-f]{64}$/.test(grant)))
      throw Error(unreadable);
  }
  return root;
}

// Compare the full map before replacing it. An earlier instance may have
// recorded a disable while an update was in progress. A rollback restoring
// that same disable must still be able to complete.
function checkCurrent(io, file, previous, id, grant) {
  let current;
  try { current = read(io, file); }
  catch { throw Error("无法核对 enabled.json，授权未保存。请检查文件后重试。"); }
  for (const key of new Set([...Object.keys(previous), ...Object.keys(current)])) {
    if (current[key] === previous[key]) continue;
    if (key === id && grant === false && !current[key]) continue;
    throw Error("enabled.json 已被修改，授权未保存。请重新启动 flyOS 后确认。");
  }
}

module.exports = {read, unreadable, checkCurrent};
