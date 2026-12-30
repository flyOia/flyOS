const {test} = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const {execFileSync} = require("node:child_process");
const {setTimeout:delay} = require("node:timers/promises");
const icon = require("../src/main/app-icon.cjs");
const createNotice = require("../src/main/codex-notice.cjs");
const model = import("../src/renderer/desktop-model.mjs");

test("组件库区分零值、缺失、加载和失败，示例只使用本地表单输入", async()=>{
  const {readingExample,sampleStates}=await import("../src/renderer/kit-model.mjs");
  const display=state=>readingExample(state,"  示例  ",60,true);
  assert.equal(display("ready").progress,30);
  assert.equal(display("ready").title,"示例");
  assert.equal(display("zero").value,0);
  assert.equal(display("zero").progress,0);
  for(const state of ["empty","loading","error"]){
    assert.equal(display(state).value,null);
    assert.equal(display(state).progress,null);
    assert.ok(display(state).message);
    assert.ok(sampleStates[state]);
  }
  assert.equal(readingExample("ready","",0,false).target,30);
  assert.equal(readingExample("ready","",30,false).progress,null);
});

test("拖动只调整可见槽位，隐藏、停用或移除后仍记住原顺序", async () => {
  const {railOrder} = await model;
  const catalog = [{id:"a",title:"A"},{id:"b",title:"B"},{id:"d",title:"D"}];
  const stored = ["A","b","unavailable","d"];
  const order = railOrder(stored,catalog,["d","a"]);
  assert.deepEqual(order,["d","b","unavailable","a"]);
  assert.deepEqual(railOrder(order,catalog),order);
  assert.deepEqual(railOrder(order,catalog,["d","d"]),order);
  assert.deepEqual(railOrder(order,catalog,["d","x"]),order);
});

test("组件标签横滑后保留位置，仅在选中项或顺序变化时沿栏内横向定位",t=>{
  const React=require("react");
  const {useWidgetTabScroll}=require("../src/renderer/scroll.ts");
  const outer={scrollTop:55},moves=[];
  let sorting=false,reduce=false,previous;
  const nav={parentElement:outer,scrollLeft:0,clientWidth:170,
    ownerDocument:{
      body:{classList:{contains:name=>name==="flySorting"&&sorting}},
      defaultView:{matchMedia:query=>({matches:query==="(prefers-reduced-motion: reduce)"&&reduce})}
    },
    scrollTo(options){moves.push(options);this.scrollLeft=options.left}};
  const active={current:null};
  t.mock.method(React,"useRef",()=>active);
  // Apply React's dependency comparison to fresh tab objects on each render.
  t.mock.method(React,"useLayoutEffect",(effect,deps)=>{
    if(!previous||deps.some((dep,i)=>!Object.is(dep,previous[i])))effect();
    previous=deps;
  });
  const render=(id,order="abcd")=>{
    active.current={parentElement:nav,offsetLeft:order.indexOf(id)*90,offsetWidth:80,
      scrollIntoView(){assert.fail("不应滚动祖先容器")}};
    assert.equal(useWidgetTabScroll([...order].map(id=>({id})),id),active);
  };
  render("a");
  nav.scrollLeft=145;
  render("a");render("a");
  assert.equal(nav.scrollLeft,145);
  assert.deepEqual(moves,[]);
  render("b");
  render("c"); // Already fully visible at the right edge.
  assert.deepEqual(moves,[{left:90,behavior:"smooth"}]);
  reduce=true;
  render("c","abdc");
  render("c","eabdc");
  assert.deepEqual(moves.slice(1),[{left:180,behavior:"instant"},{left:270,behavior:"instant"}]);
  sorting=true;
  render("a","eabdc");
  sorting=false;
  render("a","eabdc");
  assert.equal(moves.length,3);
  assert.equal(nav.scrollLeft,270);
  render("b","eabdc");
  assert.deepEqual(moves.at(-1),{left:180,behavior:"instant"});
  nav.clientWidth=60;
  render("e","eabdc");
  assert.deepEqual(moves.at(-1),{left:0,behavior:"instant"});
  assert.equal(outer.scrollTop,55);
});

test("插件筛选同时匹配名称、摘要、分类和启停状态", async () => {
  const {filterPlugins} = await model;
  const plugins = [
    {id:"maa",name:"明日方舟",category:"游戏",summary:"战报",active:true},
    {id:"codex",name:"Codex",category:"人工智能",active:false,problem:"已修改"},
  ];
  assert.deepEqual(filterPlugins(plugins,"MAA 战报","游戏","active"),[plugins[0]]);
  assert.deepEqual(filterPlugins(plugins,"MAA","游戏","off"),[]);
  assert.deepEqual(filterPlugins(plugins,"","人工智能","problem"),[plugins[1]]);
});

