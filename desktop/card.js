'use strict';

const pad = Number(new URLSearchParams(window.location.search).get('pad') || '0');
document.documentElement.style.setProperty('--dwm-pad', `${pad}px`);

const els = {
  dot: document.getElementById('status-dot'),
  badge: document.getElementById('status-badge'),
  feed: document.getElementById('feed'),
  empty: document.getElementById('empty-state'),
  btnSpeak: document.getElementById('btn-speak'),
  icoSpeakOn: document.getElementById('ico-speak-on'),
  icoSpeakOff: document.getElementById('ico-speak-off'),
  btnClear: document.getElementById('btn-clear'),
  btnClose: document.getElementById('btn-close'),
  handover: document.getElementById('handover-bar'),
  btnResume: document.getElementById('btn-resume'),
  btnStop: document.getElementById('btn-stop'),
  confirmBox: document.getElementById('confirm-box'),
  confirmTimer: document.getElementById('confirm-timer'),
  confirmBar: document.getElementById('confirm-bar'),
  confirmCmd: document.getElementById('confirm-cmd'),
  confirmReason: document.getElementById('confirm-reason'),
  btnDeny: document.getElementById('btn-deny'),
  btnAllow: document.getElementById('btn-allow'),
  followup: document.getElementById('followup-input'),
  modelTag: document.getElementById('model-tag'),
};

let confirmId = null;
let confirmInterval = null;
let speakEnabled = true;
let activeTimeline = null;

function renderSpeakToggle() {
  if (!els.btnSpeak) return;
  els.btnSpeak.classList.toggle('speak-on', speakEnabled);
  els.icoSpeakOn.classList.toggle('hidden', !speakEnabled);
  els.icoSpeakOff.classList.toggle('hidden', speakEnabled);
  els.btnSpeak.title = speakEnabled ? 'Voice replies ON (click to mute)' : 'Voice replies OFF (click to enable)';
}

function setStatus(label, kind = 'ok') {
  els.badge.textContent = label;
  els.dot.className = 'status-dot' + (kind !== 'ok' ? ' ' + kind : '');
}

function formatProviderName(spec) {
  if (!spec || spec === 'chatgpt:default') return 'GPT-6.3 Astra';
  if (spec.includes('6.1-terra')) return 'GPT-6.1 Terra';
  if (spec.includes('6-luna')) return 'GPT-6 Luna';
  return spec.split(':')[1] || spec;
}

function appendUser(text) {
  els.empty.classList.add('hidden');
  const div = document.createElement('div');
  div.className = 'msg-user';
  div.dir = 'auto';
  div.textContent = text;
  els.feed.appendChild(div);
  els.feed.scrollTop = els.feed.scrollHeight;
}

function appendAssistant({ title = 'Done', text = '', elapsed = '', status = 'ok' }) {
  els.empty.classList.add('hidden');
  const card = document.createElement('div');
  card.className = 'msg-assistant' + (status === 'error' ? ' error' : '');

  const head = document.createElement('div');
  head.className = 'msg-head';

  const st = document.createElement('span');
  st.className = 'msg-status';
  const dot = document.createElement('span');
  dot.className = 'status-dot' + (status !== 'ok' ? ' ' + status : '');
  const lbl = document.createElement('span');
  lbl.textContent = elapsed ? `${title} · ${elapsed}` : title;
  st.append(dot, lbl);

  const copyBtn = document.createElement('button');
  copyBtn.className = 'copy-mini';
  copyBtn.type = 'button';
  copyBtn.textContent = 'Copy';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      copyBtn.textContent = 'Copied';
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
    } catch {}
  });

  head.append(st, copyBtn);

  const body = document.createElement('div');
  body.className = 'msg-body';
  body.dir = 'auto';
  body.textContent = text;

  card.append(head, body);
  els.feed.appendChild(card);
  els.feed.scrollTop = els.feed.scrollHeight;
}

