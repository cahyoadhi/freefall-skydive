'use strict';

const MODES = ['drive', 'guide', 'dry-run'];
const MODE_LABELS = { drive: 'Drive', guide: 'Guide', 'dry-run': 'Dry-run' };

const state = {
  ws: null,
  connected: false,
  runState: 'idle', // idle | thinking | acting | paused
  liveState: 'disconnected', // disconnected | connecting | connected
  settings: {
    provider: 'chatgpt:default',
    mode: 'drive',
    speed: 'fast',
    language: '',
    yolo_mode: true,
    confirm_risky: false,
  },
  env: null,
  confirmId: null,
  confirmTimer: null,
  taskStartedAt: 0,
  lastEscAt: 0,
  settingsOpen: false,
  // WebRTC state for Codex Realtime v3
  pc: null,
  dc: null,
  micStream: null,
  audioCtx: null,
  analyser: null,
  waveData: null,
};

const els = {
  shell: document.getElementById('shell'),
  pill: document.getElementById('pill'),
  btnVoice: document.getElementById('btn-voice'),
  orbCanvas: document.getElementById('orb-canvas'),
  promptInput: document.getElementById('prompt-input'),
  btnMode: document.getElementById('btn-mode'),
  modeLabel: document.getElementById('mode-label'),
  btnAction: document.getElementById('btn-action'),
  icoSend: document.getElementById('ico-send'),
  icoStop: document.getElementById('ico-stop'),
  btnSettings: document.getElementById('btn-settings'),
  activityStrip: document.getElementById('activity-strip'),
  activityDot: document.getElementById('activity-dot'),
  activityText: document.getElementById('activity-text'),
  activityMeta: document.getElementById('activity-meta'),
  handoverStrip: document.getElementById('handover-strip'),
  btnResume: document.getElementById('btn-resume'),
  btnHandoverStop: document.getElementById('btn-handover-stop'),
  resultCard: document.getElementById('result-card'),
  resultDot: document.getElementById('result-dot'),
  resultTitle: document.getElementById('result-title'),
  resultMeta: document.getElementById('result-meta'),
  resultBody: document.getElementById('result-body'),
  btnCopyResult: document.getElementById('btn-copy-result'),
  btnCloseResult: document.getElementById('btn-close-result'),
  settingsPanel: document.getElementById('settings-panel'),
  btnCloseSettings: document.getElementById('btn-close-settings'),
  codexBadge: document.getElementById('codex-badge'),
  selProvider: document.getElementById('sel-provider'),
  selLanguage: document.getElementById('sel-language'),
  chkYolo: document.getElementById('chk-yolo'),
  keyOpenai: document.getElementById('key-openai'),
  keyGemini: document.getElementById('key-gemini'),
  keyAnthropic: document.getElementById('key-anthropic'),
  keyOpenrouter: document.getElementById('key-openrouter'),
  btnUpdate: document.getElementById('btn-update'),
  btnClearMem: document.getElementById('btn-clear-mem'),
  btnSaveSettings: document.getElementById('btn-save-settings'),
  btnQuit: document.getElementById('btn-quit'),
  envFootnote: document.getElementById('env-footnote'),
  confirmCard: document.getElementById('confirm-card'),
  confirmCmd: document.getElementById('confirm-cmd'),
  confirmReason: document.getElementById('confirm-reason'),
  confirmTimer: document.getElementById('confirm-timer'),
  confirmProgress: document.getElementById('confirm-progress'),
  btnConfirmDeny: document.getElementById('btn-confirm-deny'),
  btnConfirmAllow: document.getElementById('btn-confirm-allow'),
  remoteAudio: document.getElementById('remote-audio'),
};

let ignoringMouse = true;
const INTERACTIVE_SELECTOR = '.pill, .panel, .activity-strip, .handover-strip';

function updateMousePassthrough(clientX, clientY) {
  const el = document.elementFromPoint(clientX, clientY);
  const overUI = Boolean(el && el.closest(INTERACTIVE_SELECTOR));
  const shouldIgnore = !overUI;
  if (shouldIgnore !== ignoringMouse) {
    ignoringMouse = shouldIgnore;
    window.nimbus.setIgnoreMouse(shouldIgnore);
  }
}

