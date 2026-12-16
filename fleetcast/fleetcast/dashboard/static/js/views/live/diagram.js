/**
 * The live architecture diagram of "Hệ thống": category tiles in group boxes, fixed connectors that follow
 * the real topology, and flows that travel along those connectors.
 *
 *   createDiagram(host, { onNode(id) }) → {
 *     root,
 *     setTopology(topo) → bool   build nodes and groups (topology of demo/model.js topologyFromFrame)
 *     paint(views, { touched })  views[id] = { parts: [{ t, tone }], vc, ring: { p, c } | null, lead, off, cut }
 *     play(messages, opts)       messages [{ from, to[], label, mk, w, v?, n? }]; waves play one after the
 *                                other, a wave in parallel; opts { instant, onDone } → { finish(), cancel() }
 *     sendChunks(jobs, { onLand })  numbered chunk tiles along the connectors, one hop each, queued:
 *                                jobs [{ src, dst, idx, key, kind: origin | peer | cross | upload }]; a hop out of
 *                                a machine waits until the same chunk has landed there; onLand(job) on arrival
 *     setRelay(on)               draw the relay lane between the rooms (cross-room hops always use it)
 *     dock(node, onDock(bool))   keep node in the free slot of the right column (under "Kiểm định"); onDock(false)
 *                                when the layout has no such slot (narrow): the caller places it elsewhere
 *     wouldDock(extraH)          whether the slot would exist with the canvas extraH px taller
 *     setSelected(id), relayout(), clearFlows(), destroy()
 *   }
 *
 * Inside a room the machines sit in one row on the room's bus, the room leader first (system.js orders them),
 * so origin → leader is a short hop and the leader → peers sharing runs left to right along the bus. The
 * relay lane is a vertical line just left of the rooms, joining the room leaders.
 *
 * Wide layout (left to right): release side on the left, the three rooms in the middle, the consumers on
 * the right.
 *
 *   publisher → [Kho gốc] ─┬─▶ [Phòng A · thử] ◀─ [Kiểm định]
 *                          ├─▶ [Phòng B]      ◀─┐
 *                          └─▶ [Phòng C]      ◀─ [Cổng] ◀─ khách hàng
 *   top lane: Kho gốc ↔ Kiểm định (phán quyết); bottom lane: Kho gốc → Cổng (bản hiện hành)
 *
 * Narrow layout (under ~1050 px): the same graph from top to bottom; the diagram scrolls.
 */
import { el, setText, injectCSS, prefersReducedMotion } from "../../core.js";
import { nodeIcon, glyph, categoryOf } from "./icons.js";

injectCSS("diagram", `
.dg, .dg-legend {
  --dg-data: var(--flow-data, var(--accent, #338ced));
  --dg-req: var(--flow-request, #0e9384);
  --dg-ctl: var(--flow-control, #7a63d8);
  --dg-rev: var(--flow-revoke, var(--critical, #dc3c3d));
  --dg-edge: var(--diagram-edge, var(--border-hover, #3d3f45));
  --dg-grp-line: var(--diagram-group, var(--border-strong, #2e3035));
}
.dg {
  position: relative; flex: 1 1 0; min-height: 0; overflow-x: hidden; overflow-y: auto;
}
.dg-canvas { position: relative; width: 100%; }
.dg-svg { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
.dg-svg--edges { z-index: 1; }
.dg-svg--dots { z-index: 4; }
.dg-grp {
  position: absolute; z-index: 0; border: 1px solid var(--dg-grp-line); border-radius: var(--r-card, 8px);
  background: var(--diagram-group-bg, transparent);
}
.dg-grp.is-trial { border-color: var(--warning, #fbb315); border-width: 1.5px; }
.dg-grp.is-cluster { border-style: dashed; }
.dg-grp-h {
  position: absolute; left: 10px; top: 0; height: var(--dg-gh, 30px); display: flex; align-items: center; gap: 6px;
  font-size: var(--dg-fs-grp, 13px); font-weight: 600; color: var(--text-2); white-space: nowrap;
}
.dg-grp-h .fc-glyph { flex: none; }
/* rooms: the leader sits first (left) with its crown, so the room's name goes to the right */
.dg-grp.is-room .dg-grp-h { left: auto; right: 10px; }
.dg-grp-sub { font-weight: 400; color: var(--text-3); }
.dg-tag {
  display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 7px; border-radius: var(--r-sm, 4px);
  border: 1px solid var(--warning, #fbb315); font-size: 12px; font-weight: 500; color: var(--text);
}
.dg-tag i { width: 7px; height: 7px; border-radius: 50%; background: var(--warning, #fbb315); }
.dg-lane-label {
  position: absolute; z-index: 1; transform: translate(-50%, -50%); padding: 0 6px; font-size: 12px; line-height: 16px;
  color: var(--text-3); background: var(--bg); white-space: nowrap; pointer-events: none;
}

.dg-node {
  position: absolute; z-index: 2; display: flex; flex-direction: column; align-items: center; cursor: pointer;
  border-radius: var(--r-ctl, 6px); outline: none;
}
.dg-tile { position: relative; flex: none; width: var(--T); height: var(--T); }
.dg-tile > svg.fc-tile { display: block; width: 100%; height: 100%; transition: opacity var(--dur, 160ms) var(--ease, ease); }
.dg-node:hover .dg-tile > svg.fc-tile { opacity: 0.88; }
.dg-ring { position: absolute; left: -6px; top: -6px; width: calc(var(--T) + 12px); height: calc(var(--T) + 12px); overflow: visible; }
.dg-ring rect { fill: none; stroke-width: 3; stroke-linecap: round; }
.dg-ring .dg-ring-bg { stroke: var(--border-strong, #2e3035); }
.dg-vdot {
  position: absolute; right: -5px; bottom: -5px; width: 14px; height: 14px; border-radius: 50%;
  background: var(--c, var(--v-none)); border: 2.5px solid var(--bg);
}
.dg-crown {
  position: absolute; right: -9px; top: -9px; width: 22px; height: 22px; display: grid; place-items: center;
  border-radius: 50%; background: var(--bg); border: 1.5px solid var(--text-2); color: var(--text);
}
.dg-ring[hidden], .dg-slash[hidden] { display: none; }
.dg-slash { position: absolute; inset: -4px; width: calc(100% + 8px); height: calc(100% + 8px); color: var(--critical, #dc3c3d); }
.dg-name {
  margin-top: 5px; font-size: var(--dg-fs-name, 14px); line-height: var(--dg-lh-name, 20px); font-weight: 600;
  color: var(--text); white-space: nowrap; text-align: center;
}
.dg-st {
  display: flex; justify-content: center; gap: 8px; min-height: var(--dg-lh-st, 18px);
  font-size: var(--dg-fs-st, 13px); line-height: var(--dg-lh-st, 18px); color: var(--text-2); white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.dg-st .is-strong { color: var(--text); font-weight: 500; }
.dg-st .is-muted { color: var(--text-3); }
.dg-st .is-good { color: var(--good-ink, var(--good)); font-weight: 600; }
.dg-st .is-warning { color: var(--warning-ink, var(--warning)); font-weight: 600; }
.dg-st .is-critical { color: var(--critical-ink, var(--critical)); font-weight: 600; }
.dg-node.is-off .dg-tile > svg.fc-tile { opacity: 0.28; filter: grayscale(1); }
.dg-node.is-off .dg-name { color: var(--text-3); }
.dg-node.is-cut .dg-tile > svg.fc-tile { opacity: 0.45; }
.dg-node.is-hit .dg-tile::after {
  content: ""; position: absolute; inset: -5px; border-radius: calc(var(--T) * 0.23 + 5px);
  border: 2px solid var(--text-2); pointer-events: none;
}
.dg-node.is-selected .dg-tile::after {
  content: ""; position: absolute; inset: -5px; border-radius: calc(var(--T) * 0.23 + 5px);
  border: 2px solid var(--text); pointer-events: none;
}
.dg-node:focus-visible .dg-tile::after {
  content: ""; position: absolute; inset: -5px; border-radius: calc(var(--T) * 0.23 + 5px);
  border: 2px solid var(--accent, #338ced); pointer-events: none;
}

.dg-e { fill: none; stroke: var(--dg-edge); stroke-width: 1.5; stroke-linejoin: round; }
.dg-e.is-ctl { stroke-dasharray: 5 5; }
.dg-e.is-bus { stroke: var(--dg-grp-line); stroke-width: 1.5; }
.dg-head { fill: var(--dg-edge); }
.dg-fp { fill: none; stroke-width: 3.5; stroke-linecap: round; stroke-linejoin: round; transition: opacity 700ms var(--ease, ease); }
.dg-fp.is-out { opacity: 0; }
.dg-dot { stroke: var(--bg); stroke-width: 2.5; }

.dg-e.is-relay { stroke: var(--cat-network); stroke-width: 2; stroke-dasharray: 2 4; opacity: 0; transition: opacity 400ms var(--ease, ease), stroke-width 300ms var(--ease, ease); }
.dg.is-relay .dg-e.is-relay { opacity: 0.75; }
.dg .dg-e.is-relay.is-hot { opacity: 1; stroke-width: 3.5; stroke-dasharray: none; }
.dg-svg--tiles { z-index: 6; }
/* a tile: a light chip with the trail's colour as its border, so it stands out on its own coloured trail */
.dg-ct rect { fill: var(--panel); stroke-width: 2; filter: drop-shadow(0 1px 1.5px rgb(0 0 0 / 0.25)); }
.dg-ct text { font-size: 11px; font-weight: 700; text-anchor: middle; dominant-baseline: central; font-variant-numeric: tabular-nums; }
.dg-ct.is-cross rect { stroke-width: 2.5; }
.dg-ct.is-cross text { font-size: 12px; }
.dg-ctrail { fill: none; stroke-width: 2.5; stroke-linecap: round; stroke-linejoin: round; opacity: 0.55; transition: opacity 900ms var(--ease, ease); }
.dg-ctrail.is-cross { stroke-width: 3.5; opacity: 0.8; }
.dg-ctrail.is-out { opacity: 0; }
.dg-dock { position: absolute; z-index: 7; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }
.dg-pills { position: absolute; left: 0; top: 0; width: 100%; height: 100%; z-index: 5; pointer-events: none; }
.dg-pill {
  position: absolute; transform: translate(-50%, -50%); display: inline-flex; align-items: center; gap: 7px; height: 26px; padding: 0 10px;
  background: var(--panel); border: 1px solid var(--border-strong); border-radius: var(--r-ctl, 6px);
  font-size: 13px; font-weight: 600; color: var(--text); white-space: nowrap; font-variant-numeric: tabular-nums;
  opacity: 0; transition: opacity 400ms var(--ease, ease);
}
.dg-pill.is-on { opacity: 1; }
.dg-pill i { width: 9px; height: 9px; border-radius: 50%; flex: none; }

.dg-legend {
  flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 6px 14px; min-height: 20px;
  font-size: 12px; line-height: 16px; color: var(--text-3);
}
.dg-legend .dg-lg { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.dg-legend .dg-lg-sep { width: 1px; height: 14px; background: var(--border-strong); }
.dg-legend .dg-lg-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--c); }
.dg-legend .dg-lg-dot.is-off { background: transparent; border: 1.5px dashed var(--text-4, var(--text-3)); }
.dg-legend .dg-lg-line { width: 22px; height: 0; border-top: 3px solid var(--c); border-radius: 2px; }
.dg-legend .dg-lg-line.is-ctl { border-top-style: dashed; }
.dg-legend .dg-lg-line.is-relay { border-top-style: dotted; }
.dg-legend .dg-lg-chip { width: 16px; height: 11px; border-radius: 3px; background: var(--c); }
.dg-legend svg { flex: none; }
@media (prefers-reduced-motion: reduce) {
  html:not([data-motion="full"]) :is(.dg-fp, .dg-pill, .dg-tile > svg.fc-tile) { transition: none; }
}
`);

