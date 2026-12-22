const {spawn}=require("node:child_process"),path=require("node:path");
let proc, pending, retry=0;
function sample(){
 if(pending)return pending;
 if(Date.now()<retry)return Promise.resolve({});
 pending=new Promise(resolve=>{
   if(!proc){
     const p=proc=spawn("python",["-B","-u",path.join(__dirname,"sensors.py")],{windowsHide:true,stdio:["pipe","pipe","ignore"]});
     const closed=()=>{if(proc===p){proc=null;retry=Date.now()+30000}};
     p.on("error",closed);p.on("exit",closed);p.stdin.on("error",closed);
   }
   const p=proc;
   const timer=setTimeout(()=>{p.kill();finish({})},1800);
   function finish(value){
     clearTimeout(timer);p.removeListener("exit",fail);p.removeListener("error",fail);
     p.stdout.removeListener("data",read);resolve(value);
   }
   function fail(){finish({})}
   let text="";
   function read(chunk){
     text+=chunk;
     if(text.includes("\n"))try{finish(JSON.parse(text))}catch{fail()}
   }
   p.once("exit",fail);p.once("error",fail);p.stdout.on("data",read);p.stdin.write("\n");
 }).finally(()=>{pending=null});
 return pending;
}
module.exports={sample,close(){proc?.stdin.end()}};

