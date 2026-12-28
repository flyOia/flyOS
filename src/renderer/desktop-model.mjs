// Reorder only the slots represented by the drag list. A disabled, hidden or
// temporarily uninstalled plugin retains its slot, even as other entries move.
export function railOrder(stored, catalog, dragged = []) {
  const known = new Set(catalog.map(item => item.id));
  const ids = stored.map(id => known.has(id) ? id : catalog.find(item => item.title === id)?.id ?? id);
  const order = [...new Set([...ids, ...catalog.map(item => item.id)])];
  const moved = new Set(dragged);
  if (moved.size !== dragged.length || dragged.some(id => !order.includes(id))) return order;
  let i = 0;
  return order.map(id => moved.has(id) ? dragged[i++] : id);
}

// Resolve the current location without making a hidden item visible again.
export function railSelection(page, visible) {
  if (!page) return false;
  if (visible.some(item => item.page === page)) return page;
  return visible.some(item => item.page === "plugins") ? "plugins" : "settings";
}

export function sceneKey(hour, running, automatic, scenes) {
  if (!automatic) return "home";
  if (running && scenes.active) return "active";
  const key = hour < 6 || hour >= 18 ? "night" : hour < 12 ? "morning" : "day";
  return scenes[key] ? key : "home";
}

export function filterPlugins(catalog, term, group, state) {
  const words = term.trim().toLowerCase().split(/\s+/);
  return catalog.filter(p => {
    if (group && group !== p.category) return false;
    if (state === "active" && !p.active || state === "off" && p.active) return false;
    if (state === "problem" && !(p.invalid || p.problem)) return false;
    const text = [p.id, p.name, p.category, p.summary, p.version].join(" ").toLowerCase();
    return words.every(w => text.includes(w));
  });
}

export function migrateDesktop(boot) {
  const config = boot.config;
  const keep = (entry) => boot.sandbox || entry.plugin!=="mobile-demo" && entry.target!=="@mobile-demo";
  if (config?.version === 2 && Array.isArray(config.entries)) {
    return {...config, entries:config.entries.filter(keep)};
  }
  const items = config?.tiles ?? [
    ...boot.plugins.filter(p=>p.defaultShortcut).map(p=>({id:p.id,kind:"app",name:p.name,target:"@"+p.id})),
    ...(!boot.sandbox&&boot.desktop?[{id:"folder",kind:"app",name:"桌面",target:boot.desktop}]:[]),
  ];
  return {
    version: 2,
    entries: items.filter(keep)
      .filter(
        (a) =>
          a.kind === "app" ||
          (a.kind === "plugin" &&
            !(a.key==="weekly" && boot.plugins.some(p=>p.id===a.plugin && p.quotaSource))),
      )
      .map(({ id, name, kind, target, icon, plugin, key }) => ({
        id,
        name,
        kind,
        target,
        icon,
        plugin,
        key,
      })),
  };
}
