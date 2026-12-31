const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

function compile(file) {
  return ts.transpileModule(fs.readFileSync(path.resolve(__dirname,"..",file),"utf8"),{
    fileName:file, compilerOptions:{module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022,
      jsx:ts.JsxEmit.ReactJSX, esModuleInterop:true},
  }).outputText;
}
const trendSource=compile("packages/charger-monitor/ui/station-trend.tsx");
const orderSource=compile("src/renderer/hold-sort.ts");
const now=1800000000;
const row=(label,device,n)=>({label,device,idle:n,total:10,ts:now,trend:[[[now,n]]]});

// Keep the parent hooks across clicks. React renders the child components on
// the server, so no power request or DOM gesture is needed.
function desktop(order=[]) {
  const storage=new Map([["flyos.stationOrder",JSON.stringify(order)]]);
  const localStorage={getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)};
  const states=[], effects=[], drops=new Map();
  let cursor;
  const react={...React,
    useState(initial) {
      if (cursor==null) return React.useState(initial);
      const i=cursor++;
      if (i===states.length) states.push(typeof initial==="function"?initial():initial);
      return [states[i], value=>{ states[i]=typeof value==="function"?value(states[i]):value; }];
    },
    useEffect(fn,deps) {
      if (cursor==null) return React.useEffect(fn,deps);
      effects.push(fn);
    },
  };
  function load(source) {
    const exports={};
    vm.runInNewContext(source,{exports,Date,localStorage,require(id){
      if (id==="react") return react;
      if (id.endsWith(".css")) return {};
      if (id.endsWith("/hold-sort")) return sorting;
      return require(id);
    }});
    return exports;
  }
  const sort=load(orderSource);
  const sorting={...sort,holdSort(id,axis,commit){
    drops.set(id,commit);
    return sort.holdSort(id,axis,commit);
  }};
  const StationTrend=load(trendSource).default;
  return (items,at=now)=>{
    cursor=0;
    drops.clear();
    const tree=StationTrend({data:{items,now:at}});
    cursor=undefined;
    for (const effect of effects.splice(0)) effect();
    const elements=[];
    function visit(element) {
      if (!React.isValidElement(element)) return;
      elements.push(element);
      React.Children.forEach(element.props.children,visit);
    }
    visit(tree);
    const buttons=elements.find(el=>el.props.className==="stationChoices").props.children;
    const ids=Array.from(buttons,b=>b.props["data-hold-id"]);
    return {html:renderToStaticMarkup(tree),buttons,ids,
      selected:buttons.findIndex(b=>b.props["aria-pressed"]),
      expanded:buttons.findIndex(b=>b.props["aria-expanded"]),
      device:elements.find(el=>el.props.device!=null)?.props.device,
      plot:elements.find(el=>el.props.groups),
      click:i=>buttons[i].props.onClick(),
      move:(from,to)=>drops.get(ids[from])(sort.moved(ids,from,to),from,to),
      saved:()=>JSON.parse(storage.get("flyos.stationOrder")),
    };
  };
}

test("桌面同名站点各自选中、显示曲线、展开和收起对应设备功率",()=>{
  const render=desktop(), rows=[row("同名","1001",1),row("同名","1002",2)];
  const first=render(rows);
  first.click(1);
  const second=render(rows);
  assert.equal(second.selected,1);
  assert.equal(second.expanded,1);
  assert.equal(second.device,"1002");
  assert.match(second.html,/端口功率/);
  assert.match(second.html,/最近采样 2 个/);
  assert.notEqual(first.plot.key,second.plot.key);
  assert.notEqual(second.ids[0],second.ids[1]);
  assert.deepEqual(Array.from(second.buttons,b=>b.key),second.ids);
  second.click(1);
  const closed=render(rows);
  assert.equal(closed.selected,1);
  assert.equal(closed.expanded,-1);
  assert.doesNotMatch(closed.html,/端口功率/);
  closed.click(1);
  render(rows).click(0);
  const switched=render(rows);
  assert.equal(switched.device,"1001");
  assert.equal(switched.expanded,0);
  assert.match(switched.html,/最近采样 1 个/);
});

for (const device of [undefined,"1001"]) {
  test("桌面同名站点"+(device?"设备编号重复":"没有设备编号")+"时仍可分别选择、排序",()=>{
    const render=desktop(), rows=[row("同名",device,3),row("同名",device,4)];
    render(rows).click(1);
    const view=render(rows);
    assert.equal(view.selected,1);
    assert.match(view.html,/最近采样 4 个/);
    assert.equal(view.expanded,device?1:-1);
    assert.equal(view.buttons[0].props["aria-expanded"],device?false:undefined);
    assert.notEqual(view.ids[0],view.ids[1]);
    view.move(1,0);
    const moved=render(rows);
    assert.equal(moved.selected,0);
    assert.deepEqual(moved.ids,view.ids.slice().reverse());
    assert.deepEqual(moved.saved(),moved.ids);
    assert.match(moved.html,/最近采样 4 个/);
    moved.click(1);
    const other=render(rows);
    assert.equal(other.expanded,device?1:-1);
    assert.match(other.html,/最近采样 3 个/);
  });
}

