/**
 * "Chia khối": where every chunk of a release goes, for "Hệ thống" (system.js).
 *
 *   createChunkView(host) → { root, update(frame), setActive(on), relayout(), destroy(), lastFlowAt }
 *     lastFlowAt   performance.now() of the last flow of the shown release (system.js follows the chunks)
 *
 *   stage    the origin cluster at the top centre, the operator on its left, and each room as a ring of
 *            its machines (room leader crowned), so a transfer between two machines of a room is a short
 *            chord across the ring and a transfer between rooms is an arc under the rings
 *   tiles    every new flow of frame.flows (with `chunk`) becomes a small numbered tile that travels its
 *            path (≥ 900 ms, eased), queued so a burst stays readable; colour by where it comes from:
 *            kho gốc (storage), máy cùng phòng (compute), phòng khác (network), tải lên (people)
 *   matrix   machine × chunk of frame.release_chunks: cells fill from `have` (reused chunks pre-filled
 *            grey), a cell whose tile is still on its way shows as arriving and fills when it lands;
 *            per-row counts (7/9)
 *
 * With reduced motion (or while hidden) nothing travels: cells fill directly.
 */
import { el, setText, injectCSS, prefersReducedMotion, versionColor, fmt } from "../../core.js";
import { nodeIcon } from "./icons.js";

const NS = "http://www.w3.org/2000/svg";
const W = 800;
const H = 480;
const ORIGIN_Y = 64;
const RING_Y = 278;
const NODE_R = 22;

const KINDS = {
  origin: { word: "Từ kho gốc", color: "var(--cat-storage)" },
  peer: { word: "Giữa các máy trong phòng", color: "var(--cat-compute)" },
  cross: { word: "Giữa hai phòng", color: "var(--cat-network)" },
  upload: { word: "Tải lên kho gốc", color: "var(--cat-people)" },
};

