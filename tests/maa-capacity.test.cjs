"use strict";
const {test}=require("node:test"), assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {createQueue}=require("../src/main/maa/queue.cjs");
const storage=require("../src/main/maa/queue-state.cjs");
const {parse}=require("../src/main/strict-json.cjs");
function environment(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-capacity-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  return {layout:{data:()=>home,logs:home,plugins:home},file:path.join(home,"maa-queue.json")};
}
const sample={
  hired:Array.from({length:4},(_,i)=>({name:"示例"+i,stars:3})),unread:0,uncertain:false,
  pending:[1,2,3].map(slot=>({slot,stars:5,tags:["资深干员"],observed:["资深干员","治疗","输出","支援","防护"]}))
};
function largeQueue(){
  const history=Array.from({length:3000},(_,i)=>{
    const start=Date.now()-(i+1)*86400000;
    return {id:"job-"+i,source:"定时",submitted:start,started:start,status:"成功",title:"完整日常",daily:true,
      ended:start+6000,detail:"模拟器已关闭",closed:true,cleanup:"closed",report:"Bark 已接收",recruitment:sample};
  });
  const requests=Array.from({length:10000},(_,i)=>["manual-id-"+i,"manual-"+i]);
  const dailyReceipts=Array.from({length:10000},(_,i)=>["2026-12-26:"+i.toString(16).padStart(64,"0"),
    {id:"job-"+i,source:"定时",at:"12:00"}]);
  return {history,requests,dailyReceipts,pending:[]};
}

test("满历史和两类防重表写入后仍能执行、收尾、重启及只读核验",async t=>{
  const {layout,file}=environment(t),seed=largeQueue(),raw=JSON.stringify(seed);
  fs.writeFileSync(file,raw);
  assert.throws(()=>parse(Buffer.from(raw))); // Other JSON policies keep their original bound.
  assert.equal(storage.readState(file).history.length,3000);
  let runs=0,closed=0;
  const options={layout,remote:{},allowed:()=>true,runner:{
    async run(_,ctx){runs++;ctx.claim();return {state:"success",recruitment:sample}},
    async shutdown(){closed++;return true}
  }};
  const q=createQueue(options);
  const {id}=await q.submit({daily:true},{requestId:"incoming-01"});
  await q.stop("drain");
  assert.equal(q.storageProblem(),"");
  const stored=storage.verifyState(file);
  assert.equal(stored.pending.length,0);
  assert.equal(stored.history.length,3000);
  assert.equal(stored.history[0].id,id);
  assert.deepEqual(stored.history[0].recruitment,sample);
  assert.equal(stored.requests.length,10000);
  assert.equal(stored.requests[0][0],"manual-id-1");
  assert.equal(stored.dailyReceipts.length,10000);
  storage.verifyState(file,structuredClone(stored));
  const restart=createQueue(options);
  assert.equal(restart.storageProblem(),"");
  assert.equal(restart.dailyReceipt(seed.dailyReceipts[0][0]).id,"job-0");
  await assert.rejects(restart.submit({daily:true},{requestId:"incoming-01"}),/重复/);
  assert.deepEqual([runs,closed],[1,1]);
});

test("接近队列专用上限时拒绝新受理，不写临时文件或消费请求编号",async t=>{
  const {layout,file}=environment(t);
  const raw=JSON.stringify({history:[{id:"prior",title:"模拟",extra:Array(999980).fill(0)}],
    requests:[["previous-id","prior"]],pending:[]});
  fs.writeFileSync(file,raw);
  let called=0;
  const q=createQueue({layout,sandbox:true,allowed:()=>true,runner:{async run(){called++}}});
  assert.equal(q.storageProblem(),"");
  await assert.rejects(q.submit({daily:true},{requestId:"capacity-01"}),/容量/);
  assert.equal(fs.readFileSync(file,"utf8"),raw);
  assert.equal(fs.existsSync(file+".tmp"),false);
  assert.equal(q.snapshot().waiting.length,0);
  assert.equal(called,0);
});

test("写入前验证候选结构，读写使用相同的容量、重复字段和编号检查",()=>{
  const candidate=JSON.stringify({history:[],pending:[],requests:[["request-1","a"],["request-1","b"]]});
  assert.throws(()=>storage.validateCandidate(candidate));
  assert.throws(()=>storage.validateCandidate('{"requests":[],"pending":[],"history":[],"histo\\u0072y":[]}'));
  assert.throws(()=>storage.validateCandidate(JSON.stringify({history:[],requests:[],pending:[],v:Array(1000000).fill(0)})),/容量/);
});
