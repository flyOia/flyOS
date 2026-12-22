const fs = require("fs"),
  p = require("path"),
  { spawn } = require("child_process");
const dir = p.join(process.env.FLYOS_ROOT,"plugins","charger-monitor","app");
const url = "http://127.0.0.1:8777/index.html";
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
let starting, child;
async function probe() {
  let res;
  try {
    res = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(1800),
    });
  } catch (e) {
    if (e.cause?.code === "ECONNREFUSED") return false;
    throw Error("本地监控服务未响应，请稍后重试");
  }
  if (
    res.status !== 200 ||
    Number(res.headers.get("content-length")) > 1024 * 1024 ||
    !(await res.text()).includes('content="flyOS charger-monitor"')
  )
    throw Error("端口 8777 的页面与充电站监控不匹配");
  return true;
}
async function ensure() {
  if (await probe()) return url;
  const script = p.join(dir, "gui_server.py");
  if (!fs.existsSync(script)) throw Error("没有找到 " + script);
  if (!child) {
    await new Promise((resolve, reject) => {
      const proc = spawn("python", ["-u", script, "--no-browser"], {
        cwd: dir,
        windowsHide: true,
        stdio: "ignore",
      });
      child = proc;
      proc.once("error", () => {
        child = null;
        reject(Error("启动失败，请检查 Python 环境"));
      });
      proc.once("exit", () => {
        if (child === proc) child = null;
      });
      proc.once("spawn", () => {
        proc.unref();
        resolve();
      });
    });
  }
  for (let i = 0; i < 30; i++) {
    await wait(250);
    if (await probe()) return url;
  }
  throw Error("充电站界面启动超时，请检查本地服务");
}
module.exports = {
  url,
  connect: () =>
    starting ??
    (starting = ensure().finally(() => {
      starting = null;
    })),
  close: () => child?.kill(),
};
