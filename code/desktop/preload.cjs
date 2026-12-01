const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('relayShell', {
  openPath: (target) => ipcRenderer.invoke('relay:open-path', String(target)),
});
