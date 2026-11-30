// Exposes a tiny, read-only marker so the dashboard knows it's running inside the desktop app.
const { contextBridge } = require('electron');
contextBridge.exposeInMainWorld('relayDesktop', { isDesktop: true, platform: process.platform });
