"use strict";
const path = require("node:path");

// Prefer the artwork specified by a Windows shortcut, then its executable.
// A shell thumbnail of the .lnk itself can be the generic application icon.
async function appIcon(request, electron = require("electron")) {
  const { app, nativeImage, shell } = electron;
  const target = typeof request === "string" ? request : request?.target;
  const options = { size: process.platform === "darwin" ? "normal" : "large" };
  const local = value => typeof value === "string" && path.isAbsolute(value)
    && !/^[/\\]{2}/.test(value) && !value.includes("\0");
  if (!local(target)) return;
  // Catch old cached generic .lnk icons, but never replace personal artwork.
  if (request?.previous) {
    if (!/\.lnk$/i.test(target)) return;
    try {
      const prior = await app.getFileIcon(target, options);
      if (prior.toDataURL() !== request.previous) return;
    } catch { return; }
  }
  const candidates = new Set();
  if (/\.lnk$/i.test(target)) {
    try {
      const shortcut = shell.readShortcutLink(target);
      if (local(shortcut.icon) && /\.(?:ico|exe|png)$/i.test(shortcut.icon))
        candidates.add(shortcut.icon);
      if (local(shortcut.target)) candidates.add(shortcut.target);
    } catch { /* A broken shortcut can still have a shell thumbnail. */ }
  }
  candidates.add(target);
  for (const file of candidates) {
    try {
      const image = /\.(ico|png)$/i.test(file) && file !== target
        ? nativeImage.createFromPath(file)
        : await app.getFileIcon(file, options);
      if (image.isEmpty()) continue;
      const { width, height } = image.getSize();
      const icon = Math.max(width, height) > 96
        ? image.resize(width >= height ? { width: 96 } : { height: 96 })
        : image;
      return icon.toDataURL();
    } catch { /* Try the next local candidate. */ }
  }
}
module.exports = appIcon;