injectCSS("live-chunks", `
.ck { position: relative; flex: 1 1 0; min-height: 0; display: flex; flex-direction: column; gap: 10px; container: ck / inline-size; }
.ck-head { flex: none; display: flex; align-items: flex-end; flex-wrap: wrap; gap: 10px 0; }
.ck-fields { display: flex; flex-wrap: wrap; gap: 8px 0; margin: 0; }
.ck-f { display: flex; flex-direction: column; gap: 0; padding: 0 22px; border-left: 1px solid var(--border); }
.ck-f:first-child { padding-left: 2px; border-left: 0; }
.ck-f dt { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); white-space: nowrap; }
.ck-f dd { margin: 0; font-family: var(--font-display); font-size: var(--fs-2xl); line-height: var(--lh-2xl); font-weight: 600; letter-spacing: -0.01em; font-variant-numeric: tabular-nums; white-space: nowrap; display: flex; align-items: center; gap: 10px; }
.ck-f dd i { width: 12px; height: 12px; border-radius: 50%; background: var(--c, var(--v-none)); }
.ck-f dd small { font-family: var(--font); font-size: var(--fs-base); font-weight: 400; color: var(--text-2); letter-spacing: 0; }
.ck-still { flex: 1 0 100%; display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; padding: 6px 10px; border-radius: var(--r-ctl); background: var(--warning-soft); font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text); }
.ck-still .btn { height: 28px; font-size: var(--fs-md); }
.ck-legend { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-left: auto; font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); }
.ck-lg { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.ck-lg b { width: 18px; height: 12px; border-radius: 3px; background: var(--k); }
.ck-body { flex: 1 1 0; min-height: 0; display: grid; grid-template-columns: minmax(0, 1.25fr) minmax(280px, 1fr); grid-template-rows: minmax(0, 1fr); gap: 14px; }
.ck-stage { position: relative; min-height: 0; min-width: 0; }
.ck-svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
/* stage */
.ck-ring { fill: none; stroke: var(--border-strong); stroke-width: 1.5; stroke-dasharray: 3 5; }
.ck-ring.is-trial { stroke: var(--text-3); stroke-dasharray: none; }
.ck-room { font-size: 15px; font-weight: 600; fill: var(--text); }
.ck-room-sub { font-size: 13px; fill: var(--text-2); }
.ck-box { fill: none; stroke: var(--border-strong); stroke-width: 1.5; stroke-dasharray: 3 5; }
.ck-lbl { font-size: 13px; fill: var(--text-2); }
.ck-lbl-b { font-size: 13px; font-weight: 600; fill: var(--text); }
.ck-m .ck-disc { fill: var(--panel); stroke: var(--cat-compute); stroke-width: 2; transition: stroke-width 200ms var(--ease); }
.ck-m.is-hit .ck-disc { stroke-width: 5; }
.ck-m .ck-id { font-size: 14px; font-weight: 600; fill: var(--text); text-anchor: middle; dominant-baseline: central; }
.ck-m .ck-track { fill: none; stroke: var(--grid); stroke-width: 4; }
.ck-m .ck-arc { fill: none; stroke: var(--c, var(--accent)); stroke-width: 4; stroke-linecap: round; transition: stroke-dashoffset 400ms var(--ease); }
.ck-m .ck-cnt { font-size: 13px; fill: var(--text-2); text-anchor: middle; dominant-baseline: central; font-variant-numeric: tabular-nums; }
.ck-m.is-full .ck-cnt { fill: var(--good); font-weight: 600; }
.ck-m.is-off .ck-disc { stroke: var(--text-4); stroke-dasharray: 3 3; }
.ck-m.is-off .ck-id { fill: var(--text-3); }
.ck-m .ck-slash { stroke: var(--critical); stroke-width: 2.5; stroke-linecap: round; }
.ck-crown { fill: var(--panel); stroke: var(--text-2); stroke-width: 1.5; }
.ck-crown-g { fill: none; stroke: var(--text); stroke-width: 1.6; stroke-linejoin: round; }
.ck-o.is-hit > svg { filter: drop-shadow(0 0 6px var(--cat-storage)); }
.ck-trail { fill: none; stroke-width: 2.5; stroke-linecap: round; opacity: 0.55; transition: opacity 900ms var(--ease); }
.ck-trail.is-out { opacity: 0; }
.ck-tile rect { stroke: var(--panel); stroke-width: 1.5; }
.ck-tile text { font-size: 12px; font-weight: 700; fill: #fff; text-anchor: middle; dominant-baseline: central; font-variant-numeric: tabular-nums; }
[data-theme="dark"] .ck-tile text { fill: #10151b; }

/* matrix */
.ck-mx { min-height: 0; min-width: 0; overflow: auto; display: flex; flex-direction: column; gap: 3px; padding: 2px 2px 8px; }
.ck-row { display: grid; grid-template-columns: var(--tpl); column-gap: 3px; align-items: center; }
.ck-row.is-gap { margin-top: 8px; }
.ck-rl { font-size: var(--fs-md); line-height: 20px; font-weight: 600; color: var(--text); white-space: nowrap; display: flex; align-items: center; gap: 4px; }
.ck-rl svg { width: 12px; height: 12px; color: var(--text-2); }
.ck-rl.is-muted { color: var(--text-3); font-weight: 400; }
.ck-rc { font-size: var(--fs-md); line-height: 20px; color: var(--text-2); text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.ck-rc.is-full { color: var(--good); font-weight: 600; }
.ck-fh { min-width: 0; font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding: 0 2px 2px; border-bottom: 2px solid var(--border-strong); }
.ck-ch { font-size: 11px; line-height: 14px; color: var(--text-3); text-align: center; font-variant-numeric: tabular-nums; overflow: hidden; }
.ck-c { height: 20px; border-radius: 3px; box-shadow: inset 0 0 0 1px var(--border); background: transparent; }
.ck-c.is-have { background: var(--c); box-shadow: none; }
.ck-c.is-reused { background: repeating-linear-gradient(135deg, var(--v-none) 0 3px, color-mix(in srgb, var(--v-none) 55%, var(--panel)) 3px 6px); box-shadow: none; }
.ck-c.is-arriving { box-shadow: inset 0 0 0 2px var(--c); animation: ck-wait 1s ease-in-out infinite; }
.ck-c.is-pop { animation: ck-pop 420ms var(--ease); }
@keyframes ck-wait { 50% { opacity: 0.45; } }
@keyframes ck-pop { 0% { transform: scale(0.4); } 60% { transform: scale(1.25); } 100% { transform: none; } }
.ck-empty { padding: 8px 2px; font-size: var(--fs-base); line-height: var(--lh-lg); color: var(--text-2); max-width: 46ch; }
.ck-key { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 8px; font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); }
.ck-key span { display: inline-flex; align-items: center; gap: 6px; }
.ck-key .ck-c { width: 16px; height: 12px; display: inline-block; }
[data-motion="reduced"] .ck-c.is-arriving, [data-motion="reduced"] .ck-c.is-pop { animation: none; }
/* squeezed by a side panel: the rings carry the counts, the matrix steps aside */
@container ck (min-width: 821px) and (max-width: 1000px) {
  .ck-body { grid-template-columns: minmax(0, 1fr); }
  .ck-mx { display: none; }
}
@container ck (max-width: 820px) {
  .ck-body { display: flex; flex-direction: column; overflow-y: auto; }
  .ck-stage { flex: none; aspect-ratio: ${W} / ${H}; }
  .ck-legend { margin-left: 0; }
  .ck-f { padding: 0 14px; }
  .ck-f dd { font-size: var(--fs-xl); line-height: var(--lh-xl); }
}

`);

