"use strict";
// Maintainer-only helper. Never copy an installed MAA directory into a release.
const fs=require("node:fs"),path=require("node:path");
const {download}=require("../src/main/maa/maa-items.cjs");
async function main(){
  const {revision,files}=await download();
  const rows=Object.entries(files).map(([key,data])=>"    "+JSON.stringify(key)+":"+JSON.stringify(data));
  const text='{\n  "revision":"'+revision+'",\n  "files":{\n'+rows.join(',\n')+'\n  }\n}\n';
  const dest=path.resolve(__dirname,"../src/main/maa/maa-item-hashes.json");
  fs.writeFileSync(dest+".tmp",text,{flag:"wx"});
  fs.renameSync(dest+".tmp",dest);
  console.log(revision,rows.length,"个物品资源条目，请检查清单差异");
}
main().catch(()=>{console.error("无法获取或保存官方物品清单，原件未替换。");process.exitCode=1});
