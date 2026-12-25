'use strict';

const edgeGlow = document.getElementById('edge-glow');
const drawLayer = document.getElementById('draw-layer');
const badgeLayer = document.getElementById('badge-layer');
const rippleLayer = document.getElementById('ripple-layer');
const aiCursor = document.getElementById('ai-cursor');
const cursorTag = document.getElementById('cursor-tag');

let fadeTimer = null;

function clearAnnotations() {
  drawLayer.innerHTML = '';
  badgeLayer.innerHTML = '';
}

function spawnRipple(x, y, dryRun) {
  const el = document.createElement('div');
  el.className = 'ripple' + (dryRun ? ' dry-run' : '');
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  rippleLayer.appendChild(el);
  setTimeout(() => el.remove(), 560);
}

function moveCursor({ x, y, verb, dry_run, fast }) {
  aiCursor.classList.remove('hidden', 'dry-run', 'drive', 'fast');
  aiCursor.classList.add(dry_run ? 'dry-run' : 'drive');
  if (fast) aiCursor.classList.add('fast');
  aiCursor.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
  cursorTag.style.display = 'none';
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
      drawLayer.appendChild(line);
    } else {
      const circle = document.createElementNS(ns, 'circle');
      circle.setAttribute('cx', d.x);
      circle.setAttribute('cy', d.y);
      circle.setAttribute('r', d.radius || 28);
      circle.setAttribute('fill', 'rgba(167, 139, 250, 0.14)');
      circle.setAttribute('stroke', '#A78BFA');
      circle.setAttribute('stroke-width', '2.6');
      drawLayer.appendChild(circle);
    }

    if (d.label || d.text) {
      const badge = document.createElement('div');
      badge.className = 'guide-badge';
      badge.style.left = `${Math.min(window.innerWidth - 340, Math.max(16, d.x + 20))}px`;
      badge.style.top = `${Math.max(16, d.y - 18)}px`;
      badge.textContent = d.label || d.text;
      badgeLayer.appendChild(badge);
    }
  } else if (d.kind === 'answer' && d.text) {
    const badge = document.createElement('div');
    badge.className = 'action-toast';
    badge.textContent = d.text;
    badgeLayer.appendChild(badge);
  }

  clearTimeout(fadeTimer);
  fadeTimer = setTimeout(clearAnnotations, 6500);
}

function showActionBadge(_d) {
  // Keep overlay clean: do not show step action text badges.
}

window.skydive.onOverlayEvent((msg) => {
  if (!msg || !msg.type) return;
  switch (msg.type) {
    case 'border':
      edgeGlow.className = 'edge-glow' + (msg.active ? ` active ${msg.mode || 'drive'}` : '');
      break;
    case 'cursor':
      moveCursor(msg);
      break;
    case 'cursor_hide':
      aiCursor.classList.add('hidden');
      break;
    case 'draw':
      drawAnnotation(msg);
      break;
    case 'action_badge':
      showActionBadge(msg);
      break;
    case 'clear':
      clearAnnotations();
      aiCursor.classList.add('hidden');
      edgeGlow.className = 'edge-glow';
      break;
  }
});
