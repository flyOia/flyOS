import React,{useEffect} from "react";

export function useWidgetTabScroll(tabs:{id:string}[],currentId?:string){
  const active=React.useRef<HTMLButtonElement>(null);
  const order=tabs.map(t=>t.id).join("\0");
  React.useLayoutEffect(()=>{
    const tab=active.current,nav=tab?.parentElement;
    if(!nav||nav.ownerDocument.body.classList.contains("flySorting"))return;
    // The positioned .widgetTabs is the offset parent. Unlike screen rects,
    // offsets and scrollLeft use the same units under the dashboard's zoom.
    const left=tab.offsetLeft,width=tab.offsetWidth,right=left+width;
    if(width>=nav.clientWidth?left===nav.scrollLeft:left>=nav.scrollLeft&&right<=nav.scrollLeft+nav.clientWidth)return;
    const reduce=nav.ownerDocument.defaultView.matchMedia("(prefers-reduced-motion: reduce)").matches;
    nav.scrollTo({left:left<nav.scrollLeft||width>=nav.clientWidth?left:right-nav.clientWidth,behavior:reduce?"instant":"smooth"});
  },[currentId,order]);
  return active;
}

// Leave vertical scrolling and touchpad inertia to Chromium. Only translate a
// vertical wheel gesture if its innermost scroll surface is horizontal.
export function usePointerScroll(){
  useEffect(()=>{
    const wheel=(event:WheelEvent)=>{
      if(event.defaultPrevented||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey||
        !event.deltaY||Math.abs(event.deltaX)>=Math.abs(event.deltaY))return;
      for(const el of event.composedPath()){
        if(!(el instanceof HTMLElement))continue;
        if(el.matches("select,input[type=range],.coverStage"))return;
        const vertical=el.scrollHeight>el.clientHeight+1;
        const horizontal=el.scrollWidth>el.clientWidth+1;
        if(!vertical&&!horizontal)continue;
        const css=getComputedStyle(el);
        if(vertical&&/auto|scroll/.test(css.overflowY))return;
        if(!horizontal||!/auto|scroll/.test(css.overflowX))continue;
        if(!event.cancelable)return;
        event.preventDefault();
        const unit=event.deltaMode===1?16:event.deltaMode===2?el.clientWidth:1;
        el.scrollBy({left:event.deltaY*unit,behavior:"instant"});
        return;
      }
    };
    document.addEventListener("wheel",wheel,{passive:false});
    return ()=>document.removeEventListener("wheel",wheel);
  },[]);
}
