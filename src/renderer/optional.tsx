import React from "react";
import {ArrowUpRight, RefreshCw} from "lucide-react";

// These views only depend on the host's approved snapshots. They remain
// usable on machines without the native controller and mixer extensions.
const bytes = (v:unknown) => {
  if(typeof v!=="number" || !Number.isFinite(v) || v<0)return "—";
  const i=Math.min(4,Math.floor(Math.log2(Math.max(v,1))/10));
  return (v/1024**i).toFixed(i?1:0)+" "+["B","KiB","MiB","GiB","TiB"][i];
};
export function NetworkTile({quota:q}){
  if(!q)return <small>等待网络数据…</small>;
  const mode={rule:"规则",global:"全局",direct:"直连"}[q.mode];
  return <div className="plugin flSummary">
    <section><strong>订阅用量</strong>
      <div className="line">
        <b>{Number.isFinite(q.value)?q.value+"%":"—"}</b>
        <small>{q.stamp||""}</small>
      </div>
      <div className="track"><div style={{width:(Number.isFinite(q.value)?Math.max(0,Math.min(100,q.value)):0)+"%"}}/></div>
    </section>
    <small>{String(q.note||q.error||"暂无订阅快照")}</small>
    <section>
      <div className="line">当前连接<small>{Number.isFinite(q.count)?q.count+" 个":"暂无数据"} · {mode||"模式未知"}</small></div>
      <div className="line">上传 / 下载<small>{bytes(q.up)} / {bytes(q.down)}</small></div>
    </section>
  </div>;
}
export function Network({sample}){
  const call=(window as any).fly.call;
  return <div className="snapshotPage">
    <NetworkTile quota={sample?.widgets?.quota??sample}/>
    <div className="line">
      <button onClick={()=>call("refresh","flclash")}><RefreshCw/>刷新数据</button>
      <button onClick={()=>call("plugin","flclash")}>打开 FlClash<ArrowUpRight/></button>
    </div>
  </div>;
}
