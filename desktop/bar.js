'use strict';

const pad = Number(new URLSearchParams(window.location.search).get('pad') || '0');
document.documentElement.style.setProperty('--dwm-pad', `${pad}px`);

const MODES = ['drive', 'guide', 'dry-run'];
const MODE_LABELS = { drive: 'Drive', guide: 'Guide', 'dry-run': 'Dry-run' };

const state = {
  ws: null,
  connected: false,
  runState: 'idle',
  liveState: 'disconnected',
  settings: {
    provider: 'chatgpt:default',
    mode: 'drive',
    speed: 'fast',
    language: '',
    voice: '',
    speak_replies: true,
    yolo_mode: true,
    confirm_risky: false,
  },
  env: null,
  voices: { loading: true, available: false, selected: '', voices: [] },
  ttsBlobUrl: null,
  taskStartedAt: 0,
  lastEscAt: 0,
  pc: null,
  dc: null,
  micStream: null,
  audioCtx: null,
  analyser: null,
  waveData: null,
};

const els = {
  pill: document.getElementById('pill'),
  btnVoice: document.getElementById('btn-voice'),
  orbCanvas: document.getElementById('orb-canvas'),
  promptInput: document.getElementById('prompt-input'),
  btnMode: document.getElementById('btn-mode'),
  modeLabel: document.getElementById('mode-label'),
  btnAction: document.getElementById('btn-action'),
  icoSend: document.getElementById('ico-send'),
  icoStop: document.getElementById('ico-stop'),
  btnCard: document.getElementById('btn-card'),
  btnSettings: document.getElementById('btn-settings'),
  remoteAudio: document.getElementById('remote-audio'),
  ttsAudio: document.getElementById('tts-audio'),
};

function stopTtsAudio() {
  if (els.ttsAudio) {
    try {
      els.ttsAudio.pause();
      els.ttsAudio.currentTime = 0;
      els.ttsAudio.removeAttribute('src');
    } catch {}
  }
  if (state.ttsBlobUrl) {
    try { URL.revokeObjectURL(state.ttsBlobUrl); } catch {}
    state.ttsBlobUrl = null;
  }
}

function playTtsBase64(b64, mime = 'audio/mpeg') {
  stopTtsAudio();
  if (!b64 || !els.ttsAudio) return;
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: mime });
    state.ttsBlobUrl = URL.createObjectURL(blob);
    els.ttsAudio.src = state.ttsBlobUrl;
    els.ttsAudio.play().catch(() => {});
  } catch {}
}

function sendBridge(type, data = {}) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type, data }));
  }
}

function renderMode() {
  const m = state.settings.mode || 'drive';
  els.btnMode.className = 'mode-pill ' + m;
  els.modeLabel.textContent = MODE_LABELS[m] || m;
}

function renderRunState() {
  const busy = state.runState === 'thinking' || state.runState === 'acting' || state.runState === 'verifying';
  els.pill.dataset.state = state.runState;
  els.pill.dataset.live = state.liveState;
  els.btnAction.classList.toggle('stop', busy);
  els.icoSend.classList.toggle('hidden', busy);
  els.icoStop.classList.toggle('hidden', !busy);
  els.btnAction.title = busy ? 'Stop (Esc ×2)' : 'Run (Enter)';
  els.promptInput.placeholder = state.runState === 'verifying' ? 'Checking the result…' : busy ? 'Steer Nimbus mid-task…' : 'Ask Nimbus anything…';

  window.nimbus.sendOverlay({
    type: 'peek',
    active: busy,
    mode: state.liveState === 'connected' ? 'live' : state.settings.mode,
  });
}

// ============================================== Chromium WebRTC (Codex v3)
async function closeWebRTC() {
  if (state.dc) { try { state.dc.close(); } catch {} state.dc = null; }
  if (state.pc) { try { state.pc.close(); } catch {} state.pc = null; }
  if (state.micStream) { state.micStream.getTracks().forEach((t) => t.stop()); state.micStream = null; }
  if (state.audioCtx) { try { await state.audioCtx.close(); } catch {} state.audioCtx = null; state.analyser = null; state.waveData = null; }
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
      try { sendBridge('webrtc.event', { event: JSON.parse(ev.data) }); } catch {}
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
        if (pc.iceGatheringState === 'complete') { clearTimeout(timeout); resolve(); }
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
  try { await state.pc.setRemoteDescription({ type: 'answer', sdp }); } catch {}
}

