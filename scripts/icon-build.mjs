import fs from "node:fs";
import {Resvg} from "@resvg/resvg-js";
import {NtExecutable,NtExecutableResource,Resource,Data} from "resedit";
const svg=fs.readFileSync("assets/icon.svg","utf8");
const png=width=>new Resvg(svg,{fitTo:{mode:"width",value:width}}).render().asPng();
const sizes=[16,20,24,32,40,48,64,96,128,256];
const header=Buffer.alloc(6+16*sizes.length);
header.writeUInt16LE(1,2);
header.writeUInt16LE(sizes.length,4);
let offset=header.length;
const images=sizes.map((size,i)=>{
  const data=png(size), pos=6+16*i;
  header[pos]=header[pos+1]=size%256;
  header.writeUInt16LE(1,pos+4);
  header.writeUInt16LE(32,pos+6);
  header.writeUInt32LE(data.length,pos+8);
  header.writeUInt32LE(offset,pos+12);
  offset+=data.length;
  return data;
});
const ico=Buffer.concat([header,...images]);
fs.writeFileSync("icon.png",png(512));
fs.writeFileSync("icon.ico",ico);
const [, ,input,output]=process.argv;
if(input){
  const exe=NtExecutable.from(fs.readFileSync(input));
  const res=NtExecutableResource.from(exe);
  const groups=Resource.IconGroupEntry.fromEntries(res.entries);
  if(!groups.length) throw Error("Missing icon group");
  const icons=Data.IconFile.from(ico).icons.map(x=>x.data);
  for(const g of groups) Resource.IconGroupEntry.replaceIconsForResource(res.entries,g.id,g.lang,icons);
  res.outputResource(exe);
  fs.writeFileSync(output,Buffer.from(exe.generate()));
}