const SVG = (tag, attrs) => el(`svg:${tag}`, attrs);
const NAME = { publisher: "Người phát hành", customer: "Khách hàng", judge: "Giám khảo" };
const FLOW_VAR = { data: "var(--dg-data)", req: "var(--dg-req)", ctl: "var(--dg-ctl)", rev: "var(--dg-rev)" };
/** Labels worth showing even where space is tight. */
const KEY_LABELS = new Set(["trial", "eval", "eval-reply", "judge", "verdict-pass", "verdict-fail", "prepare", "vote-yes",
  "vote-wait", "vote-no", "commit-tx", "abort-tx", "revoke", "death", "ask", "read", "raft"]);
const BULK = new Set(["chunk", "upload", "read", "shadow", "repair", "push"]);

/** Which colour family a message belongs to. */
export function flowKind(mk) {
  switch (mk) {
    case "upload": case "chunk": case "trial": case "repair": case "push": return "data";
    case "ask": case "read": case "eval": case "eval-reply": case "shadow": return "req";
    case "revoke": case "death": return "rev";
    default: return "ctl";
  }
}

/** The dot of a label pill: an answer's tone, else the flow colour. */
function pillTone(mk, kind) {
  if (mk === "vote-yes" || mk === "verdict-pass" || mk === "commit-tx") return "var(--good)";
  if (mk === "vote-no" || mk === "verdict-fail" || mk === "abort-tx") return "var(--critical)";
  if (mk === "vote-wait") return "var(--warning)";
  return FLOW_VAR[kind];
}

/* ------------------------------------------------------------- geometry */

function dedupe(pts) {
  const out = [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (q && Math.abs(q.x - p.x) < 0.5 && Math.abs(q.y - p.y) < 0.5) continue;
    out.push({ x: p.x, y: p.y });
  }
  // drop middle points of straight runs
  for (let i = out.length - 2; i > 0; i--) {
    const a = out[i - 1], b = out[i], c = out[i + 1];
    if ((Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - c.x) < 0.5) || (Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - c.y) < 0.5)) {
      const dot = (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y);
      if (dot >= 0) out.splice(i, 1);
    }
  }
  return out;
}

