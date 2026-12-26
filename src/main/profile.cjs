"use strict";
const path = require("node:path");
const fs = require("node:fs");

function paths({bin, packaged, profile, appData, userData, sandbox, test}) {
  const original = packaged ? path.resolve(bin, "..") : bin;
  const lab = path.join(appData, "flyOS Developer");
  // Profile roots are explicit. Never fall back to a daily installation on
  // a misspelled sandbox path, even when its device store does not exist yet.
  if (profile && !sandbox && !test && !path.isAbsolute(profile))
    throw Error("FLYOS_PROFILE_DIR 必须是独立的绝对路径");
  let base = test ? path.join(userData, "test") :
    sandbox ? lab : profile ? path.resolve(profile) : original;
  const managed = !!(sandbox || profile || test || fs.existsSync(path.join(base, "flyos.layout.json")));
  if(!managed)base=bin;
  const system = managed ? path.join(base, "data", "system") : userData;
  const plugins = path.join(managed ? base : bin, "plugins");
  if (!sandbox && !test) {
    const inside = (parent,child) => {
      const rel = path.relative(parent,child);
      return !path.isAbsolute(rel) && rel!==".." && !rel.startsWith(".."+path.sep);
    };
    for(const dir of [system, plugins, path.join(base, "data")]) {
      if (inside(lab,dir) || inside(dir,lab)) throw Error("日常数据与开发沙盒目录重叠");
    }
  }
  return {base, lab, managed, sandbox, system, plugins, hideDemo:!sandbox&&!test,
    logs:path.join(base,"logs"),cache:path.join(base,"cache"),
    themes:path.join(base,"themes"), dataDir:path.join(base,"data","plugins")};
}

function initialize(layout) {
  const {base,sandbox,managed,plugins,system,logs,cache,dataDir} = layout;
  function ensure(dir) {
    if (sandbox) {
      for (let part=dir;;part=path.dirname(part)){
        if(fs.existsSync(part)&&fs.lstatSync(part).isSymbolicLink())
          throw Error("沙盒不能指向目录链接");
        if(part===base)break;
        if(path.dirname(part)===part)throw Error("无效沙盒路径");
      }
    }
    fs.mkdirSync(dir,{recursive:true});
    return dir;
  }
  if(managed)for(const dir of [system,plugins,logs,cache,dataDir])ensure(dir);
  function data(id){
    if(!/^[a-z][a-z0-9_-]{0,47}$/.test(id))throw Error("Invalid plugin id");
    return ensure(managed?path.join(dataDir,id):system);
  }
  return {...layout,data};
}
// Logical names, never absolute paths from an update package or a journal.
// Non-managed MAA shares userData with the host and other plugins, so only
// its own durable files can participate. Locks and diagnostics stay put.
function updateData(layout,id){
  if(!/^[a-z][a-z0-9_-]{0,47}$/.test(id))throw Error("Invalid plugin id");
  const owned=new Map([["data",path.join(layout.dataDir,id)]]);
  const system=name=>owned.set(name,path.join(layout.system,name));
  if(id==="flyos-mobile")system("flyos-mobile");
  if(id==="codex")system("codex-notice.json");
  if(id==="maa"){
    system("maa-authorized-files.json");
    if(!layout.managed){
      for(const name of ["maa-queue.json","depot-history.json","reports.json",
          "state.json","remote.json","bark.dpapi","install.pending","core"])system(name);
    }
  }
  return owned;
}
module.exports={paths,initialize,updateData};