test("桌面只迁移唯一旧站名的顺序，改名、重排及重载保留设备顺序",()=>{
  const render=desktop(["同名","南门","device:999","西门"]);
  const rows=[row("西门","101",1),row("同名","102",2),row("南门",103,3),row("同名","104",4)];
  const start=render(rows);
  assert.deepEqual(start.ids,["device:103","device:101","device:102","device:104"]);
  assert.ok(start.saved().includes("device:999"));
  start.click(1);
  const renamed=rows.map((r,i)=>({...r,label:"新站名"+i})).reverse();
  const view=render(renamed);
  assert.equal(view.selected,1);
  assert.equal(view.device,"101");
  assert.deepEqual(view.ids.slice(0,2),start.ids.slice(0,2));
  view.move(1,2);
  const order=["device:103","device:104","device:101","device:102"];
  assert.deepEqual(view.saved().filter(id=>id!=="device:999"),order);
  const next=render(rows);
  assert.equal(next.selected,2);
  assert.equal(next.expanded,2);
  assert.deepEqual(next.ids,order);
  assert.deepEqual(desktop(view.saved())([...renamed,row("恢复站","999",5)]).ids,
    ["device:103","device:999","device:104","device:101","device:102"]);
});

test("桌面临时缺站后拖拽重排会清除旧展开态，恢复后首次点击即可展开功率",()=>{
  const render=desktop();
  const a=row("A 站","101",1), b=row("B 站","102",2), c=row("C 站","103",3);
  const start=render([a,b,c]);
  start.click(0);
  const opened=render([a,b,c]);
  assert.equal(opened.selected,0);
  assert.equal(opened.expanded,0);
  assert.equal(opened.device,"101");
  assert.match(opened.html,/端口功率/);

  // 仅暂时缺站后直接恢复（未拖动），保持原选中与展开态。
  const briefMissing=render([b,c]);
  assert.equal(briefMissing.selected,0);
  assert.equal(briefMissing.expanded,-1);
  assert.equal(briefMissing.device,undefined);
  assert.ok(briefMissing.buttons.every(btn=>btn.props["aria-expanded"]===false));
  const briefBack=render([a,b,c]);
  assert.equal(briefBack.selected,0);
  assert.equal(briefBack.expanded,0);
  assert.equal(briefBack.device,"101");

  // 缺站期间拖动其余站点后恢复：选中停留在 B，A 不再带有过期 aria-expanded，首次点击 A 立即展开。
  const missing=render([b,c]);
  missing.move(0,1);
  const reordered=render([b,c]);
  assert.equal(reordered.selected,1);
  assert.equal(reordered.expanded,-1);
  assert.equal(reordered.device,undefined);
  const restored=render([a,b,c]);
  assert.deepEqual(restored.ids,["device:103","device:102","device:101"]);
  assert.equal(restored.selected,1);
  assert.equal(restored.expanded,-1);
  assert.equal(restored.device,undefined);
  assert.doesNotMatch(restored.html,/端口功率/);
  assert.ok(restored.buttons.every(btn=>btn.props["aria-expanded"]===false));
  restored.click(2);
  const reopened=render([a,b,c]);
  assert.equal(reopened.selected,2);
  assert.equal(reopened.expanded,2);
  assert.equal(reopened.device,"101");
  assert.match(reopened.html,/端口功率/);
});

for (const clock of ["快照","系统"]) {
  test("桌面满位预测和读数同时在"+clock+"时间超过七分钟时失效",t=>{
    let time=now;
    t.mock.method(Date,"now",()=>time*1000);
    const render=desktop(), full={...row("东门","101",0),forecast:{low:6,high:15,confidence:"中",days:9}};
    const draw=age=>{
      if (clock==="系统") time=now+age;
      return render([full],clock==="快照"?now+age:now).html;
    };
    const fresh=draw(420);
    assert.match(fresh,/class="stationForecast".*预计等候 6–15 分钟/);
    assert.match(fresh,/0 \/ 10 空闲/);
    const expired=draw(421);
    assert.doesNotMatch(expired,/stationForecast/);
    assert.match(expired,/采样已过期/);
    assert.match(expired,/<strong>—<\/strong>/);
    assert.match(expired,/最近采样 0 个/);
    time=now;
    for (const patch of [
      {ts:String(now)},{idle:1},{idle:null},{total:undefined},{total:null},
      {ts:now+1},{ts:now+60},{ts:now+86400},{ts:Number.MAX_VALUE},{forecast:null},
      {forecast:{low:5,high:undefined,confidence:"中",days:8}},
      {forecast:{low:15,high:5,confidence:"中",days:8}},
      {forecast:{low:-1,high:4,confidence:"中",days:8}},
      {forecast:{low:5,high:10,confidence:"",days:8}},
      {forecast:{low:5,high:10,confidence:"中",days:0}},
    ]) {
      const html=render([{...full,...patch}]).html;
      assert.doesNotMatch(html,/stationForecast/);
      assert.doesNotMatch(html,/undefined|null/);
    }
  });
}

test("充电站内嵌页根部、搜索结果和曲线均限制滚动传递",()=>{
  const html=fs.readFileSync(path.resolve(__dirname,"../packages/charger-monitor/app/web/index.html"),"utf8");
  const styles=html.match(/<style>([\s\S]*?)<\/style>/)[1];
  const selectors=[...styles.matchAll(/([^{}]+)\{[^{}]*overscroll-behavior\s*:\s*contain\b[^{}]*\}/g)]
    .flatMap(([,list])=>list.split(",").map(s=>s.trim()));
  for (const selector of ["html","body","#matches",".chart"]) assert.ok(selectors.includes(selector),selector);
});
