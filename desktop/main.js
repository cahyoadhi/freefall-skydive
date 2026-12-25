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
let overlayWindow = null;
let tray = null;
let bridgeProc = null;
let bridgeInfo = null;
let isQuitting = false;
const sessionToken = crypto.randomBytes(24).toString('hex');

// Fixed generous canvas so we NEVER call setResizable() or setBounds() on Windows 11
// (toggling setResizable/setBounds on frameless transparent Win11 windows triggers a
// 31px white DWM titlebar artifact). Transparent regions above the pill are click-through.
const BAR_WIDTH = 640;
const BAR_HEIGHT = 560;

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
    await execAsync(py, ['-m', 'pip', 'install', '-e', '.']);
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

function createOverlayWindow() {
  const primary = screen.getPrimaryDisplay();
  const { x, y, width, height } = primary.bounds;

  overlayWindow = new BrowserWindow({
    x,
    y,
    // 1px inset avoids Windows 11 DWM treating the window as a native snap/fullscreen frame
    width: Math.max(100, width - 1),
    height: Math.max(100, height - 1),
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
  const startY = Math.max(y + 8, Math.round(y + height - BAR_HEIGHT - 14));

  barWindow = new BrowserWindow({
    x: startX,
    y: startY,
    width: BAR_WIDTH,
    height: BAR_HEIGHT,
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
    skipTaskbar: false,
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

  barWindow.setAlwaysOnTop(true, isMac ? 'floating' : 'pop-up-menu');
  if (isMac) {
    barWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }
  // Start with click-through enabled for empty transparent areas; renderer toggles off over UI elements
  barWindow.setIgnoreMouseEvents(true, { forward: true });
  barWindow.loadFile(path.join(__dirname, 'bar.html'));

  barWindow.once('ready-to-show', () => {
    if (barWindow && !barWindow.isDestroyed()) {
      barWindow.show();
    }
  });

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
      label: 'Check for Updates',
      click: () => {
        if (barWindow) {
          if (!barWindow.isVisible()) barWindow.show();
          barWindow.webContents.send('app:trigger-update');
        }
      },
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

function readHwnd(win) {
  if (!isWin || !win || win.isDestroyed()) return 0;
  try {
    const buf = win.getNativeWindowHandle();
    return buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
  } catch {
    return 0;
  }
}

function setupIpc() {
  ipcMain.handle('bridge:info', () => {
    if (!bridgeInfo) return null;
    return {
      ...bridgeInfo,
      hwnds: [readHwnd(barWindow), readHwnd(overlayWindow)].filter(Boolean),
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
        if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.destroy();
        if (barWindow && !barWindow.isDestroyed()) barWindow.destroy();
        app.exit(0);
      }, 1200);
    }
    return res;
  });

  ipcMain.on('bar:set-ignore-mouse', (_ev, ignore) => {
    if (!barWindow || barWindow.isDestroyed()) return;
    if (ignore) {
      barWindow.setIgnoreMouseEvents(true, { forward: true });
    } else {
      barWindow.setIgnoreMouseEvents(false);
    }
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
          await new Promise((r) => setTimeout(r, 450));
        }
        // Crop tightly around visible UI elements inside the fixed 640x560 canvas
        const rect = await barWindow.webContents.executeJavaScript(`(() => {
          const shell = document.getElementById('shell');
          let top = 9999;
          for (const el of shell.children) {
            if (!el.classList.contains('hidden')) {
              top = Math.min(top, el.getBoundingClientRect().top);
            }
          }
          const y = Math.max(0, Math.floor(top) - 22);
          return { x: 0, y, width: ${BAR_WIDTH}, height: Math.max(96, ${BAR_HEIGHT} - y) };
        })()`);
        const img = await barWindow.webContents.capturePage(rect);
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
