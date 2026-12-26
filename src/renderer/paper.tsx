import React, { useState, useEffect } from "react";
import {
  Headphones,
  Zap,
  RefreshCw,
  LayoutGrid,
  Search,
  Blocks,
  CalendarDays,
  CalendarClock,
  Settings,
  Plus,
  ChevronRight,
  ChevronLeft,
  Pencil,
  ArrowUpRight,
  Terminal,
  Component,
  ReceiptText,
  FolderOpen,
  Globe,
  Box,
  Cpu,
  MemoryStick, Gpu, Network as NetworkIcon,
  NotebookPen,
  ListChecks,
  Ellipsis,
  Minus,
  Check,
  ArrowUp,
  ArrowDown,
  KeyRound,
} from "lucide-react";
import {Banner} from "./cover";
import { pad, PluginPage } from "./widgets";
import "./paper.css";
import {holdSort,ordered,useDisplayOrder} from "./hold-sort";
import {SideRail} from "./rail";
import StationTrend from "../../packages/charger-monitor/ui/station-trend";
function Tool({ title, run, children, cls = "",drag }: any) {
  return (
    <button
      type="button"
      {...drag}
      className={cls}
      title={title}
      aria-label={title}
      onClick={run}
    >
      {children}
    </button>
  );
}
const shortTime = (t: number) => {
  let d = new Date(t);
  return (
    d.getMonth() +
    1 +
    "/" +
    d.getDate() +
    " " +
    pad(d.getHours()) +
    ":" +
    pad(d.getMinutes())
  );
};
function Week({ now }) {
  const [offset, set] = useState(0);
  const dates = Array.from(
    { length: 7 },
    (_, i) =>
      new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() - ((now.getDay() + 6) % 7) + offset * 7 + i,
        12,
      ),
  );
  const month = (d: Date) =>
    [
      "一",
      "二",
      "三",
      "四",
      "五",
      "六",
      "七",
      "八",
      "九",
      "十",
      "十一",
      "十二",
    ][d.getMonth()] + "月";
  return (
    <div className="darkweek">
      <div className="tiny">
        <CalendarDays />
        {dates[0].getFullYear() !== now.getFullYear()
          ? dates[0].getFullYear() + " 年 "
          : ""}
        {month(dates[0])}
        {dates[6].getMonth() !== dates[0].getMonth()
          ? " / " + month(dates[6])
          : ""}
        <span />
        {offset !== 0 && (
          <Tool title="回到本周" run={() => set(0)}>
            今天
          </Tool>
        )}
        <Tool title="上一周" run={() => set(offset - 1)}>
          <ChevronLeft />
        </Tool>
        <Tool title="下一周" run={() => set(offset + 1)}>
          <ChevronRight />
        </Tool>
      </div>
      <div className="week">
        {dates.map((d, i) => (
          <div
            key={i}
            title={d.toLocaleDateString("zh-CN")}
            className={d.toDateString() === now.toDateString() ? "today" : ""}
          >
            <small>{"一二三四五六日"[i]}</small>
            <strong>{d.getDate()}</strong>
          </div>
        ))}
      </div>
    </div>
  );
}
function slot(plugins, samples, id, key) {
  const plugin = plugins.find(p => p.id === id);
  if (!plugin?.active) return { notice: plugin ? "已停用" : "未接入" };
  const sample = samples[id];
  const data = sample?.widgets?.[key] ?? sample;
  if (!data || data.error || sample.error)
    return {notice: data || sample ? "读取失败" : "读取中"};
  return {data};
}

function dueTone(left: number) {
  const day = 86400000;
  if (left <= 3 * day) return "dueRed";
  if (left <= 7 * day) return "dueYellow";
  return "";
}

function timeLeft(ms: number) {
  if (ms <= 0) return "已到期";
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor(ms / 60000) % 60;
  if (hours >= 24) return "剩 " + Math.floor(hours / 24) + " 天 " + hours % 24 + " 小时";
  if (hours) return "剩 " + hours + " 小时 " + minutes + " 分";
  return minutes ? "剩 " + minutes + " 分钟" : "不足 1 分钟";
}

