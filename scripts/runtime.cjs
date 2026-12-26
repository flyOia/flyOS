"use strict";
// This allowlist is shared by dry-run validation and the Windows packager.
// Do not recursively copy the user's working tree into a release.
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const files=require("./runtime-files.json");
function stage(app){
  for(const src of files){
    const dest=path.join(app,src);
    if(!fs.lstatSync(src).isFile())throw Error("不支持的发行文件 "+src);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.copyFileSync(src,dest);
  }
  fs.cpSync("dist",path.join(app,"dist"),{recursive:true});
}
function check(){
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-pack-"));
  try{
    const app=path.join(tmp,"app"),root=path.join(tmp,"plugins");
    stage(app);
    fs.mkdirSync(root);
    const {installFixtures,names,pins}=require(path.join(app,"src/main/devkit/fixtures.cjs"));
    const {validate}=require(path.join(app,"src/main/devkit/versions.cjs"));
    const {read}=require("../src/main/plugins.cjs");
    const enabled={};
    installFixtures(root,enabled);
    for(const id of names){
      const a=validate(path.join(root,id),id);
      if(a.digest!==enabled[id]||a.digest!==read(path.join("packages",id)).digest)
        throw Error(id+" 发行清单与源码不符");
    }
    if(Object.keys(pins()).length!==3)throw Error("缺少原生服务依赖");
    for(const file of ["src/main/daily.cjs","src/main/maa/maa-bark.cjs","src/main/devkit/center.cjs","src/main/maa/queue.cjs",
        "src/main/business.cjs","src/main/mobile.cjs","src/main/tasks.cjs"]){
      require(path.join(app,file));
    }
  }finally{fs.rmSync(tmp,{recursive:true,force:true})}
}
module.exports={stage,check};
