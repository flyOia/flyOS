import type {PointerEvent as ReactPointer} from "react";
import {useState} from "react";
import "./hold-sort.css";

export function moved<T>(items:T[],from:number,to:number){
  const result=items.slice();
  if(from>=0&&to>=0&&from<items.length&&to<items.length)
    result.splice(to,0,...result.splice(from,1));
  return result;
}

export function ordered<T>(items:T[],ids:string[],key:(item:T)=>string){
  const ranks=new Map(ids.map((id,i)=>[id,i]));
  return items.slice().sort((a,b)=>(ranks.get(key(a))??ids.length)-(ranks.get(key(b))??ids.length));
}

export function useDisplayOrder(key:string){
  const [ids,setIds]=useState<string[]>(()=>{
    try{const a=JSON.parse(localStorage.getItem(key)||"[]");return Array.isArray(a)?a:[]}catch{return []}
  });
  function save(order:string[]){
    localStorage.setItem(key,JSON.stringify(order));
    setIds(order);
  }
  return [ids,save] as const;
}

let release:(()=>void)|undefined;
type Commit=(order:string[],from:number,to:number)=>void;

// Siblings with the same group are one sortable list. Do not mutate React's DOM order.
export function holdSort(id:string,axis:"x"|"y",commit:Commit,group="items"){
  return {
    "data-hold":group,
    "data-hold-id":id,
    "data-hold-axis":axis,
    draggable:false,
    onPointerDown(e:ReactPointer<HTMLElement>){
      if(!e.isPrimary||e.button!==0||e.ctrlKey||e.metaKey||e.altKey||
        (e.target as Element).closest("input,textarea,select,[data-no-sort]"))return;
      release?.();
      const node=e.currentTarget,parent=node.parentElement!;
      const siblings=()=>Array.from(parent.children).filter((n):n is HTMLElement=>n instanceof HTMLElement&&n.dataset.hold===group);
      const list=siblings(),from=list.indexOf(node);
      if(list.length<2||from<0)return;
      const ids=list.map(n=>n.dataset.holdId!);
      const x=e.clientX,y=e.clientY,pointer=e.pointerId,horizontal=axis==="x";
      let px=x,py=y,active=false,to=from,frame=0,done=false;
      const marker=document.createElement("div");
      marker.className="flyDropLine";
      const listeners=new AbortController();
      const options={capture:true,signal:listeners.signal};
      const scroller=horizontal||parent.scrollHeight>parent.clientHeight+1&&/auto|scroll/.test(getComputedStyle(parent).overflowY)
        ?parent:parent.closest("aside")||parent;
      const pos=(r:DOMRect)=>horizontal?r.left:r.top;
      const size=(r:DOMRect)=>horizontal?r.width:r.height;
      let grab=0;
      function paint(){
        if(!active||done)return;
        if(!node.isConnected||list.some(n=>n.parentElement!==parent))return finish(false);
        const coord=horizontal?px:py;
        const bounds=scroller.getBoundingClientRect();
        const start=pos(bounds),end=start+size(bounds);
        const speed=coord<start+26?-9:coord>end-26?9:0;
        if(speed&&coord>start-60&&coord<end+60){
          if(horizontal)scroller.scrollLeft+=speed;else scroller.scrollTop+=speed;
        }
        node.style.translate="none";
        const boxes=list.map(n=>n.getBoundingClientRect());
        const rect=boxes[from];
        const scale=size(rect)/Math.max(1,horizontal?node.offsetWidth:node.offsetHeight);
        const offset=(coord-grab-pos(rect))/scale;
        node.style.translate=horizontal?offset+"px 0":"0 "+offset+"px";
        to=boxes.filter((r,i)=>i!==from&&coord>pos(r)+size(r)/2).length;
        const r=boxes[to];
        const dest=pos(r)+(to>from?size(r)+2:-2);
        marker.hidden=to===from||dest<start-3||dest>end+3;
        Object.assign(marker.style,horizontal?
          {left:dest+"px",top:r.top+"px",width:"3px",height:r.height+"px"}:
          {top:dest+"px",left:r.left+"px",height:"3px",width:r.width+"px"});
      }
      function loop(){paint();if(!done)frame=requestAnimationFrame(loop)}
      const timer=window.setTimeout(()=>{
        if(!node.isConnected)return finish(false);
        active=true;
        grab=(horizontal?x:y)-pos(node.getBoundingClientRect());
        try{node.setPointerCapture(pointer)}catch{return finish(false)}
        node.classList.add("flyHeld");
        document.body.classList.add("flySorting");
        document.body.append(marker);
        loop();
      },360);
      function finish(drop:boolean){
        if(done)return;
        done=true;
        clearTimeout(timer);cancelAnimationFrame(frame);listeners.abort();release=undefined;
        if(!active)return;
        if(node.hasPointerCapture(pointer))node.releasePointerCapture(pointer);
        node.classList.remove("flyHeld");node.style.removeProperty("translate");
        document.body.classList.remove("flySorting");marker.remove();
        // A long press must not also launch a program or toggle a checkbox.
        const suppress=(event:MouseEvent)=>{
          if(event.detail!==0){event.preventDefault();event.stopImmediatePropagation()}
        };
        window.addEventListener("click",suppress,true);
        const clear=()=>window.removeEventListener("click",suppress,true);
        if(!drop)window.addEventListener("pointerdown",clear,{once:true,capture:true});
        setTimeout(clear,drop?0:1200);
        const current=siblings();
        if(drop&&to!==from&&current.length===list.length&&current.every((n,i)=>n===list[i]&&n.dataset.holdId===ids[i])){
          const animate=!matchMedia("(prefers-reduced-motion: reduce)").matches;
          const before=animate?current.map(el=>el.getBoundingClientRect()):[];
          commit(moved(ids,from,to),from,to);
          if(animate)requestAnimationFrame(()=>current.forEach((el,i)=>{
            if(!el.isConnected||el.parentElement!==parent)return;
            const after=el.getBoundingClientRect();
            const scale=after.width/Math.max(1,el.offsetWidth);
            if(!scale)return;
            const dx=(before[i].left-after.left)/scale,dy=(before[i].top-after.top)/scale;
            if(dx||dy)el.animate([{translate:dx+"px "+dy+"px"},{translate:"0 0"}],
              {duration:160,easing:"cubic-bezier(.23,1,.32,1)"});
          }));
        }
      }
      release=()=>finish(false);
      window.addEventListener("pointermove",a=>{
        if(a.pointerId!==pointer)return;
        px=a.clientX;py=a.clientY;
        if(!active&&Math.hypot(px-x,py-y)>7)finish(false);
        else if(active)a.preventDefault();
      },options);
      window.addEventListener("pointerup",a=>{
        if(a.pointerId!==pointer)return;
        px=a.clientX;py=a.clientY;paint();finish(true);
      },options);
      window.addEventListener("pointercancel",release,options);
      window.addEventListener("blur",release,{signal:listeners.signal});
      window.addEventListener("keydown",a=>{
        if(active&&a.key==="Escape"){a.preventDefault();a.stopImmediatePropagation();finish(false)}
      },options);
      window.addEventListener("contextmenu",a=>{
        if(active){a.preventDefault();a.stopImmediatePropagation()}
      },options);
    }
  };
}

