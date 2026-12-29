import React,{useEffect,useRef,useState} from "react";
import {ImagePlus,RotateCcw,Check,ZoomIn,ZoomOut,Monitor,Smartphone} from "lucide-react";
import Drawing from "./illustration";
import {sceneKey} from "./desktop-model.mjs";
import "./cover.css";

type Crop={x:number;y:number;zoom:number};
type Cover=Crop & {src:string;aspect:number;mobile?:Crop;fullMobile?:boolean};
const slots={home:"默认",morning:"早晨 06–12",day:"午后 12–18",night:"夜间 18–06",active:"任务进行中"};
type Slot=keyof typeof slots;
type Theme={scenes:Partial<Record<Slot,Cover|null>>; automatic:boolean; shared:boolean};
const initial: Theme = {scenes:{},automatic:false,shared:false};
const center={x:.5,y:.5,zoom:1};

function store(value?:Theme):Promise<Theme>{
  return new Promise((resolve,reject)=>{
    const open=indexedDB.open("flyOS.appearance",1);
    open.onupgradeneeded=()=>open.result.createObjectStore("covers");
    open.onerror=()=>reject(open.error);
    open.onsuccess=()=>{
      const db=open.result;
      const tx=db.transaction("covers",value?"readwrite":"readonly");
      const table=tx.objectStore("covers");
      // Keep the old home key usable across upgrades and rollbacks.
      const home=value?null:table.get("home");
      const scenes=value?null:table.get("theme");
      if(value){
        const {home,...others}=value.scenes;
        if(home)table.put(home,"home");else table.delete("home");
        table.put({...value,scenes:others},"theme");
      }
      tx.oncomplete=()=>{
        db.close();
        const saved=scenes?.result||initial;
        resolve(value||{...saved,scenes:{...saved.scenes,home:home?.result||null}});
      };
      tx.onabort=()=>{db.close();reject(tx.error)};
    };
  });
}
export function useCover(now: Date, running:boolean, mobileEnabled:boolean){
  const [theme,set]=useState(initial);
  const [ready,loaded]=useState(false);
  const [error,warn]=useState("");
  const [revision,retry]=useState(0);
  useEffect(()=>{
    store().then(value=>{set(value);loaded(true)}).catch(()=>warn("无法读取本机插画设置"));
  },[]);
  const slot:Slot=sceneKey(now.getHours(),running,theme.automatic,theme.scenes);
  const cover=theme.scenes[slot]||null;
  const shared=mobileEnabled&&theme.shared&&cover;
  useEffect(()=>{
    if(!ready||!mobileEnabled)return;
    let active=true;
    async function update(){
      try{
        const src=shared?await mobileCrop(shared,()=>active):null;
        if(!active)return;
        await (window as any).fly.call("mobileCover",src);
        if(active)warn("");
      }catch{
        if(!active)return;
        await (window as any).fly.call("mobileCover",null).catch(()=>{});
        if(active)warn("插画同步失败，请检查手机服务或更换图片。");
      }
    }
    update();
    return ()=>{active=false};
  },[shared,ready,mobileEnabled,revision]);
  async function save(value:Theme){ await store(value);set(value); }
  return {theme,cover,slot,ready,save,error,retry:()=>retry(n=>n+1)};
}

