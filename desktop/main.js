'use strict';

const { app, BrowserWindow, globalShortcut, ipcMain, screen, Tray, Menu, nativeImage, session } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const isMac = process.platform === 'darwin';
const isWin = process.platform === 'win32';
const REPO_ROOT = path.resolve(__dirname, '..');

let barWindow = null;
let cardWindow = null;
let settingsWindow = null;
let overlayWindow = null;
let tray = null;
let bridgeProc = null;
let bridgeInfo = null;
let isQuitting = false;
let hiddenForTask = false;
const sessionToken = crypto.randomBytes(24).toString('hex');

// On Windows 11, DWM paints a 31px pale caption strip at y=0..31 on frameless transparent
// Electron windows. Placing visible UI below DWM_TOP_PAD (42px) and slicing off y=0..41
// with native OS `win.setShape()` (Win32 SetWindowRgn) eliminates the white bar 100%.
const DWM_PAD = isWin ? 42 : 0;

const BAR_CONTENT_W = 548;
const BAR_CONTENT_H = 62;
const BAR_WIN_W = BAR_CONTENT_W + 32;
const BAR_WIN_H = DWM_PAD + BAR_CONTENT_H + 34;

const CARD_CONTENT_W = 488;
const CARD_CONTENT_H = 384;
const CARD_WIN_W = CARD_CONTENT_W + 28;
const CARD_WIN_H = DWM_PAD + CARD_CONTENT_H + 28;

const SETTINGS_CONTENT_W = 472;
const SETTINGS_CONTENT_H = 528;
const SETTINGS_WIN_W = SETTINGS_CONTENT_W + 28;
const SETTINGS_WIN_H = DWM_PAD + SETTINGS_CONTENT_H + 28;

function resolvePythonBin() {
  if (process.env.NIMBUS_PYTHON && fs.existsSync(process.env.NIMBUS_PYTHON)) return process.env.NIMBUS_PYTHON;
  if (process.env.FREEFALL_PYTHON && fs.existsSync(process.env.FREEFALL_PYTHON)) return process.env.FREEFALL_PYTHON;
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

function execAsync(cmd, args, cwd = REPO_ROOT) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, windowsHide: true, timeout: 60000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? err.code : 0, stdout: (stdout || '').trim(), stderr: (stderr || '').trim() });
    });
  });
}

