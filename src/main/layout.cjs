const fs=require("fs"),p=require("path"),{app}=require("electron");
const bin=app.isPackaged?p.dirname(process.execPath):p.resolve(__dirname,"../..");
const base=app.isPackaged?p.resolve(bin,".."):bin, managed=fs.existsSync(p.join(base,"flyos.layout.json"));
const system=managed?p.join(base,"data","system"):app.getPath("userData");
const logs=p.join(base,"logs"),cache=p.join(base,"cache");
const plugins=managed?p.join(base,"plugins"):p.join(bin,"plugins");
function data(id){
 if(!/^[a-z][a-z0-9_-]{0,47}$/.test(id))throw Error("Invalid plugin id");
 const dir=managed?p.join(base,"data","plugins",id):system;
 fs.mkdirSync(dir,{recursive:true});return dir;
}
if(managed)for(const dir of [system,logs,cache])fs.mkdirSync(dir,{recursive:true});
module.exports={base,managed,system,plugins,data,logs,cache};
