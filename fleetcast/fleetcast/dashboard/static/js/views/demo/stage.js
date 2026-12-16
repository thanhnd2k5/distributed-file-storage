/**
 * The Demo stage: one card per node (publisher, the three origins, validator, judge, gateways on top;
 * the rooms with their machines below) and an SVG overlay that draws messages between cards.
 *
 *   createStage(host, { onCard(id) }) → {
 *     setTopology(topo)            build the cards (once per topology)
 *     paint(states, opts)          every card from its state ({ touched: Set, flash: Set })
 *     paintOne(id, state, flash)   one card (a message just arrived)
 *     setFocus(ids | null)         dim the cards outside ids
 *     play(messages, opts)         animate messages: waves one after the other, a wave in parallel;
 *                                  opts { D (travel s), gap (s between waves), instant, onDepart(msg),
 *                                  onArrive(msg, node), onDone() } → { finish(), cancel() }
 *     clearWires(), resize(), destroy()
 *   }
 * Each message is a curve from the sender's card edge to every receiver's card edge; a dot travels it
 * (≈ D s) and the line draws behind it; one label pill per message. Reduced motion: everything at once.
 */
import { el, setText, injectCSS, versionColor, flash as flashNode } from "../../core.js";
import { cardView, kindResolver, openBarrier } from "./model.js";

