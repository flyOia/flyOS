import React, { useRef, useEffect } from "react";
import StationTrend from "./optional";
import { Blocks, Terminal, ArrowUpRight } from "lucide-react";
export function pad(n: number) {
  return String(n).padStart(2, "0");
}
export function Calendar({ now }) {
  const year = now.getFullYear(),
    month = now.getMonth(),
    day = now.getDate(),
    offset = (new Date(year, month, 1).getDay() + 6) % 7;
  return (
    <div className="month">
      <div className="monthTitle">
        <b>{month + 1}月</b>
        <small>{year}</small>
      </div>
      <div className="days">
        {"一二三四五六日".split("").map((a) => (
          <small key={a}>{a}</small>
        ))}
        {Array.from(
          { length: offset + new Date(year, month + 1, 0).getDate() },
          (_, i) => (
            <span className={i - offset + 1 === day ? "today" : ""} key={i}>
              {i >= offset ? i - offset + 1 : ""}
            </span>
          ),
        )}
      </div>
    </div>
  );
}
function Bar({ value }) {
  return (
    <div className="track">
      <div
        style={{ width: Math.min(100, Math.max(0, Number(value) || 0)) + "%" }}
      />
    </div>
  );
}
function Web({ html, data, plugin }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const update = () =>
    ref.current?.contentWindow?.postMessage({ type: "fly:data", data }, "*");
  useEffect(update, [data]);
  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (event.source !== ref.current?.contentWindow || event.data?.type !== "fly:refresh") return;
      if (!plugin?.id || (event.data.plugin && event.data.plugin !== plugin.id)) return;
      const reply = (result) => ref.current?.contentWindow?.postMessage({ type: "fly:refresh-result", result }, "*");
      Promise.resolve((window as any).fly.call("refresh", plugin.id))
        .then(result => reply(result && typeof result === "object" ? result : { ok: false, error: "宿主未返回检查结果" }))
        .catch(error => reply({ ok: false, error: String(error?.message || error || "只读检查失败").slice(-160) }));
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [plugin?.id]);
  return (
    <iframe
      ref={ref}
      title="插件"
      onLoad={update}
      sandbox="allow-scripts"
      src={html}
    />
  );
}
import AudioPanel from "./optional"
import { NetworkTile } from "./optional"
export function Plugin({ t, plugin, widget: w, sample }) {
  if (!plugin?.active || !w)
    return (
      <div className="placeholder">
        <Blocks />
        {t.name} · 请检查插件
      </div>
    );

  if(plugin.audio && w.key==="devices")return <AudioPanel/>
  if(plugin.network && w.template!=="icon")return <NetworkTile kind={w.key} quota={sample?.widgets?.quota}/>
  const d = sample?.widgets?.[w.key] ?? sample;
  if (plugin.sidebar && w.key==="availability" && Array.isArray(d?.items)) {
    return <StationTrend data={d}/>;
  }
  if (w.template === "html") return <Web html={w.html} data={d} plugin={plugin} />;
  const text = (s: any) =>
    typeof s === "string" || typeof s === "number" ? String(s) : "";
  return (
    <div className={"body plugin " + w.template}>
      <header>
        {plugin.defaultShortcut ? (
          <Terminal />
        ) : plugin.icon ? (
          <img src={plugin.icon} />
        ) : (
          <Blocks />
        )}
        {text(d?.label) || t.name}
        {plugin.launch && <ArrowUpRight />}
        {w.template === "progress" && d?.value != null && (
          <strong>{text(d.value)}%</strong>
        )}
      </header>
      {!d ? (
        <small>读取中…</small>
      ) : d.error ? (
        <small title={text(d.error)}>数据源异常 · {text(d.error)}</small>
      ) : (
        <>
          {w.template === "progress" && d.value != null && (
            <Bar value={d.value} />
          )}
          {w.template === "metric" && (
            <b>
              {text(d.value)} {text(d.unit)}
            </b>
          )}
          {w.template === "chart" && (
            <div className="bars">
              {Array.isArray(d.values) &&
                d.values.slice(-60).map((v, i) => (
                  <i
                    title={text(v)}
                    key={i}
                    style={{
                      height:
                        (100 * Math.max(0, Number(v) || 0)) /
                          Math.max(
                            1,
                            ...d.values.slice(-60).map((v) => Number(v) || 0),
                          ) +
                        "%",
                    }}
                  />
                ))}
            </div>
          )}
          {w.template === "list" && (
            <div className="rows">
              {Array.isArray(d.items) &&
                d.items.map((item, i) => (
                  <div className="line" key={i}>
                    {text(item.label) || text(item)}
                    <small>{text(item.detail)}</small>
                  </div>
                ))}
            </div>
          )}
          {d.note && <small>{text(d.note)}</small>}
        </>
      )}
    </div>
  );
}

// Host page adapter: a plugin manifest may point "detail" at one of its html
// widgets.  The same sandbox, data channel and refresh bridge are reused.
export function PluginPage({ plugin, sample }) {
  if (!plugin?.active || !plugin.detail)
    return <div className="placeholder"><Blocks />请检查插件</div>;
  const widget = plugin.widgets?.find(w => w.key === plugin.detail && w.template === "html");
  if (!widget) return <div className="placeholder"><Blocks />详情页不可用</div>;
  const data = sample?.widgets?.[widget.key] ?? sample;
  return (
    <div className="pluginPageFrame">
      <Web html={widget.html} data={data} plugin={plugin} />
    </div>
  );
}
