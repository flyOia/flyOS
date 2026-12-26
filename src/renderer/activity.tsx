import React, {useEffect, useRef, useState} from "react";
import {Activity, ChevronDown, CircleStop, Clock, X} from "lucide-react";
import "./activity.css";

type Run = {
  id: string; title: string; waiting: number; progress?: number;
  stopping?: "after" | "now";
};
const call = (...args: any[]) => (window as any).fly.call(...args);

export function useActivity() {
  const [runs, set] = useState<Run[]>([]);
  const [stale, mark] = useState(false);
  useEffect(() => {
    let stopped = false, timer;
    async function read() {
      try {
        const next: Run[] = await call("activity");
        if (!stopped) {
          set(next);
          mark(false);
        }
      } catch { if (!stopped) mark(true); }
      finally { if (!stopped) timer = setTimeout(read, 2000); }
    }
    read();
    return () => { stopped = true; clearTimeout(timer); };
  }, []);
  return {runs, stale};
}

function status(run: Run) {
  if (run.stopping === "now") return "正在中止";
  if (run.stopping === "after") return "完成后停用";
  return run.waiting ? "等待 " + run.waiting + " 项" : "进行中";
}

export function ActivityIsland({runs, stale, plugins, onOpen}: ReturnType<typeof useActivity> & {
  plugins: any[]; onOpen: (id: string) => void;
}) {
  const [expanded, toggle] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const current = runs[0];
  useEffect(() => {
    if (!expanded) return;
    if (!current) {toggle(false); return;}
    function dismiss(e: PointerEvent) {
      if (!container.current?.contains(e.target as Node)) toggle(false);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [expanded, !!current]);
  if (!current) return null;
  const progress = (r: Run) => Number.isFinite(r.progress) ? Math.min(100, Math.max(0, Math.round(r.progress!))) : undefined;
  return <div className="activityIsland" ref={container} onKeyDown={e => {
    if (e.key === "Escape" && expanded) {toggle(false); e.stopPropagation();}
  }}>
    <button aria-label="后台任务" aria-expanded={expanded} onClick={() => toggle(!expanded)}>
      <Activity/><span>{current.title}</span>
      <small>{stale ? "同步中断" : runs.length > 1 ? runs.length + " 项" :
        progress(current) != null ? progress(current) + "%" : status(current)}</small>
      <ChevronDown/>
    </button>
    {expanded && <section>
      {runs.map((r, i) => <button key={r.id + ":" + i} onClick={() => {toggle(false); onOpen(r.id);}}>
        <strong>{plugins.find(p => p.id === r.id)?.name || r.id}</strong>
        <small>{status(r)}</small>
        <span>{r.title}</span>
        <progress max={100} value={progress(r)} aria-label={r.title}/>
      </button>)}
    </section>}
  </div>;
}

export function DisableDialog({run, name, busy, onClose, onStop}: {
  run: Run; name: string; busy: boolean; onClose: () => void;
  onStop: (mode: "now" | "after") => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="disablePlugin" aria-labelledby="disableTitle" onCancel={e=>{
    e.preventDefault();
    if (!busy) onClose();
  }}>
    <header><strong id="disableTitle">停用 {name}</strong>
      <button aria-label="取消停用" disabled={busy} onClick={onClose}><X/></button>
    </header>
    <p>{run.title} · 还有 {run.waiting} 项等待执行</p>
    <button disabled={busy || !!run.stopping} onClick={() => onStop("after")}>
      <Clock/><div>完成后停用<small>拒收新任务，依次完成当前任务和等待项。</small></div>
    </button>
    <button disabled={busy || run.stopping === "now"} onClick={() => onStop("now")}>
      <CircleStop/><div>立即停用<small>请求中止当前任务并取消所有等待项，等待执行端确认。</small></div>
    </button>
    <button disabled={busy} onClick={onClose}>取消</button>
  </dialog>;
}