function sendWebRTCEvent(ev) {
  if (state.dc && state.dc.readyState === 'open') state.dc.send(JSON.stringify(ev));
}

// ============================================== Freefall-style companion drop renderer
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

    let amp = 0;
    if (state.liveState === 'connected' && state.analyser && state.waveData) {
      state.analyser.getByteFrequencyData(state.waveData);
      let sum = 0;
      for (let i = 1; i < 10; i++) sum += state.waveData[i];
      amp = Math.min(1, sum / (9 * 175));
    }

    const busy = state.runState === 'thinking' || state.runState === 'acting' || state.runState === 'verifying';
    const live = state.liveState === 'connected';
    const connecting = state.liveState === 'connecting';
    const paused = state.runState === 'paused';
    const baseR = 16.5 + (live ? amp * 2.2 : busy ? Math.sin(t * 3.8) * 0.9 : Math.sin(t * 1.4) * 0.35);

    if (live || busy || connecting) {
      const halo = ctx.createRadialGradient(cx, cy, baseR * 0.6, cx, cy, baseR + 3.2);
      halo.addColorStop(0, live ? 'rgba(56,201,139,0.4)' : connecting ? 'rgba(255,187,46,0.35)' : 'rgba(255,114,70,0.38)');
      halo.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(cx, cy, baseR + 3.2, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.save();
    // The diagonal teardrop is the visual anchor of Freefall's companion.
    ctx.translate(cx, cy);
    ctx.rotate(-0.18);
    ctx.beginPath();
    ctx.moveTo(-13, -13);
    ctx.lineTo(4.8, -8.0);
    ctx.arc(0, 0, 10.5, -1.12, 1.62, false);
    ctx.closePath();
    ctx.clip();
    ctx.translate(-cx, -cy);

    const g = ctx.createRadialGradient(cx - 5 + Math.cos(t * 1.3) * 2.2, cy - 5 + Math.sin(t * 1.1) * 2.2, 2, cx, cy, baseR * 1.15);
    if (live) {
      g.addColorStop(0, '#FFE1D6'); g.addColorStop(0.42, '#38C98B'); g.addColorStop(1, '#126044');
    } else if (connecting || paused) {
      g.addColorStop(0, '#FFE9A8'); g.addColorStop(0.48, '#FFBB2E'); g.addColorStop(1, '#8B4E08');
    } else if (busy) {
      g.addColorStop(0, '#FFD8CA'); g.addColorStop(0.42, '#FF7246'); g.addColorStop(1, '#A52E16');
    } else {
      g.addColorStop(0, '#FFC5B1'); g.addColorStop(0.45, '#FF7246'); g.addColorStop(1, '#9E321B');
    }
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);

    const speed = busy ? 2.6 : live ? 1.9 + amp * 2.4 : 0.7;
    const lx = cx + Math.cos(t * speed) * 6;
    const ly = cy + Math.sin(t * speed * 1.25) * 6;
    const lobe = ctx.createRadialGradient(lx, ly, 1, lx, ly, baseR * 0.85);
    lobe.addColorStop(0, live ? 'rgba(209,250,229,0.72)' : busy ? 'rgba(186,230,253,0.78)' : 'rgba(255,255,255,0.42)');
    lobe.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = lobe;
    ctx.fillRect(0, 0, size, size);

    if (paused || state.runState === 'error') {
      ctx.fillStyle = 'rgba(255,255,255,0.95)';
      ctx.fillRect(cx - 4.5, cy - 5, 2.4, 10);
      ctx.fillRect(cx + 2.1, cy - 5, 2.4, 10);
    } else if (state.runState === 'done') {
      ctx.strokeStyle = 'rgba(255,255,255,0.95)';
      ctx.lineWidth = 2.2;
      ctx.beginPath(); ctx.moveTo(cx - 5, cy); ctx.lineTo(cx - 1, cy + 4); ctx.lineTo(cx + 6, cy - 5); ctx.stroke();
    }
    ctx.restore();

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(-0.18);
    ctx.translate(-cx, -cy);
    ctx.strokeStyle = 'rgba(255,255,255,0.72)';
    ctx.lineWidth = 1.15;
    ctx.beginPath();
    ctx.moveTo(cx - 13, cy - 13);
    ctx.lineTo(cx + 4.8, cy - 8);
    ctx.arc(cx, cy, 10.5, -1.12, 1.62, false);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
    requestAnimationFrame(render);
  };
  requestAnimationFrame(render);
}

