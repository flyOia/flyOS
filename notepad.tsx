import React,{useRef,useState} from "react";
import {FilePlus2,FolderOpen,Save,SaveAll,Search,WrapText,Maximize2,Minimize2,X,ArrowDown,ArrowUp} from "lucide-react";
import "./notepad.css";

const key="flyos.notepad.v1";
const blank=()=>({text:"",name:"未命名.txt",token:"",dirty:false});
const api=(op:string,args={})=>(window as any).fly.call("notepad",{op,...args});
let draft=blank();
try{draft=JSON.parse(localStorage.getItem(key)||"null")||blank()}catch{}
let pending=false;
export function Notepad(){
  const area=useRef<HTMLTextAreaElement>(null),box=useRef<HTMLDialogElement>(null),search=useRef<HTMLInputElement>(null);
  const [doc,setDoc]=useState(draft),[busy,lock]=useState(false),[error,report]=useState("");
  const [wide,expand]=useState(false),[wrap,toggle]=useState(true),[finding,show]=useState(false);
  const [term,query]=useState(""),[replacement,replace]=useState(""),[message,tell]=useState("");
  const [pos,position]=useState(0),[revision,reset]=useState(0);
  function update(value:typeof draft){
    draft=value;
    setDoc(value);
    report("");
    try{localStorage.setItem(key,JSON.stringify(value))}
    catch{report("草稿缓存失败，请保存到文件")}
  }
  const firstClick=useRef(false);
  function commitName(input:HTMLInputElement){
    let name=input.value.trim();
    if(name && !name.includes("."))name+=doc.name.slice(doc.name.lastIndexOf("."));
    if(!name || name===doc.name){input.value=doc.name;return true}
    if(/[<>:"/\\|?*\x00-\x1f]/.test(name)||/^(con|prn|aux|nul|com\d|lpt\d)\s*\./i.test(name)
       || !/^.+\.(txt|md|csv|log)$/i.test(name)||name.length>255){
      report("文件名无效，请使用 .txt、.md、.log 或 .csv");
      input.value=doc.name;
      return false;
    }
    input.value=name;
    update({...draft,name,dirty:true});
    return true;
  }
  function edit(text:string){
    update({...doc,text,dirty:true});
    tell("");
  }
  async function file(op:string,as=false){
    if(pending)return;
    pending=true;lock(true);
    async function save(){
      const result=await api("save",{token:draft.token,text:draft.text,name:draft.name,as});
      if(result?.error)throw Error(result.error);
      if(!result)return false;
      update({...draft,...result,dirty:false});
      return true;
    }
    try{
      if(op==="save"){await save();return}
      if(draft.dirty){
        const choice=await api("confirm");
        if(choice!==1 && (choice!==0 || !await save()))return;
      }
      const result=op==="new"?blank():await api("open");
      if(result?.error)throw Error(result.error);
      if(result){
        update({...blank(),...result});
        reset(r=>r+1);position(0);show(false);tell("");
      }
    }catch(e){report(e.message)}
    finally{lock(false);pending=false;requestAnimationFrame(()=>area.current?.focus())}
  }
  function size(){
    const d=box.current!;
    if(wide){d.close();d.style.display="none";void d.offsetHeight;d.style.removeProperty("display");d.show()}else{d.close();d.showModal()}
    expand(!wide);area.current?.focus();
  }
  function findBar(){
    const a=area.current!;
    const selected=a.value.slice(a.selectionStart,a.selectionEnd);
    if(selected&&!selected.includes("\n"))query(selected);
    show(true);tell("");requestAnimationFrame(()=>search.current?.select());
  }
  function find(back=false){
    if(!term)return;
    const a=area.current!,text=a.value;
    let i=back?(a.selectionStart>=term.length?text.lastIndexOf(term,a.selectionStart-term.length):-1):text.indexOf(term,a.selectionEnd);
    if(i<0)i=back?text.lastIndexOf(term):text.indexOf(term);
    tell(i<0?"未找到":"");
    if(i<0)return;
    a.focus();a.setSelectionRange(i,i+term.length);
    // Reveal the match even when soft wrapping is enabled.
    const mirror=a.cloneNode() as HTMLTextAreaElement;
    mirror.style.cssText="position:absolute;visibility:hidden;min-height:0;height:0;width:"+a.clientWidth+"px";
    mirror.value=text.slice(0,i)+"|";
    a.after(mirror);a.scrollTop=mirror.scrollHeight-a.clientHeight/2;mirror.remove();
  }
  function substitute(all:boolean){
    const a=area.current!;
    if(!term||busy)return;
    if(all){
      const parts=a.value.split(term);
      if(parts.length===1){tell("未找到");return}
      if(a.value.length+(parts.length-1)*(replacement.length-term.length)>1048576){tell("超出限制");return}
      a.select();
      document.execCommand("insertText",false,parts.join(replacement));
      tell("已替换 "+(parts.length-1)+" 处");
    }else{
      if(a.value.slice(a.selectionStart,a.selectionEnd)!==term){find();return}
      a.focus();document.execCommand("insertText",false,replacement);
      find();
    }
  }
  const prefix=doc.text.slice(0,pos);
  const tools=[
    ["新建 · Ctrl+N",FilePlus2,()=>file("new")],
    ["打开 · Ctrl+O",FolderOpen,()=>file("open")],
    ["保存 · Ctrl+S",Save,()=>file("save")],
    ["另存为 · Ctrl+Shift+S",SaveAll,()=>file("save",true)],
    ["查找和替换 · Ctrl+F",Search,()=>finding?show(false):findBar()],
    ["自动换行",WrapText,()=>toggle(!wrap)],
    [wide?"收起 · Esc":"展开编辑",wide?Minimize2:Maximize2,size]
  ] as const;
  return <dialog ref={box} open className="flyNote" aria-label="记事本"
    onCancel={e=>{e.preventDefault();if(wide)size()}}
    onContextMenu={e=>{e.preventDefault();e.stopPropagation();if(e.target===area.current)api("menu")}}
    onDrop={e=>{e.stopPropagation();if(e.dataTransfer.files.length)e.preventDefault()}}
    onKeyDown={e=>{
      e.stopPropagation();
      if(e.nativeEvent.isComposing)return;
      if(e.key==="Escape"&&finding){e.preventDefault();show(false);area.current?.focus();return}
      if(!e.ctrlKey || e.altKey)return;
      const k=e.key.toLowerCase();
      if(!["n","o","s","f","h"].includes(k))return;
      e.preventDefault();
      if(k==="f"||k==="h")findBar();
      else file(k==="n"?"new":k==="o"?"open":"save",e.shiftKey&&k==="s");
    }}>
    <div className="noteTools">
      <strong>{doc.dirty&&<span aria-label="未保存">●</span>}
        <input key={doc.name} className="noteName" aria-label="文件名" title={doc.name+" · 单击修改文件名"}
          defaultValue={doc.name} disabled={busy} spellCheck={false} maxLength={255}
          onMouseDown={e=>{firstClick.current=document.activeElement!==e.currentTarget}}
          onFocus={e=>e.currentTarget.setSelectionRange(0,doc.name.lastIndexOf("."))}
          onMouseUp={e=>{if(firstClick.current){e.preventDefault();e.currentTarget.setSelectionRange(0,doc.name.lastIndexOf("."));firstClick.current=false}}}
          onBlur={e=>commitName(e.currentTarget)}
          onKeyDown={e=>{
            e.stopPropagation();
            if(e.nativeEvent.isComposing)return;
            const save=e.ctrlKey&&e.key.toLowerCase()==="s";
            if(!save&&e.key!=="Enter"&&e.key!=="Escape")return;
            e.preventDefault();
            if(e.key==="Escape")e.currentTarget.value=doc.name;
            else if(!commitName(e.currentTarget))return;
            area.current?.focus();
            if(save)file("save",e.shiftKey);
          }}/>
      </strong>
      {tools.map(([title,Icon,run],i)=><button key={title} disabled={busy} title={title} aria-label={title}
        aria-pressed={i===5?wrap:i===4?finding:undefined} onClick={run}><Icon/></button>)}
    </div>
    {finding&&<div className="noteFind">
      <div><input ref={search} placeholder="查找" value={term} onChange={e=>{query(e.target.value);tell("")}}
        onKeyDown={e=>{if(e.key==="Enter"&&!e.nativeEvent.isComposing)find(e.shiftKey)}}/>
        <button title="上一处" onClick={()=>find(true)}><ArrowUp/></button>
        <button title="下一处" onClick={()=>find()}><ArrowDown/></button>
        <button title="关闭查找" onClick={()=>{show(false);area.current?.focus()}}><X/></button></div>
      <div><input placeholder="替换为" value={replacement} onChange={e=>replace(e.target.value)}/>
        <button onClick={()=>substitute(false)}>替换</button><button onClick={()=>substitute(true)}>全部替换</button></div>
    </div>}
    <textarea key={revision} ref={area} aria-label="文档正文" spellCheck={false} readOnly={busy}
      placeholder="在这里输入文字…" wrap={wrap?"soft":"off"} value={doc.text}
      onChange={e=>edit(e.target.value)} onSelect={e=>position(e.currentTarget.selectionEnd)}/>
    <div className="noteStatus"><span>{message||("第 "+prefix.split("\n").length+" 行，第 "+(pos-prefix.lastIndexOf("\n"))+" 列")}</span>
      <span>{doc.text.length} 字符</span><span>{doc.dirty?"草稿 · 未保存":doc.token?"UTF-8":"新文档"}</span></div>
    {error&&<div role="alert">{error}</div>}
  </dialog>
}