function geometry(pic:Cover,aspect:number){
  const w=Math.max(1,pic.aspect/aspect)*pic.zoom;
  const h=Math.max(1,aspect/pic.aspect)*pic.zoom;
  return {w,h,left:(1-w)*pic.x,top:(1-h)*pic.y};
}
function forPhone(pic:Cover):Cover{return {...pic,...(pic.fullMobile?center:pic.mobile||center)};}
function phoneRatio(pic:Cover){return pic.fullMobile?pic.aspect:2.5;}
function webp(canvas:HTMLCanvasElement,quality:number):Promise<Blob>{
  return new Promise((resolve,reject)=>{
    canvas.toBlob(blob=>blob?.type==="image/webp"?resolve(blob):reject(Error("图片编码失败")),"image/webp",quality);
  });
}
function dataURL(blob:Blob):Promise<string>{
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(reader.result as string);
    reader.onerror=()=>reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
async function mobileCrop(pic:Cover,active:()=>boolean) {
  const image=new Image();
  image.src=pic.src;
  await image.decode();
  const canvas=document.createElement("canvas");
  const ratio=phoneRatio(pic);
  const longest=pic.fullMobile?1200:1000;
  const ctx=canvas.getContext("2d")!;
  const g=geometry(forPhone(pic),ratio);
  // Alpha can exceed the byte budget even at low quality. Always redraw
  // the same phone framing from the source, never from a previous resize.
  for(const scale of [1,.8,.65,.5,.35]){
    if(!active())return null;
    canvas.width=Math.max(1,Math.round(longest*scale*Math.min(1,ratio)));
    canvas.height=Math.max(1,Math.round(longest*scale/Math.max(1,ratio)));
    ctx.imageSmoothingQuality="high";
    ctx.drawImage(image,g.left*canvas.width,g.top*canvas.height,g.w*canvas.width,g.h*canvas.height);
    const qualities=scale===1?[.88,.72,.55,.38]:[.72];
    for(const quality of qualities){
      const blob=await webp(canvas,quality);
      if(!active())return null;
      // mobile.cjs limits the WebP bytes and the encoded IPC string separately.
      if(blob.size>400*1024)continue;
      const src=await dataURL(blob);
      if(src.length<=550000)return src;
    }
  }
  throw Error("图片过大");
}
function Photo({pic,ratio}:{pic:Cover;ratio:number}){
  const g=geometry(pic,ratio);
  return <img className="coverPhoto" src={pic.src} alt="" draggable={false}
    style={{width:g.w*100+"%",height:g.h*100+"%",left:g.left*100+"%",top:g.top*100+"%"}}/>;
}
export function Banner({cover}:{cover:Cover|null}){
  const el=useRef<HTMLDivElement>(null);
  const [ratio,set]=useState(1301/150);
  useEffect(()=>{
    const observer=new ResizeObserver(()=>{const r=el.current;if(r?.clientHeight)set(r.clientWidth/r.clientHeight)});
    observer.observe(el.current!);
    return ()=>observer.disconnect();
  },[]);
  return <div ref={el} className="banner">{cover?<Photo pic={cover} ratio={ratio}/>:<Drawing/>}</div>;
}

export function ShareCover({appearance,edit}:{appearance:ReturnType<typeof useCover>;edit:()=>void}){
  const {theme,cover,ready,error,retry,save}=appearance;
  const [busy,pending]=useState(false);
  return <section>
    <h3>手机首页插画</h3>
    <label className="mobileCheck">
      <input type="checkbox" checked={theme.shared} disabled={!ready||busy} onChange={async e=>{
        pending(true);
        try{await save({...theme,shared:e.target.checked});}finally{pending(false);}
      }}/>向已配对设备共享首页插画
    </label>
    <small>开启后，所有已配对设备都能看到当前插画和后续自动切换的插画。仅传送手机取景范围内的图片。</small>
    {theme.shared&&cover&&<div className="coverSharePreview" style={{aspectRatio:phoneRatio(cover),maxWidth:300*phoneRatio(cover)}}><Photo pic={forPhone(cover)} ratio={phoneRatio(cover)}/></div>}
    {theme.shared&&!cover&&<small>未选择个人插画，手机将使用默认背景。</small>}
    {error&&<div className="mobileActions"><small role="alert">{error}</small><button onClick={retry}>重试</button></div>}
    <button disabled={!ready||busy} onClick={edit}><ImagePlus/>调整插画和手机取景</button>
  </section>;
}

async function decode(file:File):Promise<Cover>{
  if(!/^image\/(jpeg|png|webp|bmp|avif)$/i.test(file.type)) throw Error("请选择 JPG、PNG、WebP、BMP 或 AVIF 图片");
  const bitmap=await createImageBitmap(file,{imageOrientation:"from-image"});
  try{
    const scale=Math.min(1,4096/Math.max(bitmap.width,bitmap.height));
    const canvas=document.createElement("canvas");
    canvas.width=Math.max(1,Math.round(bitmap.width*scale));
    canvas.height=Math.max(1,Math.round(bitmap.height*scale));
    const ctx=canvas.getContext("2d")!;
    ctx.imageSmoothingQuality="high";
    ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
    const src=await dataURL(await webp(canvas,.95));
    return {...center,src,aspect:canvas.width/canvas.height,fullMobile:true};
  }finally{bitmap.close()}
}
const bound=(v:number)=>Math.max(0,Math.min(1,v));
const boundZoom=(v:number)=>Math.min(5,Math.max(1,v));
export function CoverEditor({appearance,save,cancel,phone=false}:{
  appearance: ReturnType<typeof useCover>; save:(value:Theme)=>Promise<void>;cancel:()=>void;phone?:boolean;
}){
  const [theme,change]=useState(appearance.theme);
  const [slot,select]=useState<Slot>(appearance.slot);
  const [mobile,showMobile]=useState(phone);
  const source=theme.scenes[slot];
  const draft=source&&mobile?forPhone(source):source;
  const fallback=slot!=="home"?theme.scenes.home:null;
  const preview=draft|| (fallback&&mobile?forPhone(fallback):fallback);
  function replace(pic:Cover|null){change({...theme,scenes:{...theme.scenes,[slot]:pic}});}
  function set(pic:Cover){
    const {x,y,zoom}=pic;
    replace(mobile&&source?{...source,mobile:{x,y,zoom}}:pic);
  }
  const [busy,pending]=useState(false);
  const [error,warn]=useState("");
  const file=useRef<HTMLInputElement>(null);
  const drag=useRef<any>(null);
  const banner=document.querySelector<HTMLElement>(".darkbody .banner");
  const full=!!(mobile&&preview?.fullMobile);
  const editable=!!draft&&!full;
  const stage=useRef<HTMLDivElement>(null);
  // React's delegated wheel handler is passive. Cancel native scrolling
  // only when this editor owns a vertical zoom gesture.
  useEffect(()=>{
    const node=stage.current;
    if(!editable||!node)return;
    function wheel(event:WheelEvent){
      if(!event.cancelable||event.defaultPrevented||event.ctrlKey||event.metaKey||
        event.shiftKey||event.altKey||Math.abs(event.deltaX)>=Math.abs(event.deltaY))return;
      event.preventDefault();
      const factor=event.deltaY>0 ? .93 : 1.075;
      change(current=>{
        const pic=current.scenes[slot];
        if(!pic||(mobile&&pic.fullMobile))return current;
        const crop=mobile?pic.mobile||center:pic;
        const zoom=boundZoom(crop.zoom*factor);
        if(zoom===crop.zoom)return current;
        const next=mobile?{...pic,mobile:{...crop,zoom}}:{...pic,zoom};
        return {...current,scenes:{...current.scenes,[slot]:next}};
      });
    }
    node.addEventListener("wheel",wheel,{passive:false});
    return ()=>node.removeEventListener("wheel",wheel);
  },[editable,mobile,slot]);
  const ratio=mobile?(preview?phoneRatio(preview):2.5):banner?.clientHeight?banner.clientWidth/banner.clientHeight:1301/150;
  function zoom(v:number){if(draft)set({...draft,zoom:boundZoom(v)})}
  async function read(f?:File){
    if(!f||busy)return;
    pending(true);warn("");
    try{replace(await decode(f))}catch(e){warn(e instanceof DOMException?"图片读取失败，请选择其他图片":e.message||"无法读取图片")}
    finally{pending(false)}
  }
  return <div className="coverEditor" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();e.stopPropagation();read(e.dataTransfer.files[0])}}>
    <input hidden ref={file} type="file" accept="image/png,image/jpeg,image/webp,image/bmp,image/avif" onChange={e=>{read(e.target.files?.[0]);e.target.value=""}}/>
    <div className="sceneControls">
      <label><input type="checkbox" disabled={busy} checked={theme.automatic} onChange={e=>{
        change({...theme,automatic:e.target.checked});
        if(!e.target.checked)select("home");
      }}/>根据时间和任务切换</label>
      <button aria-pressed={!mobile} onClick={()=>showMobile(false)}><Monitor/>电脑</button>
      <button aria-pressed={mobile} onClick={()=>showMobile(true)}><Smartphone/>手机</button>
    </div>
    {theme.automatic&&<>
      <div className="sceneControls">
        {(Object.keys(slots) as Slot[]).map(k=><button key={k} disabled={busy} aria-pressed={slot===k} onClick={()=>select(k)}>
          {slots[k]}{theme.scenes[k]&&<Check/>}
        </button>)}
      </div>
      <small>任务插画优先于时段插画。没有对应图片时沿用默认背景。</small>
    </>}
    {mobile&&source&&<label className="mobileCheck">
      <input type="checkbox" checked={full} onChange={e=>replace({...source,fullMobile:e.target.checked})}/>
      完整显示整幅插画，关闭后使用手动取景
    </label>}
    <div className="coverStage" ref={stage} tabIndex={editable?0:undefined} role="group"
      aria-label={editable?"拖动或使用方向键裁剪背景":"插画预览"}
      onKeyDown={e=>{
        if(full||!draft||!e.key.startsWith("Arrow"))return;
        e.preventDefault();
        const step=e.shiftKey ? 0.1 : 0.015;
        set({...draft,x:bound(draft.x+step*(Number(e.key==="ArrowRight")-Number(e.key==="ArrowLeft"))),
          y:bound(draft.y+step*(Number(e.key==="ArrowDown")-Number(e.key==="ArrowUp")))});
      }}
      onPointerDown={e=>{
        if(full||!draft||e.button!==0)return;
        const g=geometry(draft,ratio);
        const w=e.currentTarget.querySelector(".coverWindow")!.getBoundingClientRect().width;
        drag.current={x:e.clientX,y:e.clientY,pic:draft,dx:w*(g.w-1),dy:w/ratio*(g.h-1)};
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e=>{
        const d=drag.current;if(!d)return;
        set({...d.pic,x:d.dx?bound(d.pic.x-(e.clientX-d.x)/d.dx):.5,y:d.dy?bound(d.pic.y-(e.clientY-d.y)/d.dy):.5});
      }}
      onLostPointerCapture={()=>drag.current=null}>
      <div className="coverWindow" style={{aspectRatio:ratio,marginInline:"auto",maxWidth:mobile?"min(100%, "+38*ratio+"vh, "+350*ratio+"px)":undefined}}>
        {preview?<Photo pic={preview} ratio={ratio}/>:<Drawing mobile={mobile}/>}
      </div>
    </div>
    {!full&&<div className="coverScale">
      <button aria-label="缩小" disabled={!draft} onClick={()=>zoom(draft.zoom-.1)}><ZoomOut/></button>
      <input aria-label="背景缩放" type="range" min="1" max="5" step=".01" disabled={!draft} value={draft?.zoom||1} onChange={e=>zoom(+e.target.value)}/>
      <button aria-label="放大" disabled={!draft} onClick={()=>zoom(draft.zoom+.1)}><ZoomIn/></button>
      <output>{Math.round((draft?.zoom||1)*100)}%</output>
      <button disabled={!draft} onClick={()=>set({...draft!,...center})}>重新居中</button>
    </div>}
    <small>{full?"共享时手机将看到完整画面，不受电脑取景限制。":draft?"拖动图片调整位置，滚轮缩放。电脑和手机分别保存取景。":"选择图片或将图片拖到此处。"}{mobile&&!theme.shared&&" 在手机看板设置中开启共享后可见。"}</small>
    {error&&<small role="alert">{error}</small>}
    <div className="coverActions">
      <button disabled={busy} onClick={()=>file.current?.click()}><ImagePlus/>选择图片</button>
      <button disabled={busy||!draft} onClick={()=>{replace(null);warn("")}}><RotateCcw/>恢复默认</button>
      <button onClick={cancel}>取消</button>
      <button className="primary" disabled={busy} onClick={async()=>{
        pending(true);warn("");
        try{await save(theme)}catch{warn("保存失败，请检查本机存储空间");pending(false)}
      }}><Check/>保存背景</button>
    </div>
  </div>
}