async function runSelfUpdate() {
  const fetchRes = await execAsync('git', ['fetch', 'origin', 'main']);
  if (!fetchRes.ok) {
    return { status: 'error', message: fetchRes.stderr || 'Failed to reach GitHub (git fetch failed).' };
  }
  const localHead = (await execAsync('git', ['rev-parse', '--short', 'HEAD'])).stdout;
  const remoteHead = (await execAsync('git', ['rev-parse', '--short', 'origin/main'])).stdout;
  if (localHead && remoteHead && localHead === remoteHead) {
    return { status: 'up-to-date', message: `Already up to date (${localHead}).` };
  }
  const diffFiles = (await execAsync('git', ['diff', '--name-only', 'HEAD..origin/main'])).stdout;
  const pullRes = await execAsync('git', ['pull', '--ff-only', 'origin', 'main']);
  if (!pullRes.ok) {
    return { status: 'error', message: pullRes.stderr || 'Could not fast-forward pull (local changes present).' };
  }
  if (diffFiles.includes('pyproject.toml')) {
    const py = resolvePythonBin();
    const pipRes = await execAsync(py, ['-m', 'pip', 'install', '-e', '.']);
    if (!pipRes.ok) {
      await execAsync('uv', ['pip', 'install', '--python', py, '-e', '.']);
    }
  }
  if (diffFiles.includes('desktop/package.json')) {
    await execAsync(isWin ? 'npm.cmd' : 'npm', ['install'], __dirname);
  }
  return { status: 'updated', message: `Updated ${localHead} → ${remoteHead}. Restarting Nimbus…`, restart: true };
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
              dwmPad: DWM_PAD,
            };
            resolve(bridgeInfo);
          }
        } catch {}
      }
    });

    bridgeProc.stderr.on('data', (chunk) => {
      const txt = chunk.toString('utf8');
      stderrBuf += txt;
      if (process.argv.includes('--dev')) process.stderr.write('[nimbus] ' + txt);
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

function applyWinShape(win, rect) {
  if (!isWin || !win || win.isDestroyed()) return;
  try {
    win.setShape([rect]);
  } catch {}
}

function alignUnderBar(win, winW, winH) {
  if (!win || win.isDestroyed() || !barWindow || barWindow.isDestroyed()) return;
  try {
    const b = barWindow.getBounds();
    const disp = screen.getDisplayMatching(b);
    const wa = disp.workArea;
    // Center horizontally under the main pill
    let nx = Math.round(b.x + (BAR_WIN_W - winW) / 2);
    nx = Math.max(wa.x, Math.min(nx, wa.x + wa.width - winW));
    // Place directly below the visible pill (with crisp 14px gap); flip above if pill is near screen bottom
    const pillBottomY = b.y + DWM_PAD + 8 + 58;
    let ny = Math.round(pillBottomY + 14 - DWM_PAD - 6);
    if (ny + winH > wa.y + wa.height) {
      const pillTopY = b.y + DWM_PAD + 8;
      ny = Math.max(wa.y - DWM_PAD, Math.round(pillTopY - 14 - (winH - DWM_PAD)));
    }
    win.setPosition(nx, ny);
  } catch {}
}

function showWindowClean(win, rect, focus = false) {
  if (!win || win.isDestroyed()) return;
  if (win === cardWindow) alignUnderBar(cardWindow, CARD_WIN_W, CARD_WIN_H);
  else if (win === settingsWindow) alignUnderBar(settingsWindow, SETTINGS_WIN_W, SETTINGS_WIN_H);
  if (rect) applyWinShape(win, rect);
  if (focus) {
    win.show();
    win.focus();
  } else {
    win.showInactive();
  }
}

const BAR_SHAPE = { x: 4, y: DWM_PAD, width: BAR_WIN_W - 8, height: BAR_WIN_H - DWM_PAD };
const CARD_SHAPE = { x: 4, y: DWM_PAD, width: CARD_WIN_W - 8, height: CARD_WIN_H - DWM_PAD };
const SETTINGS_SHAPE = { x: 4, y: DWM_PAD, width: SETTINGS_WIN_W - 8, height: SETTINGS_WIN_H - DWM_PAD };

function protectShortcuts(win) {
  win.webContents.on('before-input-event', (event, input) => {
    const key = (input.key || '').toLowerCase();
    if ((input.control || input.meta) && key === 'w') event.preventDefault();
    if (input.alt && key === 'f4') event.preventDefault();
  });
}

function readHwnd(win) {
  if (!isWin || !win || win.isDestroyed()) return 0;
  try {
    const buf = win.getNativeWindowHandle();
    return buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
  } catch {
    return 0;
  }
}

function createOverlayWindow() {
  const primary = screen.getPrimaryDisplay();
  const { x, y, width, height } = primary.bounds;

  overlayWindow = new BrowserWindow({
    x,
    y: y - DWM_PAD,
    width,
    height: height + DWM_PAD,
    title: '',
    transparent: true,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    backgroundMaterial: 'none',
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
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (isWin) {
    applyWinShape(overlayWindow, { x: 0, y: DWM_PAD, width, height });
  }
  // Keep overlay visible to the human user (peek pill + virtual cursor), while excluding it
  // from OS screen capture so the AI planner always sees a 100% clean desktop screenshot.
  try {
    overlayWindow.setContentProtection(true);
  } catch {}
  overlayWindow.setIgnoreMouseEvents(true, { forward: true });
  overlayWindow.setAlwaysOnTop(true, isMac ? 'screen-saver' : 'pop-up-menu');
  if (isMac) overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlayWindow.on('show', () => {
    if (!overlayWindow || overlayWindow.isDestroyed()) return;
    if (isWin) applyWinShape(overlayWindow, { x: 0, y: DWM_PAD, width, height });
    try {
      overlayWindow.setContentProtection(true);
    } catch {}
    overlayWindow.setIgnoreMouseEvents(true, { forward: true });
  });
  overlayWindow.loadFile(path.join(__dirname, 'overlay.html'), { query: { pad: String(DWM_PAD) } });
}

function createBarWindow() {
  const primary = screen.getPrimaryDisplay();
  const { x, y, width } = primary.workArea;
  // Default top-center so Nimbus stays out of the way of taskbars, docks, and main app canvas
  const startX = Math.round(x + (width - BAR_WIN_W) / 2);
  const startY = Math.round(y + 8 - DWM_PAD);

  barWindow = new BrowserWindow({
    x: startX,
    y: startY,
    width: BAR_WIN_W,
    height: BAR_WIN_H,
    title: '',
    transparent: true,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    backgroundMaterial: 'none',
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    icon: path.join(__dirname, isWin ? 'nimbus.ico' : 'nimbus.png'),
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });

  barWindow.setAlwaysOnTop(true, isMac ? 'floating' : 'pop-up-menu');
  if (isMac) barWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  protectShortcuts(barWindow);
  barWindow.loadFile(path.join(__dirname, 'bar.html'), { query: { pad: String(DWM_PAD) } });

  barWindow.once('ready-to-show', () => {
    if (!barWindow || barWindow.isDestroyed()) return;
    // Slice off y=0..DWM_PAD so Win11 DWM can NEVER draw a white caption strip!
    applyWinShape(barWindow, BAR_SHAPE);
    barWindow.show();
  });

  barWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      barWindow.hide();
    }
  });
}

function createCardWindow() {
  const primary = screen.getPrimaryDisplay();
  const { x, y, width } = primary.workArea;
  // Separate floating Summary Card centered directly underneath the top-center main pill
  const startX = Math.round(x + (width - CARD_WIN_W) / 2);
  const startY = Math.round(y + BAR_CONTENT_H + 22 - DWM_PAD);

  cardWindow = new BrowserWindow({
    x: startX,
    y: startY,
    width: CARD_WIN_W,
    height: CARD_WIN_H,
    title: '',
    transparent: true,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    backgroundMaterial: 'none',
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    icon: path.join(__dirname, isWin ? 'nimbus.ico' : 'nimbus.png'),
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  cardWindow.setAlwaysOnTop(true, isMac ? 'floating' : 'pop-up-menu');
  if (isMac) cardWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  protectShortcuts(cardWindow);
  cardWindow.loadFile(path.join(__dirname, 'card.html'), { query: { pad: String(DWM_PAD) } });

  cardWindow.once('ready-to-show', () => {
    applyWinShape(cardWindow, CARD_SHAPE);
  });

  cardWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      cardWindow.hide();
    }
  });
}