// ====================================================== Bridge WebSocket Loop
async function connectBridge() {
  const info = await window.nimbus.getBridgeInfo();
  if (!info || info.error) {
    window.nimbus.sendCard({ type: 'error', message: info?.error || 'Nimbus bridge failed to start.', autoShow: true });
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
        renderMode();
        renderRunState();
        window.nimbus.syncSettings({ env: state.env, settings: state.settings, voices: state.voices });
        window.nimbus.sendCard({ type: 'meta', provider: state.settings.provider, speak_replies: state.settings.speak_replies !== false });
        break;
      case 'voices.list':
        state.voices = {
          loading: false,
          available: Boolean(d.available),
          selected: d.selected || '',
          voices: Array.isArray(d.voices) ? d.voices : [],
          error: d.error || '',
        };
        if (state.voices.selected) state.settings.voice = state.voices.selected;
        window.nimbus.syncSettings({ env: state.env, settings: state.settings, voices: state.voices });
        break;
      case 'settings.saved':
        state.settings = { ...state.settings, ...(d.settings || {}) };
        renderMode();
        if (state.settings.speak_replies === false) stopTtsAudio();
        window.nimbus.syncSettings({ env: state.env, settings: state.settings, voices: state.voices });
        window.nimbus.sendCard({ type: 'meta', provider: state.settings.provider, speak_replies: state.settings.speak_replies !== false });
        break;
      case 'tts.audio':
        if (state.settings.speak_replies !== false && state.liveState !== 'connected') {
          playTtsBase64(d.audio_b64, d.mime || 'audio/mpeg');
        }
        break;
      case 'tts.stop':
        stopTtsAudio();
        break;
      case 'state':
        state.runState = d.state || 'idle';
        renderRunState();
        if (d.state === 'thinking') {
          state.taskStartedAt = performance.now();
          window.nimbus.setTaskRunning(true);
          window.nimbus.sendCard({ type: 'task.start', task: d.task || '', provider: d.provider || state.settings.provider });
        } else if (d.state === 'paused') {
          window.nimbus.setTaskRunning(false);
          window.nimbus.sendCard({ type: 'handover', active: true, autoShow: true });
        } else if (d.state === 'acting') {
          window.nimbus.setTaskRunning(true);
          window.nimbus.sendCard({ type: 'handover', active: false, state: 'acting' });
        } else if (d.state === 'idle') {
          window.nimbus.setTaskRunning(false);
          window.nimbus.sendCard({ type: 'handover', active: false, state: 'idle' });
        }
        break;
      case 'step':
        if (d.phase === 'verifying') {
          state.runState = 'verifying';
          renderRunState();
        }
        break;
      case 'ui.hide':
        els.promptInput.blur();
        window.nimbus.setTaskRunning(true);
        break;
      case 'ui.show':
        window.nimbus.setTaskRunning(false);
        break;
      case 'cursor':
        window.nimbus.sendOverlay({ type: 'cursor', ...d });
        break;
      case 'draw':
        window.nimbus.sendOverlay({ type: 'draw', ...d });
        break;
      case 'overlay.clear':
        window.nimbus.sendOverlay({ type: 'clear' });
        break;
      case 'bar.blur':
        els.promptInput.blur();
        window.nimbus.blurBar();
        break;
      case 'confirm.request':
        window.nimbus.setTaskRunning(false);
        window.nimbus.sendCard({ type: 'confirm.request', ...d, autoShow: true });
        break;
      case 'confirm.expired':
        window.nimbus.sendCard({ type: 'confirm.expired', id: d.id });
        break;
      case 'task.done': {
        state.runState = 'idle';
        renderRunState();
        window.nimbus.setTaskRunning(false);
        const elapsed = state.taskStartedAt ? ((performance.now() - state.taskStartedAt) / 1000).toFixed(1) + 's' : '';
        window.nimbus.sendCard({
          type: 'task.done',
          status: d.status || 'done',
          summary: d.summary || 'Completed.',
          elapsed,
          autoShow: true,
        });
        setTimeout(() => {
          if (state.runState === 'idle') window.nimbus.sendOverlay({ type: 'cursor_hide' });
        }, 2200);
        break;
      }
      case 'live.state':
        state.liveState = d.state || 'disconnected';
        renderRunState();
        window.nimbus.sendCard({
          type: 'live.state',
          state: state.liveState,
          message: d.message || '',
          autoShow: state.liveState === 'connected' || state.liveState === 'error',
        });
        if (state.liveState === 'error' || state.liveState === 'disconnected') closeWebRTC();
        break;
      case 'transcript':
        if (d.text) window.nimbus.sendCard({ type: 'transcript', role: d.role, text: d.text, final: d.final });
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
        window.nimbus.setTaskRunning(false);
        window.nimbus.sendCard({ type: 'error', message: d.message || 'Something went wrong.', autoShow: true });
        break;
    }
  };

  ws.onclose = () => {
    state.connected = false;
    window.nimbus.setTaskRunning(false);
    closeWebRTC();
  };
}

