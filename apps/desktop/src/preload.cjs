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
  downloadUpdate: 'secondloop:desktop:downloadUpdate',
  installUpdate: 'secondloop:desktop:installUpdate',
  updateStatus: 'secondloop:desktop:updateStatus',
  getUpdateStatus: 'secondloop:desktop:getUpdateStatus',
  showMainWindow: 'secondloop:desktop:showMainWindow',
  fullscreenChange: 'secondloop:desktop:fullscreenChange',
  getMigrationStatus: 'secondloop:desktop:getMigrationStatus',
  startMigrationChannel: 'secondloop:desktop:startMigrationChannel',
  stopMigrationChannel: 'secondloop:desktop:stopMigrationChannel',
  resetMigrationTrialCircuit: 'secondloop:desktop:resetMigrationTrialCircuit',
  importMigrationSecretFromClipboard: 'secondloop:desktop:importMigrationSecretFromClipboard',
  migrationEvent: 'secondloop:desktop:migrationEvent',
  notificationDeepLink: 'secondloop:desktop:notificationDeepLink',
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
  downloadUpdate: () => ipcRenderer.invoke(CHANNELS.downloadUpdate),
  installUpdate: () => ipcRenderer.invoke(CHANNELS.installUpdate),
  onUpdateStatus: (listener) => {
    if (typeof listener !== 'function') return () => {};
    let active = true;
    const deliver = (status) => {
      if (!active || status === null || typeof status !== 'object') return;
      try {
        listener(status);
      } catch {
        // A renderer callback error must not tear down the preload listener.
      }
    };
    const wrapped = (_event, status) => {
      deliver(status);
    };
    ipcRenderer.on(CHANNELS.updateStatus, wrapped);
    // Replay the latest live state immediately so a reopened drawer never loses an
    // available/downloading/downloaded/installing state missed while it was unmounted.
    try {
      const replay = ipcRenderer.invoke(CHANNELS.getUpdateStatus);
      if (replay !== null && typeof replay === 'object' && typeof replay.then === 'function') {
        replay.then(
          (status) => {
            deliver(status);
          },
          () => {
            // Replay is best-effort; live events still arrive on updateStatus.
          },
        );
      }
    } catch {
      // Replay is best-effort; live events still arrive on updateStatus.
    }
    return () => {
      active = false;
      ipcRenderer.removeListener(CHANNELS.updateStatus, wrapped);
    };
  },
  showMainWindow: () => ipcRenderer.invoke(CHANNELS.showMainWindow),
  getMigrationStatus: () => ipcRenderer.invoke(CHANNELS.getMigrationStatus),
  startMigrationChannel: (scope) =>
    scope === undefined
      ? ipcRenderer.invoke(CHANNELS.startMigrationChannel)
      : ipcRenderer.invoke(CHANNELS.startMigrationChannel, scope),
  stopMigrationChannel: () => ipcRenderer.invoke(CHANNELS.stopMigrationChannel),
  resetMigrationTrialCircuit: () => ipcRenderer.invoke(CHANNELS.resetMigrationTrialCircuit),
  importMigrationSecretFromClipboard: (request) =>
    ipcRenderer.invoke(CHANNELS.importMigrationSecretFromClipboard, request),
  onMigrationEvent: (listener) => {
    if (typeof listener !== 'function') return () => {};
    let active = true;
    const wrapped = (_event, event) => {
      if (!active || event === null || typeof event !== 'object') return;
      try {
        listener(event);
      } catch {
        // A renderer callback error must not tear down the preload listener.
      }
    };
    ipcRenderer.on(CHANNELS.migrationEvent, wrapped);
    return () => {
      active = false;
      ipcRenderer.removeListener(CHANNELS.migrationEvent, wrapped);
    };
  },
  onNotificationDeepLink: (listener) => {
    if (typeof listener !== 'function') return () => {};
    let active = true;
    const wrapped = (_event, payload) => {
      if (!active || payload === null || typeof payload !== 'object') return;
      try {
        listener(payload);
      } catch {
        // A renderer callback error must not tear down the preload listener.
      }
    };
    ipcRenderer.on(CHANNELS.notificationDeepLink, wrapped);
    return () => {
      active = false;
      ipcRenderer.removeListener(CHANNELS.notificationDeepLink, wrapped);
    };
  },
  onFullscreenChange: (listener) => {
    if (typeof listener !== 'function') return () => {};
    let active = true;
    const wrapped = (_event, fullscreen) => {
      if (!active) return;
      try {
        listener(fullscreen === true);
      } catch {
        // A renderer callback error must not tear down the preload listener.
      }
    };
    ipcRenderer.on(CHANNELS.fullscreenChange, wrapped);
    return () => {
      active = false;
      ipcRenderer.removeListener(CHANNELS.fullscreenChange, wrapped);
    };
  },
};

// Synchronous host platform for pre-first-paint title-bar layout; immutable on the exposed API.
Object.defineProperty(api, 'platform', {
  value: process.platform,
  enumerable: true,
  writable: false,
  configurable: false,
});

contextBridge.exposeInMainWorld('secondloopDesktop', api);
