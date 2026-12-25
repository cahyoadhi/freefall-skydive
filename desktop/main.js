'use strict';

const { app, BrowserWindow, globalShortcut, ipcMain, screen, Tray, Menu, nativeImage, session } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');

const isMac = process.platform === 'darwin';
const isWin = process.platform === 'win32';
const REPO_ROOT = path.resolve(__dirname, '..');

let barWindow = null;
let overlayWindow = null;
let tray = null;
let bridgeProc = null;
let bridgeInfo = null;
let isQuitting = false;
const sessionToken = crypto.randomBytes(24).toString('hex');

const BAR_WIDTH = 640;
const BAR_COLLAPSED_HEIGHT = 122;

function resolvePythonBin() {
  if (process.env.NIMBUS_PYTHON && fs.existsSync(process.env.NIMBUS_PYTHON)) {
    return process.env.NIMBUS_PYTHON;
  }
  if (process.env.FREEFALL_PYTHON && fs.existsSync(process.env.FREEFALL_PYTHON)) {
    return process.env.FREEFALL_PYTHON;
  }
  const candidates = isWin
    ? [path.join(REPO_ROOT, '.venv', 'Scripts', 'python.exe'), 'python.exe', 'python']
    : [path.join(REPO_ROOT, '.venv', 'bin', 'python'), path.join(REPO_ROOT, '.venv', 'bin', 'python3'), 'python3', 'python'];
  for (const c of candidates) {
    if (path.isAbsolute(c)) {
      if (fs.existsSync(c)) return c;
    } else {
      return c;
    }
  }
  return isWin ? 'python' : 'python3';
}