function Homework({plugins,samples,modal,now,launch}) {
  const [group,select] = useState("未交");
  const hasHomework = plugins.some(p => p.id === "homework" && p.active);
  const {notice,data} = hasHomework ? slot(plugins,samples,"homework","board")
    : slot(plugins,samples,"xuexitong","homework");
  const stamp = data?.at * 1000;
  const stale = data?.stale || now.getTime()-stamp > 1800000;
  const rows = hasHomework && Array.isArray(data?.rows) ? data.rows : null;
  const groups = ["未交","待批阅","已完成","其他"].filter(g=>g!=="其他" || rows?.some(r=>r.group===g));
  const current = groups.includes(group) ? group : "未交";
  const items = rows ? rows.filter(r=>r.group===current).sort((a,b)=>
    (a.due || Infinity)-(b.due || Infinity)).map(r=>{
      const due = current==="未交" && r.due > 0 ? r.due*1000 : 0;
      const left = due-now.getTime();
      return {label:r.title, course:r.course,
        detail:due ? "约 "+shortTime(due)+" 截止" : current==="未交" ? r.time || "截止时间未知" : "",
        badge:due ? timeLeft(left) : r.status!==current ? r.status : "",
        tone:due ? dueTone(left) : ""};
    }) : Array.isArray(data?.items) ? data.items : null;
  const syncState=data?.background;
  const needLogin=syncState==="需要登录";
  const syncTitle=needLogin?"点击登录学习通":syncState==="同步中"?"正在同步作业":syncState==="等待登录"?"请在 Edge 中登录":syncState?"立即同步作业":"打开学习通同步窗口";
  const stopped = /已停止|点「打开应用」/.test(data?.note || "");
  const failed = /失败|中断|不完整|缺少/.test(data?.note || "");
  return <section className="homework">
    <h2><NotebookPen/>作业提醒<span/>
      {hasHomework && <Tool title={syncTitle} run={()=>launch({kind:"plugin",plugin:"homework"})}><RefreshCw/></Tool>}
      <Tool title="管理学习通插件" run={()=>modal("plugins")}><Ellipsis/></Tool>
    </h2>
    {rows && <nav className="hwFilters" aria-label="作业状态">{groups.map(g=>
      <button key={g} aria-pressed={current===g} onClick={()=>select(g)}>
        {g}<b>{rows.filter(r=>r.group===g).length}</b>
      </button>)}</nav>}
    {items?.length ? <div key={current} className="tasks" tabIndex={0}>{items.map((item,i)=>
      <div key={i} className="hwRow">
        <div className="hwMeta"><small>{item.course}</small>
          {item.badge && <strong className={item.tone}>{item.badge}</strong>}
        </div>
        <div className="hwTitle" title={String(item.label??item)}>{String(item.label??item)}</div>
        {item.detail && <small className="hwDate">{item.detail}</small>}
      </div>)}</div> : <div className="taskEmpty"><ListChecks/>
      {notice === "未接入" ? "等待接入学习通" : notice || (needLogin ? "请点击右上角刷新按钮登录学习通" : syncState && !items ? syncState : items ? "暂无"+current+"作业" : String(data?.message || "暂无作业数据"))}
    </div>}
    {Number.isFinite(stamp) && <div className="snapshot" title={[data.term,data.note].filter(Boolean).join(" · ")}>
      <span>{data.courses ? data.courses+" 门课 · " : ""}{shortTime(stamp)} 更新</span>
      <span className={stale||failed||needLogin||syncState==="同步失败"?"urgent":""}>{needLogin?"点刷新登录":syncState && syncState!=="自动同步"?syncState:stale?"快照已过期":syncState?"每 15 分钟同步":failed?"同步异常":stale?"快照已过期":stopped?"本机快照":/正在读取/.test(data.note)?"同步中":"学习通"}</span>
    </div>}
  </section>
}

