// Exposes a tiny, read-only marker so the dashboard knows it's running inside the desktop app.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('relayDesktop', {
  isDesktop: true, platform: process.platform,
  getOpenAtLogin: () => ipcRenderer.invoke('relay:get-login'),
  setOpenAtLogin: (on) => ipcRenderer.invoke('relay:set-login', !!on),
});