/** An orthogonal polyline with rounded corners. */
function pathD(pts, r = 9) {
  pts = dedupe(pts);
  if (pts.length < 2) return "";
  const f = (n) => n.toFixed(1);
  let d = `M${f(pts[0].x)} ${f(pts[0].y)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i - 1], q = pts[i], s = pts[i + 1];
    const l1 = Math.hypot(q.x - p.x, q.y - p.y) || 1;
    const l2 = Math.hypot(s.x - q.x, s.y - q.y) || 1;
    const rr = Math.min(r, l1 / 2, l2 / 2);
    const a = { x: q.x - ((q.x - p.x) / l1) * rr, y: q.y - ((q.y - p.y) / l1) * rr };
    const b = { x: q.x + ((s.x - q.x) / l2) * rr, y: q.y + ((s.y - q.y) / l2) * rr };
    d += ` L${f(a.x)} ${f(a.y)} Q${f(q.x)} ${f(q.y)} ${f(b.x)} ${f(b.y)}`;
  }
  const z = pts[pts.length - 1];
  return d + ` L${f(z.x)} ${f(z.y)}`;
}

function arrowHead(pts, size = 7) {
  pts = dedupe(pts);
  const b = pts[pts.length - 1], a = pts[pts.length - 2];
  if (!a) return "";
  const ang = Math.atan2(b.y - a.y, b.x - a.x);
  const p1 = { x: b.x - size * Math.cos(ang - 0.5), y: b.y - size * Math.sin(ang - 0.5) };
  const p2 = { x: b.x - size * Math.cos(ang + 0.5), y: b.y - size * Math.sin(ang + 0.5) };
  return `M${b.x.toFixed(1)} ${b.y.toFixed(1)} L${p1.x.toFixed(1)} ${p1.y.toFixed(1)} L${p2.x.toFixed(1)} ${p2.y.toFixed(1)} Z`;
}

function overlap(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function fonts(T) {
  if (T >= 56) return { name: 16, st: 15, nl: 22, sl: 20, gh: 34, grp: 15 };
  if (T >= 48) return { name: 15, st: 14, nl: 21, sl: 19, gh: 32, grp: 14 };
  if (T >= 40) return { name: 14, st: 13, nl: 20, sl: 18, gh: 30, grp: 13 };
  return { name: 13, st: 12, nl: 18, sl: 16, gh: 28, grp: 12 };
}

/* --------------------------------------------------------------- layout */

/**
 * Positions for every node and group, the group graph (edges with ports at both ends), the lines drawn at
 * rest and the canvas height. Node box: { x, y, w, cx, cy } with the tile at (cx - T/2, y).
 */
function computeLayout(topo, W, H) {
  const rooms = topo.rooms || [];
  if (!rooms.length && !(topo.origins || []).length) return null;
  const wide = wideLayout(topo, W, H);
  return wide || narrowLayout(topo, W);
}

function groupsOf(topo) {
  const gate = [topo.validator, topo.judge || "judge"].filter(Boolean);
  return {
    origins: topo.origins || [],
    gate,
    gateways: topo.gateways || [],
    rooms: (topo.rooms || []).map((r) => ({ id: r.id, trial: !!r.trial, machines: (r.machines || []).map((m) => m.id) })),
  };
}

function wideLayout(topo, W, H) {
  const G = groupsOf(topo);
  const nR = Math.max(1, G.rooms.length);
  const maxM = Math.max(1, ...G.rooms.map((r) => r.machines.length));
  const nO = Math.max(1, G.origins.length);
  const nG = G.gate.length;
  const nW = Math.max(1, G.gateways.length);
  const nRight = Math.max(nG, nW, 1);
  for (const T of [64, 60, 56, 52, 48, 44, 40, 36, 32]) {
    const f = fonts(T);
    const NH = T + 5 + f.nl + f.sl;
    const GH = f.gh, GP = 12, GB = 8, VG = 10;
    const roomH = GH + NH + GB;
    const lane = T >= 44 ? 30 : 24;
    const stackH = (n) => GH + n * NH + (n - 1) * VG + GB;
    const gateH = GH + NH + GB, gwH = gateH, oH = stackH(nO);
    let rgap = 10;
    const blockMin = nR * roomH + (nR - 1) * rgap;
    const rightMin = gateH + 18 + gwH;
    const block = Math.max(blockMin, rightMin, oH);
    const needH = block + 2 * lane;
    const mc0 = Math.max(T + 26, f.st * 7.6);
    const oc = f.st * 11.2;
    const rc = Math.max(T + 24, f.st * 8);
    const sc = Math.max(f.name * 8.8, T + 30);
    const oW = oc + 2 * GP + 12;
    const rW = nRight * rc + (nRight - 1) * VG + 2 * GP;
    let g1 = 26, bus = 48, lane2 = 48;
    const roomsMin = maxM * mc0 + (maxM - 1) * 12 + 2 * GP;
    const needW = sc + g1 + oW + bus + roomsMin + lane2 + rW + g1 + sc + 8;
    if (needW > W || needH > H) continue;
    // spread the spare room: gaps first, then wider machine cells, then an outer margin
    let extra = W - needW;
    const take = (cap, share) => { const d = Math.min(cap, extra * share); extra -= d; return d; };
    const d1 = take(40, 0.12); g1 += d1 / 2;
    bus += take(40, 0.08);
    lane2 += take(40, 0.08);
    const mcExtra = Math.min(extra / maxM, Math.max(0, 210 - mc0));
    const mc = mc0 + mcExtra;
    extra -= mcExtra * maxM;
    const mgap = 12 + Math.min(16, extra / Math.max(1, maxM - 1) / 2);
    extra -= (mgap - 12) * (maxM - 1);
    const margin = 4 + Math.max(0, extra / 2);
    // height spread
    const spareH = H - needH;
    rgap = 10 + Math.min(30, spareH / (nR + 1));
    const blockH = Math.max(nR * roomH + (nR - 1) * rgap, rightMin, oH);
    const Y0 = lane + Math.max(0, (H - 2 * lane - blockH) / 2);

    const L = { T, f, wide: true, nodes: {}, groups: {}, edges: [], statics: [], labels: [], inner: {}, height: H };
    const x0 = margin;
    // publisher
    const ox = x0 + sc + g1;
    const roomsX = ox + oW + bus;
    const roomsW = maxM * mc + (maxM - 1) * mgap + 2 * GP;
    const rightX = roomsX + roomsW + lane2;
    const custX = rightX + rW + g1;
    const xb = ox + oW + bus / 2;
    const xr = roomsX + roomsW + lane2 / 2;
    const xRelay = roomsX - Math.max(10, Math.min(18, bus * 0.3));
    // rooms
    const busY = {};
    G.rooms.forEach((r, i) => {
      const y = Y0 + i * (roomH + rgap);
      L.groups[`room:${r.id}`] = { x: roomsX, y, w: roomsW, h: roomH };
      r.machines.forEach((id, j) => {
        const x = roomsX + GP + j * (mc + mgap);
        L.nodes[id] = { x, y: y + GH, w: mc, cx: x + mc / 2, cy: y + GH + T / 2 };
      });
      busY[r.id] = y + GH + T / 2;
      L.inner[`room:${r.id}`] = { type: "row" };
      L.statics.push({ pts: [{ x: roomsX, y: busY[r.id] }, { x: roomsX + roomsW, y: busY[r.id] }], cls: "is-bus" });
    });
    const roomsTop = Y0;
    const roomsBottom = Y0 + nR * roomH + (nR - 1) * rgap;
    // origins (stacked, centred on the rooms)
    const oy = (roomsTop + roomsBottom) / 2 - oH / 2;
    const og = { x: ox, y: oy, w: oW, h: oH };
    L.groups.origins = og;
    const obx = ox + 12;
    G.origins.forEach((id, i) => {
      const y = oy + GH + i * (NH + VG);
      const x = ox + GP + 12;
      L.nodes[id] = { x, y, w: oc, cx: x + oc / 2, cy: y + T / 2 };
    });
    L.inner.origins = { type: "bracket", bx: obx };
    if (G.origins.length > 1) {
      const ys = G.origins.map((id) => L.nodes[id].cy);
      L.statics.push({ pts: [{ x: obx, y: ys[0] }, { x: obx, y: ys[ys.length - 1] }], cls: "is-ctl" });
      for (const id of G.origins) L.statics.push({ pts: [{ x: obx, y: L.nodes[id].cy }, { x: L.nodes[id].cx - T / 2, y: L.nodes[id].cy }], cls: "is-ctl" });
    }
    const ogcy = oy + oH / 2;
    const oR = ox + oW;
    // gate (top right, level with room A) and gateways (bottom right)
    const gateG = { x: rightX, y: roomsTop, w: rW, h: gateH };
    L.groups.gate = gateG;
    // nodes in a row; the validator sits next to the trial room
    G.gate.forEach((id, i) => {
      const x = rightX + GP + i * (rc + VG);
      L.nodes[id] = { x, y: roomsTop + GH, w: rc, cx: x + rc / 2, cy: roomsTop + GH + T / 2 };
    });
    L.inner.gate = { type: "row" };
    if (G.gate.length > 1) {
      const a = L.nodes[G.gate[0]], b = L.nodes[G.gate[G.gate.length - 1]];
      L.statics.push({ pts: [{ x: a.cx, y: a.cy }, { x: b.cx, y: b.cy }], cls: "is-ctl" });
    }
    const gwY = roomsBottom - gwH;
    const gwG = { x: rightX, y: gwY, w: rW, h: gwH };
    L.groups.gateways = gwG;
    G.gateways.forEach((id, i) => {
      const x = rightX + GP + i * (rc + VG);
      L.nodes[id] = { x, y: gwY + GH, w: rc, cx: x + rc / 2, cy: gwY + GH + T / 2 };
    });
    L.inner.gateways = { type: "row" };
    const gwcy = gwY + GH + T / 2;
    // the two people
    L.nodes[topo.publisher || "publisher"] = { x: x0, y: ogcy - T / 2, w: sc, cx: x0 + sc / 2, cy: ogcy };
    L.nodes.customer = { x: custX, y: gwcy - T / 2, w: sc, cx: custX + sc / 2, cy: gwcy };
    const pub = L.nodes[topo.publisher || "publisher"];
    const cust = L.nodes.customer;
    // edges of the group graph (points go from port a to port b)
    const yTop = roomsTop - lane / 2 - 2;
    const yBot = roomsBottom + lane / 2 + 2;
    const E = (a, b, pts, pa, pb, kind, opts = {}) => L.edges.push(Object.assign({ a, b, pts, pa, pb, kind }, opts));
    E("publisher", "origins", [{ x: pub.cx + T / 2, y: ogcy }, { x: ox, y: ogcy }], { solo: true }, { x: ox, y: ogcy, sx: obx }, "data", { arrow: "b", draw: true });
    G.rooms.forEach((r) => {
      const g = `room:${r.id}`;
      E("origins", g, [{ x: oR, y: ogcy }, { x: xb, y: ogcy }, { x: xb, y: busY[r.id] }, { x: roomsX, y: busY[r.id] }],
        { x: oR, y: ogcy, sx: oR }, { x: roomsX, y: busY[r.id], sx: roomsX }, "data", { arrow: "b", draw: true });
      E("gateways", g, [{ x: rightX, y: gwcy }, { x: xr, y: gwcy }, { x: xr, y: busY[r.id] }, { x: roomsX + roomsW, y: busY[r.id] }],
        { x: rightX, y: gwcy, sx: rightX }, { x: roomsX + roomsW, y: busY[r.id], sx: roomsX + roomsW }, "req", { arrow: "b", draw: true });
    });
    for (let i = 0; i < G.rooms.length; i++) {
      for (let j = i + 1; j < G.rooms.length; j++) {
        const a = G.rooms[i].id, b = G.rooms[j].id;
        E(`room:${a}`, `room:${b}`, [{ x: roomsX, y: busY[a] }, { x: xRelay, y: busY[a] }, { x: xRelay, y: busY[b] }, { x: roomsX, y: busY[b] }],
          { x: roomsX, y: busY[a], sx: roomsX }, { x: roomsX, y: busY[b], sx: roomsX }, "data");
      }
    }
    if (G.rooms.length > 1) {
      const ys = G.rooms.map((r) => busY[r.id]);
      L.relay = { pts: [{ x: xRelay, y: Math.min(...ys) }, { x: xRelay, y: Math.max(...ys) }], stubs: ys.map((y) => [{ x: xRelay, y }, { x: roomsX, y }]) };
    }
    // the free slot of the right column, between "Kiểm định" and "Cổng", out to the right edge (the customer
    // sits level with the gateways, below it)
    {
      const top = roomsTop + gateH + 8;
      const bottom = gwY - 8;
      if (bottom - top >= 88) L.slot = { x: rightX, y: top, w: Math.max(rW, W - rightX - 6), h: bottom - top };
    }
    const trial = (G.rooms.find((r) => r.trial) || G.rooms[0] || {}).id;
    if (trial && G.gate.length) {
      E("gate", `room:${trial}`, [{ x: rightX, y: busY[trial] }, { x: roomsX + roomsW, y: busY[trial] }],
        { x: rightX, y: busY[trial], sx: rightX }, { x: roomsX + roomsW, y: busY[trial], sx: roomsX + roomsW }, "req", { arrow: "b", draw: true });
    }
    if (G.gate.length) {
      E("origins", "gate", [{ x: oR, y: oy }, { x: oR, y: yTop }, { x: rightX, y: yTop }, { x: rightX, y: roomsTop }],
        { x: oR, y: oy, sx: oR }, { x: rightX, y: roomsTop, sx: rightX }, "ctl", { draw: true, ctl: true });
      L.labels.push({ x: roomsX + roomsW / 2, y: yTop, text: "phán quyết gửi về kho gốc" });
    }
    E("origins", "gateways", [{ x: oR, y: oy + oH }, { x: oR, y: yBot }, { x: rightX, y: yBot }, { x: rightX, y: gwY + gwH }],
      { x: oR, y: oy + oH, sx: oR }, { x: rightX, y: gwY + gwH, sx: rightX }, "ctl", { draw: true, ctl: true });
    L.labels.push({ x: roomsX + roomsW / 2, y: yBot, text: "kho gốc báo bản hiện hành cho cổng" });
    E("gateways", "customer", [{ x: rightX + rW, y: gwcy }, { x: cust.cx - T / 2, y: gwcy }],
      { x: rightX + rW, y: gwcy, sx: rightX + rW }, { solo: true }, "req", { arrow: "a", draw: true });
    return L;
  }
  return null;
}

function narrowLayout(topo, W) {
  const G = groupsOf(topo);
  const T = W >= 820 ? 44 : 40;
  const f = fonts(T);
  const NH = T + 5 + f.nl + f.sl;
  const GH = f.gh, GP = 10, HG = 10;
  const xl = 8, xr = W - 8, X0 = 22, X1 = W - 22, IW = X1 - X0;
  const L = { T, f, wide: false, nodes: {}, groups: {}, edges: [], statics: [], labels: [], inner: {}, height: 0 };
  const sc = Math.max(f.name * 8.4, T + 24);
  // row 1: publisher, origins in a row
  const ox = X0 + sc + 20;
  const oW = X1 - ox;
  const nO = Math.max(1, G.origins.length);
  const oc = (oW - 2 * GP - (nO - 1) * HG) / nO;
  const oy = 0;
  const oH = GH + NH + GP;
  L.groups.origins = { x: ox, y: oy, w: oW, h: oH };
  G.origins.forEach((id, i) => {
    const x = ox + GP + i * (oc + HG);
    L.nodes[id] = { x, y: oy + GH, w: oc, cx: x + oc / 2, cy: oy + GH + T / 2 };
  });
  L.inner.origins = { type: "row" };
  const ocy = oy + GH + T / 2;
  const ob = oy + oH;
  if (G.origins.length > 1) {
    L.statics.push({ pts: [{ x: L.nodes[G.origins[0]].cx, y: ocy }, { x: L.nodes[G.origins[G.origins.length - 1]].cx, y: ocy }], cls: "is-ctl" });
  }
  const pubId = topo.publisher || "publisher";
  L.nodes[pubId] = { x: X0, y: ocy - T / 2, w: sc, cx: X0 + sc / 2, cy: ocy };
  // row 2: the gate, right-aligned (judge, validator: the validator sits above the app host)
  const gate = G.gate.slice().reverse();
  const rc = Math.min(160, Math.max(f.st * 8.6, (IW - 40) / 4));
  const gW = gate.length * rc + (gate.length - 1) * HG + 2 * GP;
  const gx = X1 - gW;
  const gy = ob + 24;
  const gH = GH + NH + GP;
  L.groups.gate = { x: gx, y: gy, w: gW, h: gH };
  gate.forEach((id, i) => {
    const x = gx + GP + i * (rc + HG);
    L.nodes[id] = { x, y: gy + GH, w: rc, cx: x + rc / 2, cy: gy + GH + T / 2 };
  });
  L.inner.gate = { type: "row" };
  if (gate.length > 1) L.statics.push({ pts: [{ x: L.nodes[gate[0]].cx, y: gy + GH + T / 2 }, { x: L.nodes[gate[1]].cx, y: gy + GH + T / 2 }], cls: "is-ctl" });
  // rooms
  const maxM = Math.max(1, ...G.rooms.map((r) => r.machines.length));
  const mc = (IW - 2 * GP - (maxM - 1) * HG) / maxM;
  const roomH = GH + NH + GP;
  const ry0 = gy + gH + 26;
  const busY = {};
  G.rooms.forEach((r, i) => {
    const y = ry0 + i * (roomH + 14);
    L.groups[`room:${r.id}`] = { x: X0, y, w: IW, h: roomH };
    r.machines.forEach((id, j) => {
      const x = X0 + GP + j * (mc + HG);
      L.nodes[id] = { x, y: y + GH, w: mc, cx: x + mc / 2, cy: y + GH + T / 2 };
    });
    busY[r.id] = y + GH + T / 2;
    L.inner[`room:${r.id}`] = { type: "row" };
    L.statics.push({ pts: [{ x: X0, y: busY[r.id] }, { x: X1, y: busY[r.id] }], cls: "is-bus" });
  });
  const roomsBottom = ry0 + G.rooms.length * (roomH + 14) - 14;
  // last row: gateways + customer
  const nW = Math.max(1, G.gateways.length);
  const wW = nW * rc + (nW - 1) * HG + 2 * GP;
  const wy = roomsBottom + 34;
  const wH = GH + NH + GP;
  L.groups.gateways = { x: X0, y: wy, w: wW, h: wH };
  G.gateways.forEach((id, i) => {
    const x = X0 + GP + i * (rc + HG);
    L.nodes[id] = { x, y: wy + GH, w: rc, cx: x + rc / 2, cy: wy + GH + T / 2 };
  });
  L.inner.gateways = { type: "row" };
  const wcy = wy + GH + T / 2;
  const wR = X0 + wW;
  const cx0 = wR + 28;
  L.nodes.customer = { x: cx0, y: wcy - T / 2, w: sc, cx: cx0 + sc / 2, cy: wcy };
  L.height = wy + wH + 10;
  // edges
  const E = (a, b, pts, pa, pb, kind, opts = {}) => L.edges.push(Object.assign({ a, b, pts, pa, pb, kind }, opts));
  const pub = L.nodes[pubId];
  E("publisher", "origins", [{ x: pub.cx + T / 2, y: ocy }, { x: ox, y: ocy }], { solo: true }, { x: ox, y: ocy, sx: ox }, "data", { arrow: "b", draw: true });
  const down = ob + 12;
  G.rooms.forEach((r) => {
    const g = `room:${r.id}`;
    E("origins", g, [{ x: ox, y: ob }, { x: ox, y: down }, { x: xl, y: down }, { x: xl, y: busY[r.id] }, { x: X0, y: busY[r.id] }],
      { x: ox, y: ob, sx: ox }, { x: X0, y: busY[r.id], sx: X0 }, "data", { arrow: "b", draw: true });
    E("gateways", g, [{ x: wR, y: wy }, { x: wR, y: wy - 14 }, { x: xr, y: wy - 14 }, { x: xr, y: busY[r.id] }, { x: X1, y: busY[r.id] }],
      { x: wR, y: wy, sx: wR }, { x: X1, y: busY[r.id], sx: X1 }, "req", { arrow: "b", draw: true });
  });
  const xRelay = (xl + X0) / 2;
  for (let i = 0; i < G.rooms.length; i++) {
    for (let j = i + 1; j < G.rooms.length; j++) {
      const a = G.rooms[i].id, b = G.rooms[j].id;
      E(`room:${a}`, `room:${b}`, [{ x: X0, y: busY[a] }, { x: xRelay, y: busY[a] }, { x: xRelay, y: busY[b] }, { x: X0, y: busY[b] }],
        { x: X0, y: busY[a], sx: X0 }, { x: X0, y: busY[b], sx: X0 }, "data");
    }
  }
  if (G.rooms.length > 1) {
    const ys = G.rooms.map((r) => busY[r.id]);
    L.relay = { pts: [{ x: xRelay, y: Math.min(...ys) }, { x: xRelay, y: Math.max(...ys) }], stubs: ys.map((y) => [{ x: xRelay, y }, { x: X0, y }]) };
  }
  E("origins", "gateways", [{ x: ox, y: ob }, { x: ox, y: down }, { x: xl, y: down }, { x: xl, y: wcy }, { x: X0, y: wcy }],
    { x: ox, y: ob, sx: ox }, { x: X0, y: wcy, sx: X0 }, "ctl", { draw: true, ctl: true });
  const trial = (G.rooms.find((r) => r.trial) || G.rooms[0] || {}).id;
  if (G.gate.length) {
    E("origins", "gate", [{ x: X1, y: ob }, { x: X1, y: gy }], { x: X1, y: ob, sx: X1 }, { x: X1, y: gy, sx: X1 }, "ctl", { draw: true, ctl: true });
    if (trial) {
      const ry = L.groups[`room:${trial}`].y;
      E("gate", `room:${trial}`, [{ x: X1, y: gy + gH }, { x: X1, y: ry }], { x: X1, y: gy + gH, sx: X1 }, { x: X1, y: ry, sx: X1 }, "req", { arrow: "b", draw: true });
    }
  }
  E("gateways", "customer", [{ x: wR, y: wcy }, { x: cx0 + sc / 2 - T / 2, y: wcy }], { x: wR, y: wcy, sx: wR }, { solo: true }, "req", { arrow: "a", draw: true });
  return L;
}

/* ---------------------------------------------------------------- diagram */

export function createDiagram(host, opts = {}) {
  const groupLayer = el("div", { class: "dg-groups" });
  const edgeSvg = SVG("svg", { class: "dg-svg dg-svg--edges", "aria-hidden": "true" });
  const staticG = SVG("g");
  const flowG = SVG("g");
  edgeSvg.append(staticG, flowG);
  const nodeLayer = el("div", { class: "dg-nodes" });
  const dotSvg = SVG("svg", { class: "dg-svg dg-svg--dots", "aria-hidden": "true" });
  const pillLayer = el("div", { class: "dg-pills", "aria-hidden": "true" });
  const labelLayer = el("div", { class: "dg-labels", "aria-hidden": "true" });
  const relayG = SVG("g");
  const trailG = SVG("g");
  edgeSvg.insertBefore(relayG, flowG);
  edgeSvg.append(trailG);
  const tileSvg = SVG("svg", { class: "dg-svg dg-svg--tiles", "aria-hidden": "true" });
  const canvas = el("div", { class: "dg-canvas" }, groupLayer, edgeSvg, labelLayer, nodeLayer, dotSvg, tileSvg, pillLayer);
  const root = el("div", { class: "dg", role: "group", "aria-label": "Sơ đồ hệ thống" }, canvas);
  host.append(root);

  let topo = null;
  let topoKey = "";
  let L = null;
  let selected = "";
  const nodes = new Map();    // id → { id, kind, group, node, p, key }
  const groupEls = new Map(); // gid → element
  const anims = new Set();
  const timers = new Set();
  let lastViews = null;
  let lastTouched = null;
  let dockNode = null;
  let onDock = null;

  const later = (fn, ms) => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
    return t;
  };

  /* ---- build */
  function makeNode(id, kind, group, name) {
    const p = {
      tile: el("div", { class: "dg-tile" }, nodeIcon(kind, 40)),
      name: el("div", { class: "dg-name" }, name),
      st: el("div", { class: "dg-st" }),
      vdot: el("i", { class: "dg-vdot", hidden: true }),
      crown: el("span", { class: "dg-crown", hidden: true, title: "Trưởng" }, glyph("crown", 13)),
      ring: SVG("svg", { class: "dg-ring", hidden: true }),
      slash: SVG("svg", { class: "dg-slash", viewBox: "0 0 24 24", hidden: true }),
    };
    p.ringBg = SVG("rect", { class: "dg-ring-bg", x: "1.5", y: "1.5", rx: "11", pathLength: "100" });
    p.ringFg = SVG("rect", { x: "1.5", y: "1.5", rx: "11", pathLength: "100" });
    p.ring.append(p.ringBg, p.ringFg);
    p.slash.append(SVG("path", { d: "M3 21 21 3", stroke: "currentColor", "stroke-width": "2.2", "stroke-linecap": "round" }));
    p.tile.append(p.ring, p.slash, p.vdot, p.crown);
    const node = el("div", {
      class: "dg-node", role: "button", tabindex: "0", "data-id": id,
      onclick: () => opts.onNode && opts.onNode(id),
      onkeydown: (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (opts.onNode) opts.onNode(id);
        }
      },
    }, p.tile, p.name, p.st);
    nodes.set(id, { id, kind, group, node, p, key: "" });
    nodeLayer.append(node);
  }

  function makeGroup(gid, label, kind, extra = {}) {
    const head = el("div", { class: "dg-grp-h" }, el("span", { style: { color: categoryOf(kind), display: "inline-flex" } }, glyph(kind, 16)), label,
      extra.sub ? el("span", { class: "dg-grp-sub" }, extra.sub) : null,
      extra.tag ? el("span", { class: "dg-tag" }, el("i"), extra.tag) : null);
    const g = el("div", { class: ["dg-grp", extra.trial && "is-trial", extra.cluster && "is-cluster", extra.room && "is-room"], "aria-hidden": "true" }, head);
    groupEls.set(gid, g);
    groupLayer.append(g);
  }

  function setTopology(t) {
    const key = JSON.stringify(t || {});
    if (key === topoKey) return false;
    topoKey = key;
    topo = Object.assign({}, t);
    clearFlows();
    nodes.clear();
    groupEls.clear();
    nodeLayer.replaceChildren();
    groupLayer.replaceChildren();
    const G = groupsOf(topo);
    makeGroup("origins", "Kho gốc", "origin", { sub: `Raft, ${G.origins.length} nút`, cluster: true });
    if (G.gate.length) makeGroup("gate", "Kiểm định", "validator");
    for (const r of G.rooms) makeGroup(`room:${r.id}`, `Phòng ${r.id}`, "room", r.trial ? { trial: true, tag: "phòng thử", room: true } : { room: true });
    makeGroup("gateways", "Cổng", "gateway");
    makeNode(topo.publisher || "publisher", "operator", "publisher", NAME.publisher);
    for (const id of G.origins) makeNode(id, "origin", "origins", id);
    if (topo.validator) makeNode(topo.validator, "validator", "gate", "Validator");
    makeNode(topo.judge || "judge", "judge", "gate", NAME.judge);
    for (const r of topo.rooms || []) for (const m of r.machines || []) makeNode(m.id, m.app ? "app" : "machine", `room:${r.id}`, m.id);
    for (const id of G.gateways) makeNode(id, "gateway", "gateways", id);
    makeNode("customer", "customer", "customer", NAME.customer);
    relayout();
    if (selected) setSelected(selected);
    if (lastViews) paint(lastViews, { touched: lastTouched });
    return true;
  }

  /* ---- layout */
  function relayout() {
    if (!topo) return;
    clearFlows();
    const W = Math.max(320, root.clientWidth);
    const H = Math.max(260, root.clientHeight);
    L = computeLayout(topo, W, H);
    if (!L) return;
    const T = L.T;
    root.style.setProperty("--T", `${T}px`);
    root.style.setProperty("--dg-fs-name", `${L.f.name}px`);
    root.style.setProperty("--dg-lh-name", `${L.f.nl}px`);
    root.style.setProperty("--dg-fs-st", `${L.f.st}px`);
    root.style.setProperty("--dg-lh-st", `${L.f.sl}px`);
    root.style.setProperty("--dg-gh", `${L.f.gh}px`);
    root.style.setProperty("--dg-fs-grp", `${L.f.grp}px`);
    const height = L.wide ? Math.min(H, L.height) : L.height;
    canvas.style.height = `${height}px`;
    for (const s of [edgeSvg, dotSvg, tileSvg]) {
      s.setAttribute("width", String(W));
      s.setAttribute("height", String(height));
    }
    for (const [gid, g] of groupEls) {
      const b = L.groups[gid];
      g.hidden = !b;
      if (b) Object.assign(g.style, { left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, height: `${b.h}px` });
    }
    for (const n of nodes.values()) {
      const b = L.nodes[n.id];
      n.node.hidden = !b;
      if (!b) continue;
      Object.assign(n.node.style, { left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px` });
      const rr = T + 9;
      for (const r of [n.p.ringBg, n.p.ringFg]) {
        r.setAttribute("width", String(rr));
        r.setAttribute("height", String(rr));
        r.setAttribute("rx", String(Math.round(T * 0.23 + 4)));
      }
    }
    // lines at rest
    staticG.replaceChildren();
    for (const s of L.statics) staticG.append(SVG("path", { class: `dg-e ${s.cls || ""}`, d: pathD(s.pts) }));
    for (const e of L.edges) {
      if (!e.draw) continue;
      staticG.append(SVG("path", { class: `dg-e${e.ctl ? " is-ctl" : ""}`, d: pathD(e.pts) }));
      if (e.arrow) staticG.append(SVG("path", { class: "dg-head", d: arrowHead(e.arrow === "b" ? e.pts : e.pts.slice().reverse()) }));
    }
    relayG.replaceChildren();
    if (L.relay) {
      relayG.append(SVG("path", { class: "dg-e is-relay", d: pathD(L.relay.pts) }));
      for (const st of L.relay.stubs) relayG.append(SVG("path", { class: "dg-e is-relay", d: pathD(st) }));
    }
    placeDock();
    for (const n of nodes.values()) if (!n.node.hidden) fit(n);
    labelLayer.replaceChildren(...(L.wide ? L.labels : []).map((l) => el("div", { class: "dg-lane-label", style: { left: `${l.x}px`, top: `${l.y}px` } }, l.text)));
  }

  /* ---- paint */
  function paint(views, o = {}) {
    lastViews = views;
    lastTouched = o.touched || null;
    for (const n of nodes.values()) {
      const v = views[n.id] || {};
      const key = JSON.stringify(v);
      if (o.touched) n.node.classList.toggle("is-touched", o.touched.has(n.id));
      if (key === n.key) continue;
      n.key = key;
      const parts = (v.parts || []).filter((x) => x && x.t);
      n.p.st.replaceChildren(...parts.map((x) => el("span", { class: x.tone ? `is-${x.tone}` : "" }, x.t)));
      fit(n);
      if (v.name) setText(n.p.name, v.name);
      n.p.vdot.hidden = !v.vc;
      if (v.vc) n.p.vdot.style.setProperty("--c", v.vc);
      n.p.crown.hidden = !v.lead;
      n.p.slash.toggleAttribute("hidden", !v.cut);
      n.p.ring.toggleAttribute("hidden", !v.ring);
      if (v.ring) {
        n.p.ringFg.setAttribute("stroke-dasharray", `${(Math.max(0, Math.min(1, v.ring.p)) * 100).toFixed(1)} 100`);
        n.p.ringFg.style.stroke = v.ring.c;
      }
      n.node.classList.toggle("is-off", !!v.off);
      n.node.classList.toggle("is-cut", !!v.cut);
      const words = [n.p.name.textContent, v.lead ? "trưởng" : "", ...parts.map((x) => x.t)].filter(Boolean);
      n.node.setAttribute("aria-label", words.join(", "));
    }
  }

  /** A status line wider than its cell drops its secondary words (never cut mid-word). */
  function fit(n) {
    const spans = [...n.p.st.children];
    for (const s of spans) s.hidden = false;
    const room = n.node.clientWidth + 1;
    for (let i = spans.length - 1; i > 0 && n.p.st.scrollWidth > room; i--) spans[i].hidden = true;
  }

  function setSelected(id) {
    selected = id || "";
    for (const n of nodes.values()) n.node.classList.toggle("is-selected", n.id === selected);
  }

  /* ---- routes */
  function hop(nb, port) {
    // from a node's tile to a group port: sideways to the port's vertical line, then along it
    if (port.solo) return [];
    const T = L.T;
    const sx = port.sx ?? port.x;
    const edgeX = sx < nb.cx ? nb.cx - T / 2 : nb.cx + T / 2;
    return [{ x: edgeX, y: nb.cy }, { x: sx, y: nb.cy }, { x: sx, y: port.y }, { x: port.x, y: port.y }];
  }

  function internal(a, b, gid) {
    const T = L.T;
    const inner = L.inner[gid] || { type: "row" };
    if (inner.type === "bracket") {
      const bx = inner.bx;
      const ea = bx < a.cx ? a.cx - T / 2 : a.cx + T / 2;
      const eb = bx < b.cx ? b.cx - T / 2 : b.cx + T / 2;
      return [{ x: ea, y: a.cy }, { x: bx, y: a.cy }, { x: bx, y: b.cy }, { x: eb, y: b.cy }];
    }
    const dir = Math.sign(b.cx - a.cx) || 1;
    return [{ x: a.cx + (dir * T) / 2, y: a.cy }, { x: b.cx - (dir * T) / 2, y: b.cy }];
  }

  function groupPath(ga, gb) {
    if (ga === gb) return [];
    const adj = new Map();
    for (const e of L.edges) {
      if (!adj.has(e.a)) adj.set(e.a, []);
      if (!adj.has(e.b)) adj.set(e.b, []);
      adj.get(e.a).push({ to: e.b, e, fwd: true });
      adj.get(e.b).push({ to: e.a, e, fwd: false });
    }
    const prev = new Map([[ga, null]]);
    const q = [ga];
    while (q.length) {
      const g = q.shift();
      if (g === gb) break;
      for (const x of adj.get(g) || []) {
        if (prev.has(x.to)) continue;
        prev.set(x.to, { from: g, x });
        q.push(x.to);
      }
    }
    if (!prev.has(gb)) return null;
    const chain = [];
    for (let g = gb; prev.get(g); g = prev.get(g).from) chain.unshift(prev.get(g).x);
    return chain.map(({ e, fwd }) => (fwd ? { pts: e.pts, pa: e.pa, pb: e.pb } : { pts: e.pts.slice().reverse(), pa: e.pb, pb: e.pa }));
  }

  function route(from, to) {
    const a = nodes.get(from), b = nodes.get(to);
    if (!a || !b || !L || a === b) return null;
    const na = L.nodes[from], nb = L.nodes[to];
    if (!na || !nb) return null;
    if (a.group === b.group) return dedupe(internal(na, nb, a.group));
    const chain = groupPath(a.group, b.group);
    if (!chain || !chain.length) return null;
    const pts = [];
    pts.push(...hop(na, chain[0].pa));
    for (const c of chain) pts.push(...c.pts);
    const last = chain[chain.length - 1];
    pts.push(...hop(nb, last.pb).reverse());
    return dedupe(pts);
  }

  /* ---- flows */
  function clearFlows() {
    flushChunks();
    for (const a of anims) a.cancel();
    anims.clear();
    for (const t of timers) clearTimeout(t);
    timers.clear();
    flowG.replaceChildren();
    dotSvg.replaceChildren();
    pillLayer.replaceChildren();
    for (const n of nodes.values()) n.node.classList.remove("is-hit");
  }

  function hit(id) {
    const n = nodes.get(id);
    if (!n) return;
    n.node.classList.add("is-hit");
    clearTimeout(n.hitT);
    n.hitT = setTimeout(() => n.node.classList.remove("is-hit"), 1400);
  }

  function obstacles() {
    const out = [];
    if (!L) return out;
    for (const n of nodes.values()) {
      const b = L.nodes[n.id];
      if (b && !n.node.hidden) out.push({ x: b.x, y: b.y, w: b.w, h: L.T + 5 + L.f.nl + L.f.sl });
    }
    for (const [gid, g] of groupEls) {
      const b = L.groups[gid];
      if (b && !g.hidden) out.push({ x: b.x + 4, y: b.y, w: Math.min(b.w - 8, 240), h: L.f.gh });
    }
    return out;
  }

  const placedPills = [];

  function placePill(path, len, label, prefer, rects) {
    const w = Math.min(300, label.length * 7.6 + 34);
    const h = 26;
    let best = null;
    const live = placedPills.filter((p) => p.until > performance.now());
    placedPills.length = 0;
    placedPills.push(...live);
    for (const t of prefer) {
      const pt = path.getPointAtLength(len * t);
      for (const dy of [0, -h - 4, h + 4, -2 * h - 8, 2 * h + 8]) {
        const box = { x: pt.x - w / 2, y: pt.y + dy - h / 2, w, h };
        let score = Math.abs(dy) / h * 0.08;
        for (const r of rects) score += (overlap(box, r) / (w * h)) * 2;
        for (const q of live) score += (overlap(box, q) / (w * h)) * 3;
        if (box.x < 0 || box.x + w > (L ? root.clientWidth : 9999)) score += 1;
        if (!best || score < best.score - 0.02) best = { score, x: pt.x, y: pt.y + dy, box };
        if (score === 0) break;
      }
      if (best && best.score === 0) break;
    }
    return best;
  }

  /**
   * Animate messages. Waves play one after the other; inside a wave every message starts together and a
   * message to several receivers sends one dot per receiver along its route.
   */
  function play(messages, o = {}) {
    if (!L) {
      if (o.onDone) o.onDone();
      return null;
    }
    const instant = !!o.instant || prefersReducedMotion();
    const rects = obstacles();
    // the biggest bulk transfers only
    const bulk = messages.filter((m) => BULK.has(m.mk)).sort((a, b) => (b.n || 0) - (a.n || 0));
    const bulkShown = new Set(bulk.slice(0, 14));
    const bulkPills = new Set(bulk.slice(0, 3));
    messages = messages.filter((m) => !BULK.has(m.mk) || bulkShown.has(m));
    // many senders, one receiver, one answer (12 machines say "sẵn sàng"): one label "sẵn sàng ×12"
    const groupKey = (m) => `${m.mk}|${m.label}|${(m.to || []).join(",")}|${m.w}`;
    const groupN = new Map();
    for (const m of messages) groupN.set(groupKey(m), (groupN.get(groupKey(m)) || 0) + 1);
    const groupSeen = new Map();

    const entries = [];
    for (const m of messages) {
      const kind = flowKind(m.mk);
      const color = FLOW_VAR[kind];
      const legs = [];
      for (const to of m.to || []) {
        const pts = route(m.from, to);
        if (!pts || pts.length < 2) continue;
        const d = pathD(pts);
        const path = SVG("path", { class: "dg-fp", d, style: `stroke: ${color}` });
        flowG.append(path);
        const len = path.getTotalLength() || 1;
        path.style.strokeDasharray = `${len} ${len}`;
        path.style.strokeDashoffset = instant ? "0" : String(len);
        path.style.opacity = "0.85";
        const dot = SVG("circle", { class: "dg-dot", r: "6", cx: pts[0].x, cy: pts[0].y, style: `fill: ${color}`, opacity: "0" });
        dotSvg.append(dot);
        legs.push({ to, path, dot, len, arrived: false, D: Math.max(900, Math.min(2600, 620 + len * 1.5)) });
      }
      if (!legs.length) continue;
      let label = m.label || "";
      let showPill = !!label && (!BULK.has(m.mk) || bulkPills.has(m));
      const gk = groupKey(m);
      const gn = groupN.get(gk) || 0;
      let many = false;
      if (showPill && gn >= 3) {
        const i = groupSeen.get(gk) || 0;
        groupSeen.set(gk, i + 1);
        if (i === Math.floor((gn - 1) / 2)) { label = `${label} ×${gn}`; many = true; } else showPill = false;
      }
      entries.push({ m, legs, label: showPill ? label : "", many, kind, w: m.w || 0, pill: null });
    }
    // wave timing
    const waves = [...new Set(entries.map((e) => e.w))].sort((a, b) => a - b);
    let t = 0;
    for (const w of waves) {
      const inWave = entries.filter((e) => e.w === w);
      let longest = 0;
      inWave.forEach((e, i) => {
        e.start = t + (BULK.has(e.m.mk) ? Math.min(400, i * 50) : Math.min(200, i * 25));
        longest = Math.max(longest, ...e.legs.map((l) => l.D + (e.start - t)));
      });
      t += longest + 180;
    }
    const total = Math.max(0, t - 180);
    // labels: on the middle receiver's route, early for one-to-many, late for many-to-one
    for (const e of entries) {
      if (!e.label) continue;
      const leg = e.legs[Math.floor((e.legs.length - 1) / 2)];
      const prefer = e.many ? [0.72, 0.6, 0.82, 0.5] : e.legs.length > 1 ? [0.3, 0.4, 0.22, 0.5] : [0.5, 0.4, 0.6, 0.3, 0.7];
      const best = placePill(leg.path, leg.len, e.label, prefer, rects);
      // a minor label that would cover a node or another label is left out (its dot still travels)
      if (!best || (!KEY_LABELS.has(e.m.mk) && best.score > 0.25)) continue;
      e.pill = el("div", { class: "dg-pill", style: { left: `${best.x.toFixed(1)}px`, top: `${best.y.toFixed(1)}px` } },
        el("i", { style: { background: pillTone(e.m.mk, e.kind) } }), e.label);
      pillLayer.append(e.pill);
      const end = e.start + Math.max(...e.legs.map((l) => l.D));
      placedPills.push(Object.assign({}, best.box, { until: performance.now() + (instant ? 2200 : end + 1800) }));
    }

    let raf = 0;
    let t0 = 0;
    let stopped = false;
    const fadeOut = (e, delay) => {
      later(() => {
        for (const l of e.legs) l.path.classList.add("is-out");
        if (e.pill) e.pill.classList.remove("is-on");
      }, delay);
      later(() => {
        for (const l of e.legs) { l.path.remove(); l.dot.remove(); }
        if (e.pill) e.pill.remove();
      }, delay + 800);
    };
    const depart = (e) => {
      if (e.departed) return;
      e.departed = true;
      if (e.pill) e.pill.classList.add("is-on");
    };
    const arrive = (e, l) => {
      if (l.arrived) return;
      l.arrived = true;
      l.path.style.strokeDashoffset = "0";
      l.dot.setAttribute("opacity", "0");
      hit(l.to);
      if (e.legs.every((x) => x.arrived)) fadeOut(e, 1500);
    };
    const ctl = {
      finish() {
        if (stopped) return;
        for (const e of entries) {
          depart(e);
          for (const l of e.legs) arrive(e, l);
        }
        done();
      },
      cancel() {
        stopped = true;
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        anims.delete(ctl);
      },
      get duration() { return total; },
    };
    const done = () => {
      if (stopped) return;
      stopped = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      anims.delete(ctl);
      if (o.onDone) o.onDone();
    };
    const frame = (now) => {
      raf = 0;
      if (stopped) return;
      if (!t0) t0 = now;
      const el2 = now - t0;
      for (const e of entries) {
        if (el2 < e.start) continue;
        depart(e);
        for (const l of e.legs) {
          if (l.arrived) continue;
          const p = Math.min(1, (el2 - e.start) / l.D);
          if (p >= 1) { arrive(e, l); continue; }
          const q = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
          l.path.style.strokeDashoffset = String(l.len * (1 - q));
          const pt = l.path.getPointAtLength(l.len * q);
          l.dot.setAttribute("cx", pt.x.toFixed(1));
          l.dot.setAttribute("cy", pt.y.toFixed(1));
          l.dot.setAttribute("opacity", "1");
        }
      }
      if (el2 >= total && entries.every((e) => e.legs.every((l) => l.arrived))) {
        done();
        return;
      }
      raf = requestAnimationFrame(frame);
    };
    anims.add(ctl);
    if (!entries.length) {
      done();
    } else if (instant) {
      // reduced motion: the routes and labels appear at once, stay a moment, then fade
      for (const e of entries) {
        depart(e);
        for (const l of e.legs) { l.arrived = true; hit(l.to); }
        fadeOut(e, 2200);
      }
      later(done, 1200);
    } else {
      raf = requestAnimationFrame(frame);
    }
    return ctl;
  }

  /* ---- the free slot under "Kiểm định" */
  function placeDock() {
    if (!dockNode) return;
    const b = L && L.slot;
    if (b) {
      if (dockNode.parentNode !== canvas) canvas.append(dockNode);
      dockNode.classList.add("dg-dock");
      Object.assign(dockNode.style, { left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, maxHeight: `${b.h}px` });
    } else {
      dockNode.classList.remove("dg-dock");
      Object.assign(dockNode.style, { left: "", top: "", width: "", maxHeight: "" });
    }
    if (onDock) onDock(!!b);
  }
  /** Would the slot exist if the canvas were extraH taller (the docked node, placed below, takes that much)? */
  function wouldDock(extraH) {
    if (!topo) return false;
    const L2 = computeLayout(topo, Math.max(320, root.clientWidth), Math.max(260, root.clientHeight + (extraH || 0)));
    return !!(L2 && L2.slot);
  }
  function dock(node, cb) {
    dockNode = node;
    onDock = cb || null;
    if (L) placeDock();
  }

  /* ---- chunk tiles: one numbered tile per hop, queued, causal (a hop out of a machine waits for the chunk) */
  const CHUNK_COLOR = { origin: "var(--cat-storage)", peer: "var(--cat-compute)", cross: "var(--cat-network)", upload: "var(--cat-people)" };
  const cq = [];          // queued jobs
  const cfly = [];        // tiles in flight
  const inbound = new Map(); // "<node>:<idx>" → jobs not yet landed there
  let craf = 0;
  let lastLaunch = 0;
  let landCb = null;
  let relayOn = false;

  const inKey = (node, idx) => `${node}:${idx}`;
  function addInbound(job) {
    const k = inKey(job.dst, job.idx);
    inbound.set(k, (inbound.get(k) || 0) + 1);
  }
  function dropInbound(job) {
    const k = inKey(job.dst, job.idx);
    const n = (inbound.get(k) || 0) - 1;
    if (n > 0) inbound.set(k, n); else inbound.delete(k);
  }
  function landChunk(job) {
    dropInbound(job);
    hit(job.dst);
    if (landCb) { try { landCb(job); } catch (err) { console.error(err); } }
  }

  function flushChunks() {
    for (const f of cfly) { f.tile.remove(); f.trail.remove(); }
    for (const f of cfly) landChunk(f.job);
    cfly.length = 0;
    for (const j of cq.splice(0)) landChunk(j);
    inbound.clear();
    for (const p of relayG.children) p.classList.remove("is-hot");
    trailG.replaceChildren();
    tileSvg.replaceChildren();
    if (craf) cancelAnimationFrame(craf);
    craf = 0;
  }

  function sendChunks(jobs, o = {}) {
    if (o.onLand) landCb = o.onLand;
    const instant = prefersReducedMotion() || document.hidden || !L;
    for (const job of jobs) {
      if (instant) { landChunk(job); continue; }
      job.qAt = performance.now();
      addInbound(job);
      cq.push(job);
    }
    if (instant) return;
    // a long backlog: land the oldest hops inside a room first, then anything
    if (cq.length > 160) {
      for (let i = 0; i < cq.length && cq.length > 120; ) {
        if (cq[i].kind === "peer") landChunk(cq.splice(i, 1)[0]);
        else i += 1;
      }
      while (cq.length > 160) landChunk(cq.shift());
    }
    if (!craf && cq.length) craf = requestAnimationFrame(chunkTick);
  }

  function launchChunk(job, now) {
    const pts = route(job.src, job.dst);
    if (!pts || pts.length < 2) { landChunk(job); return; }
    const kind = CHUNK_COLOR[job.kind] ? job.kind : "peer";
    const color = CHUNK_COLOR[kind];
    const cross = kind === "cross";
    const trail = SVG("path", { class: `dg-ctrail${cross ? " is-cross" : ""}`, d: pathD(pts), style: `stroke: ${color}` });
    trailG.append(trail);
    const len = trail.getTotalLength() || 1;
    trail.style.strokeDasharray = `${len} ${len}`;
    trail.style.strokeDashoffset = String(len);
    const label = job.idx === null || job.idx === undefined ? "" : String(job.idx);
    const w = (cross ? 8 : 6) + Math.max(2, label.length) * (cross ? 8 : 7);
    const h = cross ? 22 : 18;
    const tile = SVG("g", { class: `dg-ct${cross ? " is-cross" : ""}`, transform: `translate(${pts[0].x} ${pts[0].y})` },
      SVG("rect", { x: -w / 2, y: -h / 2, width: w, height: h, rx: 4, style: `stroke: ${color}` }));
    if (label) { const t = SVG("text", { style: `fill: ${color}` }); t.textContent = label; tile.append(t); }
    tileSvg.append(tile);
    const D = cross ? Math.max(1400, Math.min(2200, 900 + len)) : kind === "peer" ? Math.max(900, Math.min(1300, 650 + len * 1.4)) : Math.max(950, Math.min(1700, 550 + len));
    if (cross) {
      for (const p of relayG.children) p.classList.add("is-hot");
      clearTimeout(relayG._t);
      relayG._t = later(() => { for (const p of relayG.children) p.classList.remove("is-hot"); }, D + 600);
    }
    cfly.push({ job, trail, tile, len, t0: now, D, cross });
  }

  function ready(job, now) {
    if (job.kind === "origin" || job.kind === "upload") return true;
    // the source must hold the chunk first (its own inbound hop has landed), unless it waited too long
    return !inbound.has(inKey(job.src, job.idx)) || now - job.qAt > 4000;
  }

  function chunkTick(now) {
    craf = 0;
    if (!L) return;
    const backlog = cq.length;
    const gap = backlog > 60 ? 50 : backlog > 20 ? 110 : 200;
    const cap = backlog > 60 ? 22 : 16;
    if (now - lastLaunch >= gap) {
      for (let i = 0; i < cq.length && cfly.length < cap; i++) {
        const job = cq[i];
        if (!ready(job, now)) continue;
        cq.splice(i, 1);
        lastLaunch = now;
        launchChunk(job, now);
        break;  // one launch per gap keeps a burst readable
      }
    }
    for (let i = cfly.length - 1; i >= 0; i--) {
      const f = cfly[i];
      const k = Math.min(1, (now - f.t0) / f.D);
      const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      const pt = f.trail.getPointAtLength(f.len * e);
      f.tile.setAttribute("transform", `translate(${pt.x.toFixed(1)} ${pt.y.toFixed(1)})`);
      f.trail.style.strokeDashoffset = String(f.len * (1 - e));
      if (k >= 1) {
        cfly.splice(i, 1);
        f.tile.remove();
        f.trail.classList.add("is-out");
        later(() => f.trail.remove(), f.cross ? 1800 : 950);
        landChunk(f.job);
      }
    }
    if (cq.length || cfly.length) craf = requestAnimationFrame(chunkTick);
  }

  function setRelay(on) {
    relayOn = !!on;
    root.classList.toggle("is-relay", relayOn);
  }

  return {
    root,
    setTopology,
    relayout,
    paint,
    play,
    sendChunks,
    setRelay,
    dock,
    wouldDock,
    get chunksBusy() { return cq.length + cfly.length; },
    setSelected,
    clearFlows,
    has: (id) => nodes.has(id),
    destroy() {
      clearFlows();
      root.remove();
    },
  };
}