// =========================================================== UI Interactions
function submitPrompt(overrideText) {
  const text = (typeof overrideText === 'string' ? overrideText : els.promptInput.value).trim();
  if (!text) return;
  if (typeof overrideText !== 'string') els.promptInput.value = '';
  stopTtsAudio();
  window.nimbus.setTaskRunning(true);
  sendBridge('task.start', { text, mode: state.settings.mode });
}

function stopEverything() {
  stopTtsAudio();
  sendBridge('task.stop');
  if (state.liveState !== 'disconnected') sendBridge('live.stop');
  window.nimbus.setTaskRunning(false);
  window.nimbus.sendOverlay({ type: 'clear' });
  window.nimbus.sendCard({ type: 'handover', active: false, state: 'idle' });
}

els.btnAction.addEventListener('click', () => {
  const busy = state.runState === 'thinking' || state.runState === 'acting' || state.runState === 'verifying';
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

els.btnCard.addEventListener('click', () => window.nimbus.toggleCard());
els.btnSettings.addEventListener('click', () => {
  window.nimbus.toggleSettings();
  if (!state.voices.voices.length) sendBridge('voices.list');
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const now = performance.now();
    if (now - state.lastEscAt < 900) {
      stopEverything();
      state.lastEscAt = 0;
    } else {
      state.lastEscAt = now;
      window.nimbus.sendOverlay({ type: 'clear' });
    }
  }
});

// Actions coming from Separate Summary Card or Settings Window
window.nimbus.onBarAction((msg) => {
  if (!msg || !msg.type) return;
  if (msg.type === 'settings.update') sendBridge('settings.update', msg.data || {});
  else if (msg.type === 'history.clear') sendBridge('history.clear');
  else if (msg.type === 'confirm.reply') sendBridge('confirm.reply', msg.data || {});
  else if (msg.type === 'task.resume') sendBridge('task.resume');
  else if (msg.type === 'task.stop') stopEverything();
  else if (msg.type === 'task.start') submitPrompt(msg.text || '');
  else if (msg.type === 'settings.request') {
    window.nimbus.syncSettings({ env: state.env, settings: state.settings, voices: state.voices });
    if (!state.voices.voices.length) sendBridge('voices.list');
  }
});

window.nimbus.onFocusInput(() => els.promptInput.focus());
window.nimbus.onHotkeyStop(() => stopEverything());

window.__captureLive = () => {
  state.liveState = 'connected';
  state.runState = 'acting';
  renderRunState();
};

renderMode();
renderRunState();
startOrbLoop();
connectBridge();
