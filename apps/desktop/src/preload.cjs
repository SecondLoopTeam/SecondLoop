'use strict';

// Electron preload scripts run with sandbox: true and must stay CommonJS with no runtime
// dependency other than `electron`. Channel names are inlined because relative require() is
// unavailable in a sandboxed preload.
const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = {
  getSystemInfo: 'secondloop:desktop:getSystemInfo',
  openDataDir: 'secondloop:desktop:openDataDir',
  copyDiagnostics: 'secondloop:desktop:copyDiagnostics',
  getPrefs: 'secondloop:desktop:getPrefs',
  updatePrefs: 'secondloop:desktop:updatePrefs',
  exportLocalBackup: 'secondloop:desktop:exportLocalBackup',
  checkForUpdates: 'secondloop:desktop:checkForUpdates',
  showMainWindow: 'secondloop:desktop:showMainWindow',
};

const api = {
  getSystemInfo: () => ipcRenderer.invoke(CHANNELS.getSystemInfo),
  openDataDir: () => ipcRenderer.invoke(CHANNELS.openDataDir),
  copyDiagnostics: (extraText) =>
    ipcRenderer.invoke(CHANNELS.copyDiagnostics, typeof extraText === 'string' ? extraText : undefined),
  getPrefs: () => ipcRenderer.invoke(CHANNELS.getPrefs),
  updatePrefs: (patch) => ipcRenderer.invoke(CHANNELS.updatePrefs, patch),
  exportLocalBackup: () => ipcRenderer.invoke(CHANNELS.exportLocalBackup),
  checkForUpdates: () => ipcRenderer.invoke(CHANNELS.checkForUpdates),
  showMainWindow: () => ipcRenderer.invoke(CHANNELS.showMainWindow),
};

contextBridge.exposeInMainWorld('secondloopDesktop', api);