window.addEventListener('mousemove', (e) => {
  if (e.buttons > 0) return;
  updateMousePassthrough(e.clientX, e.clientY);
});

window.addEventListener('mouseleave', (e) => {
  if (e.buttons > 0) return;
  if (!ignoringMouse) {
    ignoringMouse = true;
    window.nimbus.setIgnoreMouse(true);
  }
});

function syncWindowHeight() {
  // Window stays fixed at 640x560 with click-through above the pill,
  // avoiding Win11 DWM white titlebar artifacts from dynamic setResizable/setBounds.
}

function sendBridge(type, data = {}) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type, data }));
  }
}

function setActivity(text, kind = 'ok', meta = '') {
  if (!text) {
    els.activityStrip.classList.add('hidden');
    syncWindowHeight();
    return;
  }
  els.activityStrip.classList.remove('hidden');
  els.activityText.textContent = text;
  els.activityMeta.textContent = meta;
  els.activityDot.className = 'status-dot' + (kind !== 'ok' ? ' ' + kind : '');
  syncWindowHeight();
}

function setHandover(show) {
  els.handoverStrip.classList.toggle('hidden', !show);
  syncWindowHeight();
}

function showResultCard({ title = 'Done', text = '', status = 'ok', meta = '' }) {
  if (!text) return;
  els.resultTitle.textContent = title;
  els.resultMeta.textContent = meta;
  els.resultBody.textContent = text;
  els.resultDot.className = 'status-dot' + (status !== 'ok' ? ' ' + status : '');
  els.resultCard.classList.remove('hidden');
  if (state.liveState !== 'connected') {
    els.activityStrip.classList.add('hidden');
  }
  syncWindowHeight();
}

function hideResultCard() {
  if (!els.resultCard.classList.contains('hidden')) {
    els.resultCard.classList.add('hidden');
    syncWindowHeight();
  }
}

function renderMode() {
  const m = state.settings.mode || 'drive';
  els.btnMode.className = 'mode-pill ' + m;
  els.modeLabel.textContent = MODE_LABELS[m] || m;
}

function renderRunState() {
  const busy = state.runState === 'thinking' || state.runState === 'acting';
  els.pill.dataset.state = state.runState;
  els.pill.dataset.live = state.liveState;
  els.btnAction.classList.toggle('stop', busy);
  els.icoSend.classList.toggle('hidden', busy);
  els.icoStop.classList.toggle('hidden', !busy);
  els.btnAction.title = busy ? 'Stop (Esc ×2)' : 'Run (Enter)';
  els.promptInput.placeholder = busy
    ? 'Type to steer Nimbus mid-task…'
    : 'Ask Nimbus anything on screen…';

  window.nimbus.sendOverlay({
    type: 'border',
    active: busy || state.liveState === 'connected',
    mode: state.liveState === 'connected' ? 'live' : state.settings.mode,
  });
}

function applySettingsToForm() {
  const s = state.settings;
  els.selProvider.value = s.provider || 'chatgpt:default';
  els.selLanguage.value = s.language || '';
  els.chkYolo.checked = s.yolo_mode !== false;
  document.querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.speed === (s.speed || 'fast'));
  });
  if (s.has_openai_api_key) els.keyOpenai.placeholder = 'OPENAI_API_KEY (saved)';
  if (s.has_gemini_api_key) els.keyGemini.placeholder = 'GEMINI_API_KEY (saved)';
  if (s.has_anthropic_api_key) els.keyAnthropic.placeholder = 'ANTHROPIC_API_KEY (saved)';
  if (s.has_openrouter_api_key) els.keyOpenrouter.placeholder = 'OPENROUTER_API_KEY (saved)';
  renderMode();
}