test("情景插画在本地时段边界切换，任务优先，缺图回落", async () => {
  const {sceneKey} = await model;
  const scenes = {morning:{},day:{},night:{},active:{}};
  for (const [hour,key] of [[5,"night"],[6,"morning"],[11,"morning"],[12,"day"],[17,"day"],[18,"night"]])
    assert.equal(sceneKey(hour,false,true,scenes),key);
  assert.equal(sceneKey(10,true,true,scenes),"active");
  assert.equal(sceneKey(10,true,false,scenes),"home");
  assert.equal(sceneKey(10,true,true,{morning:{}}),"morning");
  assert.equal(sceneKey(10,true,true,{}),"home");
});

test("Windows 快捷方式优先读独立图标，其次目标应用，跳过网络路径", async () => {
  const image=name=>({isEmpty:()=>false,getSize:()=>({width:64,height:64}),toDataURL:()=>name});
  const local = path.resolve("App.exe");
  const artwork = path.resolve("Harness.ico");
  const link = path.resolve("DeepSeek Harness.lnk");
  const shortcut = {target:local,icon:artwork};
  const electron = {
    app:{getFileIcon:async file=>image(file)},
    shell:{readShortcutLink:()=>shortcut},
    nativeImage:{createFromPath:image},
  };
  assert.equal(await icon(link,electron),artwork);
  assert.equal(await icon({target:link,previous:link},electron),artwork);
  assert.equal(await icon({target:link,previous:"personal-art"},electron),undefined);
  shortcut.icon="//remote/icons/other.ico";
  assert.equal(await icon(link,electron),local);
  shortcut.target="https://example.invalid";
  assert.equal(await icon(link,electron),link);
  assert.equal(await icon("relative.exe",electron),undefined);
  assert.equal(await icon("//remote/test.exe",electron),undefined);
});

function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"flyos-notices-"));
  t.after(()=>fs.rmSync(home,{force:true,recursive:true}));
  return home;
}

test("Codex 完成通知保留电脑偏好，只接收空文件信号，不保存或复述会话正文", async t => {
  const home=fixture(t), notices=[];
  fs.writeFileSync(path.join(home,"actions.json"),JSON.stringify({pluginServices:{codex:true}}));
  const service = createNotice({home,notify:(title,body)=>notices.push([title,body])});
  t.after(()=>service.close());
  const status=()=>service.command({op:"status"});
  assert.equal(status().enabled,true);
  assert.equal(status().listening,false);
  service.sync(true);
  assert.equal(status().listening,true);
  const [python,...args]=JSON.parse(status().config.slice("notify = ".length));
  const directory=args.at(-1);
  const emit=type=>execFileSync(python,[...args,JSON.stringify({
    type,"last-assistant-message":"PRIVATE","input-messages":["PRIVATE"]
  })]);
  emit("unrelated");
  assert.deepEqual(fs.readdirSync(directory),["listening"]);
  emit("agent-turn-complete");
  for(const file of fs.readdirSync(directory))assert.equal(fs.statSync(path.join(directory,file)).size,0);
  for(let n=0;n<40&&!notices.length;n++)await delay(100);
  assert.equal(notices.length,1);
  assert.doesNotMatch(JSON.stringify(notices),/PRIVATE/);
  service.sync(false);
  emit("agent-turn-complete");
  assert.equal(status().listening,false);
  assert.deepEqual(fs.readdirSync(directory),[]);
  service.sync(true);
  service.command({op:"set",enabled:false});
  assert.equal(status().listening,false);
  const restarted = createNotice({home,notify:()=>assert.fail("unexpected notice")});
  assert.equal(restarted.command({op:"status"}).enabled,false);
});

test("Codex 开发沙盒不创建或监听真实事件目录", t => {
  const home=fixture(t);
  const service=createNotice({home,sandbox:true,notify:()=>assert.fail("unexpected notice")});
  assert.throws(()=>service.command({op:"set",enabled:true}));
  service.sync(true);
  const state=service.command({op:"set",enabled:true});
  assert.equal(state.listening,false);
  assert.equal(state.config,"");
  assert.equal(fs.existsSync(path.join(home,"codex-notices")),false);
  service.close();
});

test("日常版清理示例并保留自定义快捷项，沙盒不会默认引入本机桌面", async () => {
  const {migrateDesktop} = await model;
  const custom = {kind:"app",id:"private",name:"我的应用",target:"app.exe",icon:"personal"};
  const current = {version:2,entries:[custom,{kind:"plugin",plugin:"mobile-demo"}]};
  const boot = {desktop:"user-desktop",plugins:[]};
  assert.deepEqual(migrateDesktop({...boot,config:current}).entries,[custom]);
  assert.deepEqual(migrateDesktop({...boot,config:current,sandbox:true}),current);
  assert.deepEqual(migrateDesktop({...boot,sandbox:true}).entries,[]);
  assert.deepEqual(migrateDesktop(boot).entries.map(row=>row.target),["user-desktop"]);
  const old=migrateDesktop({...boot,config:{tiles:[custom,{kind:"app",target:"@mobile-demo"}]}});
  assert.equal(old.entries.length,1);
  assert.equal(old.entries[0].icon,"personal");
  assert.equal(old.entries[0].target,"app.exe");
});

