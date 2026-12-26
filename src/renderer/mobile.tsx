import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { QrCode, Settings2, Smartphone } from "lucide-react";
import qrcode from "qrcode-generator";
import "./mobile.css";

type Grant = { id: string; digest: string; actions: string[] };
type Plugin = Grant & { name: string };
type Device = {
  id: string; name: string; createdAt: number; expiresAt: number; grants: Grant[];
};
type Status = {
  origin: string; port: number; running: boolean; error?: string; issues: string[];
  plugins: Plugin[]; devices: Device[];
  pairing?: { url: string; expiresAt: number; grants: Grant[] };
};
type Request =
  | { op: "status" | "cancel" }
  | { op: "configure"; origin: string; port: number }
  | { op: "pair"; grants: Grant[] }
  | { op: "revoke"; id: string };
type Controls = { status: Status; busy: boolean; send: (arg: Request) => void };

const formatDate = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
});

function actionName(action: string) {
  if (action === "setStage") return "提交明日方舟任务队列";
  if (action === "launch") return "单独启动 MAA 或 MuMu 12";
  if (action === "reserve") return "开始或结束充电站空位排队";
  return action;
}

function permissions(grants: Grant[], plugins: Plugin[]) {
  return grants.map(({ id, digest, actions }) => {
    const plugin = plugins.find(p => p.id === id);
    if (!plugin) return id + "（暂不可用）";
    if (plugin.digest !== digest) return plugin.name + "（已更新，需重新配对）";
    return plugin.name + "（" + (actions.length ? actions.map(actionName).join("、") : "只读") + "）";
  }).join("、");
}

function Configuration({ status, busy, send, cancel, sandbox }: Controls & { cancel: () => void; sandbox:boolean }) {
  const [origin, setOrigin] = useState(status.origin);
  const [port, setPort] = useState(String(sandbox && !(status.port>=27880 && status.port<=27979) ? 27880 : status.port));
  const revoke = status.devices.length > 0 && URL.canParse(origin)
    && new URL(origin).origin !== status.origin;
  return (
    <form onSubmit={event => {
      event.preventDefault();
      send({ op: "configure", origin: origin.trim(), port: Number(port) });
    }}>
      <label>外网 HTTPS 地址
        <input type="url" required maxLength={256} disabled={busy} autoComplete="off"
          placeholder="https://board.example.com" value={origin}
          onChange={event => setOrigin(event.target.value)}/>
      </label>
      <label>本机端口
        <input type="number" required min={sandbox ? 27880 : 1024} max={sandbox ? 27979 : 65535} disabled={busy}
          value={port} onChange={event => setPort(event.target.value)}/>
      </label>
      {sandbox&&<small>沙盒仅使用 27880 至 27979 端口。请使用独立的测试域名。</small>}
      <small>请使用自己的专用域名，不加路径。将 HTTPS 反向代理或隧道指向本机
        {" "}<code>http://127.0.0.1:{port || "端口"}</code>。代理须保留原始 Host，并设置
        {" "}<code>X-Forwarded-Proto: https</code>。保存后需要重新生成二维码。</small>
      {revoke && <label className="mobileCheck mobileWarning">
        <input key={origin} type="checkbox" required disabled={busy}/>
        更换地址将撤销所有已配对设备，我确认继续
      </label>}
      <div className="mobileActions">
        {status.running && <button type="button" onClick={cancel} disabled={busy}>取消</button>}
        <button className="primary" disabled={busy}>
          {status.running ? "保存配置" : "保存并启动"}
        </button>
      </div>
    </form>
  );
}

function NewPairing({ status: { plugins }, busy, send }: Controls) {
  const [selection, select] = useState<Grant[]>(() => plugins.map(({ id, digest }) => ({ id, digest, actions: [] })));
  // A new version of a plugin needs explicit selection, even if its ID is unchanged.
  const grants = plugins.flatMap(({ id, digest, actions }) => {
    const current = selection.find(p => p.id === id && p.digest === digest);
    return current ? [{ id, digest, actions: current.actions.filter(a => actions.includes(a)) }] : [];
  });
  return <>
    <h3>配对新设备</h3>
    <small>选择手机可以查看的插件。远程操作需要单独勾选。</small>
    {plugins.map(({ id, digest, name, actions }) => {
      const grant = grants.find(p => p.id === id);
      const others = grants.filter(p => p.id !== id);
      return <div key={id}>
        <label className="mobileCheck">
          <input type="checkbox" disabled={busy} checked={!!grant}
            onChange={() => select(grant ? others : [...others, { id, digest, actions: [] }])}/>
          <bdi>{name}</bdi><small>{id}</small>
        </label>
        {grant && actions.map(action => (
          <label key={action} className="mobileCheck mobileAction">
            <input type="checkbox" disabled={busy} checked={grant.actions.includes(action)}
              onChange={event => select([...others, { id, digest, actions: event.target.checked
                ? [...grant.actions, action] : grant.actions.filter(a => a !== action) }])}/>
            允许{actionName(action)}
          </label>
        ))}
      </div>;
    })}
    <button className="primary" disabled={busy || !grants.length} onClick={() => send({ op: "pair", grants })}>
      <QrCode/>生成一次性二维码
    </button>
  </>;
}