/* ------------------------------------------------------------- geometry */

const s = (tag, attrs = {}, ...kids) => {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined && v !== false) n.setAttribute(k, String(v));
  for (const k of kids) if (k) n.append(k);
  return n;
};
const bez = (p, t) => {
  const u = 1 - t;
  return [
    u * u * u * p[0][0] + 3 * u * u * t * p[1][0] + 3 * u * t * t * p[2][0] + t * t * t * p[3][0],
    u * u * u * p[0][1] + 3 * u * u * t * p[1][1] + 3 * u * t * t * p[2][1] + t * t * t * p[3][1],
  ];
};
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const pathD = (p) => `M${p[0][0]},${p[0][1]} C${p[1][0]},${p[1][1]} ${p[2][0]},${p[2][1]} ${p[3][0]},${p[3][1]}`;
const isOriginSrc = (id) => id === "@origin" || id === "@push" || id === "origin";

function crown(x, y) {
  return s("g", { transform: `translate(${x} ${y})` },
    s("circle", { class: "ck-crown", r: 11 }),
    s("path", { class: "ck-crown-g", d: "M-6 4 -7 -4l3.5 2.8L0 -6.5l3.5 4.3L7 -4 6 4z" }));
}

/* ----------------------------------------------------------------- view */

export function createChunkView(host) {
  let alive = true;
  let active = false;
  let live = null;
  let topoKey = "";
  let pos = {};          // node id → { x, y, room, a (angle), cx, cy }
  let origins = [];
  let groupOf = {};
  let lastSeq = -1;
  let rcKey = "";
  let cells = null;      // { rows: [{ id, nodes: [] , count }], n }
  const pending = new Map(); // "<dst>:<idx>" → expiry ms
  const popped = new Set();
  const queue = [];
  const flying = [];
  let raf = 0;
  let lastLaunch = 0;

  /* ---- skeleton */
  const fields = el("dl", { class: "ck-fields" });
  const legend = el("div", { class: "ck-legend", "aria-label": "Màu của khối đang đi" },
    ...Object.values(KINDS).map((k) => el("span", { class: "ck-lg" }, el("b", { style: { "--k": k.color } }), k.word)));
  const svg = s("svg", { class: "ck-svg", viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "xMidYMid meet", role: "img", "aria-label": "Kho gốc và các phòng máy" });
  const gBase = s("g");
  const gTrails = s("g");
  const gNodes = s("g");
  const gTiles = s("g");
  svg.append(gBase, gTrails, gNodes, gTiles);
  const stage = el("div", { class: "ck-stage" }, svg);
  const mx = el("div", { class: "ck-mx", role: "table", "aria-label": "Khối trên từng máy" });
  // with reduced motion the tiles do not travel: say so, and offer the top bar's motion switch
  const still = el("div", { class: "ck-still", hidden: true, role: "note" },
    el("span", null, "Chuyển động đang tắt (theo cài đặt máy), nên khối không bay trên sơ đồ."),
    el("button", { class: "btn btn--sm", type: "button", onclick: () => { const b = document.getElementById("tb-motion"); if (b) b.click(); if (live) update(live); } }, "Bật chuyển động"));
  const root = el("div", { class: "ck", hidden: true },
    el("div", { class: "ck-head" }, fields, legend, still),
    el("div", { class: "ck-body" }, stage, mx));
  host.append(root);

  /* ---- topology */
  function layout(f) {
    const peers = (f.peers || []).slice();
    const rooms = [...new Set(peers.map((p) => p.group))].sort();
    const og = (f.origins || []).map((o) => o.id);
    // the room leader sits at the top of its ring, nearest the origins: origin → leader is one short drop
    const leaders = {};
    for (const r of (f.raft && f.raft.rooms) || []) leaders[r.room] = r.leader;
    for (const p of peers) if (!leaders[p.group] && p.leader) leaders[p.group] = p.leader;
    const key = JSON.stringify([rooms, peers.map((p) => p.id), og, f.trial_group, leaders]);
    if (key === topoKey) return false;
    topoKey = key;
    pos = {};
    groupOf = {};
    origins = og;
    gBase.replaceChildren();
    gNodes.replaceChildren();

    // operator and origin cluster
    const ox = W / 2;
    const span = Math.max(0, og.length - 1) * 64;
    og.forEach((id, i) => { pos[id] = { x: ox - span / 2 + i * 64, y: ORIGIN_Y, kind: "origin" }; });
    pos.publisher = { x: 74, y: ORIGIN_Y, kind: "operator" };
    gBase.append(
      s("rect", { class: "ck-box", x: ox - span / 2 - 44, y: ORIGIN_Y - 40, width: span + 88, height: 80, rx: 10 }),
      s("text", { class: "ck-lbl-b", x: ox + span / 2 + 56, y: ORIGIN_Y - 6 }, document.createTextNode("Kho gốc")),
      s("text", { class: "ck-lbl", x: ox + span / 2 + 56, y: ORIGIN_Y + 13 }, document.createTextNode("Raft, ghi 2 bản")),
      s("text", { class: "ck-lbl-b", x: 74, y: ORIGIN_Y + 40, "text-anchor": "middle" }, document.createTextNode("Người vận hành")));

    // rooms as rings
    const R = Math.min(92, W / rooms.length / 2 - 46);
    rooms.forEach((room, ri) => {
      const cx = (W * (ri + 0.5)) / rooms.length;
      const cy = RING_Y;
      const ms = peers.filter((p) => p.group === room).map((p) => p.id).sort();
      const lead = ms.indexOf(leaders[room]);
      if (lead > 0) ms.unshift(...ms.splice(lead, 1));
      const trial = room === (f.trial_group || "A");
      const sub = s("text", { class: "ck-room-sub", x: cx, y: cy + R + 88, "text-anchor": "middle" });
      sub.dataset.room = room;
      gBase.append(
        s("circle", { class: ["ck-ring", trial && "is-trial"].filter(Boolean).join(" "), cx, cy, r: R }),
        s("text", { class: "ck-room", x: cx, y: cy + R + 70, "text-anchor": "middle" }, document.createTextNode(`Phòng ${room}`)),
        sub);
      ms.forEach((id, i) => {
        const a = -Math.PI / 2 + (i * 2 * Math.PI) / ms.length;
        pos[id] = { x: cx + R * Math.cos(a), y: cy + R * Math.sin(a), a, cx, cy, room, kind: "machine" };
        groupOf[id] = room;
      });
    });

    // nodes
    const pub = nodeIcon("operator", 40);
    pub.setAttribute("x", 54); pub.setAttribute("y", ORIGIN_Y - 20);
    gNodes.append(pub);
    for (const id of og) {
      const p = pos[id];
      const g = s("g", { class: "ck-o", "data-id": id });
      const t = nodeIcon("origin", 40);
      t.setAttribute("x", p.x - 20); t.setAttribute("y", p.y - 20);
      g.append(t, s("title", {}, document.createTextNode(id)));
      p.g = g;
      gNodes.append(g);
    }
    const C = 2 * Math.PI * (NODE_R + 6);
    for (const p of peers) {
      const q = pos[p.id];
      if (!q) continue;
      const top = Math.sin(q.a) < -0.5;
      // counts sit outside the ring: left of the top node (its crown is on the right), under the others
      const lx = top ? q.x - NODE_R - 12 : q.x;
      const ly = top ? q.y - NODE_R + 2 : q.y + NODE_R + 20;
      const arc = s("circle", { class: "ck-arc", cx: q.x, cy: q.y, r: NODE_R + 6, "stroke-dasharray": `0 ${C}`, transform: `rotate(-90 ${q.x} ${q.y})` });
      const cnt = s("text", { class: "ck-cnt", x: lx, y: ly, style: top ? "text-anchor: end" : null });
      const title = s("title");
      const crownG = crown(q.x + NODE_R, q.y - NODE_R + 2);
      const slash = s("line", { class: "ck-slash", x1: q.x - 16, y1: q.y + 16, x2: q.x + 16, y2: q.y - 16 });
      const g = s("g", { class: "ck-m", "data-id": p.id },
        s("circle", { class: "ck-track", cx: q.x, cy: q.y, r: NODE_R + 6 }), arc,
        s("circle", { class: "ck-disc", cx: q.x, cy: q.y, r: NODE_R }),
        s("text", { class: "ck-id", x: q.x, y: q.y }, document.createTextNode(p.id)),
        cnt, crownG, slash, title);
      Object.assign(q, { g, arc, cnt, title, crownG, slash, C });
      gNodes.append(g);
    }
    cells = null;
    rcKey = "";
    return true;
  }

  /* ---- paths */
  function pathOf(src, dst) {
    const d = pos[dst];
    if (!d) return null;
    let a;
    if (isOriginSrc(src) || origins.includes(src)) {
      const o = origins.includes(src) ? pos[src] : { x: W / 2, y: ORIGIN_Y };
      a = [o.x, o.y + 22];
      if (d.kind === "origin") return null;
      const h = (d.y - a[1]) * 0.55;
      return { kind: "origin", p: [a, [a[0], a[1] + h], [d.x, d.y - h], [d.x, d.y]] };
    }
    if (src === "publisher") {
      const p = pos.publisher;
      return { kind: "upload", p: [[p.x + 22, p.y], [p.x + 110, p.y - 50], [d.x - 60, d.y - 60], [d.x, d.y - 14]] };
    }
    const q = pos[src];
    if (!q) return null;
    if (q.room && q.room === d.room) {
      const mx2 = (q.x + d.x) / 2;
      const my = (q.y + d.y) / 2;
      const c = [q.cx + (mx2 - q.cx) * 0.25, q.cy + (my - q.cy) * 0.25];
      return { kind: "peer", p: [[q.x, q.y], [q.x + (2 / 3) * (c[0] - q.x), q.y + (2 / 3) * (c[1] - q.y)], [d.x + (2 / 3) * (c[0] - d.x), d.y + (2 / 3) * (c[1] - d.y)], [d.x, d.y]] };
    }
    const high = Math.max(ORIGIN_Y + 60, Math.min(q.y, d.y) - 110);  // over the rings, under the origins
    return { kind: "cross", p: [[q.x, q.y], [q.x, high], [d.x, high], [d.x, d.y]] };
  }

  /* ---- tiles */
  function land(job) {
    pending.delete(job.key);
    popped.add(job.key);
    const target = pos[job.dst];
    const g = target && target.g;
    if (g) {
      g.classList.add("is-hit");
      clearTimeout(g._hit);
      g._hit = setTimeout(() => g.classList.remove("is-hit"), 450);
    }
    paintMatrix();
  }

  function launch(job, now, dur) {
    const geo = pathOf(job.src, job.dst);
    if (!geo) { land(job); return; }
    const color = KINDS[geo.kind].color;
    const trail = s("path", { class: "ck-trail", d: pathD(geo.p), style: `stroke: ${color}` });
    gTrails.append(trail);
    let len = 0;
    try { len = trail.getTotalLength(); } catch { len = 0; }
    if (len) { trail.style.strokeDasharray = `${len}`; trail.style.strokeDashoffset = `${len}`; }
    const label = job.idx === null || job.idx === undefined ? "" : String(job.idx);
    const wTile = label.length > 1 ? 30 : 24;
    const tile = s("g", { class: "ck-tile" },
      s("rect", { x: -wTile / 2, y: -10, width: wTile, height: 20, rx: 4, style: `fill: ${color}` }),
      label ? s("text", {}, document.createTextNode(label)) : null);
    gTiles.append(tile);
    flying.push({ job, geo, trail, tile, len, t0: now, dur });
  }

  function tick(now) {
    raf = 0;
    if (!alive) return;
    // launch from the queue, spaced so a burst stays readable
    const backlog = queue.length;
    const gap = backlog > 40 ? 60 : backlog > 12 ? 130 : 240;
    const dur = backlog > 40 ? 900 : backlog > 12 ? 1100 : 1400;
    while (queue.length && flying.length < 14 && now - lastLaunch >= gap) {
      lastLaunch = now;
      launch(queue.shift(), now, dur);
    }
    for (let i = flying.length - 1; i >= 0; i--) {
      const f = flying[i];
      const k = Math.min(1, (now - f.t0) / f.dur);
      const e = ease(k);
      const [x, y] = bez(f.geo.p, e);
      f.tile.setAttribute("transform", `translate(${x.toFixed(1)} ${y.toFixed(1)})`);
      if (f.len) f.trail.style.strokeDashoffset = `${(f.len * (1 - e)).toFixed(1)}`;
      if (k >= 1) {
        flying.splice(i, 1);
        f.tile.remove();
        f.trail.classList.add("is-out");
        setTimeout(() => f.trail.remove(), 950);
        land(f.job);
      }
    }
    if (queue.length || flying.length) raf = requestAnimationFrame(tick);
  }

  function enqueue(jobs) {
    // tiles queue even while the view is hidden, so a view that switches in mid-release shows them in flight
    const instant = prefersReducedMotion() || document.hidden;
    if (jobs.length) api.lastFlowAt = performance.now();
    for (const job of jobs) {
      if (instant) { pending.delete(job.key); continue; }
      pending.set(job.key, performance.now() + 15000);
      queue.push(job);
    }
    while (queue.length > 220) land(queue.shift());
    if (instant) { paintMatrix(); return; }
    if (!raf && (queue.length || flying.length)) raf = requestAnimationFrame(tick);
  }

  function flush() {
    for (const f of flying) { f.tile.remove(); f.trail.remove(); }
    flying.length = 0;
    queue.length = 0;
    pending.clear();
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  }

  /* ---- flows → jobs */
  function absorbFlows(f) {
    const rc = f.release_chunks;
    const list = Array.isArray(f.flows) ? f.flows : [];
    const top = list.reduce((m, x) => Math.max(m, Number(x.seq) || 0), 0);
    if (lastSeq < 0 || top < lastSeq) { lastSeq = top; return; }  // first look (or a restart): no replay of history
    const jobs = [];
    for (const x of list) {
      const seq = Number(x.seq) || 0;
      if (seq <= lastSeq) continue;
      if (rc && x.version !== undefined && x.version !== null && Number(x.version) !== Number(rc.version)) continue;
      const idx = x.chunk === undefined ? null : x.chunk;
      const dst = String(x.dst || "");
      const src = String(x.src || "");
      const row = origins.includes(dst) ? "@origin" : dst;
      jobs.push({ src, dst, idx, key: `${row}:${idx}` });
    }
    lastSeq = Math.max(lastSeq, top);
    if (jobs.length) enqueue(jobs);
  }

  /* ---- matrix */
  function buildMatrix(f, rc) {
    const peers = (f.peers || []).slice().sort((a, b) => (a.group < b.group ? -1 : a.group > b.group ? 1 : a.id < b.id ? -1 : 1));
    const chunks = (rc.chunks || []).slice().sort((a, b) => a.index - b.index);
    const n = chunks.length;
    const files = (rc.files || []).slice().sort((a, b) => a.first - b.first);
    mx.style.setProperty("--tpl", `44px repeat(${Math.max(1, n)}, minmax(5px, 24px)) 52px`);
    const rows = [];
    const out = [];
    // file header
    const fh = el("div", { class: "ck-row", role: "row" }, el("span", { role: "columnheader" }, el("span", { class: "sr-only" }, "Máy")));
    for (const file of files) {
      const name = String(file.path || "").split("/").pop();
      fh.append(el("span", { class: "ck-fh", role: "columnheader", title: `${file.path}: ${file.count} khối, ${fmt.bytes(file.bytes)}`, style: { gridColumn: `span ${Math.max(1, file.count)}` } }, name));
    }
    fh.append(el("span", { role: "columnheader" }, el("span", { class: "sr-only" }, "Số khối")));
    out.push(fh);
    const num = el("div", { class: "ck-row", "aria-hidden": "true" }, el("span"));
    for (const c of chunks) num.append(el("span", { class: "ck-ch" }, n <= 24 ? String(c.index) : ""));
    num.append(el("span"));
    out.push(num);
    const addRow = (id, label, gap, extra) => {
      const nodes = chunks.map((c) => el("span", { class: "ck-c", role: "cell", "data-i": String(c.index) }));
      const count = el("span", { class: "ck-rc", role: "cell" });
      const rl = el("span", { class: ["ck-rl", extra && "is-muted"], role: "rowheader" }, label);
      out.push(el("div", { class: ["ck-row", gap && "is-gap"], role: "row" }, rl, nodes, count));
      rows.push({ id, nodes, count, rl });
    };
    addRow("@origin", "Gốc", false, true);
    let prevRoom = "";
    for (const p of peers) {
      addRow(p.id, p.id, p.group !== prevRoom, false);
      prevRoom = p.group;
    }
    const key = el("div", { class: "ck-key" },
      el("span", null, el("i", { class: "ck-c is-have", style: { "--c": versionColor(rc.version) } }), "khối mới đã nhận"),
      el("span", null, el("i", { class: "ck-c is-reused" }), "đã có, không gửi lại"),
      el("span", null, el("i", { class: "ck-c is-arriving", style: { "--c": versionColor(rc.version) } }), "đang tới"),
      el("span", null, el("i", { class: "ck-c" }), "chưa có"));
    mx.replaceChildren(...out, key);
    cells = { rows, chunks, n, version: Number(rc.version) || 0 };
    mx.style.setProperty("--c", versionColor(rc.version));
  }

  function paintMatrix() {
    const f = live;
    const rc = f && f.release_chunks;
    if (!cells || !rc) return;
    const now = performance.now();
    for (const [k, until] of pending) if (until < now) pending.delete(k);
    const reused = new Set(cells.chunks.filter((c) => c.reused).map((c) => c.index));
    const have = rc.have || {};
    let full = 0;
    for (const row of cells.rows) {
      const own = new Set((row.id === "@origin" ? rc.origin_have : have[row.id]) || []);
      let got = 0;
      cells.chunks.forEach((c, i) => {
        const k = `${row.id}:${c.index}`;
        const has = own.has(c.index);
        const arriving = has && pending.has(k);
        if (has && !arriving) got += 1;
        const cls = `ck-c${has ? (arriving ? " is-arriving" : reused.has(c.index) ? " is-reused" : " is-have") : ""}${popped.has(k) && has && !arriving ? " is-pop" : ""}`;
        const node = row.nodes[i];
        if (node.className !== cls) node.className = cls;
        if (popped.has(k) && has && !arriving) popped.delete(k);
      });
      const done = cells.n > 0 && got >= cells.n;
      if (row.id !== "@origin" && done) full += 1;
      const text = `${got}/${cells.n}`;
      setText(row.count, text);
      row.count.classList.toggle("is-full", done);
      row.got = got;
      // the machine on the stage
      const q = pos[row.id];
      if (q && q.arc) {
        const frac = cells.n ? got / cells.n : 0;
        q.arc.setAttribute("stroke-dasharray", `${(q.C * frac).toFixed(1)} ${q.C}`);
        q.g.style.setProperty("--c", versionColor(cells.version));
        q.g.classList.toggle("is-full", done);
        setText(q.cnt, text);
        setText(q.title, `${row.id}: ${got}/${cells.n} khối của v${cells.version}`);
      }
    }
    cells.full = full;
    paintFields(f, rc);
  }

  function paintFields(f, rc) {
    const chunks = cells ? cells.chunks : [];
    const fresh = chunks.filter((c) => !c.reused);
    const machines = (f.peers || []).length;
    const items = [
      ["Phiên bản", el("span", null, el("i", { style: { "--c": versionColor(rc.version) } })), `v${rc.version}`],
      ["Khối mới", null, String(fresh.length)],
      ["Dung lượng mới", null, fmt.bytes(fresh.reduce((a, c) => a + (Number(c.bytes) || 0), 0))],
      ["Đã có, không gửi lại", null, String(chunks.length - fresh.length)],
      ["Máy đủ khối", null, `${cells ? cells.full : 0}/${machines}`],
    ];
    const key = JSON.stringify(items.map((x) => x[2]));
    if (fields._k === key) return;
    fields._k = key;
    fields.replaceChildren(...items.map(([k, dot, v]) => el("div", { class: "ck-f" }, el("dt", null, k), el("dd", { class: "num" }, dot ? dot.firstChild : null, v))));
  }

  /* ---- per frame */
  function paintStage(f) {
    const leaders = {};
    for (const r of (f.raft && f.raft.rooms) || []) leaders[r.room] = r.leader;
    const iso = new Set(f.isolated || []);
    const rc = f.release_chunks;
    for (const p of f.peers || []) {
      const q = pos[p.id];
      if (!q || !q.g) continue;
      const lead = (leaders[p.group] || p.leader) === p.id;
      q.crownG.style.display = lead ? "" : "none";
      const off = !p.alive;
      const cut = !off && (!!p.cut || iso.has(p.id));
      q.g.classList.toggle("is-off", off);
      q.slash.style.display = off || cut ? "" : "none";
      if (!rc) {
        setText(q.cnt, "");
        q.arc.setAttribute("stroke-dasharray", `0 ${q.C}`);
      }
    }
    const raftLeader = (f.raft && f.raft.leader) || "";
    for (const id of origins) {
      const g = pos[id] && pos[id].g;
      if (!g) continue;
      const want = id === raftLeader;
      if (!!g._crown !== want) {
        if (g._crown) { g._crown.remove(); g._crown = null; }
        if (want) { g._crown = crown(pos[id].x + 20, pos[id].y - 20); g.append(g._crown); }
      }
    }
    // room captions: how many of its machines hold every chunk
    for (const sub of gBase.querySelectorAll(".ck-room-sub")) {
      const room = sub.dataset.room;
      const ms = (f.peers || []).filter((p) => p.group === room);
      let text = room === (f.trial_group || "A") ? "phòng thử" : "";
      if (rc && cells) {
        const full = ms.filter((p) => { const row = cells.rows.find((r) => r.id === p.id); return row && row.got >= cells.n && cells.n > 0; }).length;
        text = `${text ? text + ", " : ""}${full}/${ms.length} máy đủ khối`;
      }
      setText(sub, text);
    }
  }

  function update(f) {
    if (!alive || !f) return;
    live = f;
    layout(f);
    const rc = f.release_chunks;
    const key = rc ? JSON.stringify([rc.version, (rc.chunks || []).length, topoKey]) : "";
    if (key !== rcKey) {
      rcKey = key;
      flush();
      if (rc) buildMatrix(f, rc);
      else {
        cells = null;
        mx.replaceChildren(el("div", { class: "ck-empty" }, "Chưa có bản nào đang chia khối. Tải gói phiên bản mới ở Quản trị phát hành; từng khối sẽ đi từ kho gốc tới các phòng ở đây."));
        fields._k = "";
        fields.replaceChildren(el("div", { class: "ck-f" }, el("dt", null, "Phiên bản"), el("dd", null, "Chưa có")));
      }
    }
    const reduce = prefersReducedMotion();
    if (still.hidden === reduce) still.hidden = !reduce;
    absorbFlows(f);
    paintMatrix();
    paintStage(f);
  }

  const api = {
    root,
    update,
    lastFlowAt: -1e9,
    setActive(on) {
      active = !!on;
      root.hidden = !active;
    },
    relayout() { topoKey = ""; if (live) update(live); },
    destroy() {
      alive = false;
      flush();
      root.remove();
    },
  };
  return api;
}
