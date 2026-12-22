module.exports = (win, app) => {
  setTimeout(async () => {
    const rendered = await win.webContents.executeJavaScript('document.querySelector("#root").innerText.trim().length > 0')
    console.log("Dashboard rendered",rendered)
    app.exit(rendered ? 0 : 1)
  }, 1600)
}
