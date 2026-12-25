'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nimbus', {
  platform: process.platform,
  getBridgeInfo: () => ipcRenderer.invoke('bridge:info'),
  checkUpdate: () => ipcRenderer.invoke('app:update'),
  blurBar: () => ipcRenderer.send('bar:blur'),
  hideBar: () => ipcRenderer.send('bar:hide'),
  setTaskRunning: (running) => ipcRenderer.send('task:running', Boolean(running)),
  quitApp: () => ipcRenderer.send('bar:quit'),
  // Separate Summary Card window controls
  sendCard: (msg) => ipcRenderer.send('card:event', msg),
  toggleCard: () => ipcRenderer.send('card:toggle'),
  hideCard: () => ipcRenderer.send('card:hide'),
  showCard: () => ipcRenderer.send('card:show'),
  onCardEvent: (cb) => ipcRenderer.on('card:event', (_ev, msg) => cb(msg)),
  // Separate Settings window controls
  toggleSettings: () => ipcRenderer.send('settings:toggle'),
  hideSettings: () => ipcRenderer.send('settings:hide'),
  syncSettings: (payload) => ipcRenderer.send('settings:sync', payload),
  onSettingsSync: (cb) => ipcRenderer.on('settings:sync', (_ev, payload) => cb(payload)),
  // Cross-window action channel -> Bar
  sendBarAction: (msg) => ipcRenderer.send('bar:action', msg),
  onBarAction: (cb) => ipcRenderer.on('bar:action', (_ev, msg) => cb(msg)),
  // Overlay
  sendOverlay: (msg) => ipcRenderer.send('overlay:event', msg),
  onOverlayEvent: (cb) => ipcRenderer.on('overlay:event', (_ev, msg) => cb(msg)),
  // Hotkeys & updates
  onFocusInput: (cb) => ipcRenderer.on('bar:focus-input', () => cb()),
  onHotkeyStop: (cb) => ipcRenderer.on('hotkey:stop', () => cb()),
  onTriggerUpdate: (cb) => ipcRenderer.on('app:trigger-update', () => cb()),
});
