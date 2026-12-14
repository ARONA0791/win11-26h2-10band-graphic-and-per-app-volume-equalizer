'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vf', {
  isShell: true,
  minimize: () => ipcRenderer.send('vf:minimize'),
  close: () => ipcRenderer.send('vf:close'),
  saveConfig: (text) => ipcRenderer.invoke('vf:save', text),
});
