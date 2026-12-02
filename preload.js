const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("desktop", {
  minimize: () => ipcRenderer.send("window:minimize"),
  toggleMaximize: () => ipcRenderer.send("window:toggle-maximize"),
  toggleFullscreen: () => ipcRenderer.send("window:toggle-fullscreen"),
  exitFullscreen: () => ipcRenderer.send("window:exit-fullscreen"),
  close: () => ipcRenderer.send("window:close"),
  openCompressor: () => ipcRenderer.send("compressor:open"),
  compressFolder: () => ipcRenderer.invoke("compressor:run"),
  openGamePicker: () => ipcRenderer.invoke("game:pick-file"),
  openDroppedGame: (file) =>
    ipcRenderer.invoke("game:open-dropped-file", webUtils.getPathForFile(file)),
  gameLoaded: (token) => ipcRenderer.send("game:activated", token),
  closeGame: () => ipcRenderer.invoke("game:close"),
  onCompressionProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on("compressor:progress", listener);
    return () => ipcRenderer.removeListener("compressor:progress", listener);
  },
  onMaximized: (callback) => {
    const listener = (_event, maximized) => callback(maximized);
    ipcRenderer.on("window:maximized", listener);
    return () => ipcRenderer.removeListener("window:maximized", listener);
  },
  onFullscreen: (callback) => {
    const listener = (_event, fullscreen) => callback(fullscreen);
    ipcRenderer.on("window:fullscreen", listener);
    return () => ipcRenderer.removeListener("window:fullscreen", listener);
  },
});