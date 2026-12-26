'use strict';

const pad = Number(new URLSearchParams(window.location.search).get('pad') || '0');
document.documentElement.style.setProperty('--dwm-pad', `${pad}px`);

const CORE_FEMALE_IDS = ['juniper', 'maple', 'breeze', 'glimmer', 'vale', 'viola'];
const CORE_MALE_IDS = ['cove', 'orbit', 'ember', 'fathom', 'rio'];

const ACCENT_SHORT = {
  'English (United States)': 'US',
  'English (United Kingdom)': 'UK',
  'English (Australia)': 'AU',
  'English (India)': 'India',
  'English (Ireland)': 'Ireland',
};

const els = {
  codexBadge: document.getElementById('codex-badge'),
  selProvider: document.getElementById('sel-provider'),
  selLanguage: document.getElementById('sel-language'),
  selVoice: document.getElementById('sel-voice'),
  voiceMeta: document.getElementById('voice-meta'),
  btnVoicePreview: document.getElementById('btn-voice-preview'),
  icoPlay: document.getElementById('ico-play'),
  icoStop: document.getElementById('ico-stop'),
  voicePreviewLabel: document.getElementById('voice-preview-label'),
  voicePreviewAudio: document.getElementById('voice-preview-audio'),
  chkYolo: document.getElementById('chk-yolo'),
  chkSpeakReplies: document.getElementById('chk-speak-replies'),
  keyOpenai: document.getElementById('key-openai'),
  keyGemini: document.getElementById('key-gemini'),
  keyAnthropic: document.getElementById('key-anthropic'),
  keyOpenrouter: document.getElementById('key-openrouter'),
  keyAdhrouter: document.getElementById('key-adhrouter'),
  updateStatus: document.getElementById('update-status'),
  btnUpdate: document.getElementById('btn-update'),
  btnQuit: document.getElementById('btn-quit'),
  btnSave: document.getElementById('btn-save'),
  btnClose: document.getElementById('btn-close'),
};

let currentSpeed = 'fast';
let voicesById = new Map();
let userPickedVoice = false;
let isPreviewPlaying = false;

function classifyVoice(v) {
  const id = (v.voice || '').toLowerCase();
  const desc = (v.description || '').toLowerCase();
  if (CORE_FEMALE_IDS.includes(id) || /\bfemale\b/.test(desc)) return 'female';
  if (CORE_MALE_IDS.includes(id) || /\bmale\b/.test(desc)) return 'male';
  return 'other';
}

function voiceRank(v, group) {
  const id = (v.voice || '').toLowerCase();
  const list = group === 'female' ? CORE_FEMALE_IDS : group === 'male' ? CORE_MALE_IDS : [];
  const idx = list.indexOf(id);
  return idx === -1 ? 100 : idx;
}

function formatVoiceLabel(v) {
  const name = v.name || v.voice;
  const desc = (v.description || '').trim();
  const accent = ACCENT_SHORT[v.accent] || (v.accent || '').trim();
  const isGenericGenderDesc = /\b(female|male)\b/i.test(desc);
  if (desc && !isGenericGenderDesc) {
    return accent ? `${name} — ${desc} (${accent})` : `${name} — ${desc}`;
  }
  return accent ? `${name} — ${accent}` : name;
}

function setPreviewUi(playing) {
  isPreviewPlaying = playing;
  els.btnVoicePreview.classList.toggle('playing', playing);
  els.icoPlay.classList.toggle('hidden', playing);
  els.icoStop.classList.toggle('hidden', !playing);
  els.voicePreviewLabel.textContent = playing ? 'Stop' : 'Preview';
  els.btnVoicePreview.title = playing ? 'Stop preview' : 'Preview selected voice';
}

function stopPreview() {
  const audio = els.voicePreviewAudio;
  try {
    audio.pause();
    audio.currentTime = 0;
  } catch {}
  setPreviewUi(false);
}