function rate(bytes:number) {
  if(bytes<1024) return Math.round(bytes)+" B/s";
  if(bytes<1048576) return Math.round(bytes/1024)+" KB/s";
  return (bytes/1048576).toFixed(1)+" MB/s";
}
function SystemMeters({stats:s}) {
  const gb=(v:number)=>(v/1073741824).toFixed(1);
  const meters=[
    {name:"处理器",value:s?.percent,Icon:Cpu,color:"#52694e",hint:"CPU 使用率"},
    {name:"内存",value:s?Math.round(100*(1-s.free/s.ram)):null,Icon:MemoryStick,color:"#a57249",hint:s?gb(s.ram-s.free)+" / "+gb(s.ram)+" GB":""},
    {name:"显卡",value:s?.gpu,Icon:Gpu,color:"#59798b",hint:"GPU 使用率"},
    {name:"网络",value:s?.net?.load,Icon:NetworkIcon,color:"#457f78",text:s?.net?rate(s.net.down):null,
     hint:s?.net?"下载 "+rate(s.net.down)+" · 上传 "+rate(s.net.up)+" · 链路占用 "+s.net.load.toFixed(2)+"%":"等待网络采样"}
  ];
  return <section className="duo" aria-label="系统状态">
    {meters.map(({name,value,Icon,color,hint,text})=>
      <div className="reading" key={name} title={hint}>
        <div className="dial" style={{color}}>
          <svg viewBox="0 0 48 48" aria-hidden="true">
            <circle cx="24" cy="24" r="21" stroke="#e9eae3"/>
            {value>0&&<circle cx="24" cy="24" r="21" stroke="currentColor" strokeLinecap="round"
              pathLength="100" strokeDasharray="100" strokeDashoffset={100-value} transform="rotate(-90 24 24)"/>}
          </svg>
          <Icon aria-hidden="true"/>
        </div>
        <div><small>{name}</small><strong>{text??(value==null?"—":value+"%")}</strong></div>
      </div>)}
  </section>;
}
const scale = () => Math.min(innerWidth / 1365, innerHeight / 976);
function Charger({ version }) {
  const frame=React.useRef<HTMLIFrameElement>(null);
  useEffect(()=>{
    function legacyTest(event:MessageEvent){
      if(event.origin==="http://127.0.0.1:8777" && frame.current &&
         event.source===frame.current.contentWindow && event.data?.type==="charger:test-notice")
        (window as any).fly.call("testNotice");
    }
    window.addEventListener("message",legacyTest);
    return ()=>window.removeEventListener("message",legacyTest);
  },[]);
  const [url, setUrl] = useState(""),
    [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    setUrl("");
    fail("");
    (window as any).fly
      .call("charger")
      .then((s) => {
        if (live) setUrl(s);
      })
      .catch((e) => {
        if (live) fail(e.message);
      });
    return () => {
      live = false;
    };
  }, [version]);
  if (error)
    return (
      <div className="chargerMessage" role="alert">
        {error}，请点击右上角重新连接。
      </div>
    );
  return url ? (
    <iframe
      ref={frame}
      title="充电站监控"
      className="chargerFrame"
      sandbox="allow-scripts allow-same-origin"
      referrerPolicy="no-referrer"
      src={url}
    />
  ) : (
    <div className="chargerMessage">正在连接本地充电站监控…</div>
  );
}
function ChargingStation({sample,version,sandbox}) {
  const [manage,setManage] = useState(false);
  const data = sample?.widgets?.availability ?? sample;
  return <>
    <div className="stationActions">
      <button onClick={()=>(window as any).fly.call("refresh","charger-monitor")}><RefreshCw/>刷新空位</button>
      {!sandbox&&<button onClick={()=>setManage(!manage)}><Settings/>{manage?"返回趋势和排队":"管理关注站点"}</button>}
    </div>
    {manage?<Charger version={version}/>:<div className="snapshotPage">
      {Array.isArray(data?.items)?<StationTrend data={data}/>:<small>{data?.error?"充电站数据读取失败，请检查配置。":"正在读取站点…"} </small>}
    </div>}
  </>;
}
import {Network} from "./optional"
import MaaPage from "./maa/maa-page"
export function Paper({
  tasks, dailyIssue,
  sandbox, quick,
  rail,
  charging,
  hasCharger,
  shortcuts,
  navigate,
  now,
  stats,
  samples,
  plugins,
  quotaPanel, columns, cover,
  apps,
  modal,
  launch,
  sorting,
  sort,
  hide,
  hideKey,
  reorder,
  panel,
}) {
  const sound=plugins.some(p=>p.audio && p.active)
  const net=plugins.find(p=>p.network)
  const detailPlugin=typeof charging==="string" && charging.startsWith("plugin:")
    ? plugins.find(p=>p.active && p.detail && "plugin:"+p.id===charging)
    : null
  const detailTitle=detailPlugin
    ? (detailPlugin.widgets.find(w=>w.key===detailPlugin.detail)?.name || detailPlugin.name)
    : ""
  const [zoom, setZoom] = useState(scale);
  const [version, reload] = useState(0);
  useEffect(() => {
    const resize = () => setZoom(scale());
    const observer = new ResizeObserver(resize);
    observer.observe(document.documentElement);
    resize();
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    function hot(e: KeyboardEvent) {
      if (charging || panel || e.ctrlKey || e.altKey || e.metaKey || e.repeat)
        return;
      if (e.key === "Escape") sort(false);

    }
    window.addEventListener("keydown", hot);
    return () => window.removeEventListener("keydown", hot);
  }, [charging, panel, sorting, apps]);
  return (
    <div className="paperRoot" style={{ zoom }}>
      <div className="linear">
        <SideRail rail={rail} current={charging} home={()=>navigate(false)} settings={()=>modal("settings")}/>
        {charging ? (
          <div className="darkbody chargePage">
            <header>
              <button onClick={() => navigate(false)} title="返回工作台">
                <strong>flyOS</strong>
              </button>
              <ChevronRight />
              {detailPlugin?detailTitle:charging==="maa"?"MAA · 明日方舟":charging==="audio"?"SoundSwitch 音频控制":charging==="network"?"FlClash 网络看板":"充电站监控"}
              <span />
              <div className="cornerTools">
                <Tool title={"重新连接"} run={() => reload((v) => v + 1)}>
                  <RefreshCw />
                </Tool>
                <Tool title="工作台菜单" run={() => modal("settings")}>
                  <Ellipsis />
                </Tool>
                <Tool title={hideKey?"隐藏到托盘 · "+hideKey:"隐藏到托盘"} run={hide}>
                  <Minus />
                </Tool>
              </div>
            </header>
            {detailPlugin?<PluginPage key={version} plugin={detailPlugin} sample={samples[detailPlugin.id]}/>:charging==="maa"?<MaaPage panel={panel} key={version} data={samples.maa} tasks={tasks} dailyIssue={dailyIssue} settings={()=>modal("daily")}/>:charging==="audio"?
              <div className="snapshotPage">{String(samples.soundswitch?.note||"请先安装音频控制服务")}</div>:
              charging==="network"?<Network key={version} sample={samples.flclash}/>:
              <ChargingStation sample={samples["charger-monitor"]} version={version} sandbox={sandbox}/>}
          </div>
        ) : (
          <div className="darkbody">
            <header>
              <strong>flyOS</strong>
              <ChevronRight />
              小组件{sandbox&&<div className="sandboxLabel">开发沙盒</div>}
                <Tool title="配置小组件" cls="addWidget" run={()=>modal("library")}>
                  <Settings/>配置小组件
                </Tool>
              <span />
              <div className={"cornerTools" + (sorting ? " sorting" : "")}>
                {quick&&<Tool
                  cls="search"
                  title="快速启动 · Ctrl K"
                  run={() => modal("search")}
                >
                  <Search />
                  搜索应用<kbd>Ctrl K</kbd>
                </Tool>}
                {quick&&<Tool
                  title={sorting ? "完成排序" : "编辑快捷启动"}
                  run={() => sort(!sorting)}
                >
                  {sorting ? <Check /> : <Pencil />}
                </Tool>}
                <Tool title="添加与管理" run={() => modal("settings")}>
                  <Plus />
                </Tool>
                <Tool title={hideKey?"隐藏到托盘 · "+hideKey:"隐藏到托盘"} run={hide}>
                  <Minus />
                </Tool>
              </div>
            </header>
            <Banner cover={cover}/>
            <div className="darktop">
              <div>
                <div className="darktime">
                  {pad(now.getHours())}:{pad(now.getMinutes())}
                </div>
                <p>
                  {now.getFullYear()} 年 {now.getMonth() + 1} 月 {now.getDate()}{" "}
                  日 <b>·</b> 星期{"日一二三四五六"[now.getDay()]}
                </p>
              </div>
              <Week now={now} />
              <SystemMeters stats={stats}/>
              {quotaPanel}
            </div>
            <div className="darkbottom">
              {columns.map(({side,tabs,current,select,surface,reorderTabs})=>{
                const label=side==="left"?"左栏":"右栏";
                return <section key={side} className="rightWidgets dashboardSlot" aria-label={label}>
                  {tabs.length>1&&<nav className="widgetTabs" aria-label={label+"组件切换"}>
                    {tabs.map(t=><button {...holdSort(t.id,"x",reorderTabs)} key={t.id} title={t.name} aria-pressed={t===current}
                      ref={b=>{if(b&&t===current&&!document.body.classList.contains("flySorting"))b.scrollIntoView({block:"nearest",inline:"nearest"})}}
                      onClick={()=>select(t.id)}>{t.name}</button>)}
                  </nav>}
                  {current?.id==="homework"?<Homework launch={launch} now={now} plugins={plugins} samples={samples} modal={modal}/>:
                    current?<>
                      <h2><LayoutGrid/>{current.name}<span/>
                        <Tool title={"配置"+label} run={()=>modal("library")}><Settings/></Tool>
                      </h2>
                      <div className="widgetSurface content" key={current.id}>{surface}</div>
                      {current.id!=="builtin-notepad"&&<footer>
                        {current.plugin==="maa"&&<button onClick={()=>navigate("maa")}>打开任务队列<ArrowUpRight/></button>}
                        {current.plugin==="soundswitch" && sound && <button onClick={()=>navigate("audio")}>打开音频控制<ArrowUpRight/></button>}
                        {current.plugin==="flclash" && net?.active &&
                          <button onClick={()=>navigate("network")}>打开网络看板<ArrowUpRight/></button>}
                        {current.plugin==="charger-monitor" && hasCharger &&
                          <button onClick={()=>navigate(true)}>打开充电站监控<ArrowUpRight/></button>}
                        <span/><button onClick={()=>modal("widget",current)}>组件详情<ChevronRight/></button>
                      </footer>}
                    </>:<button className="emptyRight" onClick={()=>modal("library")}><Plus/>配置{label}小组件</button>}
                </section>
              })}
            </div>
              {quick&&<div className="launchColumn">
              <div className="links">
                <h2>
                  快速启动
                  <span />
                  {sorting && (
                    <Tool title="完成" run={() => sort(false)}>
                      完成
                    </Tool>
                  )}
                  <Tool title="添加到快速启动" run={() => modal("addQuick")}>
                    <Plus />
                  </Tool>
                </h2>
                <div className="applist" onWheel={e=>{
                  const bar=e.currentTarget;
                  if(!e.deltaX && bar.scrollWidth>bar.clientWidth)bar.scrollLeft+=e.deltaY;
                }}>
                  {apps.map((a, i) => {
                    const Icon =
                      (
                        {
                          map: Component,
                          bill: ReceiptText,
                          folder: FolderOpen,
                        } as any
                      )[a.id] || (a.target?.startsWith("@")?Terminal:null) || (/^http/.test(a.target || "") ? Globe : Box);
                    return (
                      <div
                        className="link"
                        {...holdSort(a.id,"x",(_,from,to)=>reorder(from,to))}
                        key={a.id}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          modal("item", a);
                        }}
                      >
                        <button
                          className="rowbutton"
                          title={shortcuts && i<9 ? a.name+" · 连按两次 Alt + "+(i+1) : a.name}
                          onClick={() =>
                            sorting ? modal("item", a) : launch(a)
                          }
                        >
                          <i>{a.icon ? <img src={a.icon} /> : <Icon />}</i>
                          <u>{a.name}</u>
                          <span />
                          {!sorting && (
                            <>
                              {shortcuts && i < 9 && <kbd>Alt+{i + 1} ×2</kbd>}
                              <ArrowUpRight />
                            </>
                          )}
                        </button>
                        {sorting && (
                          <>
                            <button
                              data-no-sort aria-label="上移"
                              disabled={!i}
                              onClick={() => reorder(i, i - 1)}
                            >
                              <ArrowUp />
                            </button>
                            <button
                              data-no-sort aria-label="下移"
                              disabled={i === apps.length - 1}
                              onClick={() => reorder(i, i + 1)}
                            >
                              <ArrowDown />
                            </button>
                          </>
                        )}
                      </div>
                    );
                  })}
                  {!apps.length && (
                    <button onClick={() => modal("addQuick")}>添加快速启动项</button>
                  )}
                </div>
              </div>
              </div>}
          </div>
        )}
      </div>
    </div>
  );
}
