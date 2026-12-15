/**
 * FleetCast: animated live map of the fleet (one <canvas>, no dependencies).
 *
 *   createTopology(container, { mode: "view" | "select", compact: false })
 *     -> { update(frame), onSelect(cb), setSelected(id | null), highlight(ids | null), resize(), destroy() }
 *
 *   highlight(ids: string[] | null)
 *     Dims everything except the given ids (to ~25 % opacity, eased over ~160 ms); null or [] clears.
 *     An id may be a node id (machine "A3", origin "origin-2", gateway "gw-1", the validator id),
 *     a room id ("A": the room box and all of its machines), or "origin" / "@origin" (the whole
 *     origin cluster). Chunk particles stay bright when their source or destination is highlighted.
 *
 * Visual language (see the dashboard design spec): flat nodes, version colour = identity,
 * hairline rooms and links, no glows or gradients; status colours only for state marks.
 * Everything is drawn on one canvas and hit-tested by geometry; a small DOM tooltip sits on top.
 * Animation runs on requestAnimationFrame, decoupled from the 200 ms frame cadence, and is
 * driven only by frame data:
 *   - flows[] (each new seq)            -> a small dot src -> dst in the version colour, short tail
 *   - a machine's active version change  -> ripple; a version completed (have == total) -> ripple
 *   - raft.current change                -> wave from the origin cluster; nodes switch as it passes
 *   - new raft.deaths / peers[].dead     -> red wave; the revoked colour leaves nodes as it passes
 *   - Raft leader / room leader change   -> crown / leader ring glides to the new holder
 *   - alive / cut / slow / stalled / quarantined -> fades, dashed outlines, glyphs, divider
 * prefers-reduced-motion: no particles, ripples or waves; state changes are instant.
 * The map only repaints while something moves (no idle ambient animation).
 * Optional opts.motion: "auto" (default; follows prefers-reduced-motion, overridable page-wide with
 * <html data-motion="full" | "reduced">), "full" or "reduced".
 */

const TAU = Math.PI * 2;
const PFX = 'fctopo';
const STYLE_ID = `${PFX}-style`;
const PUB_ID = '\u0000publisher';
const MAX_PARTICLES = 600;
const MAX_RIPPLES = 160;
const MAX_WAVES = 6;
const MAX_BATCH = 320; // flows launched per update at most (the newest ones)
const SPREAD_MAX = 450; // ms over which one batch of flows is replayed
const COLOR_MS = 480;
const ALIVE_MS = 280;
const GLIDE_MS = 650;
const TRAIL = 3;
const FONT_FALLBACK = '"Inter", "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif';
const DIM = 0.22; // opacity of what highlight() leaves out
const HL_MS = 160;

const VERSION_COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef'];
const OTHER_COLOR = '#9c9c9c';
// Mirrors the grey ramp in css/app.css (canvas cannot read CSS variables cheaply every frame).
const COL = {
  bg: '#0b0b0d',
  text: '#ededef',
  text2: '#a1a3aa',
  muted: '#7d8088',
  faint: '#5f626a',
  accent: '#338ced',
  warn: '#fbb315',
  crit: '#dc3c3d',
  critInk: '#f06a6b',
  none: '#232428',
  noneEdge: '#3d3f45',
  node: '#18191c',
  nodeEdge: '#3d3f45',
  deadFill: '#18191c',
  crown: '#ededef',
  badgeBg: '#0b0b0d',
  room: 'rgba(255,255,255,0.018)',
  roomEdge: '#232428',
  link: 'rgba(255,255,255,0.09)',
  linkSoft: 'rgba(255,255,255,0.055)',
};
// Particle colour when a flow has no version yet (the manifest was not known).
const KIND_COLORS = { origin: '#a1a3aa', push: '#a1a3aa', peer: '#7d8088', upload: '#ededef' };
const WHITE = [255, 255, 255];

/** Same table as core.js: colour follows the version, v8+ folds to grey. */
function versionColor(v) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 1) return OTHER_COLOR;
  return n <= VERSION_COLORS.length ? VERSION_COLORS[n - 1] : OTHER_COLOR;
}

/* ------------------------------------------------------------------ utils -- */
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const lerp = (a, b, t) => a + (b - a) * t;
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const easeOut = (t) => 1 - Math.pow(1 - t, 3);
const arr = (x) => (Array.isArray(x) ? x : []);
const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
const num = (x, d = 0) => {
  if (x === null || x === undefined || x === '' || typeof x === 'boolean') return d;
  const n = Number(x);
  return Number.isFinite(n) ? n : d;
};
const str = (x) => (x === null || x === undefined ? '' : String(x));

const rgbCache = new Map();
function rgb(hex) {
  let c = rgbCache.get(hex);
  if (c) return c;
  let h = String(hex || '').replace('#', '');
  if (h.length === 3) h = h.split('').map((x) => x + x).join('');
  const n = parseInt(h, 16);
  c = Number.isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : [156, 156, 156];
  rgbCache.set(hex, c);
  return c;
}
const mixRgb = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
function rgba(c, a) {
  const al = a <= 0 ? 0 : a >= 1 ? 1 : Math.round(a * 1000) / 1000;
  return `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${al})`;
}
function hash01(n) {
  let x = Math.imul((n | 0) ^ 0x5bd1e995, 0x9e3779b1);
  x ^= x >>> 15;
  x = Math.imul(x, 0x85ebca6b);
  x ^= x >>> 13;
  return (x >>> 0) / 4294967296;
}

function rrPath(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}
function starPath(ctx, x, y, R, r) {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const d = i % 2 ? r : R;
    if (i) ctx.lineTo(x + Math.cos(a) * d, y + Math.sin(a) * d);
    else ctx.moveTo(x + Math.cos(a) * d, y + Math.sin(a) * d);
  }
  ctx.closePath();
}
function crownPath(ctx, x, yBase, w, h) {
  const l = x - w / 2;
  const r = x + w / 2;
  const t = yBase - h;
  ctx.beginPath();
  ctx.moveTo(l, yBase);
  ctx.lineTo(l - w * 0.05, t + h * 0.2);
  ctx.lineTo(l + w * 0.27, t + h * 0.55);
  ctx.lineTo(x, t);
  ctx.lineTo(r - w * 0.27, t + h * 0.55);
  ctx.lineTo(r + w * 0.05, t + h * 0.2);
  ctx.lineTo(r, yBase);
  ctx.closePath();
}

/* ------------------------------------------------------------------ style -- */
const CSS = `
.${PFX}-root{position:relative;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;background:transparent;
  user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent;touch-action:manipulation;
  font-variant-numeric:tabular-nums}
.${PFX}-canvas{position:absolute;left:0;top:0;width:100%;height:100%;display:block;outline:none}
.${PFX}-root.${PFX}-hot .${PFX}-canvas{cursor:pointer}
.${PFX}-tip{position:absolute;left:0;top:0;z-index:3;pointer-events:none;opacity:0;transition:opacity 120ms ease;
  background:#1e1f23;border:1px solid #2e3035;border-radius:6px;padding:8px 10px;min-width:140px;max-width:260px;
  color:#ededef;font-size:12px;line-height:18px;box-shadow:0 8px 24px rgba(0,0,0,.5),0 2px 4px rgba(0,0,0,.3);
  white-space:nowrap;font-variant-numeric:tabular-nums}
.${PFX}-tip.${PFX}-on{opacity:1}
.${PFX}-tip-h{display:flex;align-items:baseline;justify-content:space-between;gap:12px;font-weight:600;font-size:13px;
  line-height:20px;margin-bottom:2px}
.${PFX}-tip-sub{font-weight:400;color:#7d8088;font-size:12px}
.${PFX}-tip-row{display:flex;justify-content:space-between;align-items:center;gap:16px;color:#a1a3aa}
.${PFX}-tip-row>b{font-weight:500;color:#ededef;display:inline-flex;align-items:center;gap:6px}
.${PFX}-tip-dot{display:inline-block;width:8px;height:8px;border-radius:50%;flex:none}
.${PFX}-tip-bar{display:inline-block;width:44px;height:4px;border-radius:2px;background:#2e3035;overflow:hidden;flex:none}
.${PFX}-tip-bar>i{display:block;height:100%;border-radius:2px}
.${PFX}-tip-flags{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px;white-space:normal}
.${PFX}-tip-flag{border-radius:4px;padding:0 6px;font-size:12px;line-height:20px;color:#a1a3aa;background:rgba(255,255,255,.06)}
.${PFX}-tip-flag.${PFX}-w{color:#fbb315;background:rgba(251,179,21,.12)}
.${PFX}-tip-flag.${PFX}-c{color:#f06a6b;background:rgba(220,60,61,.14)}
@media (prefers-reduced-motion: reduce){.${PFX}-tip{transition:none}}
`;
let styleRefs = 0;
function retainStyle() {
  styleRefs++;
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = CSS;
  (document.head || document.documentElement).appendChild(s);
}
function releaseStyle() {
  styleRefs = Math.max(0, styleRefs - 1);
  if (styleRefs === 0) {
    const s = document.getElementById(STYLE_ID);
    if (s) s.remove();
  }
}