function syncPreviewButton() {
  const selected = voicesById.get(els.selVoice.value);
  els.btnVoicePreview.disabled = !(selected && selected.previewUrl);
}

function renderVoices(voicesPayload, fallbackVoice) {
  if (!voicesPayload || voicesPayload.loading) {
    els.selVoice.innerHTML = '<option value="">Loading ChatGPT voices…</option>';
    els.selVoice.disabled = true;
    els.btnVoicePreview.disabled = true;
    els.voiceMeta.textContent = 'Orb voice mode · 0 API key';
    return;
  }

  const list = Array.isArray(voicesPayload.voices) ? voicesPayload.voices : [];
  if (!voicesPayload.available || list.length === 0) {
    els.selVoice.innerHTML = '<option value="">Sign in with Codex to pick a voice</option>';
    els.selVoice.disabled = true;
    els.btnVoicePreview.disabled = true;
    els.voiceMeta.textContent = 'Requires Codex ChatGPT login';
    return;
  }

  const prevSelected = userPickedVoice ? els.selVoice.value : '';
  voicesById = new Map();
  const groups = { female: [], male: [], other: [] };

  for (const item of list) {
    if (!item || !item.voice) continue;
    voicesById.set(item.voice, item);
    groups[classifyVoice(item)].push(item);
  }

  for (const key of Object.keys(groups)) {
    groups[key].sort((a, b) => {
      const ra = voiceRank(a, key);
      const rb = voiceRank(b, key);
      if (ra !== rb) return ra - rb;
      return (a.name || a.voice).localeCompare(b.name || b.voice);
    });
  }

  els.selVoice.innerHTML = '';
  const sections = [
    ['female', `Female Voices (${groups.female.length})`],
    ['male', `Male Voices (${groups.male.length})`],
    ['other', `Other Voices (${groups.other.length})`],
  ];

  for (const [key, label] of sections) {
    if (!groups[key].length) continue;
    const og = document.createElement('optgroup');
    og.label = label;
    for (const v of groups[key]) {
      const opt = document.createElement('option');
      opt.value = v.voice;
      opt.textContent = formatVoiceLabel(v);
      og.appendChild(opt);
    }
    els.selVoice.appendChild(og);
  }

  const targetVoice =
    (prevSelected && voicesById.has(prevSelected) && prevSelected) ||
    (voicesPayload.selected && voicesById.has(voicesPayload.selected) && voicesPayload.selected) ||
    (fallbackVoice && voicesById.has(fallbackVoice) && fallbackVoice) ||
    list[0].voice;

  els.selVoice.value = targetVoice;
  els.selVoice.disabled = false;
  els.voiceMeta.textContent = `${list.length} ChatGPT voices · 0 API key`;
  syncPreviewButton();
}

function applySync({ env, settings, voices }) {
  if (env) {
    const sc = env.platform === 'macos' ? '⌥Space' : 'Alt+Space';
    els.updateStatus.textContent = `${sc} summon · Esc ×2 stop`;
    if (env.codex_found && env.codex_status === 'chatgpt') {
      els.codexBadge.textContent = 'ChatGPT Plan · Codex Ready';
      els.codexBadge.className = 'auth-pill ok';
    } else if (env.codex_found) {
      els.codexBadge.textContent = 'Codex found · Run codex login';
      els.codexBadge.className = 'auth-pill warn';
    } else {
      els.codexBadge.textContent = 'Codex CLI not found';
      els.codexBadge.className = 'auth-pill warn';
    }
  }
  if (settings) {
    els.selProvider.value = settings.provider || 'chatgpt:default';
    els.selLanguage.value = settings.language || '';
    els.chkYolo.checked = settings.yolo_mode !== false;
    els.chkSpeakReplies.checked = settings.speak_replies !== false;
    currentSpeed = settings.speed || 'fast';
    document.querySelectorAll('.seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.speed === currentSpeed);
    });
    if (settings.has_openai_api_key) els.keyOpenai.placeholder = 'OPENAI_API_KEY (saved)';
    if (settings.has_gemini_api_key) els.keyGemini.placeholder = 'GEMINI_API_KEY (saved)';
    if (settings.has_anthropic_api_key) els.keyAnthropic.placeholder = 'ANTHROPIC_API_KEY (saved)';
    if (settings.has_openrouter_api_key) els.keyOpenrouter.placeholder = 'OPENROUTER_API_KEY (saved)';
    if (settings.has_adhrouter_api_key) els.keyAdhrouter.placeholder = 'ADHROUTER_API_KEY (saved)';
  }
  if (voices !== undefined) {
    renderVoices(voices, settings ? settings.voice : '');
  }
}

