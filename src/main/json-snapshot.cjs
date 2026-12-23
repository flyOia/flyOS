"use strict";
const fs = require("node:fs");
const {TextDecoder} = require("node:util");

// Only a confirmed absence permits creation. A read error must never give
// the caller an empty document that can replace an existing one.
function openSnapshot(file, valid) {
  const temp = file + ".tmp";
  function read() {
    const stat = fs.lstatSync(file, {throwIfNoEntry:false});
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1) throw Error("文件类型异常");
    return fs.readFileSync(file);
  }

  let original = read();
  if (original === null && fs.lstatSync(temp, {throwIfNoEntry:false}))
    throw Error("上次保存未完成");
  let value = original === null ? null : JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(original));
  if (original !== null && !valid(value)) throw Error("文件格式异常");

  function save(next) {
    if (!valid(next)) throw Error("不能保存无效的数据");
    const bytes = Buffer.from(JSON.stringify(next));
    if (original === null) {
      fs.writeFileSync(file, bytes, {flag:"wx", mode:0o600, flush:true});
    } else {
      const fd = fs.openSync(temp, "wx", 0o600);
      try {
        try { fs.writeFileSync(fd, bytes, {flush:true}); }
        finally { fs.closeSync(fd); }
        // Check after staging, including changes made while the UI was open.
        if (!read()?.equals(original)) throw Error("原文件已更改，请重新读取");
        fs.renameSync(temp, file);
      } catch (error) {
        try { fs.unlinkSync(temp); } catch { /* Preserve the original error. */ }
        throw error;
      }
    }
    original = bytes;
    value = next;
  }
  return {get value() { return value; }, save};
}

module.exports = {openSnapshot};
