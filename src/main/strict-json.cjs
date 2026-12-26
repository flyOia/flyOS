"use strict";
const {TextDecoder}=require("node:util");
const fail=()=>{throw Error('invalid')};
function check(ok){if(!ok)fail()}
const obj=x=>x!==null && typeof x==="object" && !Array.isArray(x);
// Strict lexical pass, including escaped duplicate keys. Keep numeric lexemes in the
// protected projection so that lossy JS number conversion cannot hide edits.
class MissingJSONInput extends Error {}
function document(bytes,accept,limit=250000,keepLexemes=true){
 const decoder=new TextDecoder("utf-8",{fatal:true});
 const s=decoder.decode(bytes,{stream:true});
 // A split UTF-8 character is incomplete input. Invalid bytes in the middle
 // already threw in decode above. Never accept a partially decoded document.
 try{decoder.decode()}catch{throw new MissingJSONInput()}
 const token=/[ \r\n\t]*("(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[\[\]{}:,])/y;
 let i=0,count=0;
 function take(){
   token.lastIndex=i;
   const m=token.exec(s);
   if(!m){
     // The parser only asks for another token when it still needs one.
     // This handles an inner '}' followed by EOF, strings with escapes and
     // a partial scalar. A closed document still goes through schema checks.
     const tail=s.slice(i).replace(/^[ \r\n\t]+/,"");
     if(!tail || ["true","false","null"].some(word=>word.startsWith(tail)) ||
        /^"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*(?:\\(?:u[0-9a-fA-F]{0,3})?)?$/.test(tail) ||
        tail==="-" || (/\d/.test(s[i-1]) && /^(?:\.|[Ee][+-]?)$/.test(tail)))
       throw new MissingJSONInput();
     fail();
   }
   i=token.lastIndex;return m[1];
 }
 function string(t){check(t.startsWith('"'));const v=JSON.parse(t);check(!/[\uD800-\uDFFF]/u.test(v));return v}
 const values=Object.create(null);
 function value(t,depth,loc){
   check(depth<=64);
   if(++count>limit)throw Object.assign(Error("JSON value limit"),{code:"JSON_LIMIT"});
   if(t==="{"){
     const seen=new Set(),o=Object.create(null);
     let k=take();if(k==="}")return o;
     for(;;){
       const key=string(k), fold=key.normalize("NFC").toLowerCase();
       check(key.length<=1024&&!seen.has(fold)&&!key.includes("\0")&&take()===":");
       seen.add(fold);o[key]=value(take(),depth+1,keepLexemes?loc.concat(key):null);
       const end=take();if(end==="}")return o;check(end===",");k=take();
     }
   }
   if(t==="["){
     const a=[];let item=take();if(item==="]")return a;
     for(;;){a.push(value(item,depth+1,keepLexemes?loc.concat(a.length):null));const end=take();if(end==="]")return a;check(end===",");item=take()}
   }
   if(t[0]==='"')return string(t);
   const v=JSON.parse(t);
   if(typeof v==="number"){
     check(Number.isFinite(v)&&(!Number.isInteger(v)||Number.isSafeInteger(v)));
     if(keepLexemes)values[JSON.stringify(loc)]=t;
   }
   return v;
 }
 const root=value(take(),0,[]);check(/^[ \r\n\t]*$/.test(s.slice(i))&&accept(root));
 return {root,values};
}

module.exports={
  parse:bytes=>document(bytes,obj),
  // Queue snapshots need duplicate-key and UTF-8 checks but no numeric projection.
  parseData:(bytes,limit)=>document(bytes,obj,limit,false).root,
  parseArray:bytes=>document(bytes,Array.isArray).root,
  MissingJSONInput
};