function renderEnv() {
  if (!state.env) return;
  const shortcut = state.env.platform === 'macos' ? '⌥Space' : 'Alt+Space';
  els.envFootnote.textContent = `${shortcut} to summon · Esc ×2 stop`;
  if (state.env.codex_found && state.env.codex_status === 'chatgpt') {
    els.codexBadge.textContent = 'ChatGPT Plan · Codex Ready';
    els.codexBadge.className = 'auth-pill ok';
  } else if (state.env.codex_found) {
    els.codexBadge.textContent = 'Codex found · Run codex login';
    els.codexBadge.className = 'auth-pill warn';
  } else {
    els.codexBadge.textContent = 'Codex CLI not found';
    els.codexBadge.className = 'auth-pill warn';
  }
}

// ================================================== Timed Confirmation Dialog
function showConfirm(data) {
  clearConfirm();
  state.confirmId = data.id;
  els.confirmCmd.textContent = data.command || data.verb || 'Action';
  els.confirmReason.textContent = data.reason || 'This action requires your approval before running.';
  els.confirmCard.classList.remove('hidden');

  const totalMs = (data.timeout_s || 20) * 1000;
  const started = performance.now();
  const tick = () => {
    const left = Math.max(0, totalMs - (performance.now() - started));
    els.confirmTimer.textContent = Math.ceil(left / 1000) + 's';
    els.confirmProgress.style.width = ((left / totalMs) * 100).toFixed(1) + '%';
    if (left <= 0) clearConfirm();
  };
  tick();
  state.confirmTimer = setInterval(tick, 100);
  syncWindowHeight();
}

function clearConfirm() {
  if (state.confirmTimer) {
    clearInterval(state.confirmTimer);
    state.confirmTimer = null;
  }
  state.confirmId = null;
  els.confirmCard.classList.add('hidden');
  syncWindowHeight();
}

function replyConfirm(allow) {
  if (!state.confirmId) return;
  sendBridge('confirm.reply', { id: state.confirmId, allow });
  clearConfirm();
}

// ============================================== Chromium WebRTC (Codex v3)
async function closeWebRTC() {
  if (state.dc) {
    try { state.dc.close(); } catch {}
    state.dc = null;
  }
  if (state.pc) {
    try { state.pc.close(); } catch {}
    state.pc = null;
  }
  if (state.micStream) {
    state.micStream.getTracks().forEach((t) => t.stop());
    state.micStream = null;
  }
  if (state.audioCtx) {
    try { await state.audioCtx.close(); } catch {}
    state.audioCtx = null;
    state.analyser = null;
    state.waveData = null;
  }
  els.remoteAudio.srcObject = null;
}

async function createWebRTCOffer() {
  await closeWebRTC();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    state.micStream = stream;

    state.audioCtx = new AudioContext();
    const src = state.audioCtx.createMediaStreamSource(stream);
    state.analyser = state.audioCtx.createAnalyser();
    state.analyser.fftSize = 64;
    src.connect(state.analyser);
    state.waveData = new Uint8Array(state.analyser.frequencyBinCount);

    const pc = new RTCPeerConnection();
    state.pc = pc;
    stream.getTracks().forEach((t) => pc.addTrack(t, stream));

    pc.ontrack = (ev) => {
      if (ev.streams && ev.streams[0]) {
        els.remoteAudio.srcObject = ev.streams[0];
        els.remoteAudio.play().catch(() => {});
      }
    };

    const dc = pc.createDataChannel('oai-events');
    state.dc = dc;
    dc.onmessage = (ev) => {
      try {
        sendBridge('webrtc.event', { event: JSON.parse(ev.data) });
      } catch {}
    };
    dc.onclose = () => {
      if (state.liveState === 'connected') sendBridge('live.stop');
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    await new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') return resolve();
      const timeout = setTimeout(resolve, 1800);
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') {
          clearTimeout(timeout);
          resolve();
        }
      };
    });

    sendBridge('webrtc.offer', { sdp: pc.localDescription.sdp });
  } catch (err) {
    await closeWebRTC();
    sendBridge('webrtc.offer', { sdp: '', error: err.message || 'Microphone permission denied' });
  }
}