injectCSS("demo-stage", `
.v-demo .dm-stage {
  position: relative; flex: 1 1 0; min-height: 0; display: flex; flex-direction: column; justify-content: safe center;
  gap: clamp(28px, 5.5vh, 64px); padding: 2px 0;
}
.v-demo .dm-top { flex: none; display: grid; column-gap: 24px; }
.v-demo .dm-grp { min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.v-demo .dm-grp-h { font-size: 12px; line-height: 16px; color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-demo .dm-grp-cards { display: grid; gap: 8px; }
.v-demo .dm-rooms { flex: none; display: grid; gap: 16px; }
.v-demo .dm-room {
  min-width: 0; display: flex; flex-direction: column; gap: 8px; padding: 8px 12px 12px;
  border: 1px solid var(--border); border-radius: var(--r-card); background: rgba(255, 255, 255, 0.015);
}
.v-demo .dm-room-h { font-size: 13px; line-height: 20px; font-weight: 600; color: var(--text-2); white-space: nowrap; }
.v-demo .dm-room-h span { margin-left: 8px; font-weight: 400; color: var(--text-3); }
.v-demo .dm-room-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px 24px; }

.v-demo .dm-card {
  position: relative; min-width: 0; display: flex; flex-direction: column; gap: 3px; padding: 7px 10px 8px;
  background: var(--panel); border: 1px solid var(--border); border-radius: var(--r-card); cursor: pointer;
  transition: opacity var(--dur-slow) var(--ease), border-color var(--dur) var(--ease), background-color var(--dur) var(--ease);
}
.v-demo .dm-card:hover { border-color: var(--border-hover); }
.v-demo .dm-card:focus-visible { outline: 2px solid var(--accent-ring); outline-offset: 1px; }
.v-demo .dm-card.is-dim { opacity: 0.4; }
.v-demo .dm-card.is-touched { border-color: var(--text-3); }
.v-demo .dm-card.is-selected { border-color: var(--text); }
.v-demo .dm-card.is-off { background: var(--bg); }
.v-demo .dm-card.is-off .dm-c-name, .v-demo .dm-card.is-off .dm-c-l2t { color: var(--text-3); }
.v-demo .dm-c-h { display: flex; align-items: center; gap: 6px; min-width: 0; height: 20px; }
.v-demo .dm-c-name { flex: none; font-size: 14px; font-weight: 600; color: var(--text); white-space: nowrap; }
.v-demo .dm-c-sub { min-width: 0; font-size: 12px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-demo .dm-c-sub.is-strong { color: var(--text); font-weight: 500; }
.v-demo .dm-c-gap { flex: 1 1 auto; }
.v-demo .dm-c-right { flex: none; font-size: 12px; color: var(--text-3); white-space: nowrap; }
.v-demo .dm-c-chip {
  flex: none; display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 6px;
  border: 1px solid var(--border-strong); border-radius: var(--r-sm); font-size: 12px; font-weight: 500; color: var(--text); white-space: nowrap;
}
.v-demo .dm-c-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--v-none); flex: none; }
.v-demo .dm-c-l2, .v-demo .dm-c-l3 { display: flex; align-items: center; gap: 8px; min-width: 0; height: 20px; }
.v-demo .dm-c-bar { flex: 0 0 52px; }
.v-demo .dm-c-l2t { min-width: 0; font-size: 13px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-demo .dm-c-l2t.is-strong { font-weight: 600; }
.v-demo .dm-c-l2t.is-muted, .v-demo .dm-c-l3t.is-muted { color: var(--text-3); }
.v-demo .dm-c-l3 { gap: 6px; font-size: 12px; color: var(--text-2); }
.v-demo .dm-c-l3t { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-demo .dm-c-l3t.is-good { color: var(--good); font-weight: 500; }
.v-demo .dm-c-l3t.is-warning { color: var(--warning); font-weight: 500; }
.v-demo .dm-c-l3t.is-critical { color: var(--critical-ink); font-weight: 500; }
.v-demo .dm-c-flags { margin-left: auto; display: flex; gap: 4px; flex: none; }
.v-demo .dm-c-flags .badge { height: 18px; }
.v-demo .dm-c-last { min-height: 16px; font-size: 12px; line-height: 16px; color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-demo .dm-card.is-touched .dm-c-last { color: var(--text-2); }

.v-demo .dm-wires { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; overflow: visible; z-index: 2; }
.v-demo .dm-wires path.dm-w { fill: none; stroke-width: 1.5; stroke-linecap: round; }
.v-demo .dm-wires .is-done { opacity: 0.5; }
.v-demo .dm-pills { position: absolute; inset: 0; pointer-events: none; z-index: 3; }
.v-demo .dm-pill {
  position: absolute; display: inline-flex; align-items: center; gap: 6px; height: 22px; padding: 0 8px;
  transform: translate(-50%, -50%); white-space: nowrap; font-size: 12px; font-weight: 500; color: var(--text);
  background: var(--raised-2); border: 1px solid var(--border-strong); border-radius: var(--r-ctl);
  opacity: 0; transition: opacity var(--dur) var(--ease);
}
.v-demo .dm-pill.is-on { opacity: 1; }
.v-demo .dm-pill.is-on.is-old { opacity: 0.5; }
.v-demo .dm-pill i { width: 7px; height: 7px; border-radius: 50%; flex: none; }

@media (min-height: 900px) and (min-width: 1500px) {
  .v-demo .dm-card { gap: 4px; padding: 10px 12px 10px; }
  .v-demo .dm-c-name { font-size: 16px; }
  .v-demo .dm-c-sub, .v-demo .dm-c-l3, .v-demo .dm-c-last, .v-demo .dm-grp-h { font-size: 13px; }
  .v-demo .dm-c-l2t { font-size: 14px; }
  .v-demo .dm-c-l2, .v-demo .dm-c-l3 { height: 22px; }
  .v-demo .dm-c-last { line-height: 18px; min-height: 18px; }
  .v-demo .dm-room-h { font-size: 14px; }
  .v-demo .dm-room-grid { gap: 20px 28px; }
}
/* a full-HD screen: the free height goes to bigger cards and to the band the arrows cross */
@media (min-height: 1000px) and (min-width: 1800px) {
  .v-demo .dm-stage { gap: clamp(64px, 10vh, 128px); }
  .v-demo .dm-card { gap: 6px; padding: 12px 16px 12px; }
  .v-demo .dm-c-name { font-size: 18px; }
  .v-demo .dm-c-sub, .v-demo .dm-c-l3, .v-demo .dm-c-last, .v-demo .dm-grp-h { font-size: 14px; }
  .v-demo .dm-c-l2t { font-size: 15px; }
  .v-demo .dm-c-l2, .v-demo .dm-c-l3 { height: 24px; }
  .v-demo .dm-c-last { line-height: 20px; min-height: 20px; }
  .v-demo .dm-room { gap: 12px; padding: 12px 16px 16px; }
  .v-demo .dm-room-h { font-size: 15px; }
  .v-demo .dm-room-grid { gap: 24px 32px; }
}
`);

