/**
 * PanelCast Board - browser edition of the whiteboard.
 *
 * Mirrors the Android app: an infinite dark graph-paper canvas with ink
 * tools, pages, and floating windows for every phone camera / screen share
 * that joins the room. This page is the room HOST, exactly like the panel:
 * it claims a code from the signaling server, shows the QR, and answers
 * each sender's WebRTC offer.
 *
 * Coordinates: board space is an infinite plane; the view is (vx, vy, scale)
 * with  screen = (board - v) * scale.  Pen widths live in board units so ink
 * zooms with the page like real ink on real paper.
 */

const $ = (id) => document.getElementById(id);
const BASE = typeof window.PANELCAST_BASE === 'string' ? window.PANELCAST_BASE : '';
const WS_URL = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${BASE}/ws`;

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

let nextId = Date.now();
const COLORS = ['#ffffff', '#ffd84d', '#4da3ff', '#3ddc84', '#ff6b6b', '#ff9f43', '#c77dff', '#5fe3e3', '#ff7ab6'];
const BACKGROUNDS = [['graph', 'Graph paper'], ['dots', 'Dot grid'], ['lines', 'Ruled lines'], ['cartesian', 'Cartesian axes'], ['music', 'Music staff'], ['plain', 'Plain']];

function newPage(bg = 'graph') {
  return { id: nextId++, bg, strokes: [], shapes: [], texts: [], vx: 0, vy: 0, scale: 1, undo: [], redo: [] };
}

const board = loadBoard() || { pages: [newPage()], current: 0 };
const page = () => board.pages[board.current];

function loadBoard() {
  try {
    const raw = localStorage.getItem('panelcast.board');
    if (!raw) return null;
    const b = JSON.parse(raw);
    for (const p of b.pages) { p.undo = []; p.redo = []; }
    // Never reissue an id that already exists.
    for (const p of b.pages) for (const o of [...p.strokes, ...p.shapes, ...p.texts]) if (o.id >= nextId) nextId = o.id + 1;
    return b;
  } catch (_) { return null; }
}
let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const slim = { current: board.current, pages: board.pages.map((p) => ({ ...p, undo: undefined, redo: undefined })) };
      localStorage.setItem('panelcast.board', JSON.stringify(slim));
    } catch (_) { /* quota: ignore */ }
  }, 400);
}

// Undoable edits: each is {apply, revert}.
function commit(e) {
  e.apply(); const p = page();
  p.undo.push(e); if (p.undo.length > 200) p.undo.shift();
  p.redo.length = 0;
  onHistory();
}
function undo() { const p = page(); const e = p.undo.pop(); if (!e) return; e.revert(); p.redo.push(e); selection = null; onHistory(); }
function redo() { const p = page(); const e = p.redo.pop(); if (!e) return; e.apply(); p.undo.push(e); selection = null; onHistory(); }
function onHistory() {
  $('tbUndo').disabled = page().undo.length === 0;
  $('tbRedo').disabled = page().redo.length === 0;
  saveSoon(); drawInk();
}

function addStroke(s) { commit({ apply: () => page().strokes.push(s), revert: () => { const p = page(); p.strokes = p.strokes.filter((x) => x.id !== s.id); } }); }
function addShape(s) { commit({ apply: () => page().shapes.push(s), revert: () => { const p = page(); p.shapes = p.shapes.filter((x) => x.id !== s.id); } }); }
function addText(t)  { commit({ apply: () => page().texts.push(t),   revert: () => { const p = page(); p.texts = p.texts.filter((x) => x.id !== t.id); } }); }
function removeMany(strokes, shapes, texts) {
  if (!strokes.length && !shapes.length && !texts.length) return;
  const sid = new Set(strokes.map((s) => s.id)), hid = new Set(shapes.map((s) => s.id)), tid = new Set(texts.map((t) => t.id));
  commit({
    apply: () => { const p = page(); p.strokes = p.strokes.filter((s) => !sid.has(s.id)); p.shapes = p.shapes.filter((s) => !hid.has(s.id)); p.texts = p.texts.filter((t) => !tid.has(t.id)); },
    revert: () => { const p = page(); p.strokes.push(...strokes); p.shapes.push(...shapes); p.texts.push(...texts); },
  });
}
function translateMany(sel, dx, dy) {
  const shift = (k) => {
    const p = page();
    for (const s of p.strokes) if (sel.strokes.has(s.id)) for (let i = 0; i < s.pts.length; i += 2) { s.pts[i] += k * dx; s.pts[i + 1] += k * dy; }
    for (const s of p.shapes) if (sel.shapes.has(s.id)) { s.x0 += k * dx; s.x1 += k * dx; s.y0 += k * dy; s.y1 += k * dy; }
    for (const t of p.texts) if (sel.texts.has(t.id)) { t.x += k * dx; t.y += k * dy; }
  };
  return { apply: () => shift(1), revert: () => shift(-1) };
}

// ---- geometry ---------------------------------------------------------------

function distSqToSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 < 1e-6 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  const cx = ax + t * dx, cy = ay + t * dy;
  return (px - cx) ** 2 + (py - cy) ** 2;
}
function strokeBounds(s) {
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
  for (let i = 0; i < s.pts.length; i += 2) { l = Math.min(l, s.pts[i]); r = Math.max(r, s.pts[i]); t = Math.min(t, s.pts[i + 1]); b = Math.max(b, s.pts[i + 1]); }
  const p = s.w / 2; return { l: l - p, t: t - p, r: r + p, b: b + p };
}
function shapeBounds(s) { const p = s.w / 2; return { l: Math.min(s.x0, s.x1) - p, t: Math.min(s.y0, s.y1) - p, r: Math.max(s.x0, s.x1) + p, b: Math.max(s.y0, s.y1) + p }; }
function textBounds(t) { return { l: t.x, t: t.y - t.size, r: t.x + t.size * 0.55 * Math.max(...t.text.split('\n').map((l) => l.length)), b: t.y + t.size * 1.2 * (t.text.split('\n').length - 1) + t.size * 0.3 }; }
const intersects = (a, b) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
const union = (a, b) => (a ? { l: Math.min(a.l, b.l), t: Math.min(a.t, b.t), r: Math.max(a.r, b.r), b: Math.max(a.b, b.b) } : b);

function strokeHit(s, x, y, r) {
  const reach2 = (r + s.w / 2) ** 2, p = s.pts;
  if (p.length === 2) return (p[0] - x) ** 2 + (p[1] - y) ** 2 <= reach2;
  for (let i = 0; i + 3 < p.length; i += 2) if (distSqToSeg(x, y, p[i], p[i + 1], p[i + 2], p[i + 3]) <= reach2) return true;
  return false;
}
function shapeHit(s, x, y, r) {
  const b = shapeBounds(s);
  if (s.filled && x >= b.l && x <= b.r && y >= b.t && y <= b.b) return true;
  const reach2 = (r + s.w / 2) ** 2;
  const l = Math.min(s.x0, s.x1), t = Math.min(s.y0, s.y1), rr = Math.max(s.x0, s.x1), bb = Math.max(s.y0, s.y1);
  switch (s.type) {
    case 'line': case 'arrow': return distSqToSeg(x, y, s.x0, s.y0, s.x1, s.y1) <= reach2;
    case 'rect': return [[l, t, rr, t], [rr, t, rr, bb], [rr, bb, l, bb], [l, bb, l, t]].some((e) => distSqToSeg(x, y, ...e) <= reach2);
    case 'triangle': { const mx = (l + rr) / 2; return [[mx, t, rr, bb], [rr, bb, l, bb], [l, bb, mx, t]].some((e) => distSqToSeg(x, y, ...e) <= reach2); }
    case 'ellipse': {
      const cx = (l + rr) / 2, cy = (t + bb) / 2, rx = Math.max((rr - l) / 2, 1e-3), ry = Math.max((bb - t) / 2, 1e-3);
      const d = Math.hypot((x - cx) / rx, (y - cy) / ry);
      return Math.abs(d - 1) <= (r + s.w / 2) / Math.min(rx, ry);
    }
  }
  return false;
}
function hitTest(x, y, r) {
  const probe = { l: x - r, t: y - r, r: x + r, b: y + r }, p = page();
  return {
    strokes: p.strokes.filter((s) => intersects(strokeBounds(s), probe) && strokeHit(s, x, y, r)),
    shapes: p.shapes.filter((s) => intersects(shapeBounds(s), probe) && shapeHit(s, x, y, r)),
    texts: p.texts.filter((t) => intersects(textBounds(t), probe)),
  };
}

/** Ramer-Douglas-Peucker. */
function simplify(pts, eps) {
  const n = pts.length / 2; if (n < 3) return pts;
  const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]], eps2 = eps * eps;
  while (stack.length) {
    const [a, b] = stack.pop(); let maxD = 0, idx = -1;
    for (let i = a + 1; i < b; i++) { const d = distSqToSeg(pts[i * 2], pts[i * 2 + 1], pts[a * 2], pts[a * 2 + 1], pts[b * 2], pts[b * 2 + 1]); if (d > maxD) { maxD = d; idx = i; } }
    if (maxD > eps2 && idx > 0) { keep[idx] = 1; stack.push([a, idx], [idx, b]); }
  }
  const out = []; for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i * 2], pts[i * 2 + 1]);
  return out;
}

/** Ink-to-shape: null if it does not look like a shape. */
function recognise(raw, minSize) {
  const n = raw.length / 2; if (n < 8) return null;
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
  for (let i = 0; i < raw.length; i += 2) { l = Math.min(l, raw[i]); r = Math.max(r, raw[i]); t = Math.min(t, raw[i + 1]); b = Math.max(b, raw[i + 1]); }
  const w = r - l, h = b - t, diag = Math.hypot(w, h); if (diag < minSize) return null;
  let len = 0; for (let i = 0; i + 3 < raw.length; i += 2) len += Math.hypot(raw[i + 2] - raw[i], raw[i + 3] - raw[i + 1]);
  const startEnd = Math.hypot(raw[raw.length - 2] - raw[0], raw[raw.length - 1] - raw[1]);
  if (len > 0 && startEnd / len > 0.94) {
    let maxDev = 0; for (let i = 0; i < raw.length; i += 2) maxDev = Math.max(maxDev, Math.sqrt(distSqToSeg(raw[i], raw[i + 1], raw[0], raw[1], raw[raw.length - 2], raw[raw.length - 1])));
    if (maxDev < diag * 0.06) return { type: 'line', x0: raw[0], y0: raw[1], x1: raw[raw.length - 2], y1: raw[raw.length - 1] };
  }
  if (startEnd >= diag * 0.25) return null;
  let area = 0; for (let i = 0; i < n; i++) { const j = (i + 1) % n; area += raw[i * 2] * raw[j * 2 + 1] - raw[j * 2] * raw[i * 2 + 1]; }
  area = Math.abs(area / 2) / Math.max(w * h, 1e-3);
  const simp = simplify(raw, diag * 0.08), m = simp.length / 2;
  let sharp = 0;
  for (let i = 0; i < m - 1; i++) {
    const prev = i === 0 ? m - 2 : i - 1, next = i + 1;
    const a1 = Math.atan2(simp[i * 2 + 1] - simp[prev * 2 + 1], simp[i * 2] - simp[prev * 2]);
    const a2 = Math.atan2(simp[next * 2 + 1] - simp[i * 2 + 1], simp[next * 2] - simp[i * 2]);
    let d = Math.abs(a2 - a1); if (d > Math.PI) d = 2 * Math.PI - d;
    if (d > Math.PI * 40 / 180) sharp++;
  }
  const box = { x0: l, y0: t, x1: r, y1: b };
  if (sharp >= 3 && sharp <= 4 && area > 0.42 && area < 0.68) return { type: 'triangle', ...box };
  if (sharp >= 4 && area >= 0.68) return { type: 'rect', ...box };
  if (sharp <= 2 && area > 0.6 && area < 0.9) return { type: 'ellipse', ...box };
  if (area >= 0.86) return { type: 'rect', ...box };
  if (area >= 0.62 && sharp <= 3) return { type: 'ellipse', ...box };
  return null;
}

// ---------------------------------------------------------------------------
// View / rendering
// ---------------------------------------------------------------------------

const paper = $('paper'), ink = $('ink');
const pctx = paper.getContext('2d'), ictx = ink.getContext('2d');
let W = 0, H = 0, DPR = 1;

function resize() {
  DPR = Math.min(window.devicePixelRatio || 1, 2);
  W = window.innerWidth; H = window.innerHeight;
  for (const c of [paper, ink]) { c.width = W * DPR; c.height = H * DPR; c.style.width = W + 'px'; c.style.height = H + 'px'; }
  drawAll();
}
window.addEventListener('resize', resize);

const toBX = (sx) => sx / page().scale + page().vx;
const toBY = (sy) => sy / page().scale + page().vy;
const toSX = (bx) => (bx - page().vx) * page().scale;
const toSY = (by) => (by - page().vy) * page().scale;

function drawAll() { drawPaper(); drawInk(); }

function drawPaper() {
  const p = page(), c = pctx;
  c.setTransform(DPR, 0, 0, DPR, 0, 0);
  c.fillStyle = '#0b0f17'; c.fillRect(0, 0, W, H);
  if (p.bg === 'plain') return;
  let step = 40 * p.scale;
  while (step < 18) step *= 2; while (step > 90) step /= 2;
  const stepB = step / p.scale;
  const x0 = -(((p.vx % stepB) + stepB) % stepB) * p.scale, y0 = -(((p.vy % stepB) + stepB) % stepB) * p.scale;
  const ix0 = Math.floor(p.vx / stepB), iy0 = Math.floor(p.vy / stepB);
  const fade = Math.max(0.15, Math.min(1, (step - 18) / 30));
  const minor = `rgba(255,255,255,${0.1 * fade})`, major = 'rgba(255,255,255,0.19)';
  c.lineWidth = 1;
  const vlines = (ev) => { let x = x0, i = ix0; for (; x <= W; x += step, i++) { c.strokeStyle = (i % 5 === 0) ? major : minor; c.beginPath(); c.moveTo(Math.round(x) + 0.5, 0); c.lineTo(Math.round(x) + 0.5, H); c.stroke(); } };
  const hlines = () => { let y = y0, i = iy0; for (; y <= H; y += step, i++) { c.strokeStyle = (i % 5 === 0) ? major : minor; c.beginPath(); c.moveTo(0, Math.round(y) + 0.5); c.lineTo(W, Math.round(y) + 0.5); c.stroke(); } };
  switch (p.bg) {
    case 'graph': vlines(); hlines(); break;
    case 'cartesian': {
      vlines(); hlines();
      c.strokeStyle = 'rgba(255,255,255,0.55)'; c.lineWidth = 2;
      const ax = toSX(0), ay = toSY(0);
      if (ax >= 0 && ax <= W) { c.beginPath(); c.moveTo(ax, 0); c.lineTo(ax, H); c.stroke(); }
      if (ay >= 0 && ay <= H) { c.beginPath(); c.moveTo(0, ay); c.lineTo(W, ay); c.stroke(); }
      break;
    }
    case 'lines': hlines(); break;
    case 'dots': {
      c.fillStyle = 'rgba(255,255,255,0.28)'; const r = Math.max(1.2, step * 0.045);
      for (let y = y0; y <= H; y += step) for (let x = x0; x <= W; x += step) { c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill(); }
      break;
    }
    case 'music': {
      const groupH = step * 8, gb = groupH / p.scale;
      c.strokeStyle = major;
      for (let gy = -(((p.vy % gb) + gb) % gb) * p.scale; gy <= H; gy += groupH) for (let k = 0; k < 5; k++) { c.beginPath(); c.moveTo(0, gy + k * step); c.lineTo(W, gy + k * step); c.stroke(); }
      break;
    }
  }
}

function strokePath(c, pts) {
  c.beginPath(); c.moveTo(pts[0], pts[1]);
  if (pts.length === 2) { c.lineTo(pts[0] + 0.01, pts[1]); return; }
  let i = 2;
  for (; i + 3 < pts.length; i += 2) c.quadraticCurveTo(pts[i], pts[i + 1], (pts[i] + pts[i + 2]) / 2, (pts[i + 1] + pts[i + 3]) / 2);
  c.lineTo(pts[pts.length - 2], pts[pts.length - 1]);
}
function drawStroke(c, s) {
  c.lineCap = s.kind === 'highlighter' ? 'butt' : 'round'; c.lineJoin = 'round';
  c.globalAlpha = s.kind === 'highlighter' ? 0.42 : 1;
  c.strokeStyle = s.color; c.lineWidth = s.w;
  strokePath(c, s.pts); c.stroke(); c.globalAlpha = 1;
}
function drawShape(c, s) {
  c.strokeStyle = s.color; c.lineWidth = s.w; c.lineJoin = 'round'; c.lineCap = 'round';
  const l = Math.min(s.x0, s.x1), t = Math.min(s.y0, s.y1), r = Math.max(s.x0, s.x1), b = Math.max(s.y0, s.y1);
  c.fillStyle = s.color; c.globalAlpha = 0.2;
  switch (s.type) {
    case 'rect': if (s.filled) c.fillRect(l, t, r - l, b - t); c.globalAlpha = 1; c.strokeRect(l, t, r - l, b - t); break;
    case 'ellipse': c.beginPath(); c.ellipse((l + r) / 2, (t + b) / 2, Math.max((r - l) / 2, 0.01), Math.max((b - t) / 2, 0.01), 0, 0, Math.PI * 2); if (s.filled) c.fill(); c.globalAlpha = 1; c.stroke(); break;
    case 'triangle': c.beginPath(); c.moveTo((l + r) / 2, t); c.lineTo(r, b); c.lineTo(l, b); c.closePath(); if (s.filled) c.fill(); c.globalAlpha = 1; c.stroke(); break;
    case 'line': c.globalAlpha = 1; c.beginPath(); c.moveTo(s.x0, s.y0); c.lineTo(s.x1, s.y1); c.stroke(); break;
    case 'arrow': {
      c.globalAlpha = 1; c.beginPath(); c.moveTo(s.x0, s.y0); c.lineTo(s.x1, s.y1); c.stroke();
      const ang = Math.atan2(s.y1 - s.y0, s.x1 - s.x0), head = Math.max(s.w * 4, 18 / page().scale);
      c.beginPath();
      for (const a of [ang + Math.PI * 5 / 6, ang - Math.PI * 5 / 6]) { c.moveTo(s.x1, s.y1); c.lineTo(s.x1 + head * Math.cos(a), s.y1 + head * Math.sin(a)); }
      c.stroke(); break;
    }
  }
  c.globalAlpha = 1;
}
function drawText(c, t) {
  c.fillStyle = t.color; c.font = `${t.size}px -apple-system, Segoe UI, Roboto, sans-serif`; c.textBaseline = 'alphabetic';
  let y = t.y; for (const line of t.text.split('\n')) { c.fillText(line, t.x, y); y += t.size * 1.2; }
}

function drawInk() {
  const p = page(), c = ictx;
  c.setTransform(DPR, 0, 0, DPR, 0, 0);
  c.clearRect(0, 0, W, H);
  c.save();
  c.scale(p.scale, p.scale); c.translate(-p.vx, -p.vy);
  for (const s of p.strokes) if (s.kind === 'highlighter') drawStroke(c, s);
  for (const l of live.values()) if (l.kind === 'highlighter' && l.pts.length >= 2) drawStroke(c, l);
  for (const s of p.shapes) drawShape(c, s);
  for (const s of p.strokes) if (s.kind === 'pen') drawStroke(c, s);
  for (const t of p.texts) drawText(c, t);
  for (const l of live.values()) {
    if (l.kind === 'pen' && l.pts.length >= 2) drawStroke(c, l);
    if (l.kind === 'shape' && l.pts.length >= 2) drawShape(c, { type: shapeType, color: inkColor, w: penW / p.scale, x0: l.pts[0], y0: l.pts[1], x1: l.curX, y1: l.curY, filled: shapeFilled });
  }
  if (selection) {
    const b = selBounds(); if (b) { c.setLineDash([12 / p.scale, 8 / p.scale]); c.strokeStyle = '#3d8bfd'; c.lineWidth = 2 / p.scale; c.strokeRect(b.l, b.t, b.r - b.l, b.b - b.t); c.setLineDash([]); }
  }
  c.restore();
  // Screen-space overlays.
  if (marquee) { c.fillStyle = 'rgba(61,139,253,0.13)'; c.strokeStyle = '#3d8bfd'; c.setLineDash([12, 8]); c.lineWidth = 2; const m = marquee; c.fillRect(m.x0, m.y0, m.x1 - m.x0, m.y1 - m.y0); c.strokeRect(m.x0, m.y0, m.x1 - m.x0, m.y1 - m.y0); c.setLineDash([]); }
  for (const l of live.values()) if (l.kind === 'eraser') { c.strokeStyle = 'rgba(255,255,255,0.7)'; c.setLineDash([8, 8]); c.lineWidth = 2; c.beginPath(); c.arc(l.lastX, l.lastY, eraserR * (l.palm ? 1.6 : 1), 0, Math.PI * 2); c.stroke(); c.setLineDash([]); }
  drawLaser(c);
}

const laser = [];
function drawLaser(c) {
  if (!laser.length) return;
  const now = performance.now(); const FADE = 900;
  while (laser.length && now - laser[0].t > FADE) laser.shift();
  c.lineCap = 'round'; c.lineJoin = 'round';
  for (let i = 1; i < laser.length; i++) {
    const a = laser[i - 1], b = laser[i], alpha = Math.max(0, 1 - (now - b.t) / FADE);
    c.strokeStyle = `rgba(255,60,60,${alpha / 3})`; c.lineWidth = 22; c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke();
    c.strokeStyle = `rgba(255,90,90,${alpha})`; c.lineWidth = 6; c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke();
  }
  const h = laser[laser.length - 1]; c.fillStyle = 'rgb(255,120,120)'; c.beginPath(); c.arc(h.x, h.y, 8, 0, Math.PI * 2); c.fill();
  requestAnimationFrame(drawInk);
}

// ---------------------------------------------------------------------------
// Tools & input
// ---------------------------------------------------------------------------

let tool = 'pen', inkColor = COLORS[0], penW = 5, hlW = 32, eraserR = 28;
let shapeType = 'rect', shapeFilled = false, autoShape = false, lockCanvas = false;
let selection = null, marquee = null, marqueePointer = -1, selDrag = null;
const live = new Map(); // pointerId -> in-progress gesture
const PALM_PX = 48;      // touch width above which a contact is a palm

// Window manipulation. There is one gesture per window, so two people can move
// two windows at once. A gesture is { mode: 'drag'|'pinch'|'resize', ids, ... }.
const winGestures = new Map(); // window -> gesture
const winPress = new Map();    // pointerId -> pending long-press on a window body
const LONG_PRESS_MS = 420;
const RESIZE_ZONE_PX = 52;     // bottom-corner touch target, in screen pixels
const MIN_WIN_W = 200;         // smallest a window can be resized to
let pinch = null;              // canvas pinch (two fingers on paper)

function setTool(t) {
  tool = t; selection = null; marquee = null;
  document.querySelectorAll('.tb[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === t));
  ink.className = t;
  drawInk();
}

function selBounds() { let b = null; const p = page(); for (const s of p.strokes) if (selection.strokes.has(s.id)) b = union(b, strokeBounds(s)); for (const s of p.shapes) if (selection.shapes.has(s.id)) b = union(b, shapeBounds(s)); for (const t of p.texts) if (selection.texts.has(t.id)) b = union(b, textBounds(t)); return b; }

ink.addEventListener('pointerdown', onDown);
ink.addEventListener('pointermove', onMove);
ink.addEventListener('pointerup', onUp);
ink.addEventListener('pointercancel', onUp);
ink.addEventListener('wheel', onWheel, { passive: false });
ink.addEventListener('contextmenu', (e) => e.preventDefault());

// --- window gesture helpers ---------------------------------------------------

function cancelWinPress(id) {
  const p = winPress.get(id); if (!p) return;
  clearTimeout(p.timer); winPress.delete(id);
}
function cancelWinPressesFor(w) {
  for (const [id, p] of winPress) if (p.w === w) cancelWinPress(id);
}
/** The gesture that currently owns this pointer, if any. */
function winGestureFor(id) {
  for (const [w, g] of winGestures) if (g.ids.includes(id)) return { w, g };
  return null;
}
// Map between screen pixels and a window's unscaled local coordinates. Both
// account for the window's rotation and current visual scale.
function localToScreen(w, lx, ly) {
  const cx = w.x + w.w / 2, cy = w.y + w.h / 2, a = w.rot * Math.PI / 180;
  const dx = (lx - w.w / 2) * w.scale, dy = (ly - w.h / 2) * w.scale;
  return [cx + dx * Math.cos(a) - dy * Math.sin(a), cy + dx * Math.sin(a) + dy * Math.cos(a)];
}
function screenToLocal(w, x, y) {
  const cx = w.x + w.w / 2, cy = w.y + w.h / 2, a = -w.rot * Math.PI / 180;
  const dx = x - cx, dy = y - cy;
  return [
    (dx * Math.cos(a) - dy * Math.sin(a)) / w.scale + w.w / 2,
    (dx * Math.sin(a) + dy * Math.cos(a)) / w.scale + w.h / 2,
  ];
}
/** Which resize corner (if any) a window-local point is in. */
function resizeEdgeAt(w, lx, ly) {
  const z = RESIZE_ZONE_PX / w.scale;
  const l = lx < z, r = lx > w.w - z, t = ly < z, b = ly > w.h - z;
  if (t && l) return 'tl';
  if (t && r) return 'tr';
  if (b && l) return 'bl';
  if (b && r) return 'br';
  return null;
}
function beginWinDrag(w, id, x, y) {
  if (w.full) return;
  cancelWinPressesFor(w);
  bringToFront(w);
  w.el.classList.add('active');
  winGestures.set(w, { mode: 'drag', ids: [id], lx: x, ly: y, downX: x, downY: y, t0: performance.now(), moved: false });
}
function beginWinPinch(w, idA, idB) {
  if (w.full) return;
  cancelWinPressesFor(w);
  bringToFront(w);
  w.el.classList.add('active');
  const a = lastPointer.get(idA) || [0, 0], b = lastPointer.get(idB) || [0, 0];
  winGestures.set(w, {
    mode: 'pinch', ids: [idA, idB],
    pos: new Map([[idA, a], [idB, b]]),
    startDist: Math.max(1, Math.hypot(b[0] - a[0], b[1] - a[1])),
    startAngle: Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI,
    startScale: w.scale, startRot: w.rot,
    startCX: w.x + w.w / 2, startCY: w.y + w.h / 2,
    startMidX: (a[0] + b[0]) / 2, startMidY: (a[1] + b[1]) / 2,
  });
}
function beginWinResize(w, id, x, y, edge) {
  if (w.full) return;
  cancelWinPressesFor(w);
  bringToFront(w);
  bakeScale(w); // resizing works in real pixels, not visual scale
  w.el.classList.add('active');
  // The opposite corner stays anchored; the dragged corner follows the
  // pointer. Using distances keeps this correct even when rotated.
  const ax = edge.includes('l') ? w.w : 0, ay = edge.includes('t') ? w.h : 0;
  const anchor = localToScreen(w, ax, ay);
  const cx = w.x + w.w / 2, cy = w.y + w.h / 2;
  winGestures.set(w, {
    mode: 'resize', ids: [id], edge,
    anchorX: anchor[0], anchorY: anchor[1],
    offX: cx - anchor[0], offY: cy - anchor[1],
    startDist: Math.max(8, Math.hypot(x - anchor[0], y - anchor[1])),
    startW: w.w, startH: w.h,
  });
}
function winResizeMove(w, g, x, y) {
  const dist = Math.hypot(x - g.anchorX, y - g.anchorY);
  let s = dist / g.startDist;
  s = Math.max(MIN_WIN_W / g.startW, Math.min(W * 1.4 / g.startW, s));
  const nw = g.startW * s, nh = g.startH * s;
  const cx = g.anchorX + g.offX * s, cy = g.anchorY + g.offY * s;
  w.w = nw; w.h = nh; w.x = cx - nw / 2; w.y = cy - nh / 2;
  placeWin(w);
}
/** Promote a window body's long-press into a drag, cancelling its ink. */
function promoteWindowPress(p) {
  const cur = lastPointer.get(p.id);
  live.delete(p.id); // discard the dot made while holding
  beginWinDrag(p.w, p.id, cur ? cur[0] : p.x, cur ? cur[1] : p.y);
  showChrome(); drawInk();
}
function updateHoverCursor(x, y) {
  let cur = '';
  const hit = windowAt(x, y);
  if (hit) {
    const { w, lx, ly } = hit;
    if (w.chromeVisible && chromeButtonAt(x, y)) cur = 'pointer';
    else {
      const edge = resizeEdgeAt(w, lx, ly);
      if (edge) cur = (edge === 'tl' || edge === 'br') ? 'nwse-resize' : 'nesw-resize';
      else if (ly < w.chromeH) cur = 'grab';
    }
  }
  ink.style.cursor = cur; // '' restores the CSS tool cursor
}
function onDown(e) {
  ink.setPointerCapture(e.pointerId);
  const x = e.clientX, y = e.clientY, now = e.timeStamp;
  // Record this pointer before any gesture may pair with it.
  lastPointer.set(e.pointerId, [x, y]);
  hidePop();

  // --- window gestures first -------------------------------------------
  const hit = windowAt(x, y);
  if (hit) {
    const { w, lx, ly } = hit;
    const wasChrome = w.chromeVisible;
    showChrome();
    // Chrome buttons sit under the ink canvas, so hit-test them explicitly.
    // Only buttons that were already visible count: a tap that reveals a
    // faded strip must not also press whatever button is under the finger.
    if (wasChrome) {
      const btn = chromeButtonAt(x, y);
      if (btn) { btn.click(); return; }
    }
    const existing = winGestures.get(w);
    if (existing) {
      // Second finger on a window that is already being dragged: pinch.
      if (existing.mode === 'drag') {
        const first = existing.ids[0];
        live.delete(first); cancelWinPress(first);
        beginWinPinch(w, first, e.pointerId);
      }
      return; // pinch/resize already owns this window
    }
    // Two fingers in one window: pinch, even if the first one started inking
    // or has been down a while. Take it away from the ink layer so no stroke
    // is left behind.
    const otherPointer = [...live.entries()].find(([, l]) => l.startWin === w);
    if (otherPointer) {
      const [otherId] = otherPointer;
      live.delete(otherId); cancelWinPress(otherId);
      beginWinPinch(w, otherId, e.pointerId);
      return;
    }
    // Corner handles resize. They stay active even when the chrome has faded
    // so a finger always knows where they are.
    const edge = resizeEdgeAt(w, lx, ly);
    if (edge) { beginWinResize(w, e.pointerId, x, y, edge); return; }
    // Title strip always moves the window, even when the chrome has faded out
    // (a tap with no drag just brings the strip back).
    if (ly < w.chromeH) { beginWinDrag(w, e.pointerId, x, y); return; }
    // Body: long-press picks the window up; until then it inks.
    winPress.set(e.pointerId, {
      w, id: e.pointerId, x, y,
      timer: setTimeout(() => { const p = winPress.get(e.pointerId); if (p) { winPress.delete(e.pointerId); promoteWindowPress(p); } }, LONG_PRESS_MS),
    });
  }
  // Right / middle mouse button pans.
  if (e.pointerType === 'mouse' && e.button !== 0) { beginPinch([e.pointerId], e); return; }

  // --- canvas pinch ------------------------------------------------------
  // Only when both fingers are on paper: a second finger on a window belongs
  // to that window, not to a canvas zoom.
  if (!hit && !pinch && live.size === 1 && !lockCanvas) {
    const other = [...live.values()][0];
    if (now - other.t0 < 400 && !other.palm && !windowAt(other.x0, other.y0)
        && Math.hypot(x - other.x0, y - other.y0) < Math.min(W, H) * 0.35) {
      live.delete(other.id); cancelWinPress(other.id); beginPinch([other.id, e.pointerId], e); return;
    }
  }
  if (pinch) return;
  if (tool === 'pan' && !lockCanvas) { beginPinch([e.pointerId], e); return; }

  const palm = e.pointerType === 'touch' && e.width >= PALM_PX;
  const kind = palm || tool === 'eraser' ? 'eraser' : tool === 'highlighter' ? 'highlighter' : tool === 'laser' ? 'laser' : tool === 'shape' ? 'shape' : tool === 'pen' ? 'pen' : tool;
  const l = { id: e.pointerId, kind, color: inkColor, w: (kind === 'highlighter' ? hlW : penW) / page().scale, pts: [], t0: now, x0: x, y0: y, lastX: x, lastY: y, palm, curX: 0, curY: 0, startWin: hit ? hit.w : null, erased: { strokes: new Map(), shapes: new Map(), texts: new Map() } };
  live.set(e.pointerId, l);
  const bx = toBX(x), by = toBY(y);
  switch (kind) {
    case 'eraser': eraseAt(l, x, y); break;
    case 'laser': laser.push({ x, y, t: performance.now() }); break;
    case 'select': {
      const b = selection && selBounds();
      if (b && bx >= b.l && bx <= b.r && by >= b.t && by <= b.b) selDrag = { lx: x, ly: y, dx: 0, dy: 0 };
      else { selection = null; marquee = { x0: x, y0: y, x1: x, y1: y }; marqueePointer = e.pointerId; }
      break;
    }
    case 'text': break;
    case 'shape': l.pts.push(bx, by); l.curX = bx; l.curY = by; break;
    default: l.pts.push(bx, by);
  }
  drawInk();
}
function onMove(e) {
  const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  // Hover cursor for mouse users: grab on the title strip, resize on corners.
  if (e.pointerType === 'mouse' && e.buttons === 0) updateHoverCursor(e.clientX, e.clientY);
  // Cancel a pending long-press as soon as the finger moves.
  const wp = winPress.get(e.pointerId);
  if (wp && Math.hypot(e.clientX - wp.x, e.clientY - wp.y) > 10) cancelWinPress(e.pointerId);
  const wg = winGestureFor(e.pointerId);
  if (wg) {
    const { w, g } = wg;
    if (g.mode === 'drag') {
      if (!g.moved && Math.hypot(e.clientX - g.downX, e.clientY - g.downY) > 6) g.moved = true;
      if (g.moved) {
        w.x += e.clientX - g.lx; w.y += e.clientY - g.ly; g.lx = e.clientX; g.ly = e.clientY;
        clampWin(w);
      }
    } else if (g.mode === 'pinch') {
      g.pos.set(e.pointerId, [e.clientX, e.clientY]);
      winPinchMove(w, g);
    } else if (g.mode === 'resize') {
      winResizeMove(w, g, e.clientX, e.clientY);
    }
    return;
  }
  if (pinch && pinch.ids.includes(e.pointerId)) { pinch.pos.set(e.pointerId, [e.clientX, e.clientY]); pinchMove(); return; }
  const l = live.get(e.pointerId); if (!l) return;
  for (const ev of events) {
    const x = ev.clientX, y = ev.clientY;
    l.lastX = x; l.lastY = y;
    if (!l.palm && e.pointerType === 'touch' && ev.width >= PALM_PX && tool !== 'eraser') { l.palm = true; l.kind = 'eraser'; l.pts.length = 0; }
    switch (l.kind) {
      case 'eraser': eraseAt(l, x, y); break;
      case 'laser': laser.push({ x, y, t: performance.now() }); break;
      case 'shape': l.curX = toBX(x); l.curY = toBY(y); break;
      case 'select': {
        if (selDrag) { const dx = (x - selDrag.lx) / page().scale, dy = (y - selDrag.ly) / page().scale; translateMany(selection, dx, dy).apply(); selDrag.dx += dx; selDrag.dy += dy; selDrag.lx = x; selDrag.ly = y; }
        else if (marquee && marqueePointer === e.pointerId) { marquee.x1 = x; marquee.y1 = y; }
        break;
      }
      case 'text': break;
      default: {
        const bx = toBX(x), by = toBY(y), n = l.pts.length;
        if (n >= 2) { const dx = (bx - l.pts[n - 2]) * page().scale, dy = (by - l.pts[n - 1]) * page().scale; if (dx * dx + dy * dy < 1.5) continue; }
        l.pts.push(bx, by);
      }
    }
  }
  drawInk();
}
function onUp(e) {
  cancelWinPress(e.pointerId);
  const wg = winGestureFor(e.pointerId);
  if (wg) {
    const { w, g } = wg;
    w.el.classList.remove('active');
    if (g.mode === 'drag') {
      // A tap on the title strip is a request to see the controls, not a move.
      if (!g.moved && performance.now() - g.t0 < 350) showChrome();
      clampWin(w);
      winGestures.delete(w);
    } else if (g.mode === 'resize') {
      clampWin(w);
      winGestures.delete(w);
    } else {
      // Lifting one finger ends the pinch; the other continues as a drag.
      bakeScale(w);
      const remain = g.ids.find((i) => i !== e.pointerId);
      winGestures.delete(w);
      const lp = remain != null ? lastPointer.get(remain) : null;
      if (lp) beginWinDrag(w, remain, lp[0], lp[1]);
    }
    return;
  }
  if (pinch && pinch.ids.includes(e.pointerId)) {
    // One finger left: drop the canvas pinch. Clear any stale gesture rather
    // than leaving the remaining finger stuck.
    pinch = null; live.clear(); saveSoon(); drawAll(); return;
  }
  const l = live.get(e.pointerId); if (!l) return; live.delete(e.pointerId);
  if (marqueePointer === e.pointerId && marquee) {
    const m = marquee, area = { l: toBX(Math.min(m.x0, m.x1)), t: toBY(Math.min(m.y0, m.y1)), r: toBX(Math.max(m.x0, m.x1)), b: toBY(Math.max(m.y0, m.y1)) };
    const p = page();
    selection = (area.r - area.l > 4 && area.b - area.t > 4) ? { strokes: new Set(p.strokes.filter((s) => intersects(strokeBounds(s), area)).map((s) => s.id)), shapes: new Set(p.shapes.filter((s) => intersects(shapeBounds(s), area)).map((s) => s.id)), texts: new Set(p.texts.filter((t) => intersects(textBounds(t), area)).map((t) => t.id)) } : null;
    if (selection && !selection.strokes.size && !selection.shapes.size && !selection.texts.size) selection = null;
    marquee = null; marqueePointer = -1;
  }
  if (selDrag) { const d = selDrag; selDrag = null; if (Math.abs(d.dx) > 0.01 || Math.abs(d.dy) > 0.01) { const ed = translateMany(selection, d.dx, d.dy); ed.revert(); commit(ed); } }
  switch (l.kind) {
    case 'eraser': { const er = l.erased; const s = [...er.strokes.values()], h = [...er.shapes.values()], t = [...er.texts.values()]; if (s.length || h.length || t.length) { const p = page(); p.strokes.push(...s); p.shapes.push(...h); p.texts.push(...t); removeMany(s, h, t); } break; }
    case 'text': showTextBox(l.lastX, l.lastY); break;
    case 'shape': if (l.pts.length >= 2 && Math.hypot(l.curX - l.pts[0], l.curY - l.pts[1]) * page().scale > 6) addShape({ id: nextId++, type: shapeType, color: inkColor, w: penW / page().scale, x0: l.pts[0], y0: l.pts[1], x1: l.curX, y1: l.curY, filled: shapeFilled }); break;
    case 'pen': case 'highlighter': {
      if (l.pts.length < 2) break;
      let pts = l.pts.length === 2 ? [l.pts[0], l.pts[1], l.pts[0] + 0.01, l.pts[1]] : simplify(l.pts, 0.6 / page().scale);
      if (autoShape && l.kind === 'pen') { const r = recognise(pts, 40 / page().scale); if (r) { addShape({ id: nextId++, color: l.color, w: l.w, filled: false, ...r }); break; } }
      addStroke({ id: nextId++, kind: l.kind, color: l.color, w: l.w, pts });
      break;
    }
  }
  drawInk();
}

function eraseAt(l, sx, sy) {
  const r = eraserR * (l.palm ? 1.6 : 1) / page().scale;
  const hit = hitTest(toBX(sx), toBY(sy), r); const p = page();
  if (!hit.strokes.length && !hit.shapes.length && !hit.texts.length) return;
  for (const s of hit.strokes) l.erased.strokes.set(s.id, s);
  for (const s of hit.shapes) l.erased.shapes.set(s.id, s);
  for (const t of hit.texts) l.erased.texts.set(t.id, t);
  const sid = new Set(hit.strokes.map((s) => s.id)), hid = new Set(hit.shapes.map((s) => s.id)), tid = new Set(hit.texts.map((t) => t.id));
  p.strokes = p.strokes.filter((s) => !sid.has(s.id)); p.shapes = p.shapes.filter((s) => !hid.has(s.id)); p.texts = p.texts.filter((t) => !tid.has(t.id));
}

// --- canvas pan/zoom -----------------------------------------------------------

function beginPinch(ids, e) {
  for (const id of ids) live.delete(id);
  const pos = new Map(); for (const id of ids) pos.set(id, [e.clientX, e.clientY]);
  // For a two-finger pinch the first finger's position comes from its live record (already deleted) - use recentDown's stored point.
  pinch = { ids, pos, startScale: page().scale, startDist: 0, midBX: 0, midBY: 0 };
  const other = ids.find((i) => i !== e.pointerId);
  if (other != null) { const o = lastPointer.get(other); if (o) pos.set(other, o); }
  const pts = [...pos.values()];
  const mx = pts.reduce((a, p) => a + p[0], 0) / pts.length, my = pts.reduce((a, p) => a + p[1], 0) / pts.length;
  pinch.startDist = pts.length === 2 ? Math.max(1, Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1])) : 0;
  pinch.midBX = toBX(mx); pinch.midBY = toBY(my);
}
const lastPointer = new Map();
ink.addEventListener('pointermove', (e) => lastPointer.set(e.pointerId, [e.clientX, e.clientY]));
ink.addEventListener('pointerdown', (e) => lastPointer.set(e.pointerId, [e.clientX, e.clientY]));
ink.addEventListener('pointerup', (e) => lastPointer.delete(e.pointerId));
ink.addEventListener('pointercancel', (e) => lastPointer.delete(e.pointerId));
function pinchMove() {
  const pts = [...pinch.pos.values()], p = page();
  const mx = pts.reduce((a, q) => a + q[0], 0) / pts.length, my = pts.reduce((a, q) => a + q[1], 0) / pts.length;
  if (pts.length === 2 && pinch.startDist) p.scale = Math.max(0.1, Math.min(12, pinch.startScale * Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]) / pinch.startDist));
  p.vx = pinch.midBX - mx / p.scale; p.vy = pinch.midBY - my / p.scale;
  drawAll(); layoutWins();
}
function onWheel(e) {
  e.preventDefault(); if (lockCanvas) return;
  const p = page();
  if (e.ctrlKey || e.metaKey) { const bx = toBX(e.clientX), by = toBY(e.clientY); p.scale = Math.max(0.1, Math.min(12, p.scale * Math.exp(-e.deltaY * 0.0015))); p.vx = bx - e.clientX / p.scale; p.vy = by - e.clientY / p.scale; }
  else { p.vx += e.deltaX / p.scale; p.vy += e.deltaY / p.scale; }
  drawAll(); saveSoon();
}
function zoomBy(f) { const p = page(), cx = W / 2, cy = H / 2, bx = toBX(cx), by = toBY(cy); p.scale = Math.max(0.1, Math.min(12, p.scale * f)); p.vx = bx - cx / p.scale; p.vy = by - cy / p.scale; drawAll(); }
function fitToContent() {
  const p = page(); let b = null;
  for (const s of p.strokes) b = union(b, strokeBounds(s)); for (const s of p.shapes) b = union(b, shapeBounds(s)); for (const t of p.texts) b = union(b, textBounds(t));
  if (!b) { p.vx = 0; p.vy = 0; p.scale = 1; drawAll(); return; }
  const m = 0.08, s = Math.max(0.1, Math.min(12, Math.min(W * (1 - 2 * m) / Math.max(b.r - b.l, 1), H * (1 - 2 * m) / Math.max(b.b - b.t, 1))));
  p.scale = s; p.vx = b.l - (W / s - (b.r - b.l)) / 2; p.vy = b.t - (H / s - (b.b - b.t)) / 2; drawAll();
}

// --- keyboard ----------------------------------------------------------------------

window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); redo(); return; }
  if (e.key === 'Delete' || e.key === 'Backspace') { if (selection) { const p = page(); removeMany(p.strokes.filter((s) => selection.strokes.has(s.id)), p.shapes.filter((s) => selection.shapes.has(s.id)), p.texts.filter((t) => selection.texts.has(t.id))); selection = null; drawInk(); } return; }
  if (e.key === 'Escape') { const full = windows.find((w) => w.full); if (full) { toggleFull(full); return; } hidePop(); hideSheet(); $('pages').classList.add('hidden'); selection = null; drawInk(); return; }
  // Hidden convenience for demos: arrange the connected sources. There is
  // deliberately no on-screen "demo" control.
  if (k === 'd' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); demoLayout(); return; }
  const map = { p: 'pen', h: 'highlighter', e: 'eraser', l: 'laser', s: 'shape', t: 'text', v: 'select', ' ': 'pan' };
  if (map[k] && !e.ctrlKey && !e.metaKey) { e.preventDefault(); setTool(map[k]); }
  if (k === '+' || k === '=') zoomBy(1.25); if (k === '-') zoomBy(0.8); if (k === '0') { const p = page(); p.vx = 0; p.vy = 0; p.scale = 1; drawAll(); }
});

// ---------------------------------------------------------------------------
// Text tool
// ---------------------------------------------------------------------------

let textAt = null;
function showTextBox(sx, sy) {
  textAt = { bx: toBX(sx), by: toBY(sy) };
  const tb = $('textbox'); tb.style.left = sx + 'px'; tb.style.top = (sy - 24) + 'px'; tb.classList.remove('hidden');
  const ta = $('textInput'); ta.value = ''; ta.style.color = inkColor; setTimeout(() => ta.focus(), 0);
}
$('textInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); placeText(); }
  if (e.key === 'Escape') { $('textbox').classList.add('hidden'); textAt = null; }
});
$('textInput').addEventListener('blur', placeText);
function placeText() {
  const ta = $('textInput'), text = ta.value.trim(); $('textbox').classList.add('hidden');
  if (text && textAt) addText({ id: nextId++, text, color: inkColor, size: 28 / page().scale * 1.3, x: textAt.bx, y: textAt.by });
  textAt = null;
}

// ---------------------------------------------------------------------------
// Toolbar + pop-overs
// ---------------------------------------------------------------------------

document.querySelectorAll('.tb[data-tool]').forEach((b) => b.addEventListener('click', () => {
  const t = b.dataset.tool;
  if (tool === t && ['pen', 'highlighter', 'shape'].includes(t)) { togglePop(t); return; }
  setTool(t); if (['pen', 'highlighter', 'shape'].includes(t)) showPop(t);
}));
$('tbColor').addEventListener('click', () => togglePop('color'));
$('tbBg').addEventListener('click', () => togglePop('bg'));
$('tbUndo').onclick = undo; $('tbRedo').onclick = redo;
$('tbClear').onclick = () => { const p = page(); if (!p.strokes.length && !p.shapes.length && !p.texts.length) return; if (!confirm('Clear this page? Live sources stay. You can undo.')) return; const s = p.strokes.slice(), h = p.shapes.slice(), t = p.texts.slice(); commit({ apply: () => { const q = page(); q.strokes = []; q.shapes = []; q.texts = []; }, revert: () => { const q = page(); q.strokes = s; q.shapes = h; q.texts = t; } }); };
$('tbAdd').onclick = showSheet;
$('tbPages').onclick = togglePages;
$('tbTile').onclick = tileAll;
$('tbFit').onclick = fitToContent;
$('tbLock').onclick = () => { lockCanvas = !lockCanvas; $('tbLock').classList.toggle('locked', lockCanvas); toast(lockCanvas ? 'Canvas locked: pan and zoom off' : 'Canvas unlocked'); };
$('tbSave').onclick = savePng;
$('tbFull').onclick = () => { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.(); };
$('tbColor').style.background = inkColor;

let popKey = null;
function togglePop(k) { popKey === k ? hidePop() : showPop(k); }
function hidePop() { $('pop').classList.add('hidden'); popKey = null; }
function showPop(k) {
  const pop = $('pop'); pop.innerHTML = ''; popKey = k;
  const row = (cls = 'row') => { const d = document.createElement('div'); d.className = cls; pop.appendChild(d); return d; };
  const lbl = (t) => { const d = document.createElement('div'); d.className = 'lbl'; d.textContent = t; pop.appendChild(d); };
  const colours = () => { const r = row(); for (const c of COLORS) { const d = document.createElement('div'); d.className = 'dot' + (c === inkColor ? ' on' : ''); d.style.background = c; d.onclick = () => { inkColor = c; $('tbColor').style.background = c; showPop(k); }; r.appendChild(d); } };
  const toggle = (t, on, cb) => { const l = document.createElement('label'); l.className = 'tog'; const i = document.createElement('input'); i.type = 'checkbox'; i.checked = on; i.onchange = () => cb(i.checked); l.append(i, t); pop.appendChild(l); };
  if (k === 'color') { lbl('Colour'); colours(); }
  if (k === 'pen' || k === 'highlighter') {
    lbl(k === 'pen' ? 'Pen width' : 'Highlighter width'); const r = row();
    for (const w of (k === 'pen' ? [2, 5, 9, 14, 22] : [20, 32, 48, 70])) { const d = document.createElement('div'); d.className = 'w' + ((k === 'pen' ? penW : hlW) === w ? ' on' : ''); d.style.color = inkColor; const i = document.createElement('i'); const px = Math.min(28, Math.max(4, w * 0.9)); i.style.width = i.style.height = px + 'px'; d.appendChild(i); d.onclick = () => { if (k === 'pen') penW = w; else hlW = w; showPop(k); }; r.appendChild(d); }
    lbl('Colour'); colours();
    if (k === 'pen') toggle('Snap sketches to shapes', autoShape, (v) => { autoShape = v; });
  }
  if (k === 'shape') {
    lbl('Shape'); const r = row();
    for (const [t, g] of [['line', '\u2014'], ['arrow', '\u2192'], ['rect', '\u25AD'], ['ellipse', '\u25EF'], ['triangle', '\u25B3']]) { const b = document.createElement('button'); b.className = 'chip' + (t === shapeType ? ' on' : ''); b.textContent = g; b.onclick = () => { shapeType = t; showPop(k); }; r.appendChild(b); }
    toggle('Filled', shapeFilled, (v) => { shapeFilled = v; });
  }
  if (k === 'bg') {
    lbl('Paper'); const r = row();
    for (const [id, name] of BACKGROUNDS) { const b = document.createElement('button'); b.className = 'chip' + (page().bg === id ? ' on' : ''); b.textContent = name; b.onclick = () => { page().bg = id; drawPaper(); saveSoon(); hidePop(); }; r.appendChild(b); }
  }
  pop.classList.remove('hidden');
  // Anchor above the toolbar, centred, clamped on screen.
  const tb = $('toolbar').getBoundingClientRect(), pr = pop.getBoundingClientRect();
  let left = tb.left + tb.width / 2 - pr.width / 2; left = Math.max(8, Math.min(W - pr.width - 8, left));
  let top = tb.top - pr.height - 10; if (top < 8) top = tb.bottom + 10;
  pop.style.left = left + 'px'; pop.style.top = top + 'px';
}

// Toolbar is draggable by its grip.
(() => {
  const tb = $('toolbar'), grip = tb.querySelector('.grip'); let d = null;
  grip.addEventListener('pointerdown', (e) => { grip.setPointerCapture(e.pointerId); const r = tb.getBoundingClientRect(); d = { dx: e.clientX - r.left, dy: e.clientY - r.top }; tb.classList.add('moved'); hidePop(); });
  grip.addEventListener('pointermove', (e) => { if (!d) return; const r = tb.getBoundingClientRect(); tb.style.left = Math.max(0, Math.min(W - r.width, e.clientX - d.dx)) + 'px'; tb.style.top = Math.max(0, Math.min(H - r.height, e.clientY - d.dy)) + 'px'; });
  grip.addEventListener('pointerup', () => { d = null; }); grip.addEventListener('pointercancel', () => { d = null; });
})();

function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(t._t); t._t = setTimeout(() => t.classList.add('hidden'), 2200); }

function savePng() {
  const c = document.createElement('canvas'); c.width = W * DPR; c.height = H * DPR; const x = c.getContext('2d');
  x.drawImage(paper, 0, 0); x.drawImage(ink, 0, 0);
  const a = document.createElement('a'); a.download = `PanelCast_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}_p${board.current + 1}.png`; a.href = c.toDataURL('image/png'); a.click();
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

function updateBadge() { $('tbPages').textContent = `${board.current + 1}/${board.pages.length}`; }
function togglePages() { const el = $('pages'); if (el.classList.contains('hidden')) { renderPages(); el.classList.remove('hidden'); } else el.classList.add('hidden'); }
function selectPage(i) { board.current = i; selection = null; updateBadge(); onHistory(); drawAll(); renderPages(); }
function renderPages() {
  const el = $('pages'); el.innerHTML = '';
  board.pages.forEach((p, i) => {
    const d = document.createElement('div'); d.className = 'thumb' + (i === board.current ? ' on' : '');
    const c = document.createElement('canvas'); c.width = 320; c.height = 180; thumb(c, p); d.appendChild(c);
    const n = document.createElement('span'); n.className = 'n'; n.textContent = i + 1; d.appendChild(n);
    const x = document.createElement('button'); x.className = 'x'; x.textContent = '\u00d7'; x.title = 'Delete page'; x.onclick = (e) => { e.stopPropagation(); if (!confirm(`Delete page ${i + 1}?`)) return; if (board.pages.length === 1) board.pages[0] = newPage(p.bg); else board.pages.splice(i, 1); selectPage(Math.min(board.current, board.pages.length - 1)); }; d.appendChild(x);
    d.onclick = () => selectPage(i); el.appendChild(d);
  });
  const add = document.createElement('button'); add.className = 'addp'; add.textContent = '+'; add.title = 'Add page'; add.onclick = () => { board.pages.splice(board.current + 1, 0, newPage(page().bg)); selectPage(board.current + 1); }; el.appendChild(add);
}
function thumb(c, p) {
  const x = c.getContext('2d'); x.fillStyle = '#151b26'; x.fillRect(0, 0, c.width, c.height);
  let b = null; for (const s of p.strokes) b = union(b, strokeBounds(s)); for (const s of p.shapes) b = union(b, shapeBounds(s)); for (const t of p.texts) b = union(b, textBounds(t));
  if (!b) return;
  const pad = 0.1, s = Math.min(c.width * (1 - 2 * pad) / Math.max(b.r - b.l, 1), c.height * (1 - 2 * pad) / Math.max(b.b - b.t, 1));
  x.save(); x.translate(c.width * pad + (c.width * (1 - 2 * pad) - (b.r - b.l) * s) / 2, c.height * pad + (c.height * (1 - 2 * pad) - (b.b - b.t) * s) / 2); x.scale(s, s); x.translate(-b.l, -b.t);
  for (const st of p.strokes) drawStroke(x, { ...st, w: Math.max(st.w, 1.5 / s) }); for (const sh of p.shapes) drawShape(x, { ...sh, w: Math.max(sh.w, 1.5 / s) }); for (const t of p.texts) drawText(x, t);
  x.restore();
}

// ---------------------------------------------------------------------------
// Source windows
// ---------------------------------------------------------------------------

const windows = []; // {peerId, role, label, el, video, x, y, w, h, scale, rot, aspect, full, saved, chromeH, chromeVisible, muted}
const winLayer = $('windows');
let chromeTimer = null;

/**
 * The title-strip buttons live under the ink canvas, which owns every pointer
 * event, so hit-test their real screen rects. getBoundingClientRect includes
 * the window's rotate/scale transform, so this works at any angle and size.
 */
function chromeButtonAt(x, y) {
  const hit = windowAt(x, y);
  if (!hit) return null;
  const w = hit.w;
  if (!w.chromeVisible) return null;
  if (!w.overlay.classList.contains('gone')) return null; // connecting overlay covers it
  for (const cls of ['mute', 'full', 'close']) {
    const b = w.chrome.querySelector('.' + cls);
    if (!b) continue;
    const r = b.getBoundingClientRect();
    if (x >= r.left && x < r.right && y >= r.top && y < r.bottom) return b;
  }
  return null;
}

/** Friendly per-role names so a demo reads "Camera", "Computer 1" ... */
function nextSourceName(role) {
  const prefix = role === 'screen' ? 'Computer' : 'Camera';
  const used = new Set(windows.map((w) => w.name));
  let n = 1;
  while (used.has(n === 1 && prefix === 'Camera' ? 'Camera' : `${prefix} ${n}`)) n++;
  return n === 1 && prefix === 'Camera' ? 'Camera' : `${prefix} ${n}`;
}

function addWindow(peerId, role, label) {
  const el = document.createElement('div'); el.className = 'win';
  const video = document.createElement('video'); video.autoplay = true; video.playsInline = true;
  const name = (label || '').trim() || nextSourceName(role);
  const chrome = document.createElement('div'); chrome.className = 'chrome';
  chrome.innerHTML = `<span class="grip" title="Drag to move">\u2807</span><span>${role === 'screen' ? '\uD83D\uDDA5' : '\uD83D\uDCF7'}</span><span class="title"></span><span class="info"></span>
    <button class="mute" title="Mute">${role === 'screen' ? '\uD83D\uDD0A' : '\uD83D\uDD07'}</button><button class="full" title="Fullscreen">\u26F6</button><button class="close" title="Remove source">\u2715</button>`;
  chrome.querySelector('.title').textContent = name;
  const overlay = document.createElement('div'); overlay.className = 'overlay'; overlay.innerHTML = '<div class="spinner"></div><div class="msg">Connecting\u2026</div>';
  // Corner grips are visual affordances; the ink layer above does the actual
  // hit-testing (resizeEdgeAt), so they never need pointer events.
  const handles = ['tl', 'tr', 'bl', 'br'].map((e) => {
    const h = document.createElement('div'); h.className = `rz ${e}`; return h;
  });
  el.append(video, ...handles, chrome, overlay); winLayer.appendChild(el);
  const n = windows.length, w0 = Math.max(320, W * 0.34);
  const w = { peerId, role, label, name, el, video, chrome, overlay, x: W * 0.08 + (n % 5) * 36, y: H * 0.12 + (n % 5) * 36, w: w0, h: w0 * 9 / 16, scale: 1, rot: 0, aspect: 16 / 9, full: false, saved: null, chromeH: 48, chromeVisible: true, muted: role !== 'screen' };
  // Only one source plays audio at a time. The first screen share starts
  // audible; later ones (and all cameras) start muted.
  if (!w.muted && windows.some((o) => !o.muted)) w.muted = true;
  video.muted = w.muted;
  chrome.querySelector('.mute').classList.toggle('muted', w.muted);
  chrome.querySelector('.close').onclick = () => { send({ type: 'kick', peerId }); removeWindow(peerId); };
  chrome.querySelector('.full').onclick = () => toggleFull(w);
  updateFullButton(w);
  chrome.querySelector('.mute').onclick = (e) => { setMuted(w, !w.muted); e.stopPropagation(); };
  video.addEventListener('loadedmetadata', () => { if (video.videoWidth && video.videoHeight) { w.aspect = video.videoWidth / video.videoHeight; if (!w.full) { w.h = w.w / w.aspect; placeWin(w); } } });
  video.addEventListener('playing', () => overlay.classList.add('gone'));
  windows.push(w); placeWin(w); showChrome(); return w;
}
function setMuted(w, muted) {
  w.muted = muted;
  if (!muted) for (const o of windows) if (o !== w && !o.muted) { o.muted = true; o.video.muted = true; o.chrome.querySelector('.mute').classList.add('muted'); }
  w.video.muted = muted;
  w.chrome.querySelector('.mute').classList.toggle('muted', muted);
}function removeWindow(peerId) { const i = windows.findIndex((w) => w.peerId === peerId); if (i < 0) return; const [w] = windows.splice(i, 1); winGestures.delete(w); cancelWinPressesFor(w); w.el.remove(); try { w.video.srcObject = null; } catch (_) {} }
function findWin(peerId) { return windows.find((w) => w.peerId === peerId); }
function placeWin(w) { w.el.style.width = w.w + 'px'; w.el.style.height = w.h + 'px'; w.el.style.transform = `translate(${w.x}px, ${w.y}px) rotate(${w.rot}deg) scale(${w.scale})`; w.chromeH = w.chrome.offsetHeight || 48; }
function layoutWins() { /* windows are screen-anchored, not board-anchored, so nothing to do on pan */ }
function clampWin(w) { const vw = w.w * w.scale, vh = w.h * w.scale, min = 80; w.x = Math.max(-vw + min, Math.min(W - min, w.x)); w.y = Math.max(0, Math.min(H - min, w.y)); placeWin(w); }
function bringToFront(w) { winLayer.appendChild(w.el); }
function showChrome() { for (const w of windows) { w.chrome.classList.remove('hide'); w.el.classList.add('chrome-on'); w.chromeVisible = true; } clearTimeout(chromeTimer); chromeTimer = setTimeout(() => { for (const w of windows) { if (w.full) continue; w.chrome.classList.add('hide'); w.el.classList.remove('chrome-on'); w.chromeVisible = false; } }, 3500); }


/** Window under a screen point (topmost first) + point in window-local coords. */
function windowAt(x, y) {
  for (let i = winLayer.children.length - 1; i >= 0; i--) {
    const el = winLayer.children[i], w = windows.find((q) => q.el === el); if (!w) continue;
    // Inverse of translate -> rotate -> scale about the centre.
    const cx = w.x + w.w / 2, cy = w.y + w.h / 2, a = -w.rot * Math.PI / 180;
    let dx = x - cx, dy = y - cy; const rx = dx * Math.cos(a) - dy * Math.sin(a), ry = dx * Math.sin(a) + dy * Math.cos(a);
    const lx = rx / w.scale + w.w / 2, ly = ry / w.scale + w.h / 2;
    if (lx >= 0 && ly >= 0 && lx < w.w && ly < w.h) return { w, lx, ly };
  }
  return null;
}
function winPinchMove(w, g) {
  const [a, b] = [...g.pos.values()];
  const dist = Math.max(1, Math.hypot(b[0] - a[0], b[1] - a[1]));
  const ang = Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI;
  w.scale = Math.max(MIN_WIN_W / w.w, Math.min(W * 1.2 / w.w, g.startScale * dist / g.startDist));
  let rot = g.startRot + (ang - g.startAngle);
  const near = Math.round(rot / 90) * 90;
  if (Math.abs(rot - near) < 6) rot = near;
  w.rot = rot;
  const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
  w.x = g.startCX + (mx - g.startMidX) - w.w / 2;
  w.y = g.startCY + (my - g.startMidY) - w.h / 2;
  placeWin(w);
}
function bakeScale(w) { if (Math.abs(w.scale - 1) < 0.001) return; const cx = w.x + w.w / 2, cy = w.y + w.h / 2; w.w = Math.max(MIN_WIN_W, w.w * w.scale); w.h = w.w / w.aspect; w.scale = 1; w.x = cx - w.w / 2; w.y = cy - w.h / 2; clampWin(w); }
function toggleFull(w) {
  if (w.full) { Object.assign(w, w.saved); w.full = false; w.saved = null; }
  else { for (const o of windows) if (o.full) toggleFull(o); w.saved = { x: w.x, y: w.y, w: w.w, h: w.h, rot: w.rot, scale: w.scale }; w.full = true; w.x = 0; w.y = 0; w.w = W; w.h = H; w.rot = 0; w.scale = 1; bringToFront(w); }
  updateFullButton(w);
  w.el.style.transition = 'transform 200ms, width 200ms, height 200ms'; placeWin(w); setTimeout(() => { w.el.style.transition = ''; }, 220);
  // A maximized source keeps its controls on screen; in particular the user
  // must always be able to restore it.
  showChrome();
}
function updateFullButton(w) {
  const b = w.chrome.querySelector('.full');
  b.textContent = w.full ? '❐' : '⛶';
  b.title = w.full ? 'Restore' : 'Fullscreen';
}
/**
 * One-click layout for the classic demo: a camera and two computers on the
 * workspace at once. The camera gets the large left-hand area (it is what the
 * presenter points at the room), the two computers stack on the right. With
 * fewer sources the layout degrades to side-by-side / centred; with more it
 * falls back to the regular tile grid.
 */
function demoLayout() {
  const ws = windows.filter((w) => !w.full);
  if (!ws.length) { toast('No sources connected yet'); return; }
  if (ws.length > 4) { tileAll(); return; }
  const pad = 18, top = 80, gap = 14;
  const area = { x: pad, y: top, w: W - pad * 2, h: H - top - pad };
  let regions;
  if (ws.length === 1) regions = [area];
  else if (ws.length === 2) {
    const cw = (area.w - gap) / 2;
    regions = [{ x: area.x, y: area.y, w: cw, h: area.h }, { x: area.x + cw + gap, y: area.y, w: cw, h: area.h }];
  } else if (ws.length === 3) {
    const lw = (area.w - gap) * 0.56, rw = area.w - gap - lw, rh = (area.h - gap) / 2;
    regions = [
      { x: area.x, y: area.y, w: lw, h: area.h },
      { x: area.x + lw + gap, y: area.y, w: rw, h: rh },
      { x: area.x + lw + gap, y: area.y + rh + gap, w: rw, h: rh },
    ];
  } else {
    const cw = (area.w - gap) / 2, ch = (area.h - gap) / 2;
    regions = [
      { x: area.x, y: area.y, w: cw, h: ch }, { x: area.x + cw + gap, y: area.y, w: cw, h: ch },
      { x: area.x, y: area.y + ch + gap, w: cw, h: ch }, { x: area.x + cw + gap, y: area.y + ch + gap, w: cw, h: ch },
    ];
  }
  // Cameras first: the presenter's face/document camera is the anchor.
  const ordered = ws.slice().sort((a, b) => (a.role === b.role ? 0 : a.role === 'camera' ? -1 : 1));
  ordered.forEach((w, i) => {
    const r = regions[i];
    let tw = r.w, th = tw / w.aspect;
    if (th > r.h) { th = r.h; tw = th * w.aspect; }
    w.w = tw; w.h = th; w.scale = 1; w.rot = 0;
    w.x = r.x + (r.w - tw) / 2; w.y = r.y + (r.h - th) / 2;
    w.el.style.transition = 'transform 260ms, width 260ms, height 260ms';
    placeWin(w);
    setTimeout(() => { w.el.style.transition = ''; }, 280);
  });
  showChrome();
}
function tileAll() {
  const ws = windows.filter((w) => !w.full); if (!ws.length) return;
  const n = ws.length, cols = Math.ceil(Math.sqrt(n)), rows = Math.ceil(n / cols), pad = 16, top = 72;
  const cw = (W - pad * (cols + 1)) / cols, ch = (H - top - pad * (rows + 1)) / rows;
  ws.forEach((w, i) => { const c = i % cols, r = Math.floor(i / cols); let tw = cw, th = tw / w.aspect; if (th > ch) { th = ch; tw = th * w.aspect; } w.w = tw; w.h = th; w.scale = 1; w.rot = 0; w.x = pad + c * (cw + pad) + (cw - tw) / 2; w.y = top + pad + r * (ch + pad) + (ch - th) / 2; w.el.style.transition = 'transform 220ms, width 220ms, height 220ms'; placeWin(w); setTimeout(() => { w.el.style.transition = ''; }, 240); });
  showChrome();
}

// ---------------------------------------------------------------------------
// Signaling + WebRTC (this page is the room host)
// ---------------------------------------------------------------------------

let ws = null, iceServers = [{ urls: 'stun:stun.l.google.com:19302' }], maxSources = 8, reconnectAttempt = 0, roomCode = '';
const sessions = new Map(); // peerId -> { pc, pendingIce }

function send(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }

function connectSignaling() {
  $('sheetStatus').textContent = reconnectAttempt ? 'Reconnecting\u2026' : 'Connecting to server\u2026';
  ws = new WebSocket(WS_URL);
  ws.onopen = () => { reconnectAttempt = 0; send({ type: 'host' }); };
  ws.onmessage = (ev) => { let m; try { m = JSON.parse(ev.data); } catch (_) { return; } onSignal(m); };
  ws.onclose = () => { const d = Math.min(20000, 1000 * 2 ** reconnectAttempt++); $('sheetStatus').textContent = 'Reconnecting\u2026'; setTimeout(connectSignaling, d); };
  ws.onerror = () => {};
}

async function onSignal(m) {
  switch (m.type) {
    case 'hosted': {
      roomCode = m.room; if (Array.isArray(m.iceServers) && m.iceServers.length) iceServers = m.iceServers; if (m.maxSources) maxSources = m.maxSources;
      $('roomCode').textContent = roomCode.length === 6 ? `${roomCode.slice(0, 3)} ${roomCode.slice(3)}` : roomCode;
      $('joinUrl').textContent = m.joinUrl.replace(/^https?:\/\//, '').replace(/\/s\/[A-Za-z0-9]+\/?$/, '');
      renderQr(m.joinUrl); $('sheetStatus').textContent = 'Ready \u2014 waiting for a connection'; updateCount();
      // A browser can decode anything a browser can encode; advertise 4K.
      send({ type: 'caps', caps: { maxHeight: 2160, codecs: ['H264', 'VP8', 'VP9', 'AV1'], model: 'Browser' } });
      break;
    }
    case 'peer-join': {
      const { peerId, role, label } = m;
      if (sessions.has(peerId)) closeSession(peerId);
      removeWindow(peerId);
      const w = addWindow(peerId, role, label || '');
      w.overlay.querySelector('.msg').textContent = `${w.name} connecting\u2026`;
      sessions.set(peerId, { pc: null, pendingIce: [] });
      $('sheet').querySelector('.card').classList.add('flash'); setTimeout(() => $('sheet').querySelector('.card').classList.remove('flash'), 700);
      updateCount();
      if (!$('sheet').classList.contains('hidden') && windows.length === 1) setTimeout(hideSheet, 1500);
      break;
    }
    case 'peer-leave': {
      closeSession(m.peerId);
      const w = findWin(m.peerId); if (w) { w.overlay.querySelector('.spinner').style.display = 'none'; w.overlay.querySelector('.msg').textContent = 'Source disconnected'; w.overlay.classList.remove('gone'); setTimeout(() => removeWindow(m.peerId), 2500); }
      updateCount(); break;
    }
    case 'offer': {
      if (!sessions.has(m.from)) { onSignal({ type: 'peer-join', peerId: m.from, role: 'camera', label: '' }); }
      await acceptOffer(m.from, m.sdp); break;
    }
    case 'ice': { const s = sessions.get(m.from); if (!s) return; if (m.candidate && m.candidate.candidate) (s.iceRemote = s.iceRemote || []).push(summarise(m.candidate.candidate)); if (s.pc && s.pc.remoteDescription) { try { await s.pc.addIceCandidate(m.candidate); } catch (_) {} } else s.pendingIce.push(m.candidate); break; }
    case 'error': if (m.code === 'rate_limited') $('sheetStatus').textContent = 'Too many attempts; wait a few minutes'; break;
  }
}

async function acceptOffer(peerId, sdp) {
  const s = sessions.get(peerId); if (!s) return;
  if (s.pc) { try { s.pc.close(); } catch (_) {} }
  const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
  s.pc = pc;
  s.iceLocal = []; s.iceRemote = [];
  pc.onicecandidate = (e) => { if (e.candidate) { s.iceLocal.push(summarise(e.candidate.candidate)); send({ type: 'ice', to: peerId, candidate: e.candidate.toJSON() }); } };
  pc.ontrack = (e) => { const w = findWin(peerId); if (!w) return; if (!w.video.srcObject) w.video.srcObject = e.streams[0] || new MediaStream([e.track]); else if (!e.streams[0]) w.video.srcObject.addTrack(e.track); w.video.play().catch(() => {}); };
  pc.onconnectionstatechange = () => { const w = findWin(peerId); if (!w) return; const st = pc.connectionState; if (st === 'failed') { console.warn('[panelcast] ICE failed', { local: s.iceLocal, remote: s.iceRemote }); w.overlay.querySelector('.msg').textContent = 'Connection failed \u2014 ' + iceDiagnosis(s.iceLocal, s.iceRemote); w.overlay.querySelector('.spinner').style.display = 'none'; w.overlay.classList.remove('gone'); } else if (st === 'disconnected') { w.overlay.querySelector('.msg').textContent = 'Reconnecting\u2026'; w.overlay.classList.remove('gone'); } else if (st === 'connected') { w.overlay.querySelector('.msg').textContent = 'Starting video\u2026'; } };
  await pc.setRemoteDescription({ type: 'offer', sdp });
  for (const c of s.pendingIce) { try { await pc.addIceCandidate(c); } catch (_) {} } s.pendingIce = [];
  const answer = await pc.createAnswer(); await pc.setLocalDescription(answer);
  send({ type: 'answer', to: peerId, sdp: pc.localDescription.sdp });
  startStats(peerId);
}
function closeSession(peerId) { const s = sessions.get(peerId); if (!s) return; if (s.pc) { try { s.pc.close(); } catch (_) {} } clearInterval(s.stats); sessions.delete(peerId); }
function startStats(peerId) {
  const s = sessions.get(peerId); if (!s) return; let lastBytes = 0, lastTs = 0;
  s.stats = setInterval(async () => {
    const w = findWin(peerId); if (!w || !s.pc) return; let rep; try { rep = await s.pc.getStats(); } catch (_) { return; }
    rep.forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === 'video') { let kbps = 0; if (lastTs) kbps = Math.round((r.bytesReceived - lastBytes) * 8 / (r.timestamp - lastTs)); lastBytes = r.bytesReceived; lastTs = r.timestamp; if (r.frameWidth) w.chrome.querySelector('.info').textContent = `${r.frameWidth}\u00d7${r.frameHeight} ${Math.round(r.framesPerSecond || 0)}fps ${(kbps / 1000).toFixed(1)}Mb`; } });
  }, 2000);
}
function summarise(str) { const typ = (str.match(/ typ (\w+)/) || [])[1] || '?'; const addr = str.split(' ')[4] || ''; return { typ, mdns: /\.local$/i.test(addr) }; }
function iceDiagnosis(L, R) {
  const fmt = (arr) => { const c = {}; for (const x of arr) { const k = x.typ + (x.mdns ? ' (hidden .local)' : ''); c[k] = (c[k] || 0) + 1; } return Object.entries(c).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'; };
  let hint;
  if (!R.length) hint = 'the sender offered no addresses.';
  else if (L.some((x) => x.mdns) && !L.some((x) => x.typ === 'host' && !x.mdns)) hint = 'this browser hid its local address (.local) and the network blocks the discovery needed to resolve it. Use "Improve connectivity" on the + sheet, or a TURN relay.';
  else hint = 'the two devices could not reach each other (client isolation, VPN or firewall). A TURN relay fixes this.';
  return `${hint} (board: ${fmt(L)} \u00b7 sender: ${fmt(R)})`;
}

/**
 * Chrome (and Safari) replace a page's LAN IP in ICE candidates with an
 * mDNS ".local" name unless the origin holds camera or microphone
 * permission. Many Wi-Fi networks do not pass mDNS between clients, so the
 * phone can never resolve that name and the only remaining path is a STUN
 * reflexive address through the router - which most routers refuse to
 * hairpin. Result: "could not establish a direct connection" on a network
 * where the Android panel (which has a real IP) works fine.
 *
 * Gather our own candidates at boot with a throwaway connection; if every
 * host candidate is mDNS, offer a one-time microphone permission grant. The
 * track is stopped immediately - nothing is recorded - but the permission
 * persists for this origin and Chrome then exposes the real address.
 */
let hostIsHidden = false;
async function checkOwnCandidates() {
  try {
    // This probe only needs host candidates to detect mDNS, so do not hand it
    // the STUN/TURN list: every board load would otherwise open (and then
    // abandon) a TURN allocation, needlessly consuming relay capacity that
    // real senders need.
    const pc = new RTCPeerConnection({ iceServers: [] });
    pc.createDataChannel('probe');
    const hosts = [];
    const done = new Promise((res) => { pc.onicecandidate = (e) => { if (!e.candidate) return res(); const c = summarise(e.candidate.candidate); if (c.typ === 'host') hosts.push(c); }; setTimeout(res, 2500); });
    await pc.setLocalDescription(await pc.createOffer()); await done; pc.close();
    hostIsHidden = hosts.length > 0 && hosts.every((h) => h.mdns);
    const btn = $('unlockBtn'); if (btn) btn.classList.toggle('hidden', !hostIsHidden);
    console.info('[panelcast] host candidates', hosts, hostIsHidden ? '(hidden behind mDNS)' : '');
  } catch (e) { console.warn('candidate probe failed', e); }
}
async function unlockConnectivity() {
  try {
    const st = await navigator.mediaDevices.getUserMedia({ audio: true });
    st.getTracks().forEach((t) => t.stop());
    toast('Thanks \u2014 this browser will now share its network address with senders');
    await checkOwnCandidates();
  } catch (_) { toast('Permission was not granted; a TURN relay is the alternative'); }
}

function updateCount() { const n = windows.length; $('sheetCount').textContent = (n === 0 ? '' : n === 1 ? '1 source connected' : `${n} sources connected`) + (n >= maxSources ? ' \u2014 room is full' : ''); }

function renderQr(url) {
  const el = $('qr'); el.innerHTML = '';
  try { const q = window.qrcode(0, 'H'); q.addData(url); q.make(); el.innerHTML = q.createSvgTag({ cellSize: 4, margin: 2, scalable: true }); }
  catch (_) { el.textContent = url; }
}
function showSheet() { $('sheet').classList.remove('hidden'); }
function hideSheet() { $('sheet').classList.add('hidden'); }
$('sheetClose').onclick = hideSheet;
$('sheet').addEventListener('click', (e) => { if (e.target === $('sheet')) hideSheet(); });

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

resize(); setTool('pen'); updateBadge(); onHistory();
connectSignaling();
showSheet();
checkOwnCandidates();
$('unlockBtn').onclick = unlockConnectivity;
// Debug hook, enabled with ?debug: exposes the gesture state so touch
// behaviour can be exercised from an automated browser (CDP touch events).
if (new URLSearchParams(location.search).has('debug')) {
  ink.setPointerCapture = () => {}; ink.releasePointerCapture = () => {};
  window.__pc = {
    get winGestures() { return winGestures; }, get winPress() { return winPress; },
    get live() { return live; }, get windows() { return windows; },
    get pinch() { return pinch; }, get lastPointer() { return lastPointer; },
    windowAt, showChrome, tileAll, demoLayout, setTool, ink,
  };
}

window.addEventListener('beforeunload', () => { send({ type: 'bye' }); });
