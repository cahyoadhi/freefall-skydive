'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nimbus', {
  platform: process.platform,
  getBridgeInfo: () => ipcRenderer.invoke('bridge:info'),
  checkUpdate: () => ipcRenderer.invoke('app:update'),
  setIgnoreMouse: (ignore) => ipcRenderer.send('bar:set-ignore-mouse', Boolean(ignore)),
  blurBar: () => ipcRenderer.send('bar:blur'),
  hideBar: () => ipcRenderer.send('bar:hide'),
  quitApp: () => ipcRenderer.send('bar:quit'),
  sendOverlay: (msg) => ipcRenderer.send('overlay:event', msg),
  onOverlayEvent: (cb) => {
    ipcRenderer.on('overlay:event', (_ev, msg) => cb(msg));
  },
  onFocusInput: (cb) => {
    ipcRenderer.on('bar:focus-input', () => cb());
  },
  onHotkeyStop: (cb) => {
    ipcRenderer.on('hotkey:stop', () => cb());
  },
  onTriggerUpdate: (cb) => {
    ipcRenderer.on('app:trigger-update', () => cb());
  },
});
