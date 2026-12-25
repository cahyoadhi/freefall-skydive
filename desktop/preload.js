'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('skydive', {
  platform: process.platform,
  getBridgeInfo: () => ipcRenderer.invoke('bridge:info'),
  resizeBar: (width, height) => ipcRenderer.send('bar:resize', { width, height }),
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
});