async function applyWebRTCAnswer(sdp) {
  if (!state.pc) return;
  try {
    await state.pc.setRemoteDescription({ type: 'answer', sdp });
  } catch (err) {
    setActivity('WebRTC answer failed: ' + err.message, 'error');
  }
}

function sendWebRTCEvent(ev) {
  if (state.dc && state.dc.readyState === 'open') {
    state.dc.send(JSON.stringify(ev));
  }
}

// ============================================== Fluid Luminous Orb Renderer
function startOrbLoop() {
  const ctx = els.orbCanvas.getContext('2d');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const size = 40;
  els.orbCanvas.width = size * dpr;
  els.orbCanvas.height = size * dpr;
  els.orbCanvas.style.width = size + 'px';
  els.orbCanvas.style.height = size + 'px';
  ctx.scale(dpr, dpr);

  const cx = size / 2;
  const cy = size / 2;

  const render = (now) => {
    const t = now * 0.001;
    ctx.clearRect(0, 0, size, size);

    // Measure live microphone amplitude when connected
    let amp = 0;
    if (state.liveState === 'connected' && state.analyser && state.waveData) {
      state.analyser.getByteFrequencyData(state.waveData);
      let sum = 0;
      for (let i = 1; i < 10; i++) sum += state.waveData[i];
      amp = Math.min(1, sum / (9 * 175));
    }

    const busy = state.runState === 'thinking' || state.runState === 'acting';
    const live = state.liveState === 'connected';
    const connecting = state.liveState === 'connecting';
    const paused = state.runState === 'paused';

    const baseR = 16.5 + (live ? amp * 2.2 : busy ? Math.sin(t * 3.8) * 0.9 : Math.sin(t * 1.4) * 0.35);

    // Soft outer halo when live or acting
    if (live || busy || connecting) {
      const halo = ctx.createRadialGradient(cx, cy, baseR * 0.6, cx, cy, baseR + 3.2);
      const hc = live
        ? 'rgba(16, 185, 129, 0.38)'
        : connecting
        ? 'rgba(245, 158, 11, 0.34)'
        : 'rgba(56, 189, 248, 0.36)';
      halo.addColorStop(0, hc);
      halo.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(cx, cy, baseR + 3.2, 0, Math.PI * 2);
      ctx.fill();
    }

    // Main sculpted spherical orb (clipped)
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, baseR, 0, Math.PI * 2);
    ctx.clip();

    // Base atmospheric gradient
    const g = ctx.createRadialGradient(
      cx - 5 + Math.cos(t * 1.3) * 2.2,
      cy - 5 + Math.sin(t * 1.1) * 2.2,
      2,
      cx,
      cy,
      baseR * 1.15
    );
    if (live) {
      g.addColorStop(0, '#A7F3D0');
      g.addColorStop(0.42, '#10B981');
      g.addColorStop(1, '#064E3B');
    } else if (connecting || paused) {
      g.addColorStop(0, '#FDE68A');
      g.addColorStop(0.48, '#F59E0B');
      g.addColorStop(1, '#78350F');
    } else if (busy) {
      g.addColorStop(0, '#E0F2FE');
      g.addColorStop(0.42, '#38BDF8');
      g.addColorStop(1, '#1E3A8A');
    } else {
      g.addColorStop(0, '#E2E8F0');
      g.addColorStop(0.45, '#64748B');
      g.addColorStop(1, '#1E293B');
    }
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);

    // Swirling fluid cloud lobe inside the orb
    const speed = busy ? 2.6 : live ? 1.9 + amp * 2.4 : 0.7;
    const lx = cx + Math.cos(t * speed) * 6;
    const ly = cy + Math.sin(t * speed * 1.25) * 6;
    const lobe = ctx.createRadialGradient(lx, ly, 1, lx, ly, baseR * 0.85);
    lobe.addColorStop(0, live ? 'rgba(209, 250, 229, 0.72)' : busy ? 'rgba(186, 230, 253, 0.78)' : 'rgba(255, 255, 255, 0.42)');
    lobe.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = lobe;
    ctx.fillRect(0, 0, size, size);

    // Subtle 3-bar soundwave icon inside orb when live or idle
    if (live || !busy) {
      const bars = 3;
      const bw = 2.2;
      const gap = 2.6;
      const tw = bars * bw + (bars - 1) * gap;
      const sx = cx - tw / 2;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
      for (let i = 0; i < bars; i++) {
        const mid = i === 1 ? 1.0 : 0.62;
        const lv = live
          ? Math.max(0.28, Math.min(1, mid * (0.45 + amp * 1.15) + 0.14 * Math.sin(t * 7 + i * 1.6)))
          : mid * 0.55;
        const bh = Math.max(4, lv * 15);
        ctx.beginPath();
        ctx.roundRect(sx + i * (bw + gap), cy - bh / 2, bw, bh, 1.2);
        ctx.fill();
      }
    }

    ctx.restore();

    // Rim specular highlight
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.24)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, baseR - 0.5, 0, Math.PI * 2);
    ctx.stroke();

    requestAnimationFrame(render);
  };
  requestAnimationFrame(render);
}