const SVG = (tag, attrs) => el(`svg:${tag}`, attrs);
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const ease = (p) => (p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2);
const BULK = new Set(["chunk", "upload", "read", "shadow"]);

/** Colour of a message: the version for data, a status colour for answers, grey for the rest. */
function toneOf(m, pal) {
  switch (m.mk) {
    case "chunk": case "upload": case "read": case "shadow": return versionColor(m.v);
    case "vote-yes": case "verdict-pass": case "commit-tx": return pal.good;
    case "vote-wait": return pal.warning;
    case "vote-no": case "verdict-fail": case "revoke": case "abort-tx": return pal.critical;
    default: return pal.text2;
  }
}

function palette() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fb) => (cs.getPropertyValue(name) || "").trim() || fb;
  return { text2: v("--text-2", "#a1a3aa"), good: v("--good", "#0aac23"), warning: v("--warning", "#fbb315"), critical: v("--critical", "#dc3c3d") };
}

/** Point where the ray from the rect's centre toward (tx, ty) leaves the rect, pushed out by m px. */
function edgePoint(r, tx, ty, m) {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const dx = tx - cx;
  const dy = ty - cy;
  const len = Math.hypot(dx, dy) || 1;
  const kx = dx ? r.w / 2 / Math.abs(dx) : Infinity;
  const ky = dy ? r.h / 2 / Math.abs(dy) : Infinity;
  const k = Math.min(kx, ky);
  return { x: cx + dx * k + (dx / len) * m, y: cy + dy * k + (dy / len) * m };
}

function bez(g, t) {
  const u = 1 - t;
  return { x: u * u * g.a.x + 2 * u * t * g.c.x + t * t * g.b.x, y: u * u * g.a.y + 2 * u * t * g.c.y + t * t * g.b.y };
}

/**
 * A curve between two card rects, bent to the right of the direction of travel. Cards of one row that are
 * not neighbours are joined under the row (left to right closer to it than right to left), so the line
 * does not cross the cards in between.
 */
function geometry(ra, rb) {
  const ca = { x: ra.x + ra.w / 2, y: ra.y + ra.h / 2 };
  const cb = { x: rb.x + rb.w / 2, y: rb.y + rb.h / 2 };
  const dx = cb.x - ca.x;
  const dy = cb.y - ca.y;
  const len = Math.hypot(dx, dy) || 1;
  // the top row has room under it, so even neighbours are joined there and their label stays off the cards
  if (Math.abs(dy) < Math.min(ra.h, rb.h) / 2 && (Math.abs(dx) > (ra.w + rb.w) / 2 + 40 || (ra.top && rb.top))) {
    const side = Math.sign(dx);
    const a = { x: ca.x + side * ra.w * 0.22, y: ra.y + ra.h + 2 };
    const b = { x: cb.x - side * rb.w * 0.22, y: rb.y + rb.h + 3 };
    const depth = (side > 0 ? 18 : 30) + Math.min(10, Math.abs(dx) * 0.02);
    return { a, b, c: { x: (a.x + b.x) / 2, y: Math.max(a.y, b.y) + depth * 2 } };
  }
  const bend = Math.min(40, len * 0.16);
  const c = { x: (ca.x + cb.x) / 2 - (dy / len) * bend, y: (ca.y + cb.y) / 2 + (dx / len) * bend };
  const a = edgePoint(ra, c.x, c.y, 2);
  const b = edgePoint(rb, c.x, c.y, 3);
  return { a, b, c };
}