function PairingCode({ status, busy, send, now }: Controls & { now: number }) {
  const { url, expiresAt, grants } = status.pairing!;
  const image = useMemo(() => {
    const code = qrcode(0, "M");
    code.addData(url, "Byte");
    code.make();
    // Four quiet modules per side, with integer pixels at the normal drawer width.
    const cell = Math.floor(280 / (code.getModuleCount() + 8));
    return code.createDataURL(cell, 4 * cell);
  }, [url]);
  return <div className="mobileCode">
    <h3>用自己的手机扫码配对</h3>
    <img src={image} draggable={false} alt="一次性配对二维码"/>
    <strong>{Math.ceil((expiresAt - now) / 1000)} 秒后失效</strong>
    <small>{permissions(grants, status.plugins)}</small>
    <button disabled={busy} onClick={() => send({ op: "cancel" })}>取消本次配对</button>
  </div>;
}

function Devices({ status: { devices, plugins }, busy, send }: Controls) {
  const [revoking, select] = useState("");
  return <section>
    <h3>已配对设备 <small>{devices.length}</small></h3>
    {!devices.length && <small>配对成功后，可以在这里撤销访问权限。</small>}
    {[...devices].reverse().map(device => (
      <div key={device.id} className="mobileDevice">
        <div className="mobileActions">
          <Smartphone/><bdi>{device.name}</bdi>
          <button disabled={busy} onClick={() => select(device.id === revoking ? "" : device.id)}>
            {device.id === revoking ? "取消" : "撤销"}
          </button>
        </div>
        <small>{formatDate.format(device.createdAt)} 配对 · {formatDate.format(device.expiresAt)} 到期</small>
        <small>{permissions(device.grants, plugins)}</small>
        {device.id === revoking && <button className="mobileWarning" disabled={busy}
          onClick={() => send({ op: "revoke", id: device.id })}>确认撤销并断开设备</button>}
      </div>
    ))}
  </section>;
}

export function MobileSettings({ now, sandbox, children }: { now: number; sandbox:boolean; children:React.ReactNode }) {
  const [status, setStatus] = useState<Status>();
  const [editing, edit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const pending = useRef<Request | null>(null);
  const send = useCallback(async (arg: Request) => {
    const poll = arg.op === "status";
    // A local edit supersedes an older poll, never the other way round.
    if (pending.current && (poll || pending.current.op !== "status")) return;
    pending.current = arg;
    if (!poll) {
      setBusy(true);
      setError("");
    }
    try {
      const next: Status = await (window as any).fly.call("mobile", arg);
      if (pending.current !== arg) return;
      setStatus(next);
      setConnectionError("");
      if (arg.op === "configure") edit(false);
    } catch (err) {
      if (pending.current !== arg) return;
      const message = err instanceof Error
        ? err.message.replace(/^Error invoking remote method 'fly': (Error: )?/, "") : "操作失败，请重试";
      if (poll) setConnectionError(message);
      else setError(message);
    } finally {
      if (pending.current === arg) {
        pending.current = null;
        setBusy(false);
      }
    }
  }, []);
  useEffect(() => {
    const refresh = () => send({ op: "status" });
    refresh();
    const timer = setInterval(refresh, 2000);
    return () => {
      clearInterval(timer);
      pending.current = null;
    };
  }, [send]);

  const offline = !!connectionError;
  const warning = connectionError || error || status?.error;
  const controls = { status, send, busy: busy || offline };
  const latest = status?.devices.at(-1);
  return <div className="mobileSettings">
    <div className="mobileActions">
      <h3>手机看板与配对</h3>
      <small className={status?.running && !offline ? "mobileOnline" : ""} role="status">
        {offline ? "连接中断，正在重试" : !status ? "正在读取…" : status.running
          ? "本机服务运行中" : status.error ? "服务未启动" : status.origin ? "正在启动…" : "等待配置"}
      </small>
    </div>
    {warning && <small role="alert" className="mobileWarning">{warning}</small>}
    {status && <>
      {latest && !offline && !status.pairing && now - latest.createdAt < 10000 &&
        <small className="mobileOnline" role="status">已配对 <bdi>{latest.name}</bdi></small>}
      {editing || !status.running
        ? <Configuration {...controls} sandbox={sandbox} cancel={() => { edit(false); setError(""); }}/>
        : <div className="mobileActions">
            <div><bdi>{status.origin}</bdi><small>127.0.0.1:{status.port}</small></div>
            <button onClick={() => edit(true)} disabled={controls.busy}><Settings2/>配置</button>
          </div>}
      {children}
      {!!status.issues.length && <details className="mobileWarning">
        <summary>接入异常 · {status.issues.length} 项</summary>
        {status.issues.map((issue, i) => <small key={i}>{issue}</small>)}
      </details>}
      {status.running && !offline && <section>
        {status.pairing && status.pairing.expiresAt > now
          ? <PairingCode {...controls} now={now}/>
          : !status.plugins.length
            ? <small>尚无可共享的数据。请到插件管理启用支持手机看板的插件，如 AI 额度或学习通作业。</small>
            : !editing && <NewPairing {...controls}/>}
      </section>}
      <Devices {...controls}/>
    </>}
  </div>;
}