// ====================================================== Bridge WebSocket Loop
async function connectBridge() {
  const info = await window.nimbus.getBridgeInfo();
  if (!info || info.error) {
    showResultCard({ title: 'Connection error', text: info?.error || 'Nimbus bridge failed to start.', status: 'error' });
    return;
  }

  const ws = new WebSocket(info.wsUrl);
  state.ws = ws;

  ws.onopen = () => {
    state.connected = true;
    sendBridge('hello', { hwnds: info.hwnds || [] });
  };

  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    const d = msg.data || {};
    switch (msg.type) {
      case 'ready':
        state.env = d.env || null;
        state.settings = { ...state.settings, ...(d.settings || {}) };
        applySettingsToForm();
        renderEnv();
        renderRunState();
        break;
      case 'settings.saved':
        state.settings = { ...state.settings, ...(d.settings || {}) };
        applySettingsToForm();
        break;
      case 'state':
        state.runState = d.state || 'idle';
        renderRunState();
        if (d.state === 'thinking') {
          state.taskStartedAt = performance.now();
          hideResultCard();
          setHandover(false);
          if (state.liveState !== 'connected') setActivity('');
        } else if (d.state === 'acting') {
          setHandover(false);
          if (state.liveState !== 'connected') setActivity('');
        } else if (d.state === 'paused') {
          setHandover(true);
        } else if (d.state === 'idle') {
          setHandover(false);
          if (d.message && d.error) {
            showResultCard({ title: 'Could not finish', text: d.message, status: 'error' });
          }
        }
        break;
      case 'step':
        // Keep the UI calm and clean: no noisy per-step logs.
        break;
      case 'cursor':
        window.nimbus.sendOverlay({ type: 'cursor', ...d });
        break;
      case 'draw':
        window.nimbus.sendOverlay({ type: 'draw', ...d });
        break;
      case 'action_badge':
        break;
      case 'overlay.clear':
        window.nimbus.sendOverlay({ type: 'clear' });
        break;
      case 'bar.blur':
        els.promptInput.blur();
        if (window.nimbus.blurBar) window.nimbus.blurBar();
        break;
      case 'confirm.request':
        showConfirm(d);
        break;
      case 'confirm.expired':
        clearConfirm();
        break;
      case 'task.done': {
        state.runState = 'idle';
        setHandover(false);
        renderRunState();
        const elapsed = state.taskStartedAt ? ((performance.now() - state.taskStartedAt) / 1000).toFixed(1) + 's' : '';
        const isErr = d.status === 'error' || d.status === 'stuck';
        showResultCard({
          title: isErr ? 'Stopped' : d.status === 'asked' ? 'Needs input' : 'Done',
          text: d.summary || 'Completed.',
          status: isErr ? 'error' : d.status === 'asked' ? 'paused' : 'ok',
          meta: elapsed,
        });
        setTimeout(() => {
          if (state.runState === 'idle') window.nimbus.sendOverlay({ type: 'cursor_hide' });
        }, 2200);
        break;
      }
      case 'live.state':
        state.liveState = d.state || 'disconnected';
        renderRunState();
        if (state.liveState === 'connecting') {
          setActivity('Connecting live voice…', 'paused');
        } else if (state.liveState === 'connected') {
          setActivity('Listening · Speak naturally', 'ok', 'ChatGPT Plan');
        } else if (state.liveState === 'error') {
          showResultCard({ title: 'Voice error', text: d.message || 'Live voice unavailable.', status: 'error' });
          closeWebRTC();
        } else {
          closeWebRTC();
          setActivity('');
        }
        break;
      case 'transcript':
        if (d.text && state.liveState === 'connected') {
          const prefix = d.role === 'user' ? 'You: ' : 'Nimbus: ';
          setActivity(prefix + d.text, 'ok');
        }
        break;
      case 'webrtc.create_offer':
        createWebRTCOffer();
        break;
      case 'webrtc.answer':
        applyWebRTCAnswer(d.sdp);
        break;
      case 'webrtc.send_event':
        sendWebRTCEvent(d.event);
        break;
      case 'webrtc.close':
        closeWebRTC();
        break;
      case 'error':
        showResultCard({ title: 'Error', text: d.message || 'Something went wrong.', status: 'error' });
        break;
    }
  };

  ws.onclose = () => {
    state.connected = false;
    closeWebRTC();
  };
}