function startTimeline(task) {
  els.empty.classList.add('hidden');
  if (activeTimeline) activeTimeline.remove();
  const wrap = document.createElement('section');
  wrap.className = 'task-timeline';
  const title = document.createElement('h3');
  title.textContent = task || 'Working on your request';
  wrap.appendChild(title);
  ['Understand the request', 'Find the right screen', 'Complete the action'].forEach((label, index) => {
    const row = document.createElement('div');
    row.className = 'task-step' + (index === 0 ? ' active' : '');
    row.textContent = label;
    wrap.appendChild(row);
  });
  els.feed.appendChild(wrap);
  els.feed.scrollTop = els.feed.scrollHeight;
  activeTimeline = wrap;
}

function finishTimeline(status) {
  if (!activeTimeline) return;
  const steps = [...activeTimeline.querySelectorAll('.task-step')];
  steps.forEach((step, i) => {
    step.classList.remove('active');
    if (status === 'ok' || i < 2) step.classList.add('done');
  });
  activeTimeline = null;
}

function updateTimeline(step) {
  if (!activeTimeline || !step) return;
  const rows = [...activeTimeline.querySelectorAll('.task-step')];
  if (!rows.length) return;
  const phase = step.phase || 'working';
  const current = rows.findIndex((row) => row.classList.contains('active'));
  if (phase === 'verifying') {
    rows.forEach((row) => row.classList.remove('active'));
    rows[Math.min(Math.max(current, 0), rows.length - 1)].classList.add('active');
  } else if (phase === 'working' || phase === 'planning') {
    const next = Math.min(Math.max(current + (current < 0 ? 0 : 1), 0), rows.length - 1);
    rows.forEach((row, index) => {
      row.classList.toggle('done', index < next);
      row.classList.toggle('active', index === next);
    });
    if (step.text && !/^cmd\s/i.test(step.text)) rows[next].textContent = step.text.replace(/^\s+/, '').slice(0, 100);
  } else if (phase === 'blocked') {
    rows.forEach((row) => row.classList.remove('active'));
    rows[Math.min(Math.max(current, 0), rows.length - 1)].classList.add('active');
  }
}

function clearConfirm() {
  if (confirmInterval) { clearInterval(confirmInterval); confirmInterval = null; }
  confirmId = null;
  els.confirmBox.classList.add('hidden');
}

function showConfirm(d) {
  clearConfirm();
  confirmId = d.id;
  els.confirmCmd.textContent = d.command || d.verb || 'Action';
  els.confirmReason.textContent = d.reason || 'Approval required before acting.';
  els.confirmBox.classList.remove('hidden');
  const totalMs = (d.timeout_s || 20) * 1000;
  const started = performance.now();
  const tick = () => {
    const left = Math.max(0, totalMs - (performance.now() - started));
    els.confirmTimer.textContent = Math.ceil(left / 1000) + 's';
    els.confirmBar.style.width = ((left / totalMs) * 100).toFixed(1) + '%';
    if (left <= 0) clearConfirm();
  };
  tick();
  confirmInterval = setInterval(tick, 100);
}