function overlap(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

export function createStage(host, opts = {}) {
  const top = el("div", { class: "dm-top" });
  const rooms = el("div", { class: "dm-rooms" });
  const svg = SVG("svg", { class: "dm-wires", "aria-hidden": "true" });
  const pillLayer = el("div", { class: "dm-pills", "aria-hidden": "true" });
  const root = el("div", { class: "dm-stage" }, top, rooms, svg, pillLayer);
  host.append(root);

  const cards = new Map();
  let topoKey = "";
  let topo = null;
  let kindOf = () => "peer";
  let anim = null;
  let selected = "";

  /* ---- cards */
  function makeCard(id) {
    const p = {
      name: el("span", { class: "dm-c-name" }),
      sub: el("span", { class: "dm-c-sub" }),
      right: el("span", { class: "dm-c-right num" }),
      chipDot: el("span", { class: "dm-c-dot" }),
      chipText: el("span"),
      barFill: el("span"),
      l2t: el("span", { class: "dm-c-l2t num" }),
      l3dot: el("span", { class: "status-dot" }),
      l3t: el("span", { class: "dm-c-l3t num" }),
      flags: el("span", { class: "dm-c-flags" }),
      last: el("div", { class: "dm-c-last" }),
    };
    p.chip = el("span", { class: "dm-c-chip num" }, p.chipDot, p.chipText);
    p.bar = el("span", { class: "progress dm-c-bar" }, p.barFill);
    p.l3 = el("div", { class: "dm-c-l3" }, p.l3dot, p.l3t, p.flags);
    const node = el("div", {
      class: "dm-card", role: "button", tabindex: "0", "data-id": id,
      onclick: () => opts.onCard && opts.onCard(id),
      onkeydown: (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          if (opts.onCard) opts.onCard(id);
        }
      },
    },
    el("div", { class: "dm-c-h" }, p.name, p.sub, el("span", { class: "dm-c-gap" }), p.right, p.chip),
    el("div", { class: "dm-c-l2" }, p.bar, p.l2t),
    p.l3, p.last);
    const card = { id, node, p, key: "" };
    cards.set(id, card);
    return node;
  }

  function setTopology(t) {
    const key = JSON.stringify(t || {});
    if (key === topoKey) return false;
    topoKey = key;
    topo = t;
    kindOf = kindResolver(t);
    clearWires();
    cards.clear();
    const groups = [
      { title: "Phát hành", ids: [t.publisher || "publisher"] },
      { title: "Kho gốc · Raft", ids: t.origins || [] },
      { title: "Kiểm định", ids: [t.validator, t.judge || "judge"].filter(Boolean) },
      { title: "Gateway", ids: t.gateways || [] },
    ].filter((g) => g.ids.length);
    top.style.gridTemplateColumns = groups.map((g) => `minmax(0, ${g.ids.length}fr)`).join(" ");
    top.replaceChildren(...groups.map((g) => el("div", { class: "dm-grp" },
      el("div", { class: "dm-grp-h" }, g.title),
      el("div", { class: "dm-grp-cards", style: `grid-template-columns: repeat(${g.ids.length}, minmax(0, 1fr))` },
        g.ids.map(makeCard)))));
    const list = t.rooms || [];
    rooms.style.gridTemplateColumns = `repeat(${Math.max(1, list.length)}, minmax(0, 1fr))`;
    rooms.replaceChildren(...list.map((r) => el("section", { class: "dm-room", "aria-label": `Phòng ${r.id}` },
      el("div", { class: "dm-room-h" }, `Phòng ${r.id}`, r.trial ? el("span", null, "phòng thử") : null),
      el("div", { class: "dm-room-grid" }, (r.machines || []).map((m) => makeCard(m.id))))));
    if (selected) setSelected(selected);
    return true;
  }

  function paintCard(card, state, ctx) {
    const vm = cardView(card.id, state, ctx);
    const key = JSON.stringify(vm);
    if (key === card.key) return false;
    card.key = key;
    const p = card.p;
    setText(p.name, vm.name);
    setText(p.sub, vm.sub || "");
    p.sub.classList.toggle("is-strong", !!vm.subStrong);
    setText(p.right, vm.right || "");
    p.chip.hidden = !vm.chip;
    if (vm.chip) {
      p.chipDot.style.background = versionColor(vm.chip.v);
      setText(p.chipText, vm.chip.text);
    }
    p.bar.hidden = !vm.l2.bar;
    if (vm.l2.bar) {
      p.bar.style.setProperty("--p", String(clamp01(vm.l2.bar.p)));
      p.bar.style.setProperty("--c", versionColor(vm.l2.bar.v));
    }
    setText(p.l2t, vm.l2.text);
    p.l2t.classList.toggle("is-strong", !!vm.l2.strong);
    p.l2t.classList.toggle("is-muted", !!vm.l2.muted);
    const l3 = vm.l3;
    p.l3dot.hidden = !l3 || !l3.tone;
    if (l3 && l3.tone) p.l3dot.className = `status-dot${l3.tone === "neutral" ? "" : ` status-dot--${l3.tone}`}`;
    setText(p.l3t, l3 ? l3.text : "");
    p.l3t.className = `dm-c-l3t num${l3 && l3.tone && l3.tone !== "neutral" ? ` is-${l3.tone}` : ""}${l3 && l3.muted ? " is-muted" : ""}`;
    p.flags.replaceChildren(...vm.flags.slice(0, 3).map((f) => el("span", { class: `badge${f.tone ? ` badge--${f.tone}` : ""}` }, f.text)));
    setText(p.last, vm.last || "");
    p.last.title = vm.last || "";
    card.node.classList.toggle("is-off", vm.flags.some((f) => f.text === "tắt"));
    card.node.setAttribute("aria-label", [vm.name, vm.sub, vm.chip && vm.chip.text, vm.l2.text, l3 && l3.text, vm.last].filter(Boolean).join(", "));
    return true;
  }

  let ctx = { openTx: "", kindOf: (id) => kindOf(id) };

  function paint(states, o = {}) {
    ctx = { openTx: openBarrier(states), kindOf: (id) => kindOf(id) };
    for (const card of cards.values()) {
      const changed = paintCard(card, states[card.id], ctx);
      if (o.touched) card.node.classList.toggle("is-touched", o.touched.has(card.id));
      if (changed && o.flash && o.flash.has(card.id)) flashNode(card.node);
    }
  }

  function paintOne(id, state, flash = true, openTx) {
    const card = cards.get(id);
    if (!card) return;
    if (openTx !== undefined) ctx = Object.assign({}, ctx, { openTx });
    const changed = paintCard(card, state, ctx);
    card.node.classList.add("is-touched");
    if (changed && flash) flashNode(card.node);
  }

  function setFocus(ids) {
    const set = ids && ids.length ? new Set(ids) : null;
    for (const card of cards.values()) card.node.classList.toggle("is-dim", !!set && !set.has(card.id));
  }

  function setSelected(id) {
    selected = id || "";
    for (const card of cards.values()) card.node.classList.toggle("is-selected", card.id === selected);
  }

  /* ---- wires */
  function clearWires() {
    if (anim) {
      anim.stop();
      anim = null;
    }
    svg.replaceChildren();
    pillLayer.replaceChildren();
  }

  function rects() {
    const base = root.getBoundingClientRect();
    const out = new Map();
    for (const card of cards.values()) {
      const r = card.node.getBoundingClientRect();
      if (r.width && r.height) {
        out.set(card.id, { x: r.left - base.left, y: r.top - base.top, w: r.width, h: r.height, top: top.contains(card.node) });
      }
    }
    return { base, rects: out };
  }

  /** Where a message's label goes: along its first curve, off the cards and the other labels. */
  function placePill(m, legs, rectList, placed, label = m.label || "") {
    const w = Math.min(260, label.length * 6.6 + 26);
    const h = 22;
    const many = m.to.length > 1;
    const leg = legs[many ? Math.floor((legs.length - 1) / 2) : 0];
    const cands = m.groupLabel ? [0.72, 0.62, 0.8, 0.5, 0.4] : m.fromMany ? [0.24, 0.32, 0.42, 0.55, 0.16] : many ? [0.28, 0.38, 0.2, 0.5, 0.6, 0.12]
      : [0.5, 0.38, 0.62, 0.28, 0.72, 0.18, 0.82];
    let best = null;
    // along the curve first; on a short curve, just above or below it
    const tries = [...cands.map((t) => [t, 0]), ...[0.5, 0.35, 0.65].flatMap((t) => [[t, h + 4], [t, -h - 4]])];
    for (const [t, dy] of tries) {
      const on = bez(leg.g, t);
      const pt = { x: on.x, y: on.y + dy };
      const box = { x: pt.x - w / 2, y: pt.y - h / 2, w, h };
      let score = 0;
      for (const r of rectList) score += overlap(box, r) / (w * h);
      for (const q of placed) score += (overlap(box, q) / (w * h)) * 4;
      if (!best || score < best.score - 0.05) best = { score, pt, box };
      if (score === 0) break;
    }
    placed.push(best.box);
    return best.pt;
  }

  /**
   * Animate messages. Each message: { id, from, to[], label, mk, w, v? }. Messages of wave w start
   * w × (D + gap) s after the first; inside a wave they start together (bulk transfers slightly staggered).
   */
  function play(messages, o = {}) {
    clearWires();
    const D = Math.max(0.2, o.D || 1);
    const gap = o.gap ?? 0.25;
    const pal = palette();
    const { rects: R } = rects();
    const rectList = [...R.values()];
    // room titles are obstacles for labels too
    const baseRect = root.getBoundingClientRect();
    for (const h of rooms.querySelectorAll(".dm-room-h")) {
      const r = h.getBoundingClientRect();
      if (r.width) rectList.push({ x: r.left - baseRect.left, y: r.top - baseRect.top, w: r.width, h: r.height });
    }
    const placed = [];
    const legs = [];
    const msgs = [];
    // many senders, one receiver, same answer (12 machines vote SẴN SÀNG): one label "SẴN SÀNG ×12"
    const baseOf = (m) => String(m.label || "").replace(/\s*\d+\/\d+$/, "");
    const groupOf = (m) => `${m.mk}|${baseOf(m)}|${m.to.join(",")}|${m.w}`;
    const fromCount = new Map();
    for (const m of messages) fromCount.set(groupOf(m), (fromCount.get(groupOf(m)) || 0) + 1);
    const groupSeen = new Map();
    // bulk transfers: the 14 biggest edges are drawn, the 6 biggest labelled (the cards show the rest)
    const bulk = messages.filter((m) => BULK.has(m.mk)).sort((a, b) => (b.n || 0) - (a.n || 0));
    const bulkShown = new Set(bulk.slice(0, 14).map((m) => m.id));
    const bulkPills = new Set(bulk.slice(0, 6).map((m) => m.id));
    messages = messages.filter((m) => !BULK.has(m.mk) || bulkShown.has(m.id));
    const inWave = new Map();
    for (const m of messages) {
      const ra = R.get(m.from);
      if (!ra) continue;
      const color = toneOf(m, pal);
      const i = inWave.get(m.w) || 0;
      inWave.set(m.w, i + 1);
      const start = m.w * (D + gap) + (BULK.has(m.mk) ? Math.min(0.35, i * 0.035) : Math.min(0.2, i * 0.02));
      const entry = { m, start, legs: [], pill: null, departed: false, color };
      for (const to of m.to) {
        const rb = R.get(to);
        if (!rb) continue;
        const g = geometry(ra, rb);
        const path = SVG("path", { class: "dm-w", d: `M${g.a.x.toFixed(1)} ${g.a.y.toFixed(1)} Q${g.c.x.toFixed(1)} ${g.c.y.toFixed(1)} ${g.b.x.toFixed(1)} ${g.b.y.toFixed(1)}`, stroke: color });
        svg.append(path);
        const len = path.getTotalLength() || 1;
        path.style.strokeDasharray = `${len} ${len}`;
        path.style.strokeDashoffset = String(len);
        const dot = SVG("circle", { r: "4", fill: color, cx: g.a.x, cy: g.a.y, opacity: "0" });
        const ang = Math.atan2(g.b.y - g.c.y, g.b.x - g.c.x);
        const s = 7;
        const p1 = { x: g.b.x - s * Math.cos(ang - 0.45), y: g.b.y - s * Math.sin(ang - 0.45) };
        const p2 = { x: g.b.x - s * Math.cos(ang + 0.45), y: g.b.y - s * Math.sin(ang + 0.45) };
        const head = SVG("path", { d: `M${g.b.x.toFixed(1)} ${g.b.y.toFixed(1)} L${p1.x.toFixed(1)} ${p1.y.toFixed(1)} L${p2.x.toFixed(1)} ${p2.y.toFixed(1)} Z`, fill: color, opacity: "0" });
        svg.append(dot, head);
        const leg = { to, g, path, dot, head, len, arrived: false };
        entry.legs.push(leg);
        legs.push(leg);
      }
      if (!entry.legs.length) continue;
      let showPill = m.label && (!BULK.has(m.mk) || bulkPills.has(m.id));
      let label = m.label;
      const gk = groupOf(m);
      const gn = fromCount.get(gk) || 0;
      if (showPill && gn >= 4) {
        const idx = groupSeen.get(gk) || 0;
        groupSeen.set(gk, idx + 1);
        if (idx === Math.floor((gn - 1) / 2)) {
          label = `${baseOf(m)} ×${gn}`;
          m.groupLabel = true;
        } else showPill = false;
      }
      if (showPill) {
        m.fromMany = gn > 1;
        const pt = placePill(m, entry.legs, rectList, placed, label);
        entry.pill = el("div", { class: "dm-pill", style: `left:${pt.x.toFixed(1)}px; top:${pt.y.toFixed(1)}px` },
          el("i", { style: `background:${color}` }), label);
        pillLayer.append(entry.pill);
      }
      msgs.push(entry);
    }
    msgs.sort((a, b) => a.start - b.start);
    const total = msgs.reduce((x, e) => Math.max(x, e.start + D), 0);
    let stopped = false;
    let raf = 0;
    let t0 = 0;

    const depart = (e) => {
      if (e.departed) return;
      e.departed = true;
      // labels of earlier waves step back when a new wave starts
      for (const x of msgs) if (x.pill && x.departed && x.m.w < e.m.w) x.pill.classList.add("is-old");
      if (e.pill) e.pill.classList.add("is-on");
      if (o.onDepart) o.onDepart(e.m);
    };
    const arrive = (e, leg) => {
      if (leg.arrived) return;
      leg.arrived = true;
      leg.path.style.strokeDashoffset = "0";
      leg.path.classList.add("is-done");
      leg.dot.setAttribute("opacity", "0");
      leg.head.setAttribute("opacity", "0.8");
      if (o.onArrive) o.onArrive(e.m, leg.to);
    };
    const finishAll = () => {
      for (const e of msgs) {
        depart(e);
        for (const leg of e.legs) arrive(e, leg);
      }
    };
    const done = () => {
      stopped = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      anim = null;
      if (o.onDone) o.onDone();
    };
    const frame = (now) => {
      raf = 0;
      if (stopped) return;
      if (!t0) t0 = now;
      const t = (now - t0) / 1000;
      for (const e of msgs) {
        if (t < e.start) break;
        depart(e);
        const p = clamp01((t - e.start) / D);
        for (const leg of e.legs) {
          if (leg.arrived) continue;
          if (p >= 1) {
            arrive(e, leg);
            continue;
          }
          const q = ease(p);
          leg.path.style.strokeDashoffset = String(leg.len * (1 - q));
          const pt = leg.path.getPointAtLength(leg.len * q);
          leg.dot.setAttribute("cx", pt.x.toFixed(1));
          leg.dot.setAttribute("cy", pt.y.toFixed(1));
          leg.dot.setAttribute("opacity", "1");
        }
      }
      if (t >= total) {
        finishAll();
        done();
        return;
      }
      raf = requestAnimationFrame(frame);
    };
    const ctl = {
      stop() {
        stopped = true;
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
      },
      finish() {
        if (stopped) return;
        finishAll();
        done();
      },
      cancel() {
        ctl.stop();
        anim = null;
      },
      get duration() { return total; },
    };
    anim = ctl;
    if (o.instant || !msgs.length) ctl.finish();
    else raf = requestAnimationFrame(frame);
    return ctl;
  }

  return {
    root,
    setTopology,
    paint,
    paintOne,
    setFocus,
    setSelected,
    play,
    clearWires,
    has: (id) => cards.has(id),
    destroy() {
      clearWires();
      root.remove();
    },
  };
}
