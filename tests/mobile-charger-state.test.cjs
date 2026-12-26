const {test} = require("node:test");
const {execFileSync} = require("node:child_process");
const path = require("node:path");

test("充电站状态、授权复核与通知冷却", () => {
  const env = {...process.env, PYTHONOPTIMIZE:""};
  for (const k of Object.keys(env)) if (k.startsWith("FLYOS_")) delete env[k];
  const python = process.platform === "win32" ? "python" : "python3";
  execFileSync(python, ["-B", "-X", "utf8", path.join(__dirname, "charger-state.py")],
    {env, timeout:30000, windowsHide:true});
});
