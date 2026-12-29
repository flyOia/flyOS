"use strict";
const fs = require("node:fs");
const path = require("node:path");
const {randomUUID} = require("node:crypto");
const {readMobile,projectData} = require("../../../packages/flyos-mobile/services/manifest.cjs");
const {validate,createVersions,slug} = require("./versions.cjs");
const fixtures = require("./fixtures.cjs");
const {sampleError}=require("../plugins.cjs");
const {projection}=require("../business.cjs");

// Only fixed labels can enter the diagnostic export.
function sampleStatus(id,sample) {
  const widgets=sample?.data?.widgets;
  if(id==="charger-monitor"){
    const site=widgets?.availability;
    if(site?.stateUnavailable)return ["插件异常","排队状态暂不可读"];
    if(site?.loginRequired)return ["授权失效","站点登录失效"];
    if(site?.failed)return ["插件异常","站点刷新失败"];
  }
  if(id==="homework"){
    const board=widgets?.board;
    if(sample?.missingSnapshot||board?.snapshotMissing||(!Array.isArray(board?.rows)&&typeof board?.message==="string"))
      return [sample?.lastSuccess?"数据过期":"等待采样","未读取到作业快照"];
    if(board?.stale)return ["数据过期","作业同步已过期"];
  }
  if(id==="dorm-ddns"){
    const {sync}=projection(id,sample?.data||{});
    if(sync==="数据过期")return ["数据过期","域名记录已过期"];
    if(sync==="请检查同步")return ["插件异常","请检查根域名同步"];
    if(widgets?.subdomains?.last_error)return ["插件异常","子域名检查失败"];
  }
  if(id==="flyos-mobile"&&sample?.data?.serviceFailed)
    return ["插件异常","手机服务启动失败，请检查端口和配置"];
}

