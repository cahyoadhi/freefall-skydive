'use strict';

const MODES = ['dry-run', 'drive', 'guide'];
const MODE_LABELS = { 'dry-run': 'Dry-run', drive: 'Drive', guide: 'Guide' };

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
  waveCanvas: document.getElementById('wave-canvas'),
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

function syncWindowHeight() {
  requestAnimationFrame(() => {
    let visible = 0;
    let total = 48; // top + bottom padding and soft shadow breathing room
    for (const child of els.shell.children) {
      if (!child.classList.contains('hidden')) {
        total += Math.ceil(child.getBoundingClientRect().height);
        visible += 1;
      }
    }
    if (visible > 1) total += (visible - 1) * 8;
    window.skydive.resizeBar(640, Math.max(106, total));
  });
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
  const m = state.settings.mode || 'dry-run';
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

  els.btnVoice.classList.remove('connecting', 'connected');
  if (state.liveState === 'connecting') els.btnVoice.classList.add('connecting');
  if (state.liveState === 'connected') els.btnVoice.classList.add('connected');

  window.skydive.sendOverlay({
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
  els.envFootnote.textContent = `${shortcut} to summon · Esc ×2 emergency stop`;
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

  const totalMs = (data.timeout_s || 15) * 1000;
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
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    state.micStream = stream;

    // Live audio analyser for the Skydive waveform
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
        const parsed = JSON.parse(ev.data);
        sendBridge('webrtc.event', { event: parsed });
      } catch {}
    };
    dc.onclose = () => {
      if (state.liveState === 'connected') {
        sendBridge('live.stop');
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    // Wait briefly for ICE gathering so SDP carries local candidates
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

// =================================================== Live Waveform Animation
function startWaveformLoop() {
  const ctx = els.waveCanvas.getContext('2d');
  const bars = 5;
  const w = els.waveCanvas.width;
  const h = els.waveCanvas.height;

  const draw = (t) => {
    ctx.clearRect(0, 0, w, h);
    let levels = [0.22, 0.42, 0.62, 0.42, 0.22];

    if (state.liveState === 'connected' && state.analyser && state.waveData) {
      state.analyser.getByteFrequencyData(state.waveData);
      levels = [];
      for (let i = 0; i < bars; i++) {
        const v = state.waveData[i * 2 + 1] / 255;
        levels.push(Math.max(0.18, Math.min(1, v * 1.45 + 0.14 * Math.sin(t / 180 + i))));
      }
    } else if (state.liveState === 'connecting' || state.runState === 'thinking' || state.runState === 'acting') {
      levels = [];
      for (let i = 0; i < bars; i++) {
        levels.push(0.28 + 0.48 * (0.5 + 0.5 * Math.sin(t / 160 + i * 0.9)));
      }
    }

    const color =
      state.liveState === 'connected'
        ? '#10A37F'
        : state.liveState === 'connecting'
        ? '#F59E0B'
        : state.runState === 'acting' || state.runState === 'thinking'
        ? '#38BDF8'
        : '#D1D5DF';

    ctx.fillStyle = color;
    const barW = 2.6;
    const gap = 3.2;
    const totalW = bars * barW + (bars - 1) * gap;
    const startX = (w - totalW) / 2;

    for (let i = 0; i < bars; i++) {
      const bh = Math.max(4, levels[i] * (h - 6));
      const x = startX + i * (barW + gap);
      const y = (h - bh) / 2;
      ctx.beginPath();
      ctx.roundRect(x, y, barW, bh, 1.4);
      ctx.fill();
    }
    requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);
}

// ====================================================== Bridge WebSocket Loop
async function connectBridge() {
  const info = await window.skydive.getBridgeInfo();
  if (!info || info.error) {
    setActivity(info?.error || 'Bridge failed to start', 'error');
    return;
  }

  const ws = new WebSocket(info.wsUrl);
  state.ws = ws;

  ws.onopen = () => {
    state.connected = true;
    sendBridge('hello');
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
        setActivity('Settings saved', 'ok');
        setTimeout(() => {
          if (state.runState === 'idle' && state.liveState === 'disconnected') setActivity('');
        }, 1800);
        break;
      case 'state':
        state.runState = d.state || 'idle';
        renderRunState();
        if (d.state === 'thinking') {
          state.taskStartedAt = performance.now();
          hideResultCard();
          if (state.liveState !== 'connected') setActivity('');
        } else if (d.state === 'acting') {
          if (state.liveState !== 'connected') setActivity('');
        } else if (d.state === 'paused') {
          setActivity(d.message || 'Handed back to you', 'paused');
        } else if (d.message && d.error) {
          showResultCard({ title: 'Could not finish', text: d.message, status: 'error' });
        }
        break;
      case 'step':
        // Hide noisy step-by-step progress text; show only final result.
        break;
      case 'cursor':
        window.skydive.sendOverlay({ type: 'cursor', ...d });
        break;
      case 'draw':
        window.skydive.sendOverlay({ type: 'draw', ...d });
        break;
      case 'action_badge':
        window.skydive.sendOverlay({ type: 'action_badge', ...d });
        break;
      case 'overlay.clear':
        window.skydive.sendOverlay({ type: 'clear' });
        break;
      case 'bar.blur':
        els.promptInput.blur();
        if (window.skydive.blurBar) window.skydive.blurBar();
        break;
      case 'confirm.request':
        showConfirm(d);
        break;
      case 'confirm.expired':
        clearConfirm();
        break;
      case 'task.done': {
        state.runState = 'idle';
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
          if (state.runState === 'idle') window.skydive.sendOverlay({ type: 'cursor_hide' });
        }, 2500);
        break;
      }
      case 'live.state':
        state.liveState = d.state || 'disconnected';
        renderRunState();
        if (state.liveState === 'connecting') {
          setActivity('Connecting Live Voice via Codex WebRTC…', 'paused');
        } else if (state.liveState === 'connected') {
          setActivity('Live Voice active · Speak naturally', 'ok', 'ChatGPT Plan');
        } else if (state.liveState === 'error') {
          setActivity(d.message || 'Live voice error', 'error');
          closeWebRTC();
        } else {
          closeWebRTC();
          if (state.runState === 'idle') setActivity('');
        }
        break;
      case 'transcript':
        if (d.text) {
          const prefix = d.role === 'user' ? 'You: ' : 'Skydive: ';
          setActivity(prefix + d.text, state.liveState === 'connected' ? 'ok' : 'acting');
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
  sendBridge('task.start', { text, mode: state.settings.mode });
}

function stopEverything() {
  clearConfirm();
  sendBridge('task.stop');
  if (state.liveState !== 'disconnected') {
    sendBridge('live.stop');
  }
  window.skydive.sendOverlay({ type: 'clear' });
}

els.btnAction.addEventListener('click', () => {
  const busy = state.runState === 'thinking' || state.runState === 'acting';
  if (busy) {
    stopEverything();
  } else {
    submitPrompt();
  }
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
  if (state.liveState === 'disconnected') {
    sendBridge('live.start');
  } else {
    sendBridge('live.stop');
  }
});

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
if (keysDisclosure) {
  keysDisclosure.addEventListener('toggle', syncWindowHeight);
}

document.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.settings.speed = btn.dataset.speed;
  });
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

els.btnQuit.addEventListener('click', () => window.skydive.quitApp());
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
        window.skydive.sendOverlay({ type: 'clear' });
      }
    }
  }
});

