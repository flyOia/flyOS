const path=require("node:path");
const {app}=require("electron");
const {paths,initialize}=require("./profile.cjs");
const test=process.env.FLYOS_TEST==="1" && !app.isPackaged;
const sandbox=!test && process.argv.includes("--sandbox");
const bin=app.isPackaged?path.dirname(process.execPath):path.resolve(__dirname,"../..");
module.exports=initialize(paths({
  bin, packaged:app.isPackaged, appData:app.getPath("appData"),
  userData:test?path.resolve("testprofile"):app.getPath("userData"),
  profile:process.env.FLYOS_PROFILE_DIR, sandbox, test
}));
