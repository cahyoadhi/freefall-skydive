'use strict';

const dwmPad = Number(new URLSearchParams(window.location.search).get('pad') || '0');
document.documentElement.style.setProperty('--dwm-pad', `${dwmPad}px`);

const peekPill = document.getElementById('peek-pill');
const peekLabel = document.getElementById('peek-label');
const drawContent = document.getElementById('draw-content');
const badgeLayer = document.getElementById('badge-layer');
const trailLayer = document.getElementById('trail-layer');
const rippleLayer = document.getElementById('ripple-layer');
const aiCursor = document.getElementById('ai-cursor');

let fadeTimer = null;
let lastPos = null;

function clearAnnotations() {
  drawContent.innerHTML = '';
  badgeLayer.innerHTML = '';
}

function spawnRipple(x, y, dryRun) {
  const el = document.createElement('div');
  el.className = 'ripple' + (dryRun ? ' dry-run' : '');
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  rippleLayer.appendChild(el);
  setTimeout(() => el.remove(), 540);
}

function spawnTrail(from, to, dryRun) {
  if (!from) return;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 24) return;
  const count = Math.min(6, Math.max(2, Math.floor(dist / 65)));
  for (let i = 1; i <= count; i++) {
    const t = i / (count + 1);
    const dot = document.createElement('div');
    dot.className = 'trail-dot' + (dryRun ? ' dry-run' : '');
    dot.style.left = `${Math.round(from.x + dx * t)}px`;
    dot.style.top = `${Math.round(from.y + dy * t)}px`;
    dot.style.animationDelay = `${i * 22}ms`;
    trailLayer.appendChild(dot);
    setTimeout(() => dot.remove(), 560);
  }
}

function moveCursor({ x, y, verb, dry_run, speed, fast }) {
  const spd = speed || (fast ? 'fast' : 'default');
  aiCursor.classList.remove('hidden', 'dry-run', 'drive', 'fast', 'slow');
  aiCursor.classList.add(dry_run ? 'dry-run' : 'drive');
  if (spd === 'fast') aiCursor.classList.add('fast');
  if (spd === 'slow') aiCursor.classList.add('slow');

  spawnTrail(lastPos, { x, y }, dry_run);
  lastPos = { x, y };

  aiCursor.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
  if (verb && ['click', 'double', 'right_click', 'triple'].includes(verb)) {
    spawnRipple(x, y, dry_run);
  }
}

function drawAnnotation(d) {
  const ns = 'http://www.w3.org/2000/svg';
  if (d.kind === 'clear') {
    clearAnnotations();
    return;
  }

  if (typeof d.x === 'number' && typeof d.y === 'number') {
    if (d.kind === 'arrow' && typeof d.x2 === 'number' && typeof d.y2 === 'number') {
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', d.x);
      line.setAttribute('y1', d.y);
      line.setAttribute('x2', d.x2);
      line.setAttribute('y2', d.y2);
      line.setAttribute('stroke', '#A78BFA');
      line.setAttribute('stroke-width', '3');
      line.setAttribute('stroke-linecap', 'round');
      line.setAttribute('marker-end', 'url(#nimbus-arrow)');
      drawContent.appendChild(line);
    } else if ((d.kind === 'highlight' || d.kind === 'box') && typeof d.w === 'number' && typeof d.h === 'number') {
      const rect = document.createElementNS(ns, 'rect');
      rect.setAttribute('x', d.x);
      rect.setAttribute('y', d.y);
      rect.setAttribute('width', Math.max(16, d.w));
      rect.setAttribute('height', Math.max(16, d.h));
      rect.setAttribute('rx', '10');
      rect.setAttribute('fill', 'rgba(167, 139, 250, 0.14)');
      rect.setAttribute('stroke', '#A78BFA');
      rect.setAttribute('stroke-width', '2.5');
      drawContent.appendChild(rect);
    } else {
      const circle = document.createElementNS(ns, 'circle');
      circle.setAttribute('cx', d.x);
      circle.setAttribute('cy', d.y);
      circle.setAttribute('r', d.radius || 28);
      circle.setAttribute('fill', 'rgba(167, 139, 250, 0.14)');
      circle.setAttribute('stroke', '#A78BFA');
      circle.setAttribute('stroke-width', '2.6');
      drawContent.appendChild(circle);
    }

    if (d.label || d.text || d.step) {
      const badge = document.createElement('div');
      badge.className = 'guide-badge';
      badge.style.left = `${Math.min(window.innerWidth - 360, Math.max(16, d.x + 22))}px`;
      badge.style.top = `${Math.max(16, d.y - 18)}px`;
      if (d.step) {
        const num = document.createElement('span');
        num.className = 'step-num';
        num.textContent = String(d.step);
        badge.appendChild(num);
      }
      const txt = document.createElement('span');
      txt.textContent = d.label || d.text || '';
      badge.appendChild(txt);
      badgeLayer.appendChild(badge);
    }
  } else if (d.kind === 'answer' && d.text) {
    const card = document.createElement('div');
    card.className = 'guide-answer';
    card.dir = 'auto';
    card.textContent = d.text;
    badgeLayer.appendChild(card);
  }

  clearTimeout(fadeTimer);
  fadeTimer = setTimeout(clearAnnotations, 7500);
}

window.nimbus.onOverlayEvent((msg) => {
  if (!msg || !msg.type) return;
  switch (msg.type) {
    case 'peek':
    case 'border': {
      const mode = msg.mode || 'drive';
      if (msg.active) {
        peekPill.className = `peek-pill ${mode}`;
        peekLabel.textContent = mode === 'guide' ? 'Nimbus guiding' : mode === 'dry-run' ? 'Nimbus dry-run' : 'Nimbus working';
      } else {
        peekPill.className = 'peek-pill hidden';
      }
      break;
    }
    case 'cursor':
      moveCursor(msg);
      break;
    case 'cursor_hide':
      aiCursor.classList.add('hidden');
      break;
    case 'draw':
      drawAnnotation(msg);
      break;
    case 'clear':
      clearAnnotations();
      aiCursor.classList.add('hidden');
      peekPill.className = 'peek-pill hidden';
      lastPos = null;
      break;
  }
});