function startBridge() {
  return new Promise((resolve, reject) => {
    const py = resolvePythonBin();
    const env = {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      NIMBUS_TOKEN: sessionToken,
      PYTHONPATH: path.join(REPO_ROOT, 'src') + (process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : ''),
    };
    bridgeProc = spawn(py, ['-m', 'freefall.nimbus_bridge', '--port', '0', '--token', sessionToken], {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let settled = false;
    let stderrBuf = '';
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Nimbus bridge timed out starting: ' + stderrBuf.slice(-400)));
      }
    }, 15000);

    let stdoutBuf = '';
    bridgeProc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.ready && parsed.port && !settled) {
            settled = true;
            clearTimeout(timer);
            bridgeInfo = {
              port: parsed.port,
              wsUrl: `ws://127.0.0.1:${parsed.port}/nimbus?token=${sessionToken}`,
              platform: process.platform,
            };
            resolve(bridgeInfo);
          }
        } catch {
          // ignore non-json stdout
        }
      }
    });

    bridgeProc.stderr.on('data', (chunk) => {
      const txt = chunk.toString('utf8');
      stderrBuf += txt;
      if (process.argv.includes('--dev')) {
        process.stderr.write('[nimbus] ' + txt);
      }
    });

    bridgeProc.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Nimbus bridge exited (${code}): ${stderrBuf.slice(-400)}`));
      }
      bridgeProc = null;
    });
  });
}

function createOverlayWindow() {
  const primary = screen.getPrimaryDisplay();
  const { x, y, width, height } = primary.bounds;

  overlayWindow = new BrowserWindow({
    x,
    y,
    width,
    height,
    title: '',
    transparent: true,
    frame: false,
    thickFrame: false,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    enableLargerThanScreen: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  overlayWindow.setIgnoreMouseEvents(true, { forward: true });
  overlayWindow.setAlwaysOnTop(true, isMac ? 'screen-saver' : 'pop-up-menu');
  if (isMac) {
    overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }
  overlayWindow.loadFile(path.join(__dirname, 'overlay.html'));
}

function createBarWindow() {
  const primary = screen.getPrimaryDisplay();
  const { x, y, width, height } = primary.workArea;
  const startX = Math.round(x + (width - BAR_WIDTH) / 2);
  const startY = Math.round(y + height - BAR_COLLAPSED_HEIGHT - 22);

  barWindow = new BrowserWindow({
    x: startX,
    y: startY,
    width: BAR_WIDTH,
    height: BAR_COLLAPSED_HEIGHT,
    title: '',
    transparent: true,
    frame: false,
    thickFrame: false,
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: false,
    alwaysOnTop: true,
    icon: path.join(__dirname, isWin ? 'nimbus.ico' : 'nimbus.png'),
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  barWindow.setAlwaysOnTop(true, isMac ? 'floating' : 'pop-up-menu');
  if (isMac) {
    barWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }
  barWindow.loadFile(path.join(__dirname, 'bar.html'));

  barWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      barWindow.hide();
    }
  });
}

function createTray() {
  const iconPath = path.join(__dirname, 'nimbus.png');
  const icon = fs.existsSync(iconPath)
    ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
    : nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setToolTip('Nimbus');

  const menu = Menu.buildFromTemplate([
    {
      label: 'Toggle Nimbus Bar',
      click: () => toggleBarVisibility(),
    },
    {
      label: 'Emergency Stop (Esc ×2)',
      click: () => {
        if (barWindow) barWindow.webContents.send('hotkey:stop');
      },
    },
    { type: 'separator' },
    {
      label: 'Quit Nimbus',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => toggleBarVisibility());
}

function toggleBarVisibility() {
  if (!barWindow) return;
  if (barWindow.isVisible()) {
    barWindow.hide();
  } else {
    barWindow.show();
    barWindow.focus();
    barWindow.webContents.send('bar:focus-input');
  }
}

function registerShortcuts() {
  const summonKey = isMac ? 'Option+Space' : 'Alt+Space';
  try {
    globalShortcut.register(summonKey, () => {
      if (!barWindow) return;
      if (!barWindow.isVisible()) barWindow.show();
      barWindow.focus();
      barWindow.webContents.send('bar:focus-input');
    });
  } catch {}

  try {
    globalShortcut.register('CommandOrControl+Shift+X', () => {
      if (barWindow) barWindow.webContents.send('hotkey:stop');
    });
  } catch {}
}

function setupIpc() {
  ipcMain.handle('bridge:info', () => bridgeInfo);

  ipcMain.on('bar:resize', (_ev, { width, height }) => {
    if (!barWindow || barWindow.isDestroyed()) return;
    const bounds = barWindow.getBounds();
    const newW = Math.max(440, Math.min(720, Math.round(width || BAR_WIDTH)));
    const newH = Math.max(96, Math.min(680, Math.round(height || BAR_COLLAPSED_HEIGHT)));
    const bottomAnchor = bounds.y + bounds.height;
    const primary = screen.getDisplayMatching(bounds).workArea;
    const newY = Math.max(primary.y + 12, bottomAnchor - newH);
    barWindow.setResizable(true);
    barWindow.setBounds({ x: bounds.x, y: newY, width: newW, height: newH }, false);
    barWindow.setResizable(false);
  });

  ipcMain.on('bar:blur', () => {
    if (barWindow && !barWindow.isDestroyed()) barWindow.blur();
  });

  ipcMain.on('bar:hide', () => {
    if (barWindow && !barWindow.isDestroyed()) barWindow.hide();
  });

  ipcMain.on('bar:quit', () => {
    isQuitting = true;
    app.quit();
  });

  ipcMain.on('overlay:event', (_ev, msg) => {
    if (!overlayWindow || overlayWindow.isDestroyed()) return;
    if (msg && msg.type === 'clear') {
      overlayWindow.webContents.send('overlay:event', msg);
      overlayWindow.hide();
      return;
    }
    if (msg && msg.type === 'border' && !msg.active) {
      overlayWindow.webContents.send('overlay:event', msg);
      return;
    }
    if (!overlayWindow.isVisible()) {
      overlayWindow.showInactive();
      overlayWindow.setIgnoreMouseEvents(true, { forward: true });
    }
    overlayWindow.webContents.send('overlay:event', msg);
  });
}

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'media' || permission === 'audioCapture');
  });

  setupIpc();

  try {
    await startBridge();
  } catch (err) {
    console.error('[nimbus] bridge start failed:', err.message);
    bridgeInfo = { error: err.message, platform: process.platform };
  }

  createOverlayWindow();
  createBarWindow();
  createTray();
  registerShortcuts();

  const capIdx = process.argv.indexOf('--capture-out');
  if (capIdx !== -1 && process.argv[capIdx + 1]) {
    const outPath = process.argv[capIdx + 1];
    const modeIdx = process.argv.indexOf('--capture-panel');
    const panel = modeIdx !== -1 ? process.argv[modeIdx + 1] : '';
    setTimeout(async () => {
      try {
        if (panel && barWindow) {
          await barWindow.webContents.executeJavaScript(`window.__capturePanel && window.__capturePanel(${JSON.stringify(panel)})`);
          await new Promise((r) => setTimeout(r, 500));
        }
        const img = await barWindow.webContents.capturePage();
        fs.writeFileSync(outPath, img.toPNG());
        console.log('CAPTURED:', outPath);
      } catch (e) {
        console.error('CAPTURE_ERR:', e);
      } finally {
        isQuitting = true;
        if (bridgeProc) {
          try { bridgeProc.kill(); } catch {}
        }
        if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.destroy();
        if (barWindow && !barWindow.isDestroyed()) barWindow.destroy();
        app.exit(0);
      }
    }, 1800);
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.destroy();
  if (barWindow && !barWindow.isDestroyed()) barWindow.destroy();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (bridgeProc) {
    try { bridgeProc.kill(); } catch {}
  }
});

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});
