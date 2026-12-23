'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('sai', {
  call: (method, params) => ipcRenderer.invoke('bridge:call', method, params || {}),
  bootstrap: () => ipcRenderer.invoke('app:bootstrap'),
  backendState: () => ipcRenderer.invoke('app:backend-state'),
  saveConfig: (config) => ipcRenderer.invoke('app:save-config', config),
  startBackend: () => ipcRenderer.invoke('backend:start'),
  stopBackend: () => ipcRenderer.invoke('backend:stop'),
  showMessage: (options) => ipcRenderer.invoke('dialog:message', options),
  chooseDirectory: (defaultPath) => ipcRenderer.invoke(
    'dialog:choose-directory', defaultPath),
  openFolder: (kind) => ipcRenderer.invoke('shell:open-folder', kind),
  showItemInFolder: (target) => ipcRenderer.invoke('shell:show-item', target),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  changeDataDir: (target, move) => ipcRenderer.invoke(
    'app:change-data-dir', { target, move: Boolean(move) }),
  relaunch: () => ipcRenderer.invoke('app:relaunch'),
  windowShow: () => ipcRenderer.invoke('app:window-show'),
  installUpdate: (installer) => ipcRenderer.invoke('update:install', installer),
  onBackendState: (callback) => subscribe('backend-state', callback),
  onTaskEvent: (callback) => subscribe('task-event', callback),
  onStartupError: (callback) => subscribe('startup-error', callback),
  onConfigUpdated: (callback) => subscribe('config-updated', callback),
  onUpdateAvailable: (callback) => subscribe('update-available', callback),
  onBridgeExit: (callback) => subscribe('bridge-exit', callback),
});
