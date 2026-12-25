'use strict';

const pad = Number(new URLSearchParams(window.location.search).get('pad') || '0');
document.documentElement.style.setProperty('--dwm-pad', `${pad}px`);

const els = {
  codexBadge: document.getElementById('codex-badge'),
  selProvider: document.getElementById('sel-provider'),
  selLanguage: document.getElementById('sel-language'),
  chkYolo: document.getElementById('chk-yolo'),
  keyOpenai: document.getElementById('key-openai'),
  keyGemini: document.getElementById('key-gemini'),
  keyAnthropic: document.getElementById('key-anthropic'),
  keyOpenrouter: document.getElementById('key-openrouter'),
  updateStatus: document.getElementById('update-status'),
  btnUpdate: document.getElementById('btn-update'),
  btnQuit: document.getElementById('btn-quit'),
  btnSave: document.getElementById('btn-save'),
  btnClose: document.getElementById('btn-close'),
};

let currentSpeed = 'fast';

function applySync({ env, settings }) {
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
    currentSpeed = settings.speed || 'fast';
    document.querySelectorAll('.seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.speed === currentSpeed);
    });
    if (settings.has_openai_api_key) els.keyOpenai.placeholder = 'OPENAI_API_KEY (saved)';
    if (settings.has_gemini_api_key) els.keyGemini.placeholder = 'GEMINI_API_KEY (saved)';
    if (settings.has_anthropic_api_key) els.keyAnthropic.placeholder = 'ANTHROPIC_API_KEY (saved)';
    if (settings.has_openrouter_api_key) els.keyOpenrouter.placeholder = 'OPENROUTER_API_KEY (saved)';
  }
}

window.nimbus.onSettingsSync(applySync);

document.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    currentSpeed = btn.dataset.speed;
  });
});

els.btnSave.addEventListener('click', () => {
  const patch = {
    provider: els.selProvider.value,
    language: els.selLanguage.value,
    speed: currentSpeed,
    yolo_mode: els.chkYolo.checked,
    confirm_risky: !els.chkYolo.checked,
  };
  if (els.keyOpenai.value.trim()) patch.openai_api_key = els.keyOpenai.value.trim();
  if (els.keyGemini.value.trim()) patch.gemini_api_key = els.keyGemini.value.trim();
  if (els.keyAnthropic.value.trim()) patch.anthropic_api_key = els.keyAnthropic.value.trim();
  if (els.keyOpenrouter.value.trim()) patch.openrouter_api_key = els.keyOpenrouter.value.trim();
  window.nimbus.sendBarAction({ type: 'settings.update', data: patch });
  els.keyOpenai.value = '';
  els.keyGemini.value = '';
  els.keyAnthropic.value = '';
  els.keyOpenrouter.value = '';
  window.nimbus.hideSettings();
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

els.btnQuit.addEventListener('click', () => window.nimbus.quitApp());
els.btnClose.addEventListener('click', () => window.nimbus.hideSettings());
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.nimbus.hideSettings();
});

window.nimbus.sendBarAction({ type: 'settings.request' });