window.nimbus.onCardEvent((msg) => {
  if (!msg || !msg.type) return;
  switch (msg.type) {
    case 'meta':
      els.modelTag.textContent = formatProviderName(msg.provider);
      if (typeof msg.speak_replies === 'boolean') {
        speakEnabled = msg.speak_replies;
        renderSpeakToggle();
      }
      break;
    case 'task.start':
      startTimeline(msg.task);
      setStatus('Working…', 'acting');
      els.handover.classList.add('hidden');
      break;
    case 'task.done': {
      const isErr = msg.status === 'error' || msg.status === 'stuck';
      const isPartial = msg.status === 'max_turns' || msg.status === 'asked';
      finishTimeline(isErr ? 'error' : isPartial ? 'paused' : 'ok');
      setStatus(isErr ? 'Error' : isPartial ? 'Needs follow-up' : 'Done', isErr ? 'error' : isPartial ? 'paused' : 'ok');
      appendAssistant({
        title: isErr ? 'Stopped' : isPartial ? 'Paused' : 'Summary',
        text: msg.summary || 'Completed.',
        elapsed: msg.elapsed || '',
        status: isErr ? 'error' : isPartial ? 'paused' : 'ok',
      });
      break;
    }
    case 'step':
      updateTimeline(msg);
      if (msg.phase === 'verifying') setStatus('Verifyingâ€¦', 'acting');
      else if (msg.phase === 'blocked') setStatus('Needs attention', 'paused');
      break;
    case 'task.evidence':
      if (msg.verified) setStatus('Verified', 'ok');
      else setStatus('Unverified', 'paused');
      break;
    case 'handover':
      els.handover.classList.toggle('hidden', !msg.active);
      if (msg.active) setStatus('Paused', 'paused');
      else if (msg.state === 'acting') setStatus('Working…', 'acting');
      else if (msg.state === 'idle') setStatus('Ready', 'ok');
      break;
    case 'confirm.request':
      showConfirm(msg);
      break;
    case 'confirm.expired':
      clearConfirm();
      break;
    case 'live.state':
      if (msg.state === 'connected') setStatus('Live Voice', 'ok');
      else if (msg.state === 'connecting') setStatus('Connecting…', 'paused');
      else if (msg.state === 'error') {
        setStatus('Voice error', 'error');
        appendAssistant({ title: 'Voice error', text: msg.message || 'Live voice unavailable.', status: 'error' });
      } else setStatus('Ready', 'ok');
      break;
    case 'transcript':
      if (msg.final && msg.text) {
        if (msg.role === 'user') appendUser(msg.text);
        else appendAssistant({ title: 'Voice', text: msg.text, status: 'ok' });
      }
      break;
    case 'error':
      setStatus('Error', 'error');
      appendAssistant({ title: 'Error', text: msg.message || 'Something went wrong.', status: 'error' });
      break;
  }
});

window.nimbus.onTriggerUpdate(async () => {
  setStatus('Checking update…', 'paused');
  const res = await window.nimbus.checkUpdate();
  setStatus(res.status === 'error' ? 'Update failed' : 'Updated', res.status === 'error' ? 'error' : 'ok');
  appendAssistant({ title: 'Nimbus Update', text: res.message || res.status, status: res.status === 'error' ? 'error' : 'ok' });
});

els.btnClose.addEventListener('click', () => window.nimbus.hideCard());
if (els.btnSpeak) {
  els.btnSpeak.addEventListener('click', () => {
    speakEnabled = !speakEnabled;
    renderSpeakToggle();
    window.nimbus.sendBarAction({ type: 'settings.update', data: { speak_replies: speakEnabled } });
  });
}
els.btnClear.addEventListener('click', () => {
  els.feed.querySelectorAll('.msg-user, .msg-assistant').forEach((n) => n.remove());
  els.empty.classList.remove('hidden');
  window.nimbus.sendBarAction({ type: 'history.clear' });
});
els.btnResume.addEventListener('click', () => {
  els.handover.classList.add('hidden');
  window.nimbus.sendBarAction({ type: 'task.resume' });
});
els.btnStop.addEventListener('click', () => {
  els.handover.classList.add('hidden');
  window.nimbus.sendBarAction({ type: 'task.stop' });
});
els.btnAllow.addEventListener('click', () => {
  if (!confirmId) return;
  window.nimbus.sendBarAction({ type: 'confirm.reply', data: { id: confirmId, allow: true } });
  clearConfirm();
});
els.btnDeny.addEventListener('click', () => {
  if (!confirmId) return;
  window.nimbus.sendBarAction({ type: 'confirm.reply', data: { id: confirmId, allow: false } });
  clearConfirm();
});

els.followup.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    const txt = els.followup.value.trim();
    if (!txt) return;
    els.followup.value = '';
    window.nimbus.sendBarAction({ type: 'task.start', text: txt });
  }
});

window.__captureDemo = () => {
  appendUser('Close semua tab di Chrome, sisakan 1 new tab kosong');
  appendAssistant({
    title: 'Summary',
    elapsed: '4.1s',
    status: 'ok',
    text: 'Chrome yang sudah terbuka difokuskan, 1 tab baru dibuka, dan seluruh tab lainnya telah ditutup bersih.',
  });
  setStatus('Done', 'ok');
};