window.skydive.onFocusInput(() => {
  els.promptInput.focus();
});

window.skydive.onHotkeyStop(() => {
  stopEverything();
});

// Hook for automated visual inspection screenshots
window.__capturePanel = (panel) => {
  if (panel === 'settings') {
    state.settingsOpen = true;
    els.settingsPanel.classList.remove('hidden');
    els.btnSettings.classList.add('active');
    setActivity('Live Voice ready · Speak or type a command', 'ok', 'ChatGPT Plan');
    syncWindowHeight();
  } else if (panel === 'confirm') {
    showConfirm({
      id: 'preview',
      command: 'click 920 640 — Send email to team@company.com',
      reason: 'Sending external messages always pauses for your confirmation.',
      timeout_s: 15,
    });
  } else if (panel === 'result') {
    showResultCard({
      title: 'Done',
      meta: '4.2s',
      status: 'ok',
      text: 'Chrome yang sudah terbuka langsung difokuskan, tab baru dibuka, dan halaman tattabisnis sudah tampil siap dipakai.',
    });
  } else if (panel === 'live') {
    state.liveState = 'connected';
    state.runState = 'acting';
    state.settings.mode = 'drive';
    renderMode();
    renderRunState();
    setActivity('Skydive: Opening browser and searching flights…', 'acting', 'ChatGPT Plan');
  }
};

renderMode();
renderRunState();
startWaveformLoop();
syncWindowHeight();
connectBridge();