// =========================================================== UI Interactions
function submitPrompt() {
  const text = els.promptInput.value.trim();
  if (!text) return;
  els.promptInput.value = '';
  hideResultCard();
  setHandover(false);
  sendBridge('task.start', { text, mode: state.settings.mode });
}

function stopEverything() {
  clearConfirm();
  setHandover(false);
  sendBridge('task.stop');
  if (state.liveState !== 'disconnected') sendBridge('live.stop');
  window.nimbus.sendOverlay({ type: 'clear' });
}

els.btnAction.addEventListener('click', () => {
  const busy = state.runState === 'thinking' || state.runState === 'acting';
  if (busy) stopEverything();
  else submitPrompt();
});

els.promptInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submitPrompt();
  }
});

els.btnMode.addEventListener('click', () => {
  const idx = MODES.indexOf(state.settings.mode);
  const next = MODES[(idx + 1) % MODES.length];
  state.settings.mode = next;
  renderMode();
  sendBridge('settings.update', { mode: next });
});

els.btnVoice.addEventListener('click', () => {
  if (state.liveState === 'disconnected') sendBridge('live.start');
  else sendBridge('live.stop');
});

els.btnResume.addEventListener('click', () => {
  setHandover(false);
  sendBridge('task.resume');
});

els.btnHandoverStop.addEventListener('click', () => stopEverything());

els.btnSettings.addEventListener('click', () => {
  state.settingsOpen = !state.settingsOpen;
  els.settingsPanel.classList.toggle('hidden', !state.settingsOpen);
  els.btnSettings.classList.toggle('active', state.settingsOpen);
  syncWindowHeight();
});

els.btnCloseSettings.addEventListener('click', () => {
  state.settingsOpen = false;
  els.settingsPanel.classList.add('hidden');
  els.btnSettings.classList.remove('active');
  syncWindowHeight();
});

const keysDisclosure = els.settingsPanel.querySelector('details');
if (keysDisclosure) keysDisclosure.addEventListener('toggle', syncWindowHeight);

document.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.settings.speed = btn.dataset.speed;
  });
});

async function triggerUpdate() {
  if (els.btnUpdate) {
    els.btnUpdate.disabled = true;
    els.btnUpdate.textContent = 'Checking…';
  }
  try {
    const res = await window.nimbus.checkUpdate();
    if (res.status === 'updated') {
      showResultCard({ title: 'Updating Nimbus', text: res.message, status: 'ok' });
    } else if (res.status === 'up-to-date') {
      showResultCard({ title: 'Nimbus is up to date', text: res.message, status: 'ok' });
    } else {
      showResultCard({ title: 'Update failed', text: res.message || 'Unknown error.', status: 'error' });
    }
  } catch (err) {
    showResultCard({ title: 'Update failed', text: err.message || String(err), status: 'error' });
  } finally {
    if (els.btnUpdate) {
      els.btnUpdate.disabled = false;
      els.btnUpdate.textContent = 'Update';
    }
  }
}