test("额度概览独立隐藏滚动条并隔离滚动边界，保留溢出内容",()=>{
  const html=fs.readFileSync(path.resolve("packages/ai-quota/overview.html"),"utf8");
  const css=html.match(/<style>([\s\S]*?)<\/style>/)[1];
  const root=css.match(/html,\s*body\s*\{([^}]*)\}/)?.[1]||"";
  assert.match(root,/scrollbar-width:\s*none/);
  assert.match(root,/overscroll-behavior:\s*contain/);
  assert.match(css,/::-webkit-scrollbar\s*\{[^}]*display:\s*none/);
  for(const [,selectors,rules] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)){
    if(selectors.split(",").some(s=>["*","html","body","main"].includes(s.trim())))
      assert.doesNotMatch(rules,/overflow(?:-[xy])?\s*:[^;]*(?:hidden|clip)/);
  }
});

test("额度面板的余额与曲线使用同一种货币，手动百分比和 Codex 不受影响",()=>{
  const html=require("../src/main/plugins.cjs").read(path.resolve("packages/ai-quota")).widgets[0].html;
  const element=tag=>({tag,children:[],style:{},append(el){this.children.push(el)},replaceChildren(){this.children=[]},
    setAttribute(){},getBoundingClientRect(){return {left:0,width:200}}});
  const root=element("main"),parent={};
  let receive;
  require("node:vm").runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],{
    document:{querySelector:()=>root,createElement:element,createElementNS:(_,tag)=>element(tag)},
    window:{addEventListener(_,fn){receive=fn}},parent});
  for(const [row,label] of [[{name:"Codex",value:72},"72%"],[{name:"DeepSeek",manual:true,value:20},"20%"],
    [{name:"DeepSeek",value:33.04},"¥33.04"],[{id:"deepseek",value:0,unit:"CNY"},"¥0.00"],
    [{id:"deepseek",value:120.5,currency:"USD"},"$120.50"]]){
    receive({source:parent,data:{type:"fly:data",data:{chart:true,rows:[{...row,history:[[1,0],[2,row.value]]}]}}});
    const box=root.children[0],plot=box.children.find(n=>n.className==="plot");
    assert.equal(box.children[0].children[1].textContent,label);
    assert.equal(box.children.some(n=>n.className==="track"),label.endsWith("%"));
    plot.children[0].onmousemove({clientX:200});
    assert.ok(plot.children[1].textContent.endsWith(" · "+label));
  }
});

test("未固定和已停用页面的高亮回退，不改变顺序与固定偏好",async()=>{
  const {railSelection}=await model;
  const items=[{page:true},{page:"plugins"},{page:"daily"},{page:"mobile"},{id:"search"}];
  assert.equal(railSelection(false,items),false);
  assert.equal(railSelection(true,items),true);
  assert.equal(railSelection("mobile",items),"mobile");
  assert.equal(railSelection("mobile",items.slice(0,3)),"plugins");
  assert.equal(railSelection("plugin:ai-quota",items),"plugins");
  assert.equal(railSelection("plugin:ai-quota",[]),"settings");
  assert.equal(railSelection("daily",items),"daily");
  assert.deepEqual(items.map(i=>i.page),[true,"plugins","daily","mobile",undefined]);
});
test("充电站横向曲线滚轮可反向，保留缩放和原生水平手势",()=>{
  const html=fs.readFileSync(path.resolve("packages/charger-monitor/app/web/index.html"),"utf8");
  const script=html.match(/<script id="chart-scroll">([\s\S]*?)<\/script>/);
  assert.ok(script);
  let onWheel;
  const chart={scrollWidth:800,clientWidth:350,scrollLeft:0,
    addEventListener(name,fn,config){assert.equal(name,"wheel");assert.equal(config.passive,false);onWheel=fn},
    scrollBy({left}){this.scrollLeft+=left}};
  require("node:vm").runInNewContext(script[1],{document:{getElementById:id=>id==="chart"?chart:null}});
  const wheel=extra=>{
    let blocked=false;
    onWheel({cancelable:true,deltaX:0,deltaY:60,deltaMode:0,preventDefault(){blocked=true},...extra});
    return blocked;
  };
  assert.ok(wheel({}));assert.equal(chart.scrollLeft,60);
  assert.ok(wheel({deltaY:-2,deltaMode:1}));assert.equal(chart.scrollLeft,28);
  assert.equal(wheel({ctrlKey:true}),false);
  assert.equal(wheel({deltaX:90}),false);
  chart.scrollWidth=chart.clientWidth;
  assert.equal(wheel({}),false);
});