/* ----------------------------------------------------------------- legend */

/** The small key under the diagram: version dots, the moving chunk tiles by where they come from, flow colours. */
export function legend(currentVersion, versionColor, opts = {}) {
  const item = (mark, text) => el("span", { class: "dg-lg" }, mark, text);
  const sep = () => el("span", { class: "dg-lg-sep", "aria-hidden": "true" });
  const chip = (c) => el("i", { class: "dg-lg-chip", style: { "--c": c } });
  return [
    item(el("i", { class: "dg-lg-dot", style: { "--c": versionColor(currentVersion) } }), currentVersion ? `v${currentVersion} hiện hành` : "Bản hiện hành"),
    item(el("i", { class: "dg-lg-dot", style: { "--c": "var(--text-3)" } }), "Bản khác"),
    item(el("span", { style: { color: "var(--text)", display: "inline-flex" } }, glyph("crown", 14)), "Trưởng"),
    sep(),
    item(chip("var(--cat-people)"), "Khối tải lên"),
    item(chip("var(--cat-storage)"), "Từ kho gốc"),
    item(chip("var(--cat-compute)"), "Trong phòng"),
    item(chip("var(--cat-network)"), "Giữa hai phòng"),
    sep(),
    item(el("i", { class: "dg-lg-line", style: { "--c": "var(--dg-req)" } }), "Câu hỏi"),
    item(el("i", { class: "dg-lg-line is-ctl", style: { "--c": "var(--dg-ctl)" } }), "Raft, điều khiển"),
    item(el("i", { class: "dg-lg-line", style: { "--c": "var(--dg-rev)" } }), "Thu hồi"),
    opts.relay ? item(el("i", { class: "dg-lg-line is-relay", style: { "--c": "var(--cat-network)" } }), "Relay liên phòng: bật") : null,
  ].filter(Boolean);
}