function health({id,active,authorized,invalid,sample,interval,offline,failed,pending},now=Date.now()) {
  if (offline) return "电脑离线";
  if (pending) return "复核中";
  if (invalid || (!active && authorized)) return "授权失效";
  if (!active) return "未启用";
  if (failed || sampleError(id,sample?.data) || sample?.refreshFailed) return "插件异常";
  const state=sampleStatus(id,sample);
  if(state)return state[0];
  if (!sample?.time) return "等待采样";
  if (now-sample.time > Math.max(15,interval*2)*1000) return "数据过期";
  return "正常";
}
const cleanVersion=v=>/^[\w.+-]{1,40}$/.test(v)?v:"未标注";
const categories=[
  [/MAA 队列(?:历史|状态写入|文件已变化)/,"MAA 队列数据读写异常"],
  [/ETIMEDOUT|超时|timeout/i,"数据源超时"],[/ECONN|连接失败|网络/i,"服务连接失败"],
  [/401|403|授权|登录/i,"授权或登录异常"],[/JSON|SyntaxError|格式/i,"响应格式异常"],
  [/ENOENT|缺少/i,"缺少文件或依赖"],[/权限|EACCES/i,"访问权限不足"]
];
function classify(error){
  if(!error)return "";
  return categories.find(([re])=>re.test(String(error)))?.[1]||"请检查本地插件及其数据源";
}
function handoff(id) {
  const file=path.resolve(__dirname,"../../../docs/handoffs",id+".md");
  try{return fs.readFileSync(file,"utf8").trim();}
  catch{return ""}
}
// Preserve whole list items, including continuations. The standard handoff
// fields may follow a long history of dated changes.
function summarizeHandoff(id,text){
  const limit=3600;
  if(!text)return {handoff:"暂无交接记录。请补充入口、变更、验证、遗留问题和下一步。"};
  if(text.length<=limit)return {handoff:text};
  const notice="已省略部分记录，完整交接见 docs/handoffs/"+id+".md";
  const core=[],history=[];
  for(const section of text.split(/\r?\n(?:[ \t]*\r?\n|(?=- ))/)){
    const block=section.trim();
    if(!block)continue;
    const key=/^(?:# |- (?:插件目录|\*\*(?:入口|主要入口|最近变更|验证|验证结果|遗留问题|待验证和下一步|下一步)\*\*))/.test(block);
    (key?core:history).push(block);
  }
  const chosen=[];
  let remaining=limit-notice.length;
  for(const block of [...core,...history]){
    if(block.length+2>remaining)continue;
    chosen.push(block);
    remaining-=block.length+2;
  }
  return {handoff:[...chosen,notice].join("\n\n"),handoffShortened:true};
}

function diagnosis(row){
  // Build from an allowlist, excluding raw logs, sample data, paths and device IDs.
  return ["flyOS · 本机诊断",row.id+" "+cleanVersion(row.version),row.health,
    "刷新周期 "+row.interval+" 秒","最近耗时 "+(row.ms==null?"暂无":row.ms+" ms"),
    row.active?"已启用":"未启用",row.error].filter(Boolean).join("\n");
}

function createCenter(options) {
  const {layout,root,registry,enabled,approved,memory,business,audit,interval,failures}=options;
  const versions=createVersions(options);
  const revision=new Map(),pages=new Map(),watches=[];
  let watched=false, previewSample;
  const row=a=>{
    const nativeMismatch=!!options.nativeMismatch?.(a);
    const sample=memory(a.id), active=!!enabled(a)&&!nativeMismatch;
    const error=failures(a.id)||a.problem||sampleError(a.id,sample?.data)||(sample?.refreshFailed?"刷新失败":"");
    const period=interval(a)||60;
    const status=options.approvalIssue?.()?"授权暂不可读":health({id:a.id,active,pending:a.runtimePending||options.synchronizing?.(a.id),authorized:approved(a.id),invalid:a.invalid,sample,
      offline:options.online?.()===false,interval:period,failed:!!error});
    const info={id:a.id,name:a.name,version:a.version,active,nativeMismatch,health:nativeMismatch?"需更新插件":status,
      error:classify(error)||(active&&sampleStatus(a.id,sample)?.[1])||"",
      ms:sample?.ms,time:a.id==="flclash"&&error?sample?.lastSuccess?.time:sample?.time,interval:period,revision:revision.get(a.id),digest:a.digest};
    return {...info,diagnostic:diagnosis(info)};
  };
  function watch(){
    if(!layout.sandbox||watched)return;
    watched=true;
    const attach=(dir,source)=>{
      if(!fs.existsSync(dir))return;
      const watcher=fs.watch(dir,{recursive:true},(_,file)=>{
        if(!file)return;
        const entry=String(file).replaceAll("\\","/");
        const id=source||entry.split("/")[0],installed=registry();
        if(/^flyos-mobile\/ui\/card\.(css|js)$/.test(entry)){
          for(const plugin of Object.values(installed)){
            // Match inspect() even before the first mobile manifest is installed.
            const dir=fixtures.sources(plugin.id)||plugin.dir;
            if(!dir||!fs.existsSync(path.join(dir,"mobile","manifest.json")))continue;
            revision.set(plugin.id,{number:(revision.get(plugin.id)?.number||0)+1,hint:"共享手机组件已刷新"});
          }
        }
        if(!installed[id])return;
        const ui=/\.(css|html|png|webp|jpeg|jpg)$|\/mobile\/public\/.*\.js$/i.test(entry);
        const old=revision.get(id);
        revision.set(id,{number:(old?.number||0)+1,
          hint:ui?"界面资源已刷新 · 仅影响当前预览":/\.(tsx?|cjs|mjs)$/.test(entry)
            ?"宿主集成变化，请重新构建并复核授权":"服务或清单变化，请验证并重新授权"});
      });
      watcher.on("error",()=>{watcher.close()});
      watches.push(watcher);
    };
    attach(fixtures.source);
    attach(fixtures.sources("hello"),"hello");
  }
  function preview(a, mobile, key) {
    const prior=layout.sandbox?[...pages]:[];
    pages.clear();
    const route=(slot,html)=>{
      if(!html)return null;
      // Keep an unchanged iframe mounted when the opposite pane refreshes.
      const same=prior.find(([,v])=>v.id===a.id&&v.slot===slot&&
        (v.html===html || (Buffer.isBuffer(html)&&Buffer.isBuffer(v.html)&&html.equals(v.html))));
      const token=same?.[0]||randomUUID();
      pages.set(token,{id:a.id,slot,html});
      return "fly-widget://preview/"+token;
    };
    // Hot reload must not advance the simulated clock in the other pane.
    if(!layout.sandbox||previewSample?.id!==a.id)previewSample={id:a.id,at:Date.now()};
    const data=fixtures.sample(a.id,a.provider?.type==="static"?a.provider.data:{},previewSample.at);
    if(a.id==="charger-monitor"){
      previewSample.stations??=require("../charger.cjs").demoStations();
      data.widgets={availability:previewSample.stations};
    }
    const simulated=business.preview(a.id,data);
    const selected=a.widgets.find(w=>w.key===key)||
      a.widgets.find(w=>w.template!=="icon"&&w.template!=="html")||a.widgets[0];
    return {
      widget:{...selected,html:route("desktop:"+selected.key,selected.html)},data,
      mobile:mobile?{widget:route("widget",mobile.files.get(mobile.widget)),page:route("page",mobile.files.get(mobile.page)),
        data:projectData(mobile.fields,simulated)}:null
    };
  }
  function inspect(a, key){
    const r=row(a), result={...r,...summarizeHandoff(a.id,handoff(a.id)),
      history:a.id==="maa"?audit.history():[],versions:versions.list(a.id)};
    const latest=memory(a.id);
    if(r.active&&latest?.data&&!sampleError(a.id,latest.data)){
      // Only generic numeric readings. A diagnostic export never includes these.
      const values=latest.data.widgets??{sample:latest.data};
      const readings=Object.entries(values).slice(0,32).map(([key,v])=>{
        const safe=/^[a-zA-Z0-9_-]{1,48}$/.test(key)?key:"组件";
        const value=Number.isFinite(v?.value)?v.value:Array.isArray(v?.items)?v.items.length+" 条":"已读取";
        return safe+" · "+value;
      });
      result.reading=readings.join("\n")||"空数据";
    }
    const source=layout.sandbox&&fixtures.sources(a.id);
    const dir=source||a.dir;
    if(!dir)return result;
    try{
      const plugin=validate(dir,a.id,source?undefined:a.maaPolicy),mobile=readMobile(plugin);
      if(a.id==="charger-monitor")plugin.widgets.push({key:"availability",name:"充电站空位",template:"list",size:"4x2"});
      const entry=a.id==="flyos-mobile"?"宿主 · services/server.cjs":
        a.id==="charger-monitor"?"宿主 · app/host.py":plugin.provider?.entry||plugin.provider?.type||"static";
      const manifest={id:a.id,version:plugin.version,dataVersion:plugin.dataVersion,
        entry,launch:plugin.launch?.type,refresh:plugin.refreshEntry,
        actions:mobile?.actions||[],fields:mobile?.fields||[],
        widgets:plugin.widgets.map(w=>({name:w.name,key:w.key,template:w.template})),
        files:plugin.all.slice(0,400),fileCount:plugin.all.length,
        permissions:[a.id==="flyos-mobile"?"宿主手机服务 · 监听回环端口":
          a.id==="charger-monitor"?"宿主充电站服务 · 执行本地 Python":
          plugin.provider?.type==="python"?"执行本地 Python":plugin.provider?.type==="http"?"读取回环 HTTP":"本地静态数据",
          plugin.launch&&"启动应用",plugin.refreshEntry&&"手动刷新",mobile&&"手机共享"].filter(Boolean)};
      result.manifest=manifest;
      result.sourceDigest=plugin.digest;
      result.canPublish=!!source;
      if(layout.sandbox||r.active&&a.digest===plugin.digest)result.preview=preview(plugin,mobile,key);
    }catch(e){result.validation="清单或入口检查未通过 · "+classify(e.message)}
    return result;
  }
  async function command({op,id,key,digest,note,rollback}={}){
    if(op==="list"){
      watch();
      return {sandbox:!!layout.sandbox,items:Object.values(registry()).map(row),updating:versions.updating};
    }
    if(!slug(id)||!Object.hasOwn(registry(),id))throw Error("找不到所选插件");
    const a=registry()[id];
    if(op==="inspect")return inspect(a,key);
    if(op==="handoff"){
      const original=handoff(id);
      if(!original)throw Error("交接记录暂不可读");
      return original;
    }
    if(op==="versions")return versions.list(id);
    if(op==="publish"){
      const source=fixtures.sources(id);
      if(!layout.sandbox||!source)throw Error("请从沙盒中的源码插件生成版本");
      const checked=validate(source,id);
      const mobile=readMobile(checked);
      const data=fixtures.sample(id,checked.provider?.data);
      if(mobile){
        const projected=projectData(mobile.fields,business.preview(id,data));
        if(mobile.fields.length&&!Object.keys(projected).length)throw Error("模拟数据无法投影到手机，请检查字段");
      }
      return versions.publish(id,source,digest,
        ["清单与入口","完整性校验","模拟采样",...(mobile?["Mobile v1 字段和资源"]:[])],note);
    }
    if(op==="change"){
      options.requireApprovals?.();
      return versions.change({id,key,digest,rollback});
    }
    throw Error("未知开发操作");
  }
  return {command,get updating(){return versions.updating},synchronizing:options.synchronizing,
    authorizationChanged:versions.authorizationChanged,html:key=>pages.get(key)?.html,
    recover(){if(options.canRecover?.()!==false)return versions.recover()},
    close(){versions.close();for(const w of watches)w.close();pages.clear()}};
}
module.exports={createCenter,health,diagnosis,classify,summarizeHandoff};