if (els.btnUpdate) {
  els.btnUpdate.addEventListener('click', triggerUpdate);
}

els.btnClearMem.addEventListener('click', () => {
  sendBridge('history.clear');
  hideResultCard();
  els.btnClearMem.textContent = 'Cleared';
  setTimeout(() => { els.btnClearMem.textContent = 'Reset'; }, 1200);
});

els.btnSaveSettings.addEventListener('click', () => {
  const patch = {
    provider: els.selProvider.value,
    language: els.selLanguage.value,
    speed: state.settings.speed,
    yolo_mode: els.chkYolo.checked,
    confirm_risky: !els.chkYolo.checked,
  };
  if (els.keyOpenai.value.trim()) patch.openai_api_key = els.keyOpenai.value.trim();
  if (els.keyGemini.value.trim()) patch.gemini_api_key = els.keyGemini.value.trim();
  if (els.keyAnthropic.value.trim()) patch.anthropic_api_key = els.keyAnthropic.value.trim();
  if (els.keyOpenrouter.value.trim()) patch.openrouter_api_key = els.keyOpenrouter.value.trim();
  sendBridge('settings.update', patch);
  els.keyOpenai.value = '';
  els.keyGemini.value = '';
  els.keyAnthropic.value = '';
  els.keyOpenrouter.value = '';
  state.settingsOpen = false;
  els.settingsPanel.classList.add('hidden');
  els.btnSettings.classList.remove('active');
  syncWindowHeight();
});

els.btnQuit.addEventListener('click', () => window.nimbus.quitApp());
els.btnConfirmAllow.addEventListener('click', () => replyConfirm(true));
els.btnConfirmDeny.addEventListener('click', () => replyConfirm(false));
els.btnCloseResult.addEventListener('click', () => hideResultCard());
els.btnCopyResult.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(els.resultBody.textContent || '');
    const oldMeta = els.resultMeta.textContent;
    els.resultMeta.textContent = 'Copied';
    setTimeout(() => { els.resultMeta.textContent = oldMeta; }, 1200);
  } catch {}
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (state.confirmId) {
      replyConfirm(false);
      return;
    }
    const now = performance.now();
    if (now - state.lastEscAt < 900) {
      stopEverything();
      state.lastEscAt = 0;
    } else {
      state.lastEscAt = now;
      if (state.settingsOpen) {
        state.settingsOpen = false;
        els.settingsPanel.classList.add('hidden');
        els.btnSettings.classList.remove('active');
        syncWindowHeight();
      } else if (!els.resultCard.classList.contains('hidden')) {
        hideResultCard();
      } else {
        window.nimbus.sendOverlay({ type: 'clear' });
      }
    }
  }
});

window.nimbus.onFocusInput(() => els.promptInput.focus());
window.nimbus.onHotkeyStop(() => stopEverything());
window.nimbus.onTriggerUpdate(() => triggerUpdate());

window.__capturePanel = (panel) => {
  if (panel === 'settings') {
    state.settingsOpen = true;
    els.settingsPanel.classList.remove('hidden');
    els.btnSettings.classList.add('active');
    syncWindowHeight();
  } else if (panel === 'result') {
    showResultCard({
      title: 'Done',
      meta: '3.6s',
      status: 'ok',
      text: 'Popup ditutup, tab Seller Shopee dibuka, dan rekomendasi optimasi kunjungan iklan sudah diringkas.',
    });
  } else if (panel === 'handover') {
    state.runState = 'paused';
    renderRunState();
    setHandover(true);
  } else if (panel === 'live') {
    state.liveState = 'connected';
    state.runState = 'acting';
    renderRunState();
    setActivity('Listening · Speak naturally', 'ok', 'ChatGPT Plan');
  }
};

renderMode();
renderRunState();
startOrbLoop();
syncWindowHeight();
connectBridge();
