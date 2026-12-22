import React,{useEffect,useRef,useState} from "react";
import {ImagePlus,RotateCcw,Check,ZoomIn,ZoomOut} from "lucide-react";
import Drawing from "./illustration";
import "./cover.css";

type Crop={x:number;y:number;zoom:number};
type Cover=Crop & {src:string;aspect:number};
const center={x:.5,y:.5,zoom:1};
function store(value?:Cover|null):Promise<Cover|null>{
  return new Promise((resolve,reject)=>{
    const open=indexedDB.open("flyOS.appearance",1);
    open.onupgradeneeded=()=>open.result.createObjectStore("covers");
    open.onerror=()=>reject(open.error);
    open.onsuccess=()=>{
      const db=open.result;
      const tx=db.transaction("covers",value===undefined?"readonly":"readwrite");
      const table=tx.objectStore("covers");
      const req=value===undefined?table.get("home"):value===null?table.delete("home"):table.put(value,"home");
      tx.oncomplete=()=>{db.close();resolve(value===undefined?req.result||null:value)};
      tx.onabort=()=>{db.close();reject(tx.error)};
    };
  });
}
export function useCover(){
  const [cover,set]=useState<Cover|null>(null);
  const changed=useRef(false);
  useEffect(()=>{store().then(v=>{if(!changed.current)set(v)}).catch(()=>{})},[]);
  return [cover,async(v:Cover|null)=>{await store(v);changed.current=true;set(v)}] as const;
}
function geometry(pic:Cover,aspect:number){
  const w=Math.max(1,pic.aspect/aspect)*pic.zoom;
  const h=Math.max(1,aspect/pic.aspect)*pic.zoom;
  return {w,h,left:(1-w)*pic.x,top:(1-h)*pic.y};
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
    const src=canvas.toDataURL("image/webp",.95);
    if(src==="data:,")throw Error();
    return {...center,src,aspect:canvas.width/canvas.height};
  }finally{bitmap.close()}
}
const bound=(v:number)=>Math.max(0,Math.min(1,v));
export function CoverEditor({cover,save,cancel}){
  const [draft,set]=useState<Cover|null>(cover);
  const [busy,pending]=useState(false);
  const [error,warn]=useState("");
  const file=useRef<HTMLInputElement>(null);
  const drag=useRef<any>(null);
  const banner=document.querySelector<HTMLElement>(".darkbody .banner");
  const ratio=banner?.clientHeight?banner.clientWidth/banner.clientHeight:1301/150;
  function zoom(v:number){if(draft)set({...draft,zoom:Math.min(5,Math.max(1,v))})}
  async function read(f?:File){
    if(!f||busy)return;
    pending(true);warn("");
    try{set(await decode(f))}catch(e){warn(e instanceof DOMException?"图片读取失败，请选择其他图片":e.message||"无法读取图片")}
    finally{pending(false)}
  }
  return <div className="coverEditor" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();e.stopPropagation();read(e.dataTransfer.files[0])}}>
    <input hidden ref={file} type="file" accept="image/png,image/jpeg,image/webp,image/bmp,image/avif" onChange={e=>{read(e.target.files?.[0]);e.target.value=""}}/>
    <div className="coverStage" tabIndex={0} role="group" aria-label="拖动或使用方向键裁剪背景"
      onKeyDown={e=>{
        if(!draft||!e.key.startsWith("Arrow"))return;
        e.preventDefault();
        const step=e.shiftKey ? 0.1 : 0.015;
        set({...draft,x:bound(draft.x+step*(Number(e.key==="ArrowRight")-Number(e.key==="ArrowLeft"))),
          y:bound(draft.y+step*(Number(e.key==="ArrowDown")-Number(e.key==="ArrowUp")))});
      }}
      onWheel={e=>{if(draft)zoom(draft.zoom*(e.deltaY>0 ? 0.93 : 1.075))}}
      onPointerDown={e=>{
        if(!draft||e.button!==0)return;
        const g=geometry(draft,ratio);
        const w=e.currentTarget.getBoundingClientRect().width;
        drag.current={x:e.clientX,y:e.clientY,pic:draft,dx:w*(g.w-1),dy:w/ratio*(g.h-1)};
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e=>{
        const d=drag.current;if(!d)return;
        set({...d.pic,x:d.dx?bound(d.pic.x-(e.clientX-d.x)/d.dx):.5,y:d.dy?bound(d.pic.y-(e.clientY-d.y)/d.dy):.5});
      }}
      onLostPointerCapture={()=>drag.current=null}>
      <div className="coverWindow" style={{aspectRatio:ratio}}>
        {draft?<Photo pic={draft} ratio={ratio}/>:<Drawing/>}
      </div>
    </div>
    <div className="coverScale">
      <button aria-label="缩小" disabled={!draft} onClick={()=>zoom(draft.zoom-.1)}><ZoomOut/></button>
      <input aria-label="背景缩放" type="range" min="1" max="5" step=".01" disabled={!draft} value={draft?.zoom||1} onChange={e=>zoom(+e.target.value)}/>
      <button aria-label="放大" disabled={!draft} onClick={()=>zoom(draft.zoom+.1)}><ZoomIn/></button>
      <output>{Math.round((draft?.zoom||1)*100)}%</output>
      <button disabled={!draft} onClick={()=>set({...draft,...center})}>重新居中</button>
    </div>
    <small>{draft?"拖动图片调整位置，滚轮缩放。亮色框内是首页显示范围。":"选择图片或将图片拖到此处，裁剪成首页横幅。"}</small>
    {error&&<small role="alert">{error}</small>}
    <div className="coverActions">
      <button disabled={busy} onClick={()=>file.current?.click()}><ImagePlus/>选择图片</button>
      <button disabled={busy||!draft} onClick={()=>{set(null);warn("")}}><RotateCcw/>恢复默认</button>
      <button onClick={cancel}>取消</button>
      <button className="primary" disabled={busy} onClick={async()=>{
        pending(true);warn("");
        try{await save(draft)}catch{warn("保存失败，请检查本机存储空间");pending(false)}
      }}><Check/>保存背景</button>
    </div>
  </div>
}