window.nimbus.onSettingsSync(applySync);

els.selVoice.addEventListener('change', () => {
  userPickedVoice = true;
  stopPreview();
  syncPreviewButton();
});

els.btnVoicePreview.addEventListener('click', async () => {
  if (isPreviewPlaying) {
    stopPreview();
    return;
  }
  const selected = voicesById.get(els.selVoice.value);
  if (!selected || !selected.previewUrl) return;
  const audio = els.voicePreviewAudio;
  audio.src = selected.previewUrl;
  setPreviewUi(true);
  try {
    await audio.play();
  } catch {
    setPreviewUi(false);
    els.voiceMeta.textContent = 'Preview unavailable right now';
  }
});

els.voicePreviewAudio.addEventListener('ended', () => setPreviewUi(false));
els.voicePreviewAudio.addEventListener('error', () => {
  if (isPreviewPlaying) {
    setPreviewUi(false);
    els.voiceMeta.textContent = 'Could not load voice preview';
  }
});

document.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    currentSpeed = btn.dataset.speed;
  });
});

function closeSettings() {
  stopPreview();
  userPickedVoice = false;
  window.nimbus.hideSettings();
}

els.btnSave.addEventListener('click', () => {
  const patch = {
    provider: els.selProvider.value,
    language: els.selLanguage.value,
    speed: currentSpeed,
    yolo_mode: els.chkYolo.checked,
    speak_replies: els.chkSpeakReplies.checked,
    confirm_risky: !els.chkYolo.checked,
  };
  if (!els.selVoice.disabled && els.selVoice.value && voicesById.has(els.selVoice.value)) {
    patch.voice = els.selVoice.value;
  }
  if (els.keyOpenai.value.trim()) patch.openai_api_key = els.keyOpenai.value.trim();
  if (els.keyGemini.value.trim()) patch.gemini_api_key = els.keyGemini.value.trim();
  if (els.keyAnthropic.value.trim()) patch.anthropic_api_key = els.keyAnthropic.value.trim();
  if (els.keyOpenrouter.value.trim()) patch.openrouter_api_key = els.keyOpenrouter.value.trim();
  if (els.keyAdhrouter.value.trim()) patch.adhrouter_api_key = els.keyAdhrouter.value.trim();
  window.nimbus.sendBarAction({ type: 'settings.update', data: patch });
  els.keyOpenai.value = '';
  els.keyGemini.value = '';
  els.keyAnthropic.value = '';
  els.keyOpenrouter.value = '';
  els.keyAdhrouter.value = '';
  closeSettings();
});

els.btnUpdate.addEventListener('click', async () => {
  els.btnUpdate.disabled = true;
  els.btnUpdate.textContent = 'Checking…';
  try {
    const res = await window.nimbus.checkUpdate();
    els.updateStatus.textContent = res.message || res.status;
  } catch (err) {
    els.updateStatus.textContent = err.message || 'Update failed';
  } finally {
    els.btnUpdate.disabled = false;
    els.btnUpdate.textContent = 'Update';
  }
});

els.btnQuit.addEventListener('click', () => {
  stopPreview();
  window.nimbus.quitApp();
});
els.btnClose.addEventListener('click', closeSettings);
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeSettings();
});
window.addEventListener('blur', () => {
  if (isPreviewPlaying) stopPreview();
});

window.nimbus.sendBarAction({ type: 'settings.request' });