function createSettingsWindow() {
  const primary = screen.getPrimaryDisplay();
  const { x, y, width } = primary.workArea;
  const startX = Math.round(x + (width - SETTINGS_WIN_W) / 2);
  // Open neatly below the top-center pill
  const startY = Math.round(y + BAR_CONTENT_H + 22 - DWM_PAD);

  settingsWindow = new BrowserWindow({
    x: startX,
    y: startY,
    width: SETTINGS_WIN_W,
    height: SETTINGS_WIN_H,
    title: '',
    transparent: true,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    backgroundMaterial: 'none',
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    icon: path.join(__dirname, isWin ? 'nimbus.ico' : 'nimbus.png'),
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  settingsWindow.setAlwaysOnTop(true, isMac ? 'floating' : 'pop-up-menu');
  if (isMac) settingsWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  protectShortcuts(settingsWindow);
  settingsWindow.loadFile(path.join(__dirname, 'settings.html'), { query: { pad: String(DWM_PAD) } });

  settingsWindow.once('ready-to-show', () => {
    applyWinShape(settingsWindow, SETTINGS_SHAPE);
  });

  settingsWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      settingsWindow.hide();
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
    { label: 'Show / Hide Nimbus Bar', click: () => toggleBarVisibility() },
    { label: 'Show / Hide Summary Panel', click: () => toggleWindow(cardWindow) },
    { label: 'Settings', click: () => toggleWindow(settingsWindow, true) },
    { type: 'separator' },
    {
      label: 'Check for Updates',
      click: () => {
        if (cardWindow && !cardWindow.isDestroyed()) {
          cardWindow.show();
          cardWindow.webContents.send('app:trigger-update');
        }
      },
    },
    {
      label: 'Emergency Stop (Esc ×2)',
      click: () => {
        if (barWindow && !barWindow.isDestroyed()) barWindow.webContents.send('hotkey:stop');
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

function toggleWindow(win, focus = false) {
  if (!win || win.isDestroyed()) return;
  if (win.isVisible()) {
    win.hide();
  } else {
    const shape = win === cardWindow ? CARD_SHAPE : (win === settingsWindow ? SETTINGS_SHAPE : BAR_SHAPE);
    showWindowClean(win, shape, focus);
  }
}

function toggleBarVisibility() {
  if (!barWindow || barWindow.isDestroyed()) return;
  if (barWindow.isVisible()) {
    barWindow.hide();
  } else {
    hiddenForTask = false;
    showWindowClean(barWindow, BAR_SHAPE, true);
    barWindow.webContents.send('bar:focus-input');
  }
}

function registerShortcuts() {
  const summonKey = isMac ? 'Option+Space' : 'Alt+Space';
  try {
    globalShortcut.register(summonKey, () => {
      if (!barWindow || barWindow.isDestroyed()) return;
      hiddenForTask = false;
      showWindowClean(barWindow, BAR_SHAPE, true);
      barWindow.webContents.send('bar:focus-input');
    });
  } catch {}

  try {
    globalShortcut.register('CommandOrControl+Shift+X', () => {
      if (barWindow && !barWindow.isDestroyed()) barWindow.webContents.send('hotkey:stop');
    });
  } catch {}
}

function setupIpc() {
  ipcMain.handle('bridge:info', () => {
    if (!bridgeInfo) return null;
    return {
      ...bridgeInfo,
      hwnds: [readHwnd(barWindow), readHwnd(cardWindow), readHwnd(settingsWindow), readHwnd(overlayWindow)].filter(Boolean),
    };
  });

  ipcMain.handle('app:update', async () => {
    const res = await runSelfUpdate();
    if (res.restart) {
      setTimeout(() => {
        isQuitting = true;
        if (bridgeProc) {
          try { bridgeProc.kill(); } catch {}
        }
        app.relaunch();
        destroyAllWindows();
        app.exit(0);
      }, 1200);
    }
    return res;
  });

  // Broadcast UI events between Bar <-> Separate Summary Card <-> Separate Settings Window
  ipcMain.on('card:event', (_ev, msg) => {
    if (!cardWindow || cardWindow.isDestroyed()) return;
    if (msg && msg.autoShow) {
      if (hiddenForTask) {
        hiddenForTask = false;
        showWindowClean(barWindow, BAR_SHAPE, false);
      }
      if (!cardWindow.isVisible()) {
        showWindowClean(cardWindow, CARD_SHAPE, false);
      }
    }
    cardWindow.webContents.send('card:event', msg);
  });

  ipcMain.on('task:running', (_ev, running) => {
    if (running) {
      hiddenForTask = true;
      for (const w of [barWindow, cardWindow, settingsWindow]) {
        if (w && !w.isDestroyed() && w.isVisible()) w.hide();
      }
    } else if (hiddenForTask) {
      hiddenForTask = false;
      showWindowClean(barWindow, BAR_SHAPE, false);
    }
  });

  ipcMain.on('card:toggle', () => toggleWindow(cardWindow, false));
  ipcMain.on('card:hide', () => { if (cardWindow && !cardWindow.isDestroyed()) cardWindow.hide(); });
  ipcMain.on('card:show', () => showWindowClean(cardWindow, CARD_SHAPE, false));

  ipcMain.on('settings:toggle', () => {
    if (!settingsWindow || settingsWindow.isDestroyed()) return;
    if (settingsWindow.isVisible()) {
      settingsWindow.hide();
    } else {
      showWindowClean(settingsWindow, SETTINGS_SHAPE, true);
    }
  });
  ipcMain.on('settings:hide', () => { if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.hide(); });
  ipcMain.on('settings:sync', (_ev, payload) => {
    if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.webContents.send('settings:sync', payload);
  });

  // Forward actions initiated from Card or Settings back to Bar (which owns the WebSocket + WebRTC)
  ipcMain.on('bar:action', (_ev, msg) => {
    if (barWindow && !barWindow.isDestroyed()) barWindow.webContents.send('bar:action', msg);
  });

  ipcMain.on('bar:blur', () => { if (barWindow && !barWindow.isDestroyed()) barWindow.blur(); });
  ipcMain.on('bar:hide', () => { if (barWindow && !barWindow.isDestroyed()) barWindow.hide(); });
  ipcMain.on('bar:quit', () => { isQuitting = true; app.quit(); });

  ipcMain.on('overlay:event', (_ev, msg) => {
    if (!overlayWindow || overlayWindow.isDestroyed()) return;
    if (msg && msg.type === 'clear') {
      overlayWindow.webContents.send('overlay:event', msg);
      overlayWindow.hide();
      return;
    }
    if (msg && (msg.type === 'border' || msg.type === 'peek') && !msg.active) {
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

function destroyAllWindows() {
  for (const w of [overlayWindow, cardWindow, settingsWindow, barWindow]) {
    if (w && !w.isDestroyed()) w.destroy();
  }
}

app.whenReady().then(async () => {
  if (!isMac) Menu.setApplicationMenu(null);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'media' || permission === 'audioCapture');
  });

  setupIpc();

  try {
    await startBridge();
  } catch (err) {
    console.error('[nimbus] bridge start failed:', err.message);
    bridgeInfo = { error: err.message, platform: process.platform, dwmPad: DWM_PAD };
  }

  createOverlayWindow();
  createCardWindow();
  createSettingsWindow();
  createBarWindow();
  createTray();
  registerShortcuts();

  const capIdx = process.argv.indexOf('--capture-out');
  if (capIdx !== -1 && process.argv[capIdx + 1]) {
    const outPath = process.argv[capIdx + 1];
    const targetIdx = process.argv.indexOf('--capture-target');
    const target = targetIdx !== -1 ? process.argv[targetIdx + 1] : 'bar';
    setTimeout(async () => {
      try {
        let win = barWindow;
        let cropY = DWM_PAD;
        let cropW = BAR_WIN_W;
        let cropH = BAR_WIN_H - DWM_PAD;
        if (target === 'card') {
          win = cardWindow;
          cropW = CARD_WIN_W;
          cropH = CARD_WIN_H - DWM_PAD;
          cardWindow.show();
          await cardWindow.webContents.executeJavaScript(`window.__captureDemo && window.__captureDemo()`);
          await new Promise((r) => setTimeout(r, 400));
        } else if (target === 'settings') {
          win = settingsWindow;
          cropW = SETTINGS_WIN_W;
          cropH = SETTINGS_WIN_H - DWM_PAD;
          settingsWindow.show();
          // Wait for live ChatGPT voices to populate (up to 6s) before capturing
          for (let i = 0; i < 30; i++) {
            const loaded = await settingsWindow.webContents.executeJavaScript(
              `(() => { const s = document.getElementById('sel-voice'); return s && !s.disabled && s.options.length > 1; })()`
            );
            if (loaded) break;
            await new Promise((r) => setTimeout(r, 200));
          }
          await new Promise((r) => setTimeout(r, 250));
        } else if (target === 'live') {
          await barWindow.webContents.executeJavaScript(`window.__captureLive && window.__captureLive()`);
          await new Promise((r) => setTimeout(r, 400));
        } else if (target === 'peek') {
          win = overlayWindow;
          const b = screen.getPrimaryDisplay().bounds;
          cropW = 360;
          cropH = 60;
          overlayWindow.showInactive();
          overlayWindow.webContents.send('overlay:event', { type: 'peek', active: true, mode: 'drive' });
          await new Promise((r) => setTimeout(r, 400));
          const img = await win.webContents.capturePage({ x: Math.round((b.width - cropW) / 2), y: cropY, width: cropW, height: cropH });
          fs.writeFileSync(outPath, img.toPNG());
          console.log('CAPTURED:', outPath);
          return;
        }
        const img = await win.webContents.capturePage({ x: 0, y: cropY, width: cropW, height: cropH });
        fs.writeFileSync(outPath, img.toPNG());
        console.log('CAPTURED:', outPath);
      } catch (e) {
        console.error('CAPTURE_ERR:', e);
      } finally {
        isQuitting = true;
        if (bridgeProc) {
          try { bridgeProc.kill(); } catch {}
        }
        destroyAllWindows();
        app.exit(0);
      }
    }, 1800);
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  destroyAllWindows();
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
