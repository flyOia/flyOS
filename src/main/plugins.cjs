const fs = require("fs"),
  p = require("path"),
  crypto = require("crypto"),
  { execFile } = require("child_process"),
  { promisify } = require("util");
const run = promisify(execFile),
  hash = () => crypto.createHash("sha256");
const LIMITS = Object.freeze({ files:100000, bytes:5*1024**3, inline:5*1024**2 });
const policy=require("./maa/maa-state.cjs");
const fileCache=new Map();
const block=Buffer.allocUnsafe(256*1024);
function files(dir, prefix, scan, strict) {
  if(!prefix && fs.lstatSync(dir).isSymbolicLink())throw Error("插件根目录不能是链接");
  let children;
  try { children=fs.readdirSync(dir,{withFileTypes:true}); }
  catch (error) {
    if(!strict)throw error;
    const failure=new policy.ScanError("readdir",prefix.split(p.sep).join("/"),error.code);
    if(!failure.retryable)throw failure;
    // Finish checking visible files, but never return a plugin from this scan.
    scan.interrupted ??= failure;
    return;
  }
  for(const e of children.sort((a,b)=>strict ? (a.name<b.name?-1:a.name>b.name?1:0) : a.name.localeCompare(b.name))){
    if(e.isSymbolicLink())throw Error(p.join(prefix,e.name)+" · 不允许链接文件");
    if(strict && /[. ]$|[:\x00-\x1f]/.test(e.name))throw Error("路径不明确");
    if(!strict && ["__pycache__",".git"].includes(e.name))continue;
    // Preserve packaged dependencies inside an application.
    if(!strict && ["node_modules",".venv"].includes(e.name) && prefix.split(p.sep)[0]!=="app")continue;
    const key=p.join(prefix,e.name);
    if(e.isDirectory())files(p.join(dir,e.name),key,scan,strict);
    else if(e.isFile())scan.files.push(key);
    else throw Error("不支持特殊文件");
    if(scan.files.length>LIMITS.files)throw Error("插件文件超过 100000 个");
  }
}
function fingerprint(st){
  return [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].join("/");
}
function feed(h,f,expected,copyHash){
  const fd=fs.openSync(f,"r");
  try{
    let remaining=Number(expected.size);
    while(remaining){
      const count=fs.readSync(fd,block,0,Math.min(remaining,block.length),null);
      if(!count)throw Error("校验时文件被截断");
      h.update(block.subarray(0,count));
      copyHash?.update(block.subarray(0,count));
      remaining-=count;
    }
    if(fingerprint(fs.fstatSync(fd,{bigint:true}))!==fingerprint(expected))throw Error("插件正在更新，请稍后刷新");
  }finally{fs.closeSync(fd)}
}
function inline(f,encoding){
  if(fs.lstatSync(f).size>LIMITS.inline)throw Error("清单、图标或内嵌 HTML 单项不能超过 5 MiB");
  return fs.readFileSync(f,encoding);
}
function digestFiles(dir,scan,manifest,maaPolicy,options){
  const all=scan.files;
  const itemFiles=maaPolicy?require("./maa/maa-items.cjs"):null;
  const items=maaPolicy?.resources?itemFiles:null;
  const pins=items&&options.maaPolicy?.pins;
  const approvedItems=Object.create(null);
  const key=p.resolve(dir), previous=fileCache.get(key), next=new Map();
  const runtime=manifest.runtimeFiles??[];
  if(!Array.isArray(runtime)||runtime.length>128||runtime.some(x=>typeof x!=="string"||!/^app\/(?:config|debug|logs|cache|data)\/[\w./ -]+\.(?:log|txt|json|bak)$/i.test(x)||p.normalize(x)!==x.split("/").join(p.sep)))throw Error("runtimeFiles 仅支持 app 下明确的运行数据文件");
  const ignored=new Set(runtime.map(x=>p.normalize(x)));
  if(ignored.size && manifest.application!==true)throw Error("runtimeFiles 需要 application: true");
  const strict=manifest.id==="maa";
  if(strict){
    if(manifest.application!==true)throw Error("manifest.json · 必须为完整应用");
    for(const k of runtime){
      if(!["log","stats","daily"].includes(policy.kind(k)))throw Error("manifest.json · 非法运行例外");
    }
    ignored.clear();
  }
  const parts=Object.create(null);
  // Record the bytes actually covered by desktop approval. The mobile service
  // checks these hashes before caching any independently read web resources.
  const mobileHashes=new Map();
  // The native bridge is tied to host code and the desktop contract. Mobile
  // resources are approved separately by the *full* digest and device grant.
  const native = ["charger-monitor","flclash","ai-quota"].includes(manifest.id)
    && !manifest.application && !ignored.size ? hash() : null;
  function recordDigest(k,digest){
    const rel=k.split(p.sep).join("/");
    if(rel.startsWith("mobile/"))mobileHashes.set(k,digest.toString("hex"));
    if(!native || rel==="mobile/manifest.json" ||
        /^mobile\/public\/.+\.(html|css|js|png|webp|jpe?g)$/.test(rel))return;
    native.update(JSON.stringify(rel));
    // Version bumps alone do not change the service or the desktop contract.
    if(rel==="manifest.json"){
      const {version,...contract}=manifest;
      native.update(hash().update(JSON.stringify(contract)).digest());
    }else native.update(digest);
  }
  let size=0, unfinished, scanFailure=scan.interrupted;
  // A partial package never enters the cache. Continue hashing protected
  // files so a changed script takes precedence over a busy runtime file.
  function pending(error) {
    if(error instanceof policy.ScanError && error.runtimeRule){
      if(!policy.allows(maaPolicy,error.runtimeRule))throw error;
      // Keep the first real I/O failure ahead of ordinary short writes.
      // A permanent error must still block a simultaneous retryable one.
      if(!scanFailure || scanFailure.retryable&&!error.retryable)scanFailure=error;
      return;
    }
    if(!policy.isRuntimePending(error))throw error;
    // A half-written file takes precedence over a metadata-only lookup.
    // Never let a simultaneous lookup grant manual wait eligibility to it.
    if(!unfinished||unfinished.online&&!error.online)unfinished=error;
  }
  const blockedConfigs=[];
  function pendingConfig(error) {
    const rel=error.relative,prior=options.maaParts?.[rel];
    if(!policy.allows(maaPolicy,"config") || !Object.hasOwn(options.maaParts||{},rel) ||
       typeof prior!=="string" || !/^[a-f0-9]{64}$/.test(prior))throw error;
    blockedConfigs.push(error);
    // Only borrow a projection when none was read. An observed edit must
    // change the comparison even if the file is restored before the retry.
    return error.projection ?? Buffer.from(prior,"hex");
  }
  function validateState(f,rel,rule,st) {
    try{return policy.validate(f,rel,rule,st)}
    catch(error){
      if(policy.isConfigPending(error))return pendingConfig(error);
      pending(error);return null;
    }
  }
  const entries=[];
  for(const k of all){
    const f=p.join(dir,k);
    let st;
    try{st=strict?policy.metadata(f,k.split(p.sep).join("/")):fs.lstatSync(f,{bigint:true})}
    catch(err){
      const rel=k.split(p.sep).join("/");
      if(strict&&policy.isConfigPending(err)){
        entries.push({k,f,config:pendingConfig(err)});
        continue;
      }
      if(pins&&items.eligible(rel)&&items.writing(err)){
        entries.push({k,f});
        continue;
      }
      pending(err);continue;
    }
    if(!st.isFile() || (strict && st.nlink!==1n))throw Error(k+" · 非普通文件或多重硬链接");
    size+=Number(st.size);
    if(size>LIMITS.bytes)throw Error("插件超过 5 GiB");
    entries.push({k,f,st});
  }
  const layered=manifest.application===true||all.length>100||size>LIMITS.inline;
  const h=hash();
  if(layered)h.update(strict?"flyOS-maa-v2\0":"flyOS-app-v1\0");
  // Preserve existing smart-mode grants. Bind every non-default selection
  // to approval even when no matching files are present yet.
  if(strict&&(maaPolicy.mode!=="smart"||items))h.update(JSON.stringify(["runtime-policy",maaPolicy]));
  for(const {k,f,st,config} of entries){
    const rel=strict?k.split(p.sep).join("/"):k;
    const itemPath=itemFiles?.eligible(rel);
    if(strict){
      if(items&&itemPath){
        const stamp=st&&fingerprint(st);
        let entry=previous?.get(k),writing=!st;
        if(!writing){
          try{
            const item=items.inspect(f,rel,st,entry?.item);
            entry=item?{stamp,item,digest:Buffer.from(item.digest,"hex")}:null;
          }catch(error){
            writing=pins&&items.writing(error);
            entry=null;
          }
        }
        if(writing||entry){
          if(!writing)next.set(k,entry);
          ignored.add(k);
          let value=writing?pins[rel]:entry.item.digest;
          if(writing)pending(policy.checkingResource(rel));
          else if(pins&&pins[rel]!==value){
            const proof=items.verify(rel,entry.item,!!options.verifyOnline);
            if(proof==="pending")pending(policy.checkingResource(rel,true));
            // Pending scans can only produce diagnostics, never an executable
            // plugin. A verified new icon has no prior digest contribution.
            if(proof!=="unknown")value=pins[rel];
          }
          if(value){
            parts[rel]=approvedItems[rel]=value;
            h.update(JSON.stringify([rel,"item-v1"])).update(value);
          }
          continue;
        }
        // Unknown or malformed data remains protected by raw byte checks.
      }
      const rule=policy.kind(rel);
      if(rule&&!policy.allows(maaPolicy,rule)){
        // Opting out protects the original bytes. It must never turn a
        // malformed cache or configuration into an acceptable file.
        policy.validate(f,rel,rule,st);
      }else if(rule){
        if(rule==="frame"){
          const stamp=fingerprint(st);
          if(previous?.get(k)?.frame!==stamp)validateState(f,rel,rule,st);
          next.set(k,{frame:stamp});
          ignored.add(k);
          continue;
        }
        const sig=config ?? validateState(f,rel,rule,st);
        // A newly rotated backup is redundant only when its protected
        // content exactly matches the validated primary configuration.
        if(!sig||(rule==="config"&&rel.endsWith(".bak")&&
            parts[rel.slice(0,-4)]===sig.toString("hex"))){
          ignored.add(k);
          continue;
        }
        parts[rel]=sig.toString("hex");
        h.update(JSON.stringify([rel,"state-v2"])).update(sig);
        continue;
      }
    }
    if(ignored.has(k))continue;
    h.update(JSON.stringify([rel,Number(st.size)]));
    const mobile=k.startsWith("mobile"+p.sep);
    if(!layered){
      const copyHash=mobile||native?hash():null;
      feed(h,f,st,copyHash);
      if(copyHash)recordDigest(k,copyHash.digest());
      continue;
    }
    const stamp=fingerprint(st);
    let record=previous?.get(k);
    if(itemPath||!record||record.stamp!==stamp){
      const part=hash();try{feed(part,f,st)}catch{throw Error(k+" · 读取失败或写入中")}
      record={stamp,digest:part.digest()};
    }
    if(strict)parts[rel]=record.digest.toString("hex");
    next.set(k,record);
    if(mobile||native)recordDigest(k,record.digest);
    h.update(record.digest);
  }
  if(blockedConfigs.length && (!scanFailure || scanFailure.retryable)){
    // Every blocked config must match, including projections read before a
    // failed final stat. Keep the directory, then config, then data diagnostic.
    const configFailure=blockedConfigs.find(error=>error instanceof policy.ScanError);
    unfinished=configFailure ?? blockedConfigs[0];
    unfinished.configFiles=blockedConfigs.map(error=>error.relative);
    unfinished.readFailure=configFailure ? scan.interrupted : scanFailure;
  }else if(scanFailure)unfinished=scanFailure;
  if(unfinished){
    // A diagnostic comparison only. Never return or cache this as a plugin.
    unfinished.incompleteListing=!!scan.interrupted;
    unfinished.protectedDigest=h.digest("hex");
    unfinished.parts=parts;
    throw unfinished;
  }
  if(layered){
    fileCache.set(key,next);
    if(fileCache.size>32)fileCache.delete(fileCache.keys().next().value);
  }else fileCache.delete(key);
  if(items)maaPolicy.pins=approvedItems;
  return {digest:h.digest("hex"),nativeDigest:native?.digest("hex"),size,layered,ignored,parts,mobileHashes};
}
function local(url) {
  const u = new URL(url);
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) ||
    u.protocol !== "http:"
  )
    throw Error("只支持本机 HTTP 接口");
  return u;
}
function read(dir,options={}) {
  const fileName=p.join(dir,"manifest.json");
  if(fs.lstatSync(dir).isSymbolicLink()||!fs.lstatSync(fileName).isFile())throw Error("manifest.json · 路径或链接错误");
  const raw=inline(fileName,"utf8");
  let m;
  try{m=JSON.parse(raw.replace(/^\uFEFF/,""))}catch{throw Error("manifest.json · JSON 无效")}
  const strict=m.id==="maa"||p.basename(dir).toLowerCase()==="maa";
  if(strict){
    try{m=policy.parse(fs.readFileSync(fileName)).root;if(m.id!=="maa")throw Error()}catch{throw Error("manifest.json · ID 或 JSON 存在歧义")}
  }
  const scan={files:[]};
  files(dir,"",scan,strict);
  const all=scan.files,index=new Set(all);
  if(!index.has("manifest.json"))throw Error("缺少 manifest.json");
  const maaPolicy=strict?policy.publicChoice(options.maaPolicy):undefined;
  const {digest,nativeDigest,size,layered,ignored,parts,mobileHashes}=digestFiles(dir,scan,m,maaPolicy,options);
  if(raw!==inline(p.join(dir,"manifest.json"),"utf8"))throw Error("插件清单正在更新");
  const file = (k) => {
    if (typeof k !== "string" || p.isAbsolute(k) || /[:\x00]/.test(k) || (strict && (k.includes("\\") || k.split("/").some(v=>!v||v==="."||v==="..") || policy.kind(k) || (maaPolicy?.resources&&require("./maa/maa-items.cjs").eligible(k)))) || !index.has(p.normalize(k)) || ignored.has(p.normalize(k)) || k.split(/[\\/]/).includes(".."))
      throw Error("插件内找不到受校验的入口 " + k);
    return p.join(dir, k);
  };
  if (
    m.apiVersion !== 1 ||
    typeof m.id !== "string" ||
    !/^([a-z][a-z0-9_-]{0,47})$/.test(m.id) ||
    typeof m.name !== "string" ||
    !m.name ||
    !Array.isArray(m.widgets) ||
    !m.widgets.length
  )
    throw Error("manifest 格式或版本错误");
  const a = m.provider;
  if (a?.type === "python") file(a.entry);
  else if (a?.type === "http") local(a.url);
  else if (a && a.type !== "static") throw Error("未知数据源");
  if (m.detail !== undefined && (typeof m.detail !== "string" || !/^[\w-]+$/.test(m.detail)))
    throw Error("detail 需要指向组件的 id");
  if (m.refreshEntry !== undefined) file(m.refreshEntry);
  if (m.launch) {
    if (m.launch.type === "file") file(m.launch.path);
    else if (m.launch.type !== "url" || !/^https?:\/\//i.test(m.launch.url))
      throw Error("启动项无效");
  }
  const keys = new Set();
  const widgets = m.widgets.map((w, i) => {
    const key = w.id || "w" + i;
    if (
      !/^[\w-]+$/.test(key) ||
      keys.has(key) ||
      !["metric", "progress", "chart", "list", "html", "icon"].includes(
        w.template,
      ) ||
      !/^([1-8])x([1-4])$/.test(w.size)
    )
      throw Error("组件标识、模板或尺寸错误");
    keys.add(key);
    if (w.template === "icon" && !m.launch) throw Error("图标需要 launch");
    return {
      key,
      template: w.template,
      size: w.size,
      name: String(w.name || m.name),
      html:
        w.template === "html"
          ? inline(file(w.entry), "utf8")
          : undefined,
    };
  });
  if (m.detail !== undefined && !widgets.some(w => w.key === m.detail && w.template === "html"))
    throw Error("detail 需要指向 html 组件");
  let icon;
  if (m.icon) {
    const type = {
      ".png": "png",
      ".svg": "svg+xml",
      ".jpg": "jpeg",
      ".ico": "x-icon",
    }[p.extname(m.icon)];
    if (!type) throw Error("图标格式错误");
    icon =
      "data:image/" +
      type +
      ";base64," +
      inline(file(m.icon)).toString("base64");
  }
  return {
    dir,
    all,
    id: m.id,
    name: m.name,
    version: String(m.version || "1"),
    digest, nativeDigest, size, layered, parts, mobileHashes, runtimeFiles:[...ignored], maaPolicy,
    icon,
    widgets,
    provider: a,
    launch: m.launch,
    detail: m.detail || null,
    refreshEntry: m.refreshEntry || null,
    refreshTimeout: Math.min(60000, Math.max(1000, Number(m.refreshTimeout) || 30000)),
    interval: Math.max(5, Number(a?.interval) || 60),
  };
}
// Older FlClash providers only returned a note when SQLite could not be
// read. Do not let an empty projection replace a successful sample.
function normalizeSample(id,data){
  if(id!=="flclash"||data?.error)return data;
  const q=data?.widgets?.quota;
  if(q&&!q.error){
    const empty=q.status==="unconfigured"||(q.status===undefined&&q.note==="当前配置未提供额度");
    if(empty&&q.used==null&&q.total==null&&q.value==null)return data;
    if((q.status===undefined||q.status==="ready")&&Number.isSafeInteger(q.used)&&q.used>=0&&
       Number.isSafeInteger(q.total)&&q.total>0&&Number.isFinite(q.value)&&q.value>=0&&q.value<=100)
      return data;
  }
  const error="暂时无法读取订阅信息";
  return {error,widgets:{quota:{status:"error",note:error}}};
}
async function sample(plugin, signal) {
  const { dir, provider: a } = plugin;
  if (!a || a.type === "static") return a?.data || {};
  let raw;
  if (a.type === "python") {
    const r = await run("python", ["-B", "-X", "utf8", p.join(dir, a.entry)], {
      cwd: dir,
      signal,
      timeout: 10000,
      windowsHide: true,
      maxBuffer: 262144,
    });
    raw = r.stdout;
  } else {
    const r = await fetch(local(a.url), {
      redirect: "error",
      signal: signal ? AbortSignal.any([signal,AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
    });
    if (!r.ok) throw Error("HTTP " + r.status);
    const chunks = [];
    let n = 0;
    for await (const c of r.body) {
      if ((n += c.length) > 262144) throw Error("响应太大");
      chunks.push(c);
    }
    raw = Buffer.concat(chunks).toString();
  }
  const result = JSON.parse(raw);
  if (!result || Array.isArray(result) || typeof result !== "object")
    throw Error("需要 JSON 对象");
  return result;
}
const { Worker,isMainThread,workerData,parentPort }=require("node:worker_threads");
function importDirectory(dir,root){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:{job:"import",dir,root}});
    worker.once("message",resolve);
    worker.once("error",reject);
    worker.once("exit",code=>{if(code)reject(Error("插件导入异常退出"))});
  });
}
function copyChecked(dir,root){
  const {checkRelease,runtimeSeal,checkRuntime}=require("./plugin-update.cjs");
  dir=p.resolve(dir);root=p.resolve(root);
  const a=read(dir),dest=p.join(root,a.id);
  if(dir.toLowerCase()!==dest.toLowerCase()){
    if(fs.existsSync(dest)){
      checkRelease(read(dest),a);
      throw Error("同名插件已存在，请在插件目录中编辑或更新");
    }
    if(!p.isAbsolute(p.relative(dir,root)) && p.relative(dir,root).split(p.sep)[0]!=="..")throw Error("不能从插件根目录的上级导入");
    const runtime=runtimeSeal(a);
    const tmp=fs.mkdtempSync(p.join(root,".import-"));
    try{
      for(const k of a.all){
        const f=p.join(tmp,k),src=p.join(dir,k);
        if(!fs.lstatSync(src).isFile())throw Error("导入源发生变化");
        fs.mkdirSync(p.dirname(f),{recursive:true});
        fs.copyFileSync(src,f,fs.constants.COPYFILE_EXCL);
      }
      const staged=read(tmp),current=read(dir);
      if(staged.digest!==a.digest||current.digest!==a.digest)throw Error("导入期间插件发生变化");
      checkRuntime(staged,runtime);
      checkRuntime(current,runtime);
      fs.renameSync(tmp,dest);
    }catch(e){
      if(p.dirname(tmp)===root && p.basename(tmp).startsWith(".import-") && !fs.lstatSync(tmp).isSymbolicLink())
        fs.rmSync(tmp,{recursive:true,force:true});
      throw e;
    }
  }
  return {id:a.id,digest:a.digest};
}
if(!isMainThread && workerData?.job==="import")parentPort.postMessage(copyChecked(workerData.dir,workerData.root));
function sampleError(id,data){
  if(!data)return null;
  return normalizeSample(id,data)?.error || (id==="maa" && data.maa?.error) || null;
}
module.exports={read,sample,normalizeSample,sampleError,importDirectory,LIMITS};