/* -------------------------------------------------------------- component -- */
export function createTopology(container, opts = {}) {
  if (!container || typeof container.appendChild !== 'function') {
    throw new TypeError('createTopology(container): container must be a DOM element');
  }
  const options = opts && typeof opts === 'object' ? opts : {};
  const selectMode = options.mode === 'select';
  const compactOpt = !!options.compact;

  retainStyle();
  const root = document.createElement('div');
  root.className = `${PFX}-root`;
  root.setAttribute('role', 'img');
  root.setAttribute('aria-label', 'Bản đồ cụm FleetCast');
  const canvas = document.createElement('canvas');
  canvas.className = `${PFX}-canvas`;
  const tip = document.createElement('div');
  tip.className = `${PFX}-tip`;
  tip.setAttribute('aria-hidden', 'true');
  root.appendChild(canvas);
  root.appendChild(tip);
  container.appendChild(root);
  const ctx = canvas.getContext('2d');

  /* ---- state ---- */
  const size = { w: 0, h: 0 };
  let dpr = 1;
  let family = FONT_FALLBACK;
  const nodes = new Map(); // id -> node (peer | origin | gateway | validator | publisher)
  const model = { rooms: [], origins: [], side: [] };
  let modelSig = null;
  const roomStates = new Map();
  const L = {
    roomRects: new Map(), mR: 10, fs: 10.5, pad: 14, hdr: 28, compact: false, ringW: 2, ringBase: 13,
    ringStep: 3.5, leadR: 20, labelDy: 22, pSize: 14, oR: 10, tri: 20, clusterLabelY: 0, sideInTop: false,
  };
  const clusterPt = { x: 0, y: 0, R: 20, linkY: 0, placed: true };
  let layoutOk = false;
  let layoutGen = 0;
  const routeCache = new Map(); // "key|layoutGen" -> curvature
  const crown = makeGlide();
  let frame = null;
  let inited = false;
  let prevCurrent = null;
  let lastSeq = -1;
  const waved = new Set(); // versions whose revocation wave was emitted
  const slots = Array.from({ length: MAX_PARTICLES }, () => ({
    on: false, t0: 0, dur: 0, src: null, dst: null, k: 0, hex: '#ffffff', rgb: WHITE,
  }));
  let head = 0;
  let liveCount = 0;
  let ripples = [];
  let waves = [];
  let animUntil = 0;
  let dirty = true;
  let raf = 0;
  let lastStep = 0;
  let lastDraw = 0;
  let visible = true;
  let destroyed = false;
  let hover = null; // { kind: 'node', node } | { kind: 'room', id }
  let hoverXY = null;
  let tipKey = '';
  let tipW = 0;
  let tipH = 0;
  let selectedId = null;
  let hlSet = null; // Set of ids from highlight(), or null = everything bright
  const selectCbs = [];
  const spriteCache = new Map();
  const measureCache = new Map();
  let ariaAt = 0;

  // Motion: "auto" follows prefers-reduced-motion unless <html data-motion="full|reduced"> overrides it
  // (lets the page offer a toggle: many demo PCs have Windows animations off, which sets "reduce").
  const motionOpt = options.motion === 'full' || options.motion === 'reduced' ? options.motion : 'auto';
  const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const computeReduced = () => {
    if (motionOpt !== 'auto') return motionOpt === 'reduced';
    const attr = document.documentElement.getAttribute('data-motion');
    if (attr === 'full' || attr === 'reduced') return attr === 'reduced';
    return !!(mq && mq.matches);
  };
  let reduced = computeReduced();

  /* ---- node / glide factories ---- */
  function makeNode(id, type) {
    return {
      id, type, group: '', data: null, placed: false, x: 0, y: 0, r: 8, lab: null,
      shownV: 0, colFrom: rgb(COL.none), colTo: rgb(COL.none), colT0: -1e9,
      aliveFrom: 1, aliveTo: 1, aliveT0: -1e9, prevAlive: null,
      pulse: 0, pulseHex: '#ffffff', flash: 0, flashHex: '#ffffff', bump: 0,
      rings: new Map(), prevActive: null, prevInc: new Set(), prevDead: null,
      pendingV: null, pendingWave: null, hl: 1,
    };
  }
  function makeGlide() {
    return { cur: null, want: null, fromX: 0, fromY: 0, t0: -1e9, aFrom: 0, aTo: 0, aT0: -1e9 };
  }
  function makeRoomState(i) {
    return {
      lead: makeGlide(), phase: i * 2.1, cutOn: false, cutT0: -1e9, cutA: [], cutB: [],
      info: null, hl: 1,
    };
  }

  /* ---- highlight(): which nodes / rooms stay bright ---- */
  function hlWantNode(n) {
    if (!hlSet) return 1;
    if (hlSet.has(n.id)) return 1;
    if (n.type === 'peer' && hlSet.has(n.group)) return 1;
    if (n.type === 'origin' && (hlSet.has('origin') || hlSet.has('@origin'))) return 1;
    return DIM;
  }
  function hlWantRoom(room) {
    if (!hlSet) return 1;
    if (hlSet.has(room.id)) return 1;
    for (const id of room.members) if (hlSet.has(id)) return 0.6; // the room of a highlighted machine
    return DIM;
  }
  const clusterHl = () => {
    if (!hlSet) return 1;
    let a = hlSet.has('origin') || hlSet.has('@origin') ? 1 : DIM;
    for (const id of model.origins) { const n = nodes.get(id); if (n && n.hl > a) a = n.hl; }
    return a;
  };

  const markAnim = (t) => { if (t > animUntil) animUntil = t; };

  /* ---- sprites ---- */
  // Particle sprites per colour: crisp flat discs (no glow). `head` = the chunk, `soft` = its tail
  // (drawn smaller and at lower alpha). Pre-rendered so hundreds of particles stay cheap.
  function makeSprite(c, soft) {
    const S = Math.max(8, Math.ceil(24 * dpr));
    const s = document.createElement('canvas');
    s.width = S;
    s.height = S;
    const g = s.getContext('2d');
    if (g) {
      g.beginPath();
      g.arc(S / 2, S / 2, S / 2 - 1, 0, TAU);
      g.fillStyle = rgba(soft ? c : mixRgb(c, WHITE, 0.12), 1);
      g.fill();
    }
    return s;
  }
  function sprites(hex) {
    let pair = spriteCache.get(hex);
    if (!pair) {
      const c = rgb(hex);
      pair = { head: makeSprite(c, false), soft: makeSprite(c, true) };
      spriteCache.set(hex, pair);
    }
    return pair;
  }
  const sprite = (hex) => sprites(hex).head;
  function measure(text, font) {
    const key = font + '\u0001' + text;
    let w = measureCache.get(key);
    if (w === undefined) {
      ctx.font = font;
      w = ctx.measureText(text).width;
      if (measureCache.size > 400) measureCache.clear();
      measureCache.set(key, w);
    }
    return w;
  }

  /* ---- colour / alive / glide tweens ---- */
  function nodeColor(n, now) {
    if (reduced) return n.colTo;
    const p = (now - n.colT0) / COLOR_MS;
    if (p >= 1) return n.colTo;
    return mixRgb(n.colFrom, n.colTo, easeInOut(clamp(p, 0, 1)));
  }
  function setShownInstant(n, v) {
    n.shownV = v;
    n.colTo = v > 0 ? rgb(versionColor(v)) : rgb(COL.none);
    n.colFrom = n.colTo;
    n.colT0 = -1e9;
  }
  function setShown(n, v, now, fx) {
    n.colFrom = nodeColor(n, now);
    n.colTo = v > 0 ? rgb(versionColor(v)) : rgb(COL.none);
    n.colT0 = now;
    n.shownV = v;
    const ring = n.rings.get(v);
    if (ring) ring.aTo = 0; // the fill now carries this version
    markAnim(now + COLOR_MS);
    if (fx && v > 0) {
      ripple(n, versionColor(v), true, now, 0);
      n.flash = Math.max(n.flash, 0.75);
      n.flashHex = versionColor(v);
    }
  }
  function aliveVal(n, now) {
    if (reduced) return n.aliveTo;
    const p = (now - n.aliveT0) / ALIVE_MS;
    if (p >= 1) return n.aliveTo;
    return lerp(n.aliveFrom, n.aliveTo, easeOut(clamp(p, 0, 1)));
  }
  function setAlive(n, alive, now) {
    if (!inited || n.prevAlive === null) {
      n.aliveFrom = n.aliveTo = alive ? 1 : 0;
      n.aliveT0 = -1e9;
      n.prevAlive = alive;
      return;
    }
    if (alive === n.prevAlive) return;
    n.aliveFrom = aliveVal(n, now);
    n.aliveTo = alive ? 1 : 0;
    n.aliveT0 = now;
    n.prevAlive = alive;
    markAnim(now + ALIVE_MS);
    if (alive) {
      n.bump = 1;
      ripple(n, COL.text, false, now, 0);
    } else {
      ripple(n, COL.muted, false, now, 0);
    }
  }
  function glideAlpha(g, now) {
    if (reduced) return g.aTo;
    const p = clamp((now - g.aT0) / 260, 0, 1);
    return lerp(g.aFrom, g.aTo, p);
  }
  function glidePos(g, now) {
    const tgt = g.cur ? nodes.get(g.cur) : null;
    if (!tgt || !tgt.placed) return null;
    if (reduced) return { x: tgt.x, y: tgt.y, tgt };
    const p = (now - g.t0) / GLIDE_MS;
    if (p >= 1) return { x: tgt.x, y: tgt.y, tgt };
    const e = easeInOut(clamp(p, 0, 1));
    return { x: lerp(g.fromX, tgt.x, e), y: lerp(g.fromY, tgt.y, e), tgt };
  }
  function setGlide(g, id, now) {
    if (id === g.want) return;
    if (!inited) {
      g.cur = id;
      g.want = id;
      g.aFrom = g.aTo = id ? 1 : 0;
      g.aT0 = -1e9;
      g.t0 = -1e9;
      return;
    }
    const a0 = glideAlpha(g, now);
    g.want = id;
    if (id) {
      const pos = glidePos(g, now);
      if (pos && g.cur && g.cur !== id && a0 > 0.05) {
        g.fromX = pos.x;
        g.fromY = pos.y;
        g.t0 = now;
      } else {
        g.t0 = -1e9; // appear in place
      }
      g.cur = id;
      const tgt = nodes.get(id);
      if (tgt) {
        const delay = g.t0 === now ? GLIDE_MS * 0.8 : 0;
        ripple(tgt, COL.text, false, now, delay);
        tgt.bump = Math.max(tgt.bump, 0.6);
      }
    }
    g.aFrom = a0;
    g.aTo = id ? 1 : 0;
    g.aT0 = now;
    markAnim(now + GLIDE_MS + 50);
  }

  /* ---- effects ---- */
  function ripple(node, hex, big, now, delay) {
    if (reduced || !node || !node.placed) return;
    if (ripples.length >= MAX_RIPPLES) ripples.shift();
    const r0 = node.type === 'peer' ? L.mR : node.r;
    ripples.push({
      node, x: node.x, y: node.y, c: rgb(hex), t0: now + (delay || 0), dur: big ? 900 : 600,
      r0: r0 + 2, r1: big ? r0 * 2.2 + 16 : r0 * 1.6 + 10, w: big ? 1.5 : 1.2,
    });
  }
  function pointRipple(x, y, hex, r0, r1, dur, w, now) {
    if (reduced) return;
    if (ripples.length >= MAX_RIPPLES) ripples.shift();
    ripples.push({ node: null, x, y, c: rgb(hex), t0: now, dur, r0, r1, w });
  }
  function emitWave(kind, version, hex, now) {
    if (reduced || !layoutOk) return;
    let maxR = 0;
    for (const n of nodes.values()) {
      if (!n.placed) continue;
      const d = Math.hypot(n.x - clusterPt.x, n.y - clusterPt.y) + n.r;
      if (d > maxR) maxR = d;
    }
    for (const rc of L.roomRects.values()) {
      for (const [px, py] of [[rc.x, rc.y + rc.h], [rc.x + rc.w, rc.y + rc.h]]) {
        const d = Math.hypot(px - clusterPt.x, py - clusterPt.y);
        if (d > maxR) maxR = d;
      }
    }
    if (waves.length >= MAX_WAVES) finishWave(waves.shift(), now);
    waves.push({
      kind, version, hex, c: rgb(hex), t0: now, dur: kind === 'revoke' ? 1900 : 1700,
      R0: clusterPt.R * 0.6, maxR: maxR + 30, passed: new Set(), done: false,
    });
    pointRipple(clusterPt.x, clusterPt.y, hex, clusterPt.R * 0.6, clusterPt.R * 2 + 16, 800, 1.5, now);
    for (const id of model.origins) {
      const n = nodes.get(id);
      if (n) { n.flash = 1; n.flashHex = hex; }
    }
    markAnim(now + 2000);
  }
  function waveRadius(w, p) {
    return w.R0 + (w.maxR - w.R0) * (1 - Math.pow(1 - clamp(p, 0, 1), 1.45));
  }
  function waveAhead(n, pred) {
    for (const w of waves) if (!w.done && !w.passed.has(n) && pred(w)) return w;
    return null;
  }
  function onWavePass(w, n, now) {
    w.passed.add(n);
    n.flash = Math.max(n.flash, 1);
    n.flashHex = w.hex;
    if (n.pendingWave === w) {
      const v = n.pendingV;
      n.pendingV = null;
      n.pendingWave = null;
      setShown(n, v, now, v > 0);
    }
    if (w.kind === 'revoke') {
      const ring = n.rings.get(w.version);
      const affected = (ring && ring.a > 0.05) || (n.prevDead && n.prevDead.has(w.version));
      if (ring && ring.hold === w) {
        ring.hold = null;
        ring.aTo = 0;
      }
      if (affected) ripple(n, COL.crit, false, now, 0);
    }
    markAnim(now + 600);
  }
  function finishWave(w, now) {
    if (!w || w.done) return;
    for (const n of nodes.values()) if (!w.passed.has(n)) onWavePass(w, n, now);
    w.done = true;
  }
  function ensureRevokeWave(v, now) {
    if (waved.has(v)) return;
    waved.add(v);
    emitWave('revoke', v, COL.crit, now);
  }

  /* ---- routing: bend a src -> dst curve so it does not run through other machines ---- */
  function routeK(key, ax, ay, bx, by, src, dst, baseK) {
    const ck = key + '|' + layoutGen;
    const hit = routeCache.get(ck);
    if (hit !== undefined) return hit;
    const dx = bx - ax;
    const dy = by - ay;
    const clearance = L.leadR + 2;
    let best = baseK;
    let bestScore = -Infinity;
    for (let i = -9; i <= 9; i++) {
      const k = i * 0.05;
      const cx = (ax + bx) / 2 - dy * k;
      const cy = (ay + by) / 2 + dx * k;
      let minD = Infinity;
      for (const n of nodes.values()) {
        if (n.type !== 'peer' || !n.placed || n === src || n === dst) continue;
        for (let s = 1; s < 14; s++) {
          const t = s / 14;
          const u = 1 - t;
          const d = Math.hypot(u * u * ax + 2 * u * t * cx + t * t * bx - n.x, u * u * ay + 2 * u * t * cy + t * t * by - n.y);
          if (d < minD) minD = d;
        }
      }
      // apex of the curve should stay on the canvas
      const apx = (ax + bx) / 4 + cx / 2;
      const apy = (ay + by) / 4 + cy / 2;
      const off = apx < 4 || apx > size.w - 4 || apy < 4 || apy > size.h - 4 ? 60 : 0;
      const score = Math.min(minD, clearance * 1.4) - Math.abs(k - baseK) * 28 - off;
      if (score > bestScore + 1e-6) {
        bestScore = score;
        best = k;
      }
    }
    if (routeCache.size > 2000) routeCache.clear();
    routeCache.set(ck, best);
    return best;
  }
  function originLinkK(leader) {
    const sy = clusterPt.linkY;
    const ey = leader.y - L.leadR;
    const base = leader.x < clusterPt.x ? 0.1 : -0.1;
    return routeK('L>' + leader.id, clusterPt.x, sy, leader.x, ey, null, leader, base);
  }

  /* ---- particles ---- */
  function spawn(src, dst, hex, k, t0, dur) {
    const s = slots[head];
    head = (head + 1) % MAX_PARTICLES;
    if (!s.on) liveCount++; // when it was on, the oldest particle is dropped
    s.on = true;
    s.src = src;
    s.dst = dst;
    s.hex = hex;
    s.rgb = rgb(hex);
    s.k = k;
    s.t0 = t0;
    s.dur = dur;
  }
  function launch(fl, t0) {
    const kind = str(fl.kind);
    const dst = nodes.get(str(fl.dst));
    if (!dst || !dst.placed) return;
    const s = str(fl.src);
    let src = null;
    let k;
    if (kind === 'origin' || s === '@origin') {
      src = clusterPt; // which origin node served the chunk is not in the frame
      k = dst.type === 'peer' ? originLinkK(dst) : dst.x < clusterPt.x ? 0.1 : -0.1;
    } else if (kind === 'push' || s === '@push') {
      const lid = str(obj(dst.data).leader);
      src = lid ? nodes.get(lid) : null;
      if (!src) {
        const rs = roomStates.get(dst.group);
        src = rs && rs.lead.cur ? nodes.get(rs.lead.cur) : null;
      }
      if (src && src.placed) k = routeK(`P>${src.id}>${dst.id}`, src.x, src.y, dst.x, dst.y, src, dst, 0.13);
    } else if (kind === 'upload' || s === 'publisher') {
      src = nodes.get(PUB_ID);
      k = 0.16;
    } else {
      src = nodes.get(s);
      if (src && src.placed) k = routeK(`P>${src.id}>${dst.id}`, src.x, src.y, dst.x, dst.y, src, dst, 0.17);
    }
    if (!src || src === dst || src.placed === false) return;
    const v = num(fl.version, 0);
    const hex = v > 0 ? versionColor(v) : KIND_COLORS[kind] || KIND_COLORS.peer;
    const h = hash01(num(fl.seq, 0));
    k = num(k, 0.15) + (h - 0.5) * 0.07;
    const dist = Math.hypot(dst.x - src.x, dst.y - src.y);
    const dur = 520 + 380 * clamp(dist / Math.max(1, size.w * 0.5), 0, 1) + (h - 0.5) * 90;
    spawn(src, dst, hex, k, t0, dur);
  }
  function land(s) {
    const d = s.dst;
    if (d && d.type) {
      d.pulse = Math.min(1, d.pulse + 0.3);
      d.pulseHex = s.hex;
    }
  }
  function clearParticles() {
    for (const s of slots) s.on = false;
    liveCount = 0;
  }
  function ingestFlows(f, now) {
    const list = arr(f.flows);
    let maxSeq = -1;
    for (const fl of list) {
      const sq = num(fl && fl.seq, -1);
      if (sq > maxSeq) maxSeq = sq;
    }
    if (maxSeq < 0) return;
    if (lastSeq < 0 || maxSeq < lastSeq) {
      lastSeq = maxSeq; // first frame (no backlog replay) or the server restarted
      return;
    }
    if (maxSeq === lastSeq) return;
    const fresh = [];
    for (const fl of list) if (fl && num(fl.seq, -1) > lastSeq) fresh.push(fl);
    lastSeq = maxSeq;
    if (reduced || !layoutOk || !visible || document.hidden || !fresh.length) return;
    fresh.sort((a, b) => num(a.seq) - num(b.seq));
    const batch = fresh.length > MAX_BATCH ? fresh.slice(fresh.length - MAX_BATCH) : fresh;
    const t0 = num(batch[0].t, NaN);
    const t1 = num(batch[batch.length - 1].t, NaN);
    const span = Number.isFinite(t0) && Number.isFinite(t1) ? Math.max(0, t1 - t0) * 1000 : 0;
    const spread = Math.min(SPREAD_MAX, span > 0 ? span : 180);
    for (let i = 0; i < batch.length; i++) {
      const fl = batch[i];
      const tt = num(fl.t, NaN);
      let delay;
      if (span > 0 && Number.isFinite(tt)) delay = (((tt - t0) * 1000) / span) * spread;
      else delay = batch.length > 1 ? (i / (batch.length - 1)) * spread : 0;
      launch(fl, now + delay);
    }
  }

  /* ---- model sync + layout ---- */
  function syncModel(f) {
    if (!Array.isArray(f.peers) && !Array.isArray(f.origins)) return false;
    const peers = arr(f.peers).filter((p) => p && p.id !== null && p.id !== undefined);
    const origins = arr(f.origins).filter((o) => o && o.id !== null && o.id !== undefined);
    const gws = arr(f.gateways).filter((g) => g && g.id !== null && g.id !== undefined);
    const val = f.validator && typeof f.validator === 'object' ? f.validator : null;
    const valId = val ? str(val.id || 'validator') : '';
    const sig = [
      peers.map((p) => `${p.id}@${p.group}`).join(','),
      origins.map((o) => o.id).join(','),
      gws.map((g) => g.id).join(','),
      valId,
    ].join('|');
    if (sig === modelSig) return false;
    modelSig = sig;
    const keep = new Set();
    const need = (id, type) => {
      let n = nodes.get(id);
      if (!n || n.type !== type) {
        n = makeNode(id, type);
        nodes.set(id, n);
      }
      keep.add(id);
      return n;
    };
    const groups = new Map();
    for (const p of peers) {
      const id = str(p.id);
      const g = str(p.group) || '?';
      need(id, 'peer').group = g;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(id);
    }
    model.rooms = [...groups.keys()]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((g) => ({ id: g, members: groups.get(g) }));
    model.origins = origins.map((o) => {
      const id = str(o.id);
      need(id, 'origin');
      return id;
    });
    model.side = [];
    for (const g of gws) {
      const id = str(g.id);
      need(id, 'gateway');
      model.side.push(id);
    }
    if (valId) {
      need(valId, 'validator');
      model.side.push(valId);
    }
    need(PUB_ID, 'publisher');
    for (const id of [...nodes.keys()]) if (!keep.has(id)) nodes.delete(id);
    model.rooms.forEach((room, i) => {
      if (!roomStates.has(room.id)) roomStates.set(room.id, makeRoomState(i));
    });
    for (const id of [...roomStates.keys()]) if (!groups.has(id)) roomStates.delete(id);
    if (hover && hover.kind === 'node' && !nodes.has(hover.node.id)) hover = null;
    computeLayout();
    return true;
  }

  function computeLayout() {
    const W = size.w;
    const H = size.h;
    for (const n of nodes.values()) n.placed = false;
    L.roomRects.clear();
    layoutGen++;
    routeCache.clear();
    layoutOk = W >= 40 && H >= 40;
    if (!layoutOk) return;
    const compact = compactOpt || H < 330 || W < 560;
    const fs = compact ? 11 : 12;
    const pad = compact ? 8 : 14;
    const sideIds = model.side;
    const sideInTop = sideIds.length > 0 && W < 640;
    const sideW = sideIds.length && !sideInTop ? clamp(W * 0.085, 60, 124) : 0;
    const topH = clamp(H * (compact ? 0.27 : 0.26), compact ? 50 : 66, 210);
    const mx0 = pad;
    const mx1 = W - pad - sideW;
    const my0 = pad + topH;
    const my1 = H - pad;
    const mainW = Math.max(30, mx1 - mx0);
    const mainH = Math.max(30, my1 - my0);
    const hdr = Math.round(fs + (compact ? 12 : 18));
    const gap = compact ? 8 : 14;
    const rooms = model.rooms;
    const nR = Math.max(1, rooms.length);
    const maxM = Math.max(1, ...rooms.map((r) => r.members.length));

    // Pick the room grid and machine grid that give the largest machines.
    let best = null;
    for (let rc = 1; rc <= nR; rc++) {
      const rr = Math.ceil(nR / rc);
      // keep rooms from getting absurdly wide or tall (then they are centred in the band)
      const rw = Math.min((mainW - gap * (rc - 1)) / rc, ((mainH - gap * (rr - 1)) / rr) * 1.9);
      const rh = Math.min((mainH - gap * (rr - 1)) / rr, rw * 1.15);
      if (rw < 24 || rh < 24) continue;
      for (let mc = 1; mc <= maxM; mc++) {
        const mr = Math.ceil(maxM / mc);
        const cw = (rw - 16) / mc;
        const ch = (rh - hdr - 8) / mr;
        const r = Math.min((cw - 8) / 3.4, (ch - fs * 1.6) / 3.3);
        if (!best || r > best.r + 0.01) best = { rc, rr, rw, rh, mc, r };
      }
    }
    if (!best) {
      const mc = Math.max(1, Math.ceil(Math.sqrt(maxM)));
      best = { rc: nR, rr: 1, rw: mainW / nR, rh: mainH, mc, r: 4 };
    }
    const mR = clamp(best.r, 4, compact ? 15 : W >= 1500 ? 22 : 20);
    const rw = best.rw;
    const rh = best.rh;
    const totalH = best.rr * rh + gap * (best.rr - 1);
    const oy = my0 + (mainH - totalH) / 2;

    L.mR = mR;
    L.fs = fs;
    L.pad = pad;
    L.hdr = hdr;
    L.compact = compact;
    L.sideInTop = sideInTop;
    L.ringW = clamp(mR * 0.1, 1.5, 2.25);
    L.ringBase = mR + 3 + L.ringW / 2;
    L.ringStep = L.ringW + 2;
    L.leadR = L.ringBase + 2 * L.ringStep + 1;
    L.labelDy = L.leadR + 3;
    L.pSize = clamp(mR * 0.32, 4, 7);

    rooms.forEach((room, i) => {
      const col = i % best.rc;
      const row = Math.floor(i / best.rc);
      const inRow = Math.min(best.rc, nR - row * best.rc);
      const rowW = inRow * rw + gap * (inRow - 1);
      const x = mx0 + (mainW - rowW) / 2 + col * (rw + gap);
      const y = oy + row * (rh + gap);
      L.roomRects.set(room.id, { x, y, w: rw, h: rh });
      const m = room.members.length;
      const mc = Math.max(1, Math.min(best.mc, m));
      const mr = Math.max(1, Math.ceil(m / mc));
      const availW = rw - 16;
      const availH = rh - hdr - 8;
      const cw = Math.min(availW / mc, mR * 6.4);
      const ch = Math.min(availH / mr, mR * 5.2 + fs * 1.6);
      const bx = x + (rw - cw * mc) / 2;
      const by = y + hdr + (availH - ch * mr) / 2;
      room.members.forEach((id, j) => {
        const n = nodes.get(id);
        if (!n) return;
        const c = j % mc;
        const r = Math.floor(j / mc);
        const inThis = Math.min(mc, m - r * mc);
        const off = ((mc - inThis) * cw) / 2;
        n.x = bx + off + cw * (c + 0.5);
        n.y = by + ch * (r + 0.5) - fs * 0.55;
        n.r = mR;
        n.placed = true;
      });
    });

    // Origin cluster: a tight triangle at the top centre, Raft leader crowned.
    const oIds = model.origins;
    const nO = oIds.length;
    const labelRoom = compact ? 0 : fs + 4;
    const oR = clamp(Math.min(mR * 0.95, (topH - 8 - labelRoom) / 6.3), 4.5, 18);
    const tri = nO <= 1 ? 0 : nO === 2 ? oR * 1.7 : oR * 2.1;
    const cx = (mx0 + mx1) / 2;
    const cy = pad + 2 + oR * 2.15 + tri;
    L.oR = oR;
    L.tri = tri;
    clusterPt.x = cx;
    clusterPt.y = cy;
    clusterPt.R = tri + oR;
    const angles = nO === 3 ? [150, -90, 30] : nO === 2 ? [180, 0] : oIds.map((_, i) => -90 + (i * 360) / Math.max(1, nO));
    oIds.forEach((id, i) => {
      const n = nodes.get(id);
      if (!n) return;
      const a = (angles[i] * Math.PI) / 180;
      const c = Math.cos(a);
      n.x = cx + c * tri;
      n.y = cy + Math.sin(a) * tri;
      n.r = oR;
      n.placed = true;
      if (nO <= 1 || Math.abs(c) < 0.35) n.lab = { x: n.x + oR + 6, y: n.y, align: 'left' };
      else n.lab = { x: n.x + Math.sign(c) * (oR + 5), y: n.y + oR * 0.45, align: c > 0 ? 'left' : 'right' };
    });
    const bottom = nO ? cy + (nO === 3 ? tri * 0.5 : nO === 2 ? 0 : tri) + oR : cy;
    L.clusterLabelY = bottom + 4;
    clusterPt.linkY = compact ? bottom + 3 : bottom + 4 + fs + 3;

    // Operator upload point, top-left.
    const pub = nodes.get(PUB_ID);
    if (pub) {
      const pR = clamp(oR * 0.72, 4.5, 11);
      pub.r = pR;
      pub.x = pad + pR + 4;
      pub.y = pad + pR + 4;
      pub.placed = true;
    }

    // Gateways + validator: small nodes on the right (or in the top band when narrow).
    const sR = clamp(mR * 0.78, 5, 14);
    if (sideIds.length && !sideInTop) {
      const x = W - pad - sideW / 2;
      const stepY = Math.min(mainH / sideIds.length, sR * 4.4 + fs * 2.4);
      const y0 = my0 + mainH / 2 - (stepY * (sideIds.length - 1)) / 2;
      sideIds.forEach((id, i) => {
        const n = nodes.get(id);
        if (!n) return;
        n.x = x;
        n.y = y0 + i * stepY;
        n.r = sR;
        n.placed = true;
      });
    } else if (sideIds.length) {
      const stepX = sR * 3 + 26;
      sideIds.forEach((id, i) => {
        const n = nodes.get(id);
        if (!n) return;
        n.x = W - pad - sR - 8 - (sideIds.length - 1 - i) * stepX;
        n.y = pad + topH * 0.42;
        n.r = sR;
        n.placed = true;
      });
    }
    for (const n of nodes.values()) {
      if (n.type === 'peer' || n.type === 'origin') continue;
      n.lab = { x: n.x, y: n.y + n.r * (n.type === 'gateway' ? 0.9 : 1.15) + 4, align: 'center' };
    }
  }

  /* ---- frame -> state ---- */
  function applyPeer(n, p, now) {
    n.data = p;
    const alive = p.alive !== false;
    const wasAlive = n.prevAlive;
    setAlive(n, alive, now);
    const act = Math.max(0, Math.floor(num(p.active)));
    if (!inited || n.prevActive === null) {
      setShownInstant(n, act);
      n.pendingV = null;
      n.pendingWave = null;
    } else if (act !== n.prevActive) {
      const w = waveAhead(n, (wv) => (wv.kind === 'current' && wv.version === act) || (wv.kind === 'revoke' && wv.version === n.shownV));
      if (w && act !== n.shownV) {
        n.pendingV = act; // switch colour when the wave front reaches this node
        n.pendingWave = w;
      } else {
        n.pendingV = null;
        n.pendingWave = null;
        if (act !== n.shownV) setShown(n, act, now, act > 0);
      }
    }
    n.prevActive = act;
    const shownAct = n.pendingV !== null ? n.shownV : act;

    const dead = new Set();
    for (const d of arr(p.dead)) {
      const v = num(d, NaN);
      if (Number.isFinite(v)) dead.add(v);
    }
    if (inited && n.prevDead && alive && wasAlive) {
      for (const v of dead) {
        if (n.prevDead.has(v)) continue;
        ensureRevokeWave(v, now);
        if (!waveAhead(n, (wv) => wv.kind === 'revoke' && wv.version === v)) {
          ripple(n, COL.crit, false, now, 0);
          n.flash = Math.max(n.flash, 0.7);
          n.flashHex = COL.crit;
        }
      }
    }
    n.prevDead = dead;

    const prog = obj(p.progress);
    const seen = new Set();
    const inc = new Set();
    for (const key of Object.keys(prog)) {
      const v = num(key, NaN);
      if (!Number.isFinite(v) || v <= 0) continue;
      const pr = arr(prog[key]);
      const have = num(pr[0]);
      const total = num(pr[1]);
      const frac = total > 0 ? clamp(have / total, 0, 1) : 0;
      const complete = total > 0 && have >= total;
      if (!complete) inc.add(v);
      else if (inited && alive && wasAlive && n.prevInc.has(v) && !dead.has(v)) {
        ripple(n, versionColor(v), false, now, 0);
        n.pulse = Math.max(n.pulse, 0.8);
        n.pulseHex = versionColor(v);
      }
      let want = alive && !dead.has(v) && v !== shownAct && (!complete || v > shownAct);
      let ring = n.rings.get(v);
      if (!want && ring && ring.aTo > 0 && dead.has(v) && inited) {
        const w = waveAhead(n, (wv) => wv.kind === 'revoke' && wv.version === v);
        if (w) {
          want = true; // keep it until the red front passes
          ring.hold = w;
        }
      }
      if (!want) continue;
      seen.add(v);
      if (!ring) {
        ring = { v, disp: inited ? 0 : frac, target: frac, a: inited && !reduced ? 0 : 1, aTo: 1, hold: null, complete };
        n.rings.set(v, ring);
      }
      if (!ring.hold) ring.target = frac;
      ring.aTo = 1;
      ring.complete = complete;
    }
    for (const ring of n.rings.values()) {
      if (!seen.has(ring.v)) {
        ring.aTo = 0;
        ring.hold = null;
      }
    }
    n.prevInc = inc;
  }

  function applyFrame(f, now) {
    const raft = obj(f.raft);
    // Fleet-wide switch: a version became current.
    const cur = Math.max(0, Math.floor(num(raft.current)));
    if (inited && prevCurrent !== null && cur !== prevCurrent && cur > 0) emitWave('current', cur, versionColor(cur), now);
    prevCurrent = cur;
    // Revocations recorded by Raft.
    const known = new Set();
    for (const d of arr(raft.deaths)) {
      const v = num(obj(d).version, NaN);
      if (Number.isFinite(v)) known.add(v);
    }
    for (const v of known) {
      if (inited) ensureRevokeWave(v, now);
      else waved.add(v);
    }
    // Raft leader crown.
    let lid = raft.leader ? str(raft.leader) : '';
    if (!lid) {
      const lo = arr(f.origins).find((o) => o && o.leader === true && o.alive !== false);
      lid = lo ? str(lo.id) : '';
    }
    setGlide(crown, lid && nodes.has(lid) ? lid : null, now);

    for (const o of arr(f.origins)) {
      const n = o && nodes.get(str(o.id));
      if (!n || n.type !== 'origin') continue;
      n.data = o;
      setAlive(n, o.alive !== false, now);
    }
    for (const p of arr(f.peers)) {
      const n = p && nodes.get(str(p.id));
      if (!n || n.type !== 'peer') continue;
      applyPeer(n, p, now);
      for (const v of n.prevDead || []) known.add(v);
    }
    for (const g of arr(f.gateways)) {
      const n = g && nodes.get(str(g.id));
      if (!n || n.type !== 'gateway') continue;
      n.data = g;
      setAlive(n, g.alive !== false, now);
      const gv = Math.max(0, Math.floor(num(g.current)));
      if (!inited || n.prevActive === null) setShownInstant(n, gv);
      else if (gv !== n.prevActive && g.alive !== false) {
        const w = waveAhead(n, (wv) => wv.kind === 'current' && wv.version === gv);
        if (w) {
          n.pendingV = gv;
          n.pendingWave = w;
        } else if (gv !== n.shownV) setShown(n, gv, now, gv > 0);
      }
      if (g.alive !== false) n.prevActive = gv;
    }
    const val = f.validator && typeof f.validator === 'object' ? f.validator : null;
    if (val) {
      const n = nodes.get(str(val.id || 'validator'));
      if (n && n.type === 'validator') {
        n.data = val;
        setAlive(n, val.alive !== false, now);
      }
    }
    const pub = nodes.get(PUB_ID);
    if (pub) pub.data = { package_mb: obj(f.scale).package_mb };

    // Rooms: leader star ring and split divider.
    const info = new Map();
    for (const r of arr(raft.rooms)) if (r && r.room !== null && r.room !== undefined) info.set(str(r.room), r);
    for (const room of model.rooms) {
      const rs = roomStates.get(room.id);
      if (!rs) continue;
      const inf = info.get(room.id) || null;
      rs.info = inf;
      let lead = inf && inf.leader ? str(inf.leader) : '';
      if (!lead) {
        const cnt = new Map();
        for (const id of room.members) {
          const d = obj(nodes.get(id) && nodes.get(id).data);
          if (d.alive !== false && d.leader) cnt.set(str(d.leader), (cnt.get(str(d.leader)) || 0) + 1);
        }
        let bestN = 0;
        for (const [id, c] of cnt) if (c > bestN) { bestN = c; lead = id; }
      }
      if (lead && !(nodes.has(lead) && room.members.includes(lead))) lead = '';
      setGlide(rs.lead, lead || null, now);

      const members = room.members.map((id) => nodes.get(id)).filter(Boolean);
      const cutM = members.filter((n) => obj(n.data).cut === true);
      let A = [];
      let B = [];
      if (cutM.length && members.length >= 2) {
        if (cutM.length === members.length) {
          // A room split: the first half of the room cannot reach the second half.
          const h = Math.floor(members.length / 2);
          A = members.slice(0, h);
          B = members.slice(h);
        } else {
          A = cutM;
          B = members.filter((n) => !cutM.includes(n));
        }
      }
      const on = A.length > 0 && B.length > 0;
      if (on) {
        rs.cutA = A.map((n) => n.id);
        rs.cutB = B.map((n) => n.id);
      }
      if (on !== rs.cutOn) {
        rs.cutOn = on;
        rs.cutT0 = inited ? now : -1e9;
        markAnim(now + 800);
      }
    }
    // Forget revocations that are gone (fleet reset) so a later one animates again.
    for (const v of [...waved]) if (!known.has(v)) waved.delete(v);
  }

  /* ---- public: update ---- */
  function update(f) {
    if (destroyed || !f || typeof f !== 'object') return;
    frame = f;
    const now = performance.now();
    if (computeReduced() !== reduced) onReduce(); // <html data-motion> may have been toggled
    try {
      syncModel(f);
      const hasFleet = arr(f.peers).length > 0 || arr(f.origins).length > 0;
      applyFrame(f, now);
      ingestFlows(f, now);
      if (hasFleet) inited = true;
      if (hover) refreshTip(true);
      if (now - ariaAt > 1000) {
        ariaAt = now;
        updateAria(f);
      }
    } catch (err) {
      // A malformed frame must never break the page; the next frame repairs the state.
      if (typeof console !== 'undefined') console.warn('[topology] frame skipped:', err);
    }
    dirty = true;
    schedule();
  }

  function updateAria(f) {
    const peers = arr(f.peers);
    const alive = peers.filter((p) => p && p.alive !== false).length;
    const raft = obj(f.raft);
    const cur = num(raft.current);
    const parts = [`Bản đồ cụm FleetCast: ${alive}/${peers.length} máy sống`];
    parts.push(cur > 0 ? `bản hiện hành ${vlabel(cur)}` : 'chưa có bản hiện hành');
    parts.push(raft.leader ? `leader Raft ${raft.leader}` : 'chưa có leader Raft');
    root.setAttribute('aria-label', parts.join(', '));
  }
  function vlabel(v) {
    const n = num(v, 0);
    const row = arr(obj(frame && frame.raft).versions).find((x) => x && num(x.version, -1) === n);
    return row && row.label ? str(row.label) : `v${n}`;
  }

  /* ---- animation step ---- */
  function step(now, dt) {
    let busy = now < animUntil;
    if (liveCount > 0) {
      busy = true;
      for (let i = 0; i < MAX_PARTICLES; i++) {
        const s = slots[i];
        if (s.on && now >= s.t0 + s.dur) {
          s.on = false;
          liveCount--;
          land(s);
        }
      }
      if (liveCount < 0) liveCount = 0;
    }
    if (waves.length) {
      busy = true;
      for (let i = waves.length - 1; i >= 0; i--) {
        const w = waves[i];
        const p = (now - w.t0) / w.dur;
        const R = waveRadius(w, p);
        for (const n of nodes.values()) {
          if (!n.placed || w.passed.has(n)) continue;
          if (Math.hypot(n.x - clusterPt.x, n.y - clusterPt.y) <= R) onWavePass(w, n, now);
        }
        if (p >= 1) {
          finishWave(w, now);
          waves.splice(i, 1);
        }
      }
    }
    if (ripples.length) {
      busy = true;
      let j = 0;
      for (let i = 0; i < ripples.length; i++) {
        const rp = ripples[i];
        if (now - rp.t0 < rp.dur) ripples[j++] = rp;
      }
      ripples.length = j;
    }
    const kRing = reduced ? 1 : 1 - Math.exp(-dt / 200);
    const kA = reduced ? 1 : 1 - Math.exp(-dt / 170);
    const dPulse = Math.exp(-dt / 260);
    const dFlash = Math.exp(-dt / 420);
    const dBump = Math.exp(-dt / 300);
    const kHl = reduced ? 1 : 1 - Math.exp(-dt / (HL_MS / 3));
    for (const room of model.rooms) {
      const rs = roomStates.get(room.id);
      if (!rs) continue;
      const want = hlWantRoom(room);
      if (Math.abs(want - rs.hl) > 0.005) { rs.hl += (want - rs.hl) * kHl; busy = true; } else rs.hl = want;
    }
    for (const n of nodes.values()) {
      const want = hlWantNode(n);
      if (Math.abs(want - n.hl) > 0.005) { n.hl += (want - n.hl) * kHl; busy = true; } else n.hl = want;
      if (n.pulse > 0.004) { n.pulse *= dPulse; busy = true; } else n.pulse = 0;
      if (n.flash > 0.004) { n.flash *= dFlash; busy = true; } else n.flash = 0;
      if (n.bump > 0.004) { n.bump *= dBump; busy = true; } else n.bump = 0;
      if (n.pendingWave && (n.pendingWave.done || reduced)) {
        const v = n.pendingV;
        n.pendingV = null;
        n.pendingWave = null;
        setShown(n, v, now, false);
      }
      for (const ring of n.rings.values()) {
        if (ring.hold && (ring.hold.done || reduced)) {
          ring.hold = null;
          ring.aTo = 0;
        }
        const dd = ring.target - ring.disp;
        if (Math.abs(dd) > 0.0015) { ring.disp += dd * kRing; busy = true; } else ring.disp = ring.target;
        const da = ring.aTo - ring.a;
        if (Math.abs(da) > 0.01) { ring.a += da * kA; busy = true; } else ring.a = ring.aTo;
        if (ring.aTo === 0 && ring.a === 0) n.rings.delete(ring.v);
      }
    }
    return busy;
  }

  /* ---- drawing ---- */
  // Quadratic control point: midpoint pushed sideways by k * |ab| (k > 0 bends to the left of a -> b).
  function curveCtrl(ax, ay, bx, by, k) {
    const dx = bx - ax;
    const dy = by - ay;
    return [(ax + bx) / 2 - dy * k, (ay + by) / 2 + dx * k];
  }

  function draw(now) {
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, size.w, size.h);
    if (!layoutOk) return;
    const fs = L.fs;
    const roomRadius = L.compact ? 6 : 8;
    const cHl = clusterHl();

    /* rooms: hairline boxes with a plain title */
    for (const room of model.rooms) {
      const rc = L.roomRects.get(room.id);
      const rs = roomStates.get(room.id);
      if (!rc || !rs) continue;
      ctx.globalAlpha = rs.hl;
      rrPath(ctx, rc.x + 0.5, rc.y + 0.5, rc.w - 1, rc.h - 1, roomRadius);
      ctx.fillStyle = COL.room;
      ctx.fill();
      const sel = selectedId !== null && selectedId === room.id;
      const hov = hover && hover.kind === 'room' && hover.id === room.id;
      ctx.lineWidth = sel ? 1.5 : 1;
      ctx.strokeStyle = sel ? COL.text : hov ? 'rgba(255,255,255,0.2)' : COL.roomEdge;
      ctx.stroke();
      // header
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      const hy = rc.y + (L.compact ? 12 : 17);
      const titleFont = `600 ${fs}px ${family}`;
      ctx.font = titleFont;
      ctx.fillStyle = COL.text2;
      const title = `Phòng ${room.id}`;
      ctx.fillText(title, rc.x + 12, hy);
      if (frame && str(frame.trial_group) === room.id) {
        const tagFont = `400 ${fs}px ${family}`;
        const label = 'phòng thử';
        const tv = num(obj(frame.raft).trial, 0);
        const tw = measure(label, tagFont);
        const dot = tv > 0 ? 10 : 0;
        const px = rc.x + rc.w - 12 - tw - dot;
        if (px > rc.x + 12 + measure(title, titleFont) + 8) {
          if (dot) {
            ctx.beginPath();
            ctx.arc(px + 3, hy, 3, 0, TAU);
            ctx.fillStyle = versionColor(tv);
            ctx.fill();
          }
          ctx.font = tagFont;
          ctx.fillStyle = COL.muted;
          ctx.fillText(label, px + dot, hy);
        }
      }
    }
    ctx.globalAlpha = 1;

    /* origin cluster label */
    if (model.origins.length && !L.compact) {
      ctx.globalAlpha = cHl;
      ctx.font = `400 ${fs}px ${family}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillStyle = COL.muted;
      ctx.fillText('kho gốc · Raft', clusterPt.x, L.clusterLabelY);
      ctx.globalAlpha = 1;
    }

    /* links: origin cluster -> room leaders -> members (static hairlines) */
    ctx.lineCap = 'round';
    ctx.lineWidth = 1;
    for (const room of model.rooms) {
      const rs = roomStates.get(room.id);
      if (!rs) continue;
      const a = glideAlpha(rs.lead, now);
      const pos = glidePos(rs.lead, now);
      if (!pos || a < 0.02) continue;
      const sx = clusterPt.x;
      const sy = clusterPt.linkY;
      const ex = pos.x;
      const ey = pos.y - L.leadR;
      const [qx, qy] = curveCtrl(sx, sy, ex, ey, originLinkK(pos.tgt));
      ctx.globalAlpha = a * Math.max(rs.hl, pos.tgt.hl);
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.quadraticCurveTo(qx, qy, ex, ey);
      ctx.strokeStyle = COL.link;
      ctx.stroke();
      ctx.globalAlpha = a * rs.hl;
      ctx.strokeStyle = COL.linkSoft;
      ctx.beginPath();
      for (const id of room.members) {
        if (id === rs.lead.cur) continue;
        const m = nodes.get(id);
        if (!m || !m.placed) continue;
        const d = Math.hypot(m.x - pos.x, m.y - pos.y);
        if (d < L.mR * 2.4) continue;
        const mk = routeK(`M>${pos.tgt.id}>${m.id}`, pos.tgt.x, pos.tgt.y, m.x, m.y, pos.tgt, m, 0);
        const [mx, my] = curveCtrl(pos.x, pos.y, m.x, m.y, mk);
        // trim both ends to the node edges (approximate along the end tangents)
        const t0x = mx - pos.x;
        const t0y = my - pos.y;
        const l0 = Math.hypot(t0x, t0y) || 1;
        const t1x = m.x - mx;
        const t1y = m.y - my;
        const l1 = Math.hypot(t1x, t1y) || 1;
        const cut = L.mR + 3;
        ctx.moveTo(pos.x + (t0x / l0) * cut, pos.y + (t0y / l0) * cut);
        ctx.quadraticCurveTo(mx, my, m.x - (t1x / l1) * cut, m.y - (t1y / l1) * cut);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    /* split-room dividers: one dashed critical line (static) */
    for (const room of model.rooms) {
      const rs = roomStates.get(room.id);
      const rc = L.roomRects.get(room.id);
      if (!rs || !rc) continue;
      const pOff = rs.cutOn ? 1 : reduced ? 0 : 1 - clamp((now - rs.cutT0) / 320, 0, 1);
      if (pOff <= 0) continue;
      const A = rs.cutA.map((id) => nodes.get(id)).filter((n) => n && n.placed);
      const B = rs.cutB.map((id) => nodes.get(id)).filter((n) => n && n.placed);
      if (!A.length || !B.length) continue;
      const ca = centroid(A);
      const cb = centroid(B);
      let dx = cb[0] - ca[0];
      let dy = cb[1] - ca[1];
      const d = Math.hypot(dx, dy);
      if (d < 1) continue;
      dx /= d;
      dy /= d;
      const mx = (ca[0] + cb[0]) / 2;
      const my = (ca[1] + cb[1]) / 2;
      const seg = clipLine(mx, my, -dy, dx, rc.x + 8, rc.y + L.hdr - 4, rc.x + rc.w - 8, rc.y + rc.h - 8);
      if (!seg) continue;
      const grow = rs.cutOn ? (reduced ? 1 : easeOut(clamp((now - rs.cutT0) / 500, 0, 1))) : 1;
      const x2 = lerp(seg[0], seg[2], grow);
      const y2 = lerp(seg[1], seg[3], grow);
      ctx.save();
      ctx.globalAlpha = pOff * rs.hl;
      ctx.lineCap = 'butt';
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = COL.crit;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(seg[0], seg[1]);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.restore();
    }

    /* waves: a crisp front with a faint flat band behind it */
    for (const w of waves) {
      const p = clamp((now - w.t0) / w.dur, 0, 1);
      const R = waveRadius(w, p);
      const fade = 1 - p;
      const band = 24 + 40 * p;
      const inner = Math.max(0, R - band);
      const grd = ctx.createRadialGradient(clusterPt.x, clusterPt.y, inner, clusterPt.x, clusterPt.y, R);
      grd.addColorStop(0, rgba(w.c, 0));
      grd.addColorStop(1, rgba(w.c, 0.09 * fade));
      ctx.fillStyle = grd;
      ctx.beginPath();
      ctx.arc(clusterPt.x, clusterPt.y, R, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = rgba(w.c, 0.75 * fade);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(clusterPt.x, clusterPt.y, R, 0, TAU);
      ctx.stroke();
    }

    /* chunk particles: small flat dots with a short tail */
    if (liveCount > 0) {
      const size0 = L.pSize;
      const trail = liveCount > 350 ? 1 : TRAIL; // shorter tails when the map is very busy
      for (let i = 0; i < MAX_PARTICLES; i++) {
        const s = slots[i];
        if (!s.on || now < s.t0) continue;
        const p = (now - s.t0) / s.dur;
        if (p >= 1) continue;
        const ax = s.src.x;
        const ay = s.src.y;
        const bx = s.dst.x;
        const by = s.dst.y;
        // control point inline (this loop runs for up to MAX_PARTICLES every frame: no allocations)
        const cx = (ax + bx) / 2 - (by - ay) * s.k;
        const cy = (ay + by) / 2 + (bx - ax) * s.k;
        const env = Math.min(1, p / 0.08) * Math.min(1, (1 - p) / 0.1);
        const hlA = hlSet ? Math.max(s.src.hl === undefined ? cHl : s.src.hl, s.dst.hl === undefined ? 1 : s.dst.hl) : 1;
        const pair = sprites(s.hex);
        for (let t = trail; t >= 0; t--) {
          const pp = p - t * 0.045;
          if (pp <= 0) continue;
          const e = easeInOut(pp);
          const u = 1 - e;
          const x = u * u * ax + 2 * u * e * cx + e * e * bx;
          const y = u * u * ay + 2 * u * e * cy + e * e * by;
          if (t === 0) {
            ctx.globalAlpha = env * hlA;
            ctx.drawImage(pair.head, x - size0 / 2, y - size0 / 2, size0, size0);
          } else {
            const sz = size0 * (0.8 - t * 0.15);
            ctx.globalAlpha = env * hlA * (0.45 - t * 0.12);
            ctx.drawImage(pair.soft, x - sz / 2, y - sz / 2, sz, sz);
          }
        }
      }
      ctx.globalAlpha = 1;
    }

    /* nodes */
    for (const n of nodes.values()) {
      if (!n.placed) continue;
      ctx.globalAlpha = n.hl;
      if (n.type === 'peer') drawPeer(n, now);
      else if (n.type === 'origin') drawOrigin(n, now);
      else if (n.type === 'gateway') drawGateway(n, now);
      else if (n.type === 'validator') drawValidator(n, now);
      else if (n.type === 'publisher') drawPublisher(n);
    }
    ctx.globalAlpha = 1;

    /* ripples on top: thin rings, normal blending */
    if (ripples.length) {
      for (const rp of ripples) {
        if (now < rp.t0) continue;
        const p = (now - rp.t0) / rp.dur;
        if (p >= 1) continue;
        const x = rp.node ? rp.node.x : rp.x;
        const y = rp.node ? rp.node.y : rp.y;
        const rad = rp.r0 + (rp.r1 - rp.r0) * easeOut(p);
        ctx.strokeStyle = rgba(rp.c, Math.pow(1 - p, 1.6) * 0.65 * (rp.node ? rp.node.hl : 1));
        ctx.lineWidth = rp.w;
        ctx.beginPath();
        ctx.arc(x, y, rad, 0, TAU);
        ctx.stroke();
      }
    }

    /* room leader: thin ring + small star badge (glides to a new leader) */
    for (const room of model.rooms) {
      const rs = roomStates.get(room.id);
      if (!rs) continue;
      const a = glideAlpha(rs.lead, now);
      const pos = glidePos(rs.lead, now);
      if (!pos || a < 0.02) continue;
      const bump = pos.tgt ? pos.tgt.bump : 0;
      const R = L.leadR * (1 + 0.06 * bump);
      ctx.globalAlpha = a * (pos.tgt ? pos.tgt.hl : 1);
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, R, 0, TAU);
      ctx.strokeStyle = 'rgba(237,237,239,0.4)';
      ctx.lineWidth = 1;
      ctx.stroke();
      const ang = (-135 * Math.PI) / 180;
      const bx = pos.x + Math.cos(ang) * R;
      const by = pos.y + Math.sin(ang) * R;
      const sb = clamp(L.mR * 0.34, 4.5, 7);
      ctx.beginPath();
      ctx.arc(bx, by, sb, 0, TAU);
      ctx.fillStyle = COL.bg;
      ctx.fill();
      starPath(ctx, bx, by, sb * 0.78, sb * 0.34);
      ctx.fillStyle = COL.text;
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    /* Raft leader crown (monochrome) */
    const ca = glideAlpha(crown, now);
    const cpos = glidePos(crown, now);
    if (cpos && ca > 0.02) {
      const tgt = cpos.tgt;
      const r = L.oR * (1 + 0.08 * (tgt ? tgt.bump : 0));
      const w = Math.max(9, L.oR * 1.1);
      const h = w * 0.6;
      ctx.globalAlpha = ca * (tgt ? tgt.hl : 1);
      crownPath(ctx, cpos.x, cpos.y - r - 3, w, h);
      ctx.fillStyle = COL.crown;
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    /* hover + selection */
    const hn = hover && hover.kind === 'node' ? hover.node : null;
    if (hn && hn.placed && hn.type !== 'publisher') {
      ctx.beginPath();
      ctx.arc(hn.x, hn.y, focusR(hn) - 1, 0, TAU);
      ctx.strokeStyle = 'rgba(237,237,239,0.3)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    const sn = selectedId !== null ? nodes.get(selectedId) : null;
    if (sn && sn.placed) {
      ctx.beginPath();
      ctx.arc(sn.x, sn.y, focusR(sn) + 1, 0, TAU);
      ctx.strokeStyle = COL.text;
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    /* labels */
    ctx.font = `500 ${fs}px ${family}`;
    ctx.textBaseline = 'top';
    for (const n of nodes.values()) {
      if (!n.placed || n.type === 'publisher') continue;
      const alive = aliveVal(n, now);
      const strong = (hn && hn === n) || (sn && sn === n);
      ctx.globalAlpha = n.hl;
      ctx.fillStyle = strong ? COL.text : alive > 0.5 ? COL.text2 : COL.faint;
      if (n.type === 'peer') {
        ctx.textAlign = 'center';
        ctx.fillText(n.id, n.x, n.y + L.labelDy);
      } else if (n.type === 'origin') {
        if (!n.lab || L.compact) continue; // compact: ids live in the tooltip
        ctx.textAlign = n.lab.align;
        ctx.textBaseline = 'middle';
        ctx.fillText(n.id, n.lab.x, n.lab.y);
        ctx.textBaseline = 'top';
      } else if (n.lab) {
        ctx.textAlign = 'center';
        ctx.fillText(n.type === 'validator' ? 'giám khảo' : n.id, n.lab.x, n.lab.y);
      }
    }
    ctx.globalAlpha = 1;
    const pub = nodes.get(PUB_ID);
    if (pub && pub.placed && !L.compact) {
      ctx.font = `400 ${fs}px ${family}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = COL.muted;
      ctx.fillText('tải lên', pub.x + pub.r + 6, pub.y);
    }
  }

  function focusR(n) {
    if (n.type === 'peer') return L.leadR + 3;
    if (n.type === 'origin') return n.r * 1.5 + 3;
    return n.r * 1.6 + 3;
  }
  function centroid(list) {
    let x = 0;
    let y = 0;
    for (const n of list) {
      x += n.x;
      y += n.y;
    }
    return [x / list.length, y / list.length];
  }
  function clipLine(px, py, dx, dy, x0, y0, x1, y1) {
    let t0 = -1e6;
    let t1 = 1e6;
    if (Math.abs(dx) > 1e-6) {
      const a = (x0 - px) / dx;
      const b = (x1 - px) / dx;
      t0 = Math.max(t0, Math.min(a, b));
      t1 = Math.min(t1, Math.max(a, b));
    } else if (px < x0 || px > x1) return null;
    if (Math.abs(dy) > 1e-6) {
      const a = (y0 - py) / dy;
      const b = (y1 - py) / dy;
      t0 = Math.max(t0, Math.min(a, b));
      t1 = Math.min(t1, Math.max(a, b));
    } else if (py < y0 || py > y1) return null;
    if (t1 <= t0) return null;
    return [px + dx * t0, py + dy * t0, px + dx * t1, py + dy * t1];
  }

  function badge(x, y, r) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fillStyle = COL.bg;
    ctx.fill();
    ctx.strokeStyle = COL.nodeEdge;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  function drawCross(x, y, s, alpha, color) {
    ctx.strokeStyle = color || `rgba(125,128,136,${alpha})`;
    ctx.lineWidth = Math.max(1.25, s * 0.24);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x - s, y - s);
    ctx.lineTo(x + s, y + s);
    ctx.moveTo(x + s, y - s);
    ctx.lineTo(x - s, y + s);
    ctx.stroke();
  }

  // Machine: flat disc in the active version colour; thin progress arcs outside it; state marks.
  function drawPeer(n, now) {
    const d = obj(n.data);
    const alive = aliveVal(n, now);
    const sc = (0.9 + 0.1 * alive) * (1 + 0.06 * n.bump + 0.04 * n.flash);
    const r = n.r * sc;
    const x = n.x;
    const y = n.y;
    const c = nodeColor(n, now);
    const hasV = n.shownV > 0 || (!reduced && now - n.colT0 < COLOR_MS);

    // progress arcs (one per in-flight / staged version, newest outermost)
    if (n.rings.size) {
      const list = [...n.rings.values()].sort((a, b) => a.v - b.v);
      ctx.lineCap = 'round';
      list.forEach((ring, i) => {
        if (ring.a <= 0.01) return;
        const rr = L.ringBase * (sc > 1 ? sc : 1) + i * L.ringStep;
        const vc = rgb(versionColor(ring.v));
        const a = ring.a * (0.35 + 0.65 * alive);
        ctx.lineWidth = L.ringW;
        ctx.beginPath();
        ctx.arc(x, y, rr, 0, TAU);
        ctx.strokeStyle = `rgba(255,255,255,${0.08 * a})`;
        ctx.stroke();
        if (ring.disp > 0.002) {
          ctx.beginPath();
          ctx.arc(x, y, rr, -Math.PI / 2, -Math.PI / 2 + TAU * ring.disp);
          ctx.strokeStyle = rgba(vc, a);
          ctx.stroke();
        }
      });
      ctx.lineCap = 'butt';
    }

    // body: flat fill; a chunk landing / a wave passing lifts it slightly toward white
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    if (hasV) {
      const lift = Math.max(n.pulse * 0.16, n.flash * 0.28);
      let fill = lift > 0.01 ? mixRgb(c, WHITE, lift) : c;
      if (alive < 1) fill = mixRgb(rgb(COL.deadFill), fill, alive * alive);
      ctx.fillStyle = rgba(fill, 1);
    } else {
      ctx.fillStyle = alive < 1 ? COL.deadFill : COL.none;
    }
    ctx.fill();
    if (!hasV || alive < 0.99) {
      ctx.lineWidth = 1;
      ctx.strokeStyle = COL.noneEdge;
      ctx.stroke();
    }

    // quarantined: amber inner ring
    if (d.quarantined) {
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = COL.warn;
      ctx.beginPath();
      ctx.arc(x, y, Math.max(1, r - 0.75), 0, TAU);
      ctx.stroke();
    }
    // partitioned: dashed critical outline (static)
    if (d.cut) {
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.lineWidth = 1.25;
      ctx.strokeStyle = COL.crit;
      ctx.beginPath();
      ctx.arc(x, y, r + 2, 0, TAU);
      ctx.stroke();
      ctx.restore();
    }
    // off
    if (alive < 0.99) drawCross(x, y, r * 0.28, 1 - alive);

    // status badges: slow (clock), stalled (pause)
    const bR = clamp(L.mR * 0.34, 4.2, 7);
    let slot = 0;
    const badgeAt = () => {
      const a = ((-40 + slot * 38) * Math.PI) / 180;
      slot++;
      return [x + Math.cos(a) * (r + 1), y + Math.sin(a) * (r + 1)];
    };
    if (d.slow && alive > 0.5) {
      const [bx, by] = badgeAt();
      badge(bx, by, bR);
      ctx.strokeStyle = COL.warn;
      ctx.lineWidth = Math.max(1, bR * 0.2);
      ctx.beginPath();
      ctx.arc(bx, by, bR * 0.56, 0, TAU);
      ctx.moveTo(bx, by);
      ctx.lineTo(bx, by - bR * 0.4);
      ctx.moveTo(bx, by);
      ctx.lineTo(bx + bR * 0.3, by + bR * 0.12);
      ctx.stroke();
    }
    if (d.stalled && alive > 0.5) {
      const [bx, by] = badgeAt();
      badge(bx, by, bR);
      ctx.fillStyle = COL.warn;
      const bw = bR * 0.26;
      const bh = bR * 0.9;
      ctx.fillRect(bx - bw * 1.5, by - bh / 2, bw, bh);
      ctx.fillRect(bx + bw * 0.5, by - bh / 2, bw, bh);
    }
    // app machine: tiny white dot on the lower-left edge
    if (d.app) {
      const a = (135 * Math.PI) / 180;
      const ax = x + Math.cos(a) * (r - 0.5);
      const ay = y + Math.sin(a) * (r - 0.5);
      ctx.beginPath();
      ctx.arc(ax, ay, Math.max(2, L.mR * 0.14), 0, TAU);
      ctx.fillStyle = alive > 0.5 ? COL.text : COL.muted;
      ctx.fill();
      ctx.strokeStyle = COL.bg;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }

  // Origin (Raft node): small rounded square with a server glyph; the leader gets a white edge.
  function drawOrigin(n, now) {
    const d = obj(n.data);
    const alive = aliveVal(n, now);
    const isLeader = crown.want === n.id;
    const sc = (0.9 + 0.1 * alive) * (1 + 0.06 * n.bump + 0.04 * n.flash);
    const r = n.r * sc;
    const s = r * 0.92;
    const x = n.x;
    const y = n.y;
    rrPath(ctx, x - s, y - s, 2 * s, 2 * s, Math.min(4, s * 0.32));
    ctx.fillStyle = alive > 0.5 ? COL.node : COL.bg;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = isLeader && alive > 0.5 ? COL.text : COL.nodeEdge;
    ctx.stroke();
    if (n.flash > 0.02) {
      rrPath(ctx, x - s - 2.5, y - s - 2.5, 2 * s + 5, 2 * s + 5, Math.min(6, s * 0.4));
      ctx.strokeStyle = rgba(rgb(n.flashHex), 0.7 * n.flash);
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    // server glyph: three short bars
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(1, s * 0.11);
    ctx.strokeStyle = alive > 0.5 ? (isLeader ? 'rgba(237,237,239,0.9)' : 'rgba(161,163,170,0.7)') : 'rgba(95,98,106,0.6)';
    ctx.beginPath();
    for (let i = -1; i <= 1; i++) {
      const ly = y + i * s * 0.38;
      ctx.moveTo(x - s * 0.45, ly);
      ctx.lineTo(x + s * 0.45, ly);
    }
    ctx.stroke();
    if (alive < 0.99) drawCross(x, y, s * 0.36, 1 - alive);
    if (d.role && d.role !== 'leader' && d.role !== 'follower' && alive > 0.5) {
      // candidate / election in progress: small amber dot
      ctx.beginPath();
      ctx.arc(x + s, y - s, Math.max(2, s * 0.22), 0, TAU);
      ctx.fillStyle = COL.warn;
      ctx.fill();
      ctx.strokeStyle = COL.bg;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }

  // Gateway: small pill filled with the version it serves.
  function drawGateway(n, now) {
    const d = obj(n.data);
    const alive = aliveVal(n, now);
    const unknown = d.alive === null || d.alive === undefined;
    const sc = (0.9 + 0.1 * alive) * (1 + 0.06 * n.bump + 0.04 * n.flash);
    const w = n.r * 2.5 * sc;
    const h = n.r * 1.6 * sc;
    const x = n.x;
    const y = n.y;
    let c = nodeColor(n, now);
    const hasV = n.shownV > 0 || (!reduced && now - n.colT0 < COLOR_MS);
    if (alive < 1) c = mixRgb(rgb(COL.deadFill), c, alive * alive);
    rrPath(ctx, x - w / 2, y - h / 2, w, h, h / 2);
    const filled = hasV && !unknown;
    ctx.fillStyle = filled ? rgba(c, 1) : COL.none;
    ctx.fill();
    if (!filled || alive < 0.99) {
      ctx.save();
      if (unknown) ctx.setLineDash([3, 2.5]);
      ctx.lineWidth = 1;
      ctx.strokeStyle = COL.noneEdge;
      ctx.stroke();
      ctx.restore();
    }
    // two "lanes"
    ctx.strokeStyle = filled ? 'rgba(11,11,13,0.55)' : 'rgba(161,163,170,0.6)';
    ctx.lineWidth = Math.max(1, h * 0.1);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x - w * 0.22, y - h * 0.14);
    ctx.lineTo(x + w * 0.22, y - h * 0.14);
    ctx.moveTo(x - w * 0.22, y + h * 0.14);
    ctx.lineTo(x + w * 0.22, y + h * 0.14);
    ctx.stroke();
    const tv = num(d.trial, 0);
    if (tv > 0 && alive > 0.5) {
      ctx.beginPath();
      ctx.arc(x + w / 2 - 1, y - h / 2 + 1, Math.max(2.4, n.r * 0.3), 0, TAU);
      ctx.fillStyle = versionColor(tv);
      ctx.fill();
      ctx.strokeStyle = COL.bg;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    if (alive < 0.99) drawCross(x, y, h * 0.28, 1 - alive);
  }

  // Validator: diamond; amber edge + bar when its network is blocked.
  function drawValidator(n, now) {
    const d = obj(n.data);
    const alive = aliveVal(n, now);
    const sc = (0.9 + 0.1 * alive) * (1 + 0.06 * n.bump + 0.04 * n.flash);
    const r = n.r * 1.12 * sc;
    const x = n.x;
    const y = n.y;
    ctx.beginPath();
    ctx.moveTo(x, y - r);
    ctx.lineTo(x + r, y);
    ctx.lineTo(x, y + r);
    ctx.lineTo(x - r, y);
    ctx.closePath();
    ctx.fillStyle = alive > 0.5 ? COL.node : COL.bg;
    ctx.fill();
    ctx.lineWidth = d.blocked ? 1.25 : 1;
    ctx.strokeStyle = d.blocked ? COL.warn : COL.nodeEdge;
    ctx.stroke();
    if (alive > 0.5) {
      ctx.strokeStyle = d.blocked ? COL.warn : 'rgba(161,163,170,0.85)';
      ctx.lineWidth = Math.max(1.2, r * 0.14);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      if (d.blocked) {
        ctx.moveTo(x - r * 0.32, y);
        ctx.lineTo(x + r * 0.32, y);
      } else {
        ctx.moveTo(x - r * 0.34, y + r * 0.02);
        ctx.lineTo(x - r * 0.08, y + r * 0.28);
        ctx.lineTo(x + r * 0.36, y - r * 0.26);
      }
      ctx.stroke();
    }
    if (alive < 0.99) drawCross(x, y, r * 0.34, 1 - alive);
  }

  function drawPublisher(n) {
    const x = n.x;
    const y = n.y;
    const r = n.r * (1 + 0.08 * n.pulse);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fillStyle = COL.node;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = `rgba(255,255,255,${0.14 + 0.4 * n.pulse})`;
    ctx.stroke();
    ctx.strokeStyle = `rgba(161,163,170,${0.75 + 0.25 * n.pulse})`;
    ctx.lineWidth = Math.max(1.1, r * 0.15);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(x, y + r * 0.45);
    ctx.lineTo(x, y - r * 0.42);
    ctx.moveTo(x - r * 0.36, y - r * 0.08);
    ctx.lineTo(x, y - r * 0.45);
    ctx.lineTo(x + r * 0.36, y - r * 0.08);
    ctx.stroke();
  }

  /* ---- loop ---- */
  function schedule() {
    if (!raf && !destroyed && visible) raf = requestAnimationFrame(loop);
  }
  function loop(t) {
    raf = 0;
    if (destroyed || !visible) return;
    const d = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    if (d !== dpr) resize();
    const dt = lastStep ? clamp(t - lastStep, 0, 100) : 16.7;
    lastStep = t;
    const busy = step(t, dt);
    // Full rate while something moves; nothing at all while the fleet is idle (no ambient motion).
    if (busy || dirty) {
      draw(t);
      lastDraw = t;
      dirty = false;
    }
    if (busy) schedule();
    else lastStep = 0;
  }

  /* ---- sizing ---- */
  function readFamily() {
    try {
      const f = getComputedStyle(root).fontFamily;
      return f && f.trim() ? f : FONT_FALLBACK;
    } catch (_) {
      return FONT_FALLBACK;
    }
  }
  function resize() {
    if (destroyed) return;
    const w = root.clientWidth;
    const h = root.clientHeight;
    const d = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    if (d !== dpr) {
      dpr = d;
      spriteCache.clear();
    }
    size.w = w;
    size.h = h;
    const cw = Math.max(1, Math.round(w * dpr));
    const ch = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== cw) canvas.width = cw;
    if (canvas.height !== ch) canvas.height = ch;
    family = readFamily();
    measureCache.clear();
    computeLayout();
    dirty = true;
    draw(performance.now()); // the canvas was cleared by the resize: repaint now
    schedule();
  }

  /* ---- hover / tooltip / click ---- */
  function hitTest(x, y) {
    let best = null;
    let bd = Infinity;
    for (const n of nodes.values()) {
      if (!n.placed) continue;
      const hr = n.type === 'peer' ? L.leadR + 1 : n.type === 'publisher' ? n.r * 1.7 + 2 : n.r * 1.55 + 3;
      const dd = Math.hypot(x - n.x, y - n.y);
      if (dd <= hr && dd < bd) {
        bd = dd;
        best = n;
      }
    }
    if (best) return { kind: 'node', node: best };
    for (const room of model.rooms) {
      const rc = L.roomRects.get(room.id);
      if (!rc || x < rc.x || x > rc.x + rc.w || y < rc.y || y > rc.y + rc.h) continue;
      if (selectMode || y <= rc.y + L.hdr) return { kind: 'room', id: room.id };
    }
    return null;
  }
  const sameHit = (a, b) => (a === b) || (!!a && !!b && a.kind === b.kind && (a.kind === 'node' ? a.node === b.node : a.id === b.id));
  function localXY(e) {
    const rect = root.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  }
  function onMove(e) {
    const [x, y] = localXY(e);
    hoverXY = [x, y];
    const hit = hitTest(x, y);
    if (!sameHit(hit, hover)) {
      hover = hit;
      dirty = true;
      schedule();
      const selectable = !!hit && selectMode && !(hit.kind === 'node' && hit.node.type === 'publisher');
      root.classList.toggle(`${PFX}-hot`, selectable);
    }
    refreshTip(false);
  }
  function onLeave() {
    hover = null;
    hoverXY = null;
    root.classList.remove(`${PFX}-hot`);
    hideTip();
    dirty = true;
    schedule();
  }
  function onClick(e) {
    if (!selectMode) return;
    const [x, y] = localXY(e);
    const hit = hitTest(x, y);
    if (!hit) return;
    let payload = null;
    if (hit.kind === 'room') payload = { type: 'room', id: hit.id };
    else if (hit.node.type === 'peer') payload = { type: 'peer', id: hit.node.id };
    else if (hit.node.type === 'origin') payload = { type: 'origin', id: hit.node.id };
    else if (hit.node.type === 'gateway') payload = { type: 'gateway', id: hit.node.id };
    else if (hit.node.type === 'validator') payload = { type: 'validator', id: hit.node.id };
    if (!payload) return;
    for (const cb of selectCbs.slice()) {
      try {
        cb(payload);
      } catch (err) {
        if (typeof console !== 'undefined') console.error('[topology] onSelect callback failed:', err);
      }
    }
  }
  function hideTip() {
    tip.classList.remove(`${PFX}-on`);
    tipKey = '';
  }
  function refreshTip(rebuild) {
    if (!hover || !hoverXY) {
      hideTip();
      return;
    }
    const key = hover.kind === 'node' ? 'n:' + hover.node.id : 'r:' + hover.id;
    if (rebuild || key !== tipKey) {
      buildTip(hover);
      tipKey = key;
      tipW = tip.offsetWidth;
      tipH = tip.offsetHeight;
    }
    const [x, y] = hoverXY;
    let tx = x + 14;
    let ty = y + 16;
    if (tx + tipW > size.w - 4) tx = x - tipW - 12;
    if (ty + tipH > size.h - 4) ty = y - tipH - 12;
    tx = clamp(tx, 4, Math.max(4, size.w - tipW - 4));
    ty = clamp(ty, 4, Math.max(4, size.h - tipH - 4));
    tip.style.transform = `translate3d(${Math.round(tx)}px,${Math.round(ty)}px,0)`;
    tip.classList.add(`${PFX}-on`);
  }

  // DOM helpers for the tooltip (textContent only).
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }
  function verVal(v) {
    const b = el('b');
    if (num(v) > 0) {
      const dot = el('i', `${PFX}-tip-dot`);
      dot.style.background = versionColor(v);
      b.append(dot, document.createTextNode(vlabel(v)));
    } else b.textContent = '—';
    return b;
  }
  function row(label, value) {
    const r = el('div', `${PFX}-tip-row`);
    r.append(el('span', '', label));
    r.append(value instanceof Node ? value : el('b', '', value));
    return r;
  }
  function headRow(title, sub) {
    const h = el('div', `${PFX}-tip-h`);
    h.append(el('span', '', title));
    if (sub) h.append(el('span', `${PFX}-tip-sub`, sub));
    return h;
  }
  function flagsRow(flags) {
    if (!flags.length) return null;
    const f = el('div', `${PFX}-tip-flags`);
    for (const [text, tone] of flags) f.append(el('span', `${PFX}-tip-flag${tone ? ` ${PFX}-${tone}` : ''}`, text));
    return f;
  }
  function buildTip(hit) {
    const parts = [];
    if (hit.kind === 'room') {
      const room = model.rooms.find((r) => r.id === hit.id);
      const rs = roomStates.get(hit.id);
      const trial = frame && str(frame.trial_group) === hit.id;
      parts.push(headRow(`Phòng ${hit.id}`, trial ? 'phòng thử' : ''));
      const inf = rs && rs.info;
      const lead = rs && rs.lead.want;
      parts.push(row('Trưởng phòng', lead ? `${lead}${inf && inf.index ? ` · #${inf.index}` : ''}` : 'chưa có'));
      if (room) {
        const ps = room.members.map((id) => obj(nodes.get(id) && nodes.get(id).data));
        parts.push(row('Máy sống', `${ps.filter((p) => p.alive !== false).length}/${ps.length}`));
        const cnt = new Map();
        for (const p of ps) {
          const v = num(p.active);
          if (p.alive !== false && v > 0) cnt.set(v, (cnt.get(v) || 0) + 1);
        }
        for (const [v, c] of [...cnt].sort((a, b) => b[0] - a[0])) {
          const b = verVal(v);
          b.append(document.createTextNode(` × ${c}`));
          parts.push(row('Đang chạy', b));
        }
      }
      parts.push(flagsRow(rs && rs.cutOn ? [['cắt đôi', 'c']] : []));
    } else {
      const n = hit.node;
      const d = obj(n.data);
      if (n.type === 'peer') {
        parts.push(headRow(n.id, `Phòng ${n.group}`));
        parts.push(row('Đang chạy', verVal(d.active)));
        const prog = obj(d.progress);
        const dead = new Set(arr(d.dead).map((v) => num(v)));
        const keys = Object.keys(prog).map((k) => num(k, NaN)).filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => b - a);
        for (const v of keys.slice(0, 4)) {
          const pr = arr(prog[String(v)]);
          const have = num(pr[0]);
          const total = num(pr[1]);
          const b = el('b');
          b.append(document.createTextNode(dead.has(v) ? 'thu hồi' : `${have}/${total}`));
          const bar = el('span', `${PFX}-tip-bar`);
          const fill = el('i');
          fill.style.width = `${total > 0 ? Math.round(clamp(have / total, 0, 1) * 100) : 0}%`;
          fill.style.background = dead.has(v) ? COL.muted : versionColor(v);
          bar.append(fill);
          b.append(bar);
          parts.push(row(`Khối ${vlabel(v)}`, b));
        }
        const alive = d.alive !== false;
        const role = !alive ? '—' : d.leader && str(d.leader) === n.id ? 'trưởng phòng' : d.leader ? `theo ${d.leader}` : 'chưa có trưởng';
        parts.push(row('Vai trò', role));
        const flags = [];
        if (!alive) flags.push(['tắt', 'c']);
        if (d.cut) flags.push(['cắt mạng', 'c']);
        if (d.slow) flags.push(['chậm', 'w']);
        if (d.stalled) flags.push(['kẹt tải', 'w']);
        if (d.quarantined) flags.push(['cách ly', 'w']);
        if (d.app) {
          const loaded = arr(d.loaded).map((v) => vlabel(v));
          flags.push([loaded.length ? `app · nạp ${loaded.join(', ')}` : 'app', '']);
        }
        if (dead.size) flags.push([`biết thu hồi ${[...dead].sort((a, b) => a - b).map((v) => vlabel(v)).join(', ')}`, '']);
        parts.push(flagsRow(flags));
      } else if (n.type === 'origin') {
        const alive = d.alive !== false;
        const leader = crown.want === n.id;
        parts.push(headRow(n.id, 'kho gốc'));
        parts.push(row('Vai trò', !alive ? 'tắt' : leader ? 'leader Raft' : d.role === 'follower' ? 'follower' : str(d.role) || '—'));
        parts.push(row('Nhiệm kỳ', str(num(d.term))));
        parts.push(row('Commit', `#${num(d.commit)}`));
        parts.push(flagsRow(alive ? [] : [['tắt', 'c']]));
      } else if (n.type === 'gateway') {
        parts.push(headRow(n.id, 'cổng người dùng'));
        if (d.alive === null || d.alive === undefined) {
          parts.push(row('Trạng thái', 'qua log'));
          if (d.last_log_s !== null && d.last_log_s !== undefined) parts.push(row('Log cuối', `${num(d.last_log_s)} s trước`));
        } else if (d.alive === false) {
          parts.push(flagsRow([['tắt', 'c']]));
        } else {
          const b = verVal(d.current);
          if (num(d.current) > 0 && num(d.current_index) > 0) b.append(document.createTextNode(` · #${num(d.current_index)}`));
          parts.push(row('Phục vụ', b));
          if (num(d.trial) > 0) parts.push(row('Thử bóng', verVal(d.trial)));
          parts.push(row('Máy sẵn sàng', str(num(d.ready))));
          parts.push(row('Đã trả lời', str(num(d.delivered))));
        }
      } else if (n.type === 'validator') {
        parts.push(headRow('Giám khảo', n.id));
        if (d.judge) parts.push(row('Kiểu', str(d.judge)));
        const flags = [];
        if (d.alive === false) flags.push(['không trả lời', 'c']);
        if (d.blocked) flags.push(['mạng bị chặn', 'w']);
        if (!flags.length) parts.push(row('Mạng', 'thông'));
        parts.push(flagsRow(flags));
      } else if (n.type === 'publisher') {
        parts.push(headRow('Tải lên', 'người vận hành'));
        parts.push(row('Đích', 'kho gốc'));
        const mb = num(d.package_mb, NaN);
        if (Number.isFinite(mb)) parts.push(row('Gói', `${mb} MB`));
      }
    }
    tip.replaceChildren(...parts.filter(Boolean));
  }

  /* ---- observers / listeners ---- */
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerdown', onMove);
  canvas.addEventListener('pointerleave', onLeave);
  canvas.addEventListener('click', onClick);

  let ro = null;
  let onWinResize = null;
  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(() => resize());
    ro.observe(root);
  } else {
    onWinResize = () => resize();
    window.addEventListener('resize', onWinResize);
  }
  let io = null;
  if (typeof IntersectionObserver === 'function') {
    io = new IntersectionObserver((entries) => {
      const e = entries[entries.length - 1];
      const was = visible;
      visible = !!(e && e.isIntersecting);
      if (visible && !was) {
        lastStep = 0;
        dirty = true;
        schedule();
      }
    });
    io.observe(root);
  }
  function onReduce() {
    const next = computeReduced();
    if (next === reduced) return;
    reduced = next;
    if (reduced) {
      clearParticles();
      ripples = [];
      const now = performance.now();
      for (const w of waves) finishWave(w, now);
      waves = [];
    }
    dirty = true;
    schedule();
  }
  if (mq) {
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onReduce);
    else if (typeof mq.addListener === 'function') mq.addListener(onReduce);
  }

  resize();

  /* ---- public API ---- */
  return {
    update,
    onSelect(cb) {
      if (typeof cb !== 'function') return () => {};
      selectCbs.push(cb);
      return () => {
        const i = selectCbs.indexOf(cb);
        if (i >= 0) selectCbs.splice(i, 1);
      };
    },
    setSelected(id) {
      const v = id && typeof id === 'object' ? id.id : id;
      const next = v === null || v === undefined || v === '' ? null : String(v);
      if (next === selectedId) return;
      selectedId = next;
      dirty = true;
      schedule();
    },
    /** Dim everything except ids (node ids, room ids, or "origin" for the cluster); null / [] clears. */
    highlight(ids) {
      const list = Array.isArray(ids) ? ids : ids === null || ids === undefined || ids === '' ? [] : [ids];
      const clean = list.map((v) => (v && typeof v === 'object' ? v.id : v)).filter((v) => v !== null && v !== undefined && v !== '').map(String);
      const next = clean.length ? new Set(clean) : null;
      const same = (!next && !hlSet) || (next && hlSet && next.size === hlSet.size && [...next].every((v) => hlSet.has(v)));
      if (same) return;
      hlSet = next;
      lastStep = 0;
      dirty = true;
      schedule();
    },
    resize,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      if (ro) ro.disconnect();
      if (io) io.disconnect();
      if (onWinResize) window.removeEventListener('resize', onWinResize);
      if (mq) {
        if (typeof mq.removeEventListener === 'function') mq.removeEventListener('change', onReduce);
        else if (typeof mq.removeListener === 'function') mq.removeListener(onReduce);
      }
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerdown', onMove);
      canvas.removeEventListener('pointerleave', onLeave);
      canvas.removeEventListener('click', onClick);
      clearParticles();
      ripples = [];
      waves = [];
      nodes.clear();
      roomStates.clear();
      spriteCache.clear();
      measureCache.clear();
      selectCbs.length = 0;
      root.remove();
      releaseStyle();
    },
  };
}
