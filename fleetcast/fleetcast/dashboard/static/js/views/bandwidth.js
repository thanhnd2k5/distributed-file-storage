/**
 * "Băng thông": three stat tiles (origin MB, P2P MB, cross-room MB), a cumulative line chart of
 * bandwidth.series [[t, origin_mb, p2p_mb, cross_room_mb] …] and a small column chart of
 * bandwidth.copies (how many times the origin sent each version's new chunks; dashed reference at
 * one copy per room). Both charts are inline SVG drawn here (no libraries): one y-axis, 2 px lines,
 * hairline grid, legend + direct end labels, crosshair tooltip, a table view, and a short domain
 * tween so new points slide in without flicker (instant with prefers-reduced-motion).
 */
import { el, icon, fmt, setText, countUp, injectCSS, syncList, versionColor, prefersReducedMotion } from "../core.js";

injectCSS("bandwidth", `
.v-bandwidth .bw-key { display: inline-block; width: 14px; height: 2px; border-radius: 1px; background: var(--c); flex: none; }
.v-bandwidth .bw-key.is-dashed { background: repeating-linear-gradient(90deg, var(--c) 0 4px, transparent 4px 7px); }
.v-bandwidth .kpi-label .bw-key { margin-right: 2px; }
.v-bandwidth .bw-value { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.v-bandwidth .bw-value.is-na { font-size: var(--fs-lg); font-weight: 500; color: var(--text-2); }
.v-bandwidth .bw-main {
  flex: 1 1 auto; display: grid; gap: 16px; min-height: 360px;
  grid-template-columns: minmax(0, 2fr) minmax(280px, 1fr);
}
@media (max-width: 1000px) { .v-bandwidth .bw-main { grid-template-columns: minmax(0, 1fr); } }
.v-bandwidth .bw-card > .card-body { display: flex; flex-direction: column; gap: 12px; min-height: 0; }
.v-bandwidth .bw-plot { position: relative; flex: 1 1 auto; min-height: 220px; }
.v-bandwidth .bw-plot > svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
.v-bandwidth .bw-plot > svg:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; border-radius: 6px; }
.v-bandwidth .bw-plot > .empty { position: absolute; inset: 0; min-height: 0; }
.v-bandwidth .bw-svg text { font-size: 12px; fill: var(--text-3); font-variant-numeric: tabular-nums; }
.v-bandwidth .bw-svg .bw-grid { stroke: var(--grid); stroke-width: 1; shape-rendering: crispEdges; }
.v-bandwidth .bw-svg .bw-base { stroke: var(--border-strong); stroke-width: 1; shape-rendering: crispEdges; }
.v-bandwidth .bw-svg .bw-line { fill: none; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
.v-bandwidth .bw-svg .bw-dot { stroke: var(--panel); stroke-width: 2; }
.v-bandwidth .bw-svg .bw-lead { stroke: var(--text-3); stroke-width: 1; }
.v-bandwidth .bw-svg .bw-cross { stroke: var(--text-3); stroke-width: 1; shape-rendering: crispEdges; }
.v-bandwidth .bw-svg .bw-endname { fill: var(--text-2); font-size: 12px; }
.v-bandwidth .bw-svg .bw-endval { fill: var(--text); font-size: 12px; font-weight: 600; }
.v-bandwidth .bw-svg .bw-barval { fill: var(--text); font-size: 12px; font-weight: 600; }
.v-bandwidth .bw-svg .bw-xname { fill: var(--text-2); font-size: 12px; }
.v-bandwidth .bw-svg .bw-ref { stroke: var(--text-3); stroke-width: 1; stroke-dasharray: 4 4; fill: none; }
.v-bandwidth .bw-svg .bw-refname { fill: var(--text-3); font-size: 12px; }
.v-bandwidth .bw-svg .bw-bar { transition: filter var(--dur-fast) var(--ease); }
.v-bandwidth .bw-svg .bw-col.is-hover .bw-bar { filter: brightness(1.15); }
.v-bandwidth .bw-svg .bw-hit { fill: transparent; cursor: default; }
.v-bandwidth .bw-svg .bw-hit:focus { outline: none; }
.v-bandwidth .bw-svg .bw-col:focus-within .bw-bar { filter: brightness(1.15); }
.v-bandwidth .bw-tip { left: 0; top: 0; min-width: 150px; }
.v-bandwidth .bw-tip-head { color: var(--text-2); margin-bottom: 4px; display: flex; align-items: center; gap: 6px; }
.v-bandwidth .bw-tip-row { display: flex; align-items: center; gap: 8px; }
.v-bandwidth .bw-tip-row b { font-weight: 600; min-width: 64px; text-align: right; }
.v-bandwidth .bw-tip-row span:last-child { color: var(--text-2); }
.v-bandwidth .bw-tip .swatch { width: 8px; height: 8px; }
.v-bandwidth .bw-table-wrap { flex: 1 1 auto; min-height: 220px; overflow: auto; }
.v-bandwidth .bw-table-wrap .table th:first-child, .v-bandwidth .bw-table-wrap .table td:first-child { text-align: left; }
.v-bandwidth .bw-legend { padding: 0 2px; }
.v-bandwidth .card-actions .seg > button { height: 22px; padding: 0 8px; }
`);

/* Traffic kinds are not versions: they use the grey ramp + line style, so the version colours
   (used by the copies chart next to it) keep meaning "version" on this screen too. */
const SERIES = [
  { i: 1, name: "Kho gốc", long: "Kho gốc gửi", color: "#8b8e96", dash: null },
  { i: 2, name: "P2P", long: "P2P giữa máy", color: "#ededef", dash: null },
  { i: 3, name: "Giữa phòng", long: "Giữa các phòng", color: "#a1a3aa", dash: "4 4" },
];
const seriesKey = (sr) => el("span", { class: ["bw-key", sr.dash && "is-dashed"], style: { "--c": sr.color }, "aria-hidden": "true" });
const TWEEN_MS = 380;
const isNum = (n) => typeof n === "number" && Number.isFinite(n);
const show = (node, on) => { if (node.hidden === on) node.hidden = !on; };
/* SVG elements have no .hidden property: toggle the attribute so app.css [hidden] applies. */
const showSvg = (node, on) => { if (node.hasAttribute("hidden") === on) node.toggleAttribute("hidden", !on); };
const S = (tag, attrs, ...kids) => el("svg:" + tag, attrs, ...kids);
const easeOut = (k) => 1 - Math.pow(1 - k, 3);

/** setAttribute only when the value changes (fewer style recalcs on every animation frame). */
function attr(node, name, value) {
  const v = String(value);
  if (node.getAttribute(name) !== v) node.setAttribute(name, v);
}

function niceStep(raw) {
  if (!(raw > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
}

function decimalsFor(step) {
  return step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
}

function mbText(v) {
  if (!isNum(v)) return "—";
  return fmt.mb(v, v >= 100 ? 0 : v >= 10 ? 1 : 2);
}

/** Keyed children of an SVG group: make(key) once, place(node, item) on every call; stale ones removed. */
function syncGroup(group, items, keyOf, make, place) {
  const map = group._fcMap || (group._fcMap = new Map());
  const seen = new Set();
  for (const it of items) {
    const k = String(keyOf(it));
    seen.add(k);
    let n = map.get(k);
    if (!n) {
      n = make(it);
      map.set(k, n);
      group.append(n);
    }
    place(n, it);
  }
  for (const [k, n] of map) {
    if (!seen.has(k)) {
      n.remove();
      map.delete(k);
    }
  }
}

/* ======================================================= line chart */

function createLineChart(host) {
  const uid = "bwclip-" + Math.random().toString(36).slice(2, 9);
  const clipRect = S("rect");
  const gGrid = S("g");
  const gX = S("g");
  const unit = S("text", { "text-anchor": "end" }, "MB");
  const base = S("line", { class: "bw-base" });
  const lines = SERIES.map((sr) => S("path", { class: "bw-line", stroke: sr.color, "stroke-dasharray": sr.dash }));
  const gLines = S("g", { "clip-path": `url(#${uid})` }, ...lines);
  const ends = SERIES.map((sr) => {
    const name = S("tspan", { class: "bw-endname" }, sr.name);
    const val = S("tspan", { class: "bw-endval", dx: "6" });
    return {
      lead: S("line", { class: "bw-lead", visibility: "hidden" }),
      dot: S("circle", { class: "bw-dot", r: "4", fill: sr.color }),
      label: S("text", { dy: "0.35em" }, name, val),
      val,
    };
  });
  const gEnds = S("g", null, ...ends.map((e) => e.lead), ...ends.map((e) => e.dot), ...ends.map((e) => e.label));
  const cross = S("line", { class: "bw-cross", visibility: "hidden" });
  const hoverDots = SERIES.map((sr) => S("circle", { class: "bw-dot", r: "4", fill: sr.color, visibility: "hidden" }));
  const hit = S("rect", { class: "bw-hit" });
  const svg = S("svg", { class: "bw-svg", tabindex: "0", role: "img", "aria-label": "Lưu lượng cộng dồn theo thời gian" },
    S("defs", null, S("clipPath", { id: uid }, clipRect)),
    gGrid, base, gX, unit, gLines, gEnds, cross, ...hoverDots, hit);

  const tipTime = el("div", { class: "bw-tip-head num" });
  const tipVals = SERIES.map(() => el("b", { class: "num" }));
  const tip = el("div", { class: "tooltip bw-tip", "aria-hidden": "true" }, tipTime,
    ...SERIES.map((sr, k) => el("div", { class: "bw-tip-row" },
      seriesKey(sr), tipVals[k], el("span", null, sr.long))));
  const empty = el("div", { class: "empty", hidden: true },
    el("div", { class: "empty-icon" }, icon("bandwidth", 22)),
    el("div", { class: "empty-title" }, "Chưa có lưu lượng"),
    el("div", { class: "empty-sub" }, "Chạy một cảnh ở tab Demo"));
  host.append(svg, tip, empty);

  let W = 0;
  let H = 0;
  let data = [];
  let sig = "";
  let target = null;  // { x0, x1, y1, yStep }
  let shown = null;
  let from = null;
  let t0 = 0;
  let raf = 0;
  let hover = null;  // { mode: "pointer", x } | { mode: "key", idx }
  let geo = null;
  let destroyed = false;

  const ro = new ResizeObserver((entries) => {
    const r = entries[0] && entries[0].contentRect;
    if (!r) return;
    W = r.width;
    H = r.height;
    draw();
  });
  ro.observe(host);

  function setTarget(next, jump) {
    target = next;
    if (jump || !shown || prefersReducedMotion() || W < 40) {
      cancelAnimationFrame(raf);
      raf = 0;
      shown = { ...next };
      draw();
      return;
    }
    from = { ...shown };
    t0 = performance.now();
    if (!raf) raf = requestAnimationFrame(step);
  }

  function step(now) {
    raf = 0;
    if (destroyed) return;
    const k = Math.min(1, (now - t0) / TWEEN_MS);
    const e = easeOut(k);
    shown = {
      x0: from.x0 + (target.x0 - from.x0) * e,
      x1: from.x1 + (target.x1 - from.x1) * e,
      y1: from.y1 + (target.y1 - from.y1) * e,
    };
    draw();
    if (k < 1) raf = requestAnimationFrame(step);
  }

  function nearestIndex(t) {
    let lo = 0;
    let hi = data.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (data[mid][0] < t) lo = mid;
      else hi = mid;
    }
    return Math.abs(data[lo][0] - t) <= Math.abs(data[hi][0] - t) ? lo : hi;
  }

  function draw() {
    if (destroyed || !shown || data.length < 2 || W < 60 || H < 60) return;
    const L = 46;
    const R = Math.max(L + 40, W - 136);
    const T = 18;
    const B = H - 24;
    const pw = R - L;
    const ph = Math.max(1, B - T);
    const { x0, x1, y1 } = shown;
    const sx = (t) => L + ((t - x0) / ((x1 - x0) || 1)) * pw;
    const sy = (v) => B - ((v || 0) / (y1 || 1)) * ph;
    geo = { L, R, T, B, pw, sx, sy };

    attr(clipRect, "x", L - 1);
    attr(clipRect, "y", T - 8);
    attr(clipRect, "width", pw + 6);
    attr(clipRect, "height", ph + 16);
    attr(hit, "x", L);
    attr(hit, "y", T);
    attr(hit, "width", pw);
    attr(hit, "height", ph);
    attr(base, "x1", L);
    attr(base, "x2", R);
    attr(base, "y1", B + 0.5);
    attr(base, "y2", B + 0.5);
    attr(unit, "x", L - 8);
    attr(unit, "y", T - 8);

    // y grid: multiples of the target's step, positioned on the shown (tweening) scale
    const yStep = target.yStep;
    const yd = decimalsFor(yStep);
    const yTicks = [];
    for (let v = 0; v <= y1 + yStep * 1e-6 && yTicks.length < 12; v += yStep) yTicks.push(+v.toFixed(6));
    syncGroup(gGrid, yTicks, (v) => v,
      () => S("g", null, S("line", { class: "bw-grid" }), S("text", { "text-anchor": "end", dy: "0.35em" })),
      (g, v) => {
        const y = Math.round(sy(v)) + 0.5;
        const [ln, tx] = g.childNodes;
        attr(ln, "x1", L);
        attr(ln, "x2", R);
        attr(ln, "y1", y);
        attr(ln, "y2", y);
        attr(tx, "x", L - 8);
        attr(tx, "y", y);
        setText(tx, v.toFixed(yd));
      });

    // x ticks (seconds)
    const want = Math.max(2, Math.floor(pw / 90));
    const xStep = niceStep(((target.x1 - target.x0) || 1) / want);
    const xd = decimalsFor(xStep);
    const xTicks = [];
    for (let v = Math.ceil(x0 / xStep) * xStep; v <= x1 + 1e-9 && xTicks.length < 24; v += xStep) xTicks.push(+v.toFixed(6));
    syncGroup(gX, xTicks, (v) => v,
      () => S("text", { "text-anchor": "middle" }),
      (tx, v) => {
        attr(tx, "x", sx(v).toFixed(1));
        attr(tx, "y", B + 17);
        setText(tx, `${v.toFixed(xd)} s`);
      });

    // lines
    SERIES.forEach((sr, k) => {
      let d = "";
      for (let j = 0; j < data.length; j++) {
        const r = data[j];
        d += (j ? "L" : "M") + sx(r[0]).toFixed(1) + " " + sy(r[sr.i]).toFixed(1);
      }
      attr(lines[k], "d", d);
    });

    // end dots + direct labels; collisions resolved with leader lines, never by stacking freely
    const lastRow = data[data.length - 1];
    const ex = Math.min(R, sx(lastRow[0]));
    const items = SERIES.map((sr, k) => ({ k, want: sy(lastRow[sr.i]), y: sy(lastRow[sr.i]) }))
      .sort((a, b) => a.want - b.want);
    const gap = 15;
    for (let j = 1; j < items.length; j++) {
      if (items[j].y - items[j - 1].y < gap) items[j].y = items[j - 1].y + gap;
    }
    if (items[items.length - 1].y > B + 4) {
      items[items.length - 1].y = B + 4;
      for (let j = items.length - 2; j >= 0; j--) {
        if (items[j + 1].y - items[j].y < gap) items[j].y = items[j + 1].y - gap;
      }
    }
    for (const it of items) {
      const e = ends[it.k];
      attr(e.dot, "cx", ex.toFixed(1));
      attr(e.dot, "cy", it.want.toFixed(1));
      attr(e.label, "x", (R + 12).toFixed(1));
      attr(e.label, "y", it.y.toFixed(1));
      setText(e.val, mbText(lastRow[SERIES[it.k].i]));
      const moved = Math.abs(it.y - it.want) > 1.5;
      attr(e.lead, "visibility", moved ? "visible" : "hidden");
      if (moved) {
        attr(e.lead, "x1", (ex + 6).toFixed(1));
        attr(e.lead, "y1", it.want.toFixed(1));
        attr(e.lead, "x2", (R + 9).toFixed(1));
        attr(e.lead, "y2", it.y.toFixed(1));
      }
    }

    drawHover();
  }

  function drawHover() {
    const idx = hoverIdx();
    const on = idx >= 0 && geo;
    attr(cross, "visibility", on ? "visible" : "hidden");
    hoverDots.forEach((d) => attr(d, "visibility", on ? "visible" : "hidden"));
    tip.classList.toggle("is-visible", !!on);
    if (!on) return;
    const { T, B, sx, sy } = geo;
    const r = data[idx];
    const x = Math.round(sx(r[0])) + 0.5;
    attr(cross, "x1", x);
    attr(cross, "x2", x);
    attr(cross, "y1", T);
    attr(cross, "y2", B);
    SERIES.forEach((sr, k) => {
      attr(hoverDots[k], "cx", x);
      attr(hoverDots[k], "cy", sy(r[sr.i]).toFixed(1));
      setText(tipVals[k], mbText(r[sr.i]));
    });
    setText(tipTime, `t = ${fmt.sec(r[0])}`);
    const tw = tip.offsetWidth || 170;
    let left = x + 14;
    if (left + tw > W) left = x - 14 - tw;
    tip.style.left = Math.max(0, left) + "px";
    tip.style.top = T + "px";
  }

  function hoverIdx() {
    if (!hover || data.length < 2 || !geo) return -1;
    if (hover.mode === "key") {
      hover.idx = Math.max(0, Math.min(data.length - 1, hover.idx));
      return hover.idx;
    }
    const { L, pw } = geo;
    const t = shown.x0 + ((hover.x - L) / pw) * (shown.x1 - shown.x0);
    return nearestIndex(t);
  }

  function onMove(e) {
    const rect = svg.getBoundingClientRect();
    hover = { mode: "pointer", x: e.clientX - rect.left };
    drawHover();
  }
  function onLeave() {
    if (hover && hover.mode === "pointer") {
      hover = null;
      drawHover();
    }
  }
  function onFocus() {
    if (data.length >= 2) {
      hover = { mode: "key", idx: data.length - 1 };
      drawHover();
    }
  }
  function onBlur() {
    if (hover && hover.mode === "key") {
      hover = null;
      drawHover();
    }
  }
  function onKey(e) {
    if (!hover || hover.mode !== "key") {
      if (e.key.startsWith("Arrow")) onFocus();
      return;
    }
    const n = data.length;
    if (e.key === "ArrowLeft") hover.idx -= 1;
    else if (e.key === "ArrowRight") hover.idx += 1;
    else if (e.key === "Home") hover.idx = 0;
    else if (e.key === "End") hover.idx = n - 1;
    else if (e.key === "Escape") { hover = null; drawHover(); return; }
    else return;
    e.preventDefault();
    drawHover();
  }
  hit.addEventListener("pointermove", onMove);
  hit.addEventListener("pointerdown", onMove);
  hit.addEventListener("pointerleave", onLeave);
  svg.addEventListener("focus", onFocus);
  svg.addEventListener("blur", onBlur);
  svg.addEventListener("keydown", onKey);

  return {
    /** rows: [[t, origin_mb, p2p_mb, cross_mb] …] (cumulative); cross may be null. */
    update(rows) {
      if (destroyed) return;
      const clean = (Array.isArray(rows) ? rows : []).filter((r) => Array.isArray(r) && isNum(r[0]));
      const lastR = clean[clean.length - 1];
      const nextSig = `${clean.length}|${clean.length ? clean[0][0] : ""}|${lastR ? lastR.join(",") : ""}`;
      if (nextSig === sig) return;
      sig = nextSig;
      const reset = data.length > 0 && clean.length > 0 && lastR[0] < data[data.length - 1][0];
      data = clean;
      const enough = data.length >= 2;
      show(empty, !enough);
      showSvg(svg, enough);
      if (!enough) {
        hover = null;
        tip.classList.remove("is-visible");
        shown = null;
        return;
      }
      let max = 0;
      for (const r of data) for (const sr of SERIES) if (isNum(r[sr.i]) && r[sr.i] > max) max = r[sr.i];
      const yStep = niceStep(Math.max(max * 1.04, 0.4) / 4);
      const y1 = Math.max(yStep, Math.ceil((max * 1.04) / yStep) * yStep);
      const x0 = data[0][0];
      let x1 = data[data.length - 1][0];
      if (x1 - x0 < 1e-6) x1 = x0 + 1;
      svg.setAttribute("aria-label", "Lưu lượng cộng dồn: " +
        SERIES.map((sr) => `${sr.long} ${mbText(lastR[sr.i])}`).join(", "));
      setTarget({ x0, x1, y1, yStep }, reset);
    },
    destroy() {
      destroyed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      hit.removeEventListener("pointermove", onMove);
      hit.removeEventListener("pointerdown", onMove);
      hit.removeEventListener("pointerleave", onLeave);
      svg.removeEventListener("focus", onFocus);
      svg.removeEventListener("blur", onBlur);
      svg.removeEventListener("keydown", onKey);
    },
  };
}

/* ======================================================= copies chart */

function createCopiesChart(host) {
  const gGrid = S("g");
  const base = S("line", { class: "bw-base" });
  const gCols = S("g");
  const ref = S("line", { class: "bw-ref" });
  const refName = S("tspan", { class: "bw-refname" }, "1 bản / phòng");
  const refNum = S("tspan", { class: "bw-refname" });
  const refLabel = S("text", null, refName, refNum);
  const svg = S("svg", { class: "bw-svg", role: "img", "aria-label": "Số bản kho gốc gửi cho mỗi phiên bản" },
    gGrid, base, gCols, ref, refLabel);
  const tipHead = el("div", { class: "bw-tip-head" });
  const tipSw = el("span", { class: "swatch" });
  const tipName = el("span");
  tipHead.append(tipSw, tipName);
  const tipCopies = el("b", { class: "num" });
  const tipNew = el("b", { class: "num" });
  const tipOrigin = el("b", { class: "num" });
  const tip = el("div", { class: "tooltip bw-tip", "aria-hidden": "true" }, tipHead,
    el("div", { class: "bw-tip-row" }, tipCopies, el("span", null, "bản từ kho gốc")),
    el("div", { class: "bw-tip-row" }, tipNew, el("span", null, "phần mới")),
    el("div", { class: "bw-tip-row" }, tipOrigin, el("span", null, "kho gốc đã gửi")));
  const empty = el("div", { class: "empty", hidden: true },
    el("div", { class: "empty-icon" }, icon("layers", 22)),
    el("div", { class: "empty-title" }, "Chưa phát hành bản nào"));
  host.append(svg, tip, empty);

  let W = 0;
  let H = 0;
  let copies = [];
  let rooms = 0;
  let sig = "";
  let hoverV = null;
  let destroyed = false;
  const cols = new Map();  // version -> { x, top, c }

  const ro = new ResizeObserver((entries) => {
    const r = entries[0] && entries[0].contentRect;
    if (!r) return;
    W = r.width;
    H = r.height;
    draw();
  });
  ro.observe(host);

  function showTip(v) {
    hoverV = v;
    for (const g of gCols.childNodes) g.classList.toggle("is-hover", g._v === v);
    const c = copies.find((x) => x.version === v);
    const pos = cols.get(v);
    tip.classList.toggle("is-visible", !!(c && pos));
    if (!c || !pos) return;
    tipSw.style.setProperty("--c", versionColor(c.version));
    setText(tipName, c.label || "v" + c.version);
    setText(tipCopies, fmt.num(c.copies, 2));
    setText(tipNew, `${fmt.bytes(c.new_bytes)} · ${fmt.num(c.new_chunks)} khối`);
    setText(tipOrigin, fmt.bytes(c.origin_bytes));
    const tw = tip.offsetWidth || 180;
    const th = tip.offsetHeight || 80;
    let left = pos.x + 18;
    if (left + tw > W) left = pos.x - 18 - tw;
    tip.style.left = Math.max(0, left) + "px";
    tip.style.top = Math.max(0, Math.min(H - th, pos.top - th / 2)) + "px";
  }

  function draw() {
    if (destroyed || W < 60 || H < 60 || !copies.length) return;
    const L = 30;
    const R = Math.max(L + 40, W - 84);
    const T = 22;
    const B = H - 26;
    const pw = R - L;
    const ph = Math.max(1, B - T);
    let max = rooms;
    for (const c of copies) if (isNum(c.copies) && c.copies > max) max = c.copies;
    const yStep = niceStep(Math.max(max * 1.2, 1) / 3);
    const y1 = Math.max(yStep, Math.ceil((max * 1.2) / yStep) * yStep);
    const sy = (v) => B - ((v || 0) / y1) * ph;

    attr(base, "x1", L);
    attr(base, "x2", R);
    attr(base, "y1", B + 0.5);
    attr(base, "y2", B + 0.5);

    const ticks = [];
    for (let v = 0; v <= y1 + 1e-9 && ticks.length < 10; v += yStep) ticks.push(+v.toFixed(6));
    const yd = decimalsFor(yStep);
    syncGroup(gGrid, ticks, (v) => v,
      () => S("g", null, S("line", { class: "bw-grid" }), S("text", { "text-anchor": "end", dy: "0.35em" })),
      (g, v) => {
        const y = Math.round(sy(v)) + 0.5;
        const [ln, tx] = g.childNodes;
        attr(ln, "x1", L);
        attr(ln, "x2", R);
        attr(ln, "y1", y);
        attr(ln, "y2", y);
        attr(tx, "x", L - 8);
        attr(tx, "y", y);
        setText(tx, v.toFixed(yd));
      });

    const n = copies.length;
    const band = pw / n;
    const bw = Math.max(6, Math.min(24, band * 0.56));
    cols.clear();
    syncGroup(gCols, copies, (c) => c.version,
      (c) => {
        const g = S("g", { class: "bw-col" },
          S("path", { class: "bw-bar" }),
          S("text", { class: "bw-barval", "text-anchor": "middle" }),
          S("text", { class: "bw-xname", "text-anchor": "middle" }),
          S("rect", { class: "bw-hit", tabindex: "0", role: "img" }));
        g._v = c.version;
        const hitRect = g.lastChild;
        hitRect.addEventListener("pointerenter", () => showTip(g._v));
        hitRect.addEventListener("pointerleave", () => { if (hoverV === g._v) showTip(null); });
        hitRect.addEventListener("focus", () => showTip(g._v));
        hitRect.addEventListener("blur", () => { if (hoverV === g._v) showTip(null); });
        return g;
      },
      (g, c) => {
        const i = copies.indexOf(c);
        const cx = L + band * (i + 0.5);
        const v = isNum(c.copies) ? c.copies : 0;
        const top = sy(v);
        const h = B - top;
        const x0 = cx - bw / 2;
        const x1 = cx + bw / 2;
        const r = Math.min(4, bw / 2, h);
        const [bar, val, name, hitRect] = g.childNodes;
        attr(bar, "fill", versionColor(c.version));
        attr(bar, "d", h <= 0.5 ? "" : `M${x0.toFixed(1)} ${B}V${(top + r).toFixed(1)}`
          + `A${r} ${r} 0 0 1 ${(x0 + r).toFixed(1)} ${top.toFixed(1)}H${(x1 - r).toFixed(1)}`
          + `A${r} ${r} 0 0 1 ${x1.toFixed(1)} ${(top + r).toFixed(1)}V${B}Z`);
        attr(val, "x", cx.toFixed(1));
        attr(val, "y", (top - 7).toFixed(1));
        setText(val, fmt.num(v, 2));
        attr(name, "x", cx.toFixed(1));
        attr(name, "y", B + 17);
        setText(name, c.label || "v" + c.version);
        attr(hitRect, "x", (cx - band / 2).toFixed(1));
        attr(hitRect, "y", T - 18);
        attr(hitRect, "width", Math.max(1, band).toFixed(1));
        attr(hitRect, "height", (B - T + 40).toFixed(1));
        attr(hitRect, "aria-label", `${c.label || "v" + c.version}: ${fmt.num(v, 2)} bản từ kho gốc`);
        cols.set(c.version, { x: cx, top });
      });

    const hasRef = rooms > 0;
    attr(ref, "visibility", hasRef ? "visible" : "hidden");
    attr(refLabel, "visibility", hasRef ? "visible" : "hidden");
    if (hasRef) {
      const y = sy(rooms);
      attr(ref, "x1", L);
      attr(ref, "x2", R);
      attr(ref, "y1", y.toFixed(1));
      attr(ref, "y2", y.toFixed(1));
      attr(refLabel, "y", (y - 2).toFixed(1));
      attr(refName, "x", R + 8);
      attr(refNum, "x", R + 8);
      attr(refNum, "dy", "1.25em");
      setText(refNum, `= ${rooms} bản`);
    }
    if (hoverV !== null) showTip(hoverV);
  }

  return {
    update(list, roomCount) {
      if (destroyed) return;
      const clean = (Array.isArray(list) ? list : []).filter((c) => c && isNum(c.version))
        .slice().sort((a, b) => a.version - b.version);
      const nextSig = JSON.stringify([clean.map((c) => [c.version, c.label, c.copies, c.new_bytes, c.origin_bytes]), roomCount]);
      if (nextSig === sig) return;
      sig = nextSig;
      copies = clean;
      rooms = roomCount || 0;
      show(empty, !copies.length);
      showSvg(svg, copies.length > 0);
      if (!copies.length) {
        tip.classList.remove("is-visible");
        hoverV = null;
        return;
      }
      draw();
    },
    destroy() {
      destroyed = true;
      ro.disconnect();
    },
  };
}

/* ======================================================= view */

function statTile(sr, tip) {
  const value = el("span", { class: "bw-value" });
  const unitNode = el("span", { class: "kpi-unit" }, "MB");
  const sub = el("div", { class: "kpi-sub" });
  const root = el("div", { class: "kpi", "data-tip": tip, "data-tip-pos": "bottom" },
    el("div", { class: "kpi-label" }, seriesKey(sr), sr.long),
    el("div", { class: "kpi-value" }, value, unitNode),
    sub);
  return { root, value, unit: unitNode, sub, mode: "" };
}

/** Mount the bandwidth view into container; returns { update(frame), unmount() }. */
export function mount(container, ctx = {}) {
  let alive = true;
  let view = "chart";
  let tableSig = "";

  /* ---- tiles */
  const tOrigin = statTile(SERIES[0], "Dữ liệu kho gốc gửi cho các máy. Lý tưởng ≈ 1 bản gói mỗi phòng");
  const tP2P = statTile(SERIES[1], "Các máy tự chia khối cho nhau trong cùng phòng");
  const tCross = statTile(SERIES[2], "Dữ liệu đi qua đường nối giữa các phòng (đắt). FleetCast giữ nó ở 0");
  const originSub = el("span", { class: "num" });
  tOrigin.sub.append(originSub);
  const p2pSub = el("span", { class: "num" });
  tP2P.sub.append(p2pSub);

  /* ---- line chart card */
  const simNote = el("span", { class: "sim-note", hidden: true }, icon("flask", 12), "Dữ liệu mô phỏng");
  const btnChart = el("button", { type: "button", "aria-pressed": "true", onclick: () => setView("chart") }, "Biểu đồ");
  const btnTable = el("button", { type: "button", "aria-pressed": "false", onclick: () => setView("table") }, "Bảng");
  const legend = el("div", { class: "legend bw-legend" },
    ...SERIES.map((sr) => el("span", { class: "legend-item" }, seriesKey(sr), sr.long)));
  const plot = el("div", { class: "bw-plot" });
  const tbody = el("tbody");
  const tableWrap = el("div", { class: "bw-table-wrap", hidden: true },
    el("table", { class: "table" },
      el("thead", null, el("tr", null, el("th", null, "t (s)"), ...SERIES.map((sr) => el("th", { class: "num" }, `${sr.long} (MB)`)))),
      tbody));
  const lineCard = el("section", { class: "card bw-card", "aria-label": "Lưu lượng cộng dồn" },
    el("div", { class: "card-title" }, "Lưu lượng cộng dồn",
      el("div", { class: "card-actions" }, simNote,
        el("div", { class: "seg", role: "group", "aria-label": "Cách xem" }, btnChart, btnTable))),
    el("div", { class: "card-body" }, legend, plot, tableWrap));

  /* ---- copies card */
  const simNote2 = el("span", { class: "sim-note", hidden: true }, icon("flask", 12), "Dữ liệu mô phỏng");
  const barsHost = el("div", { class: "bw-plot" });
  const barsCard = el("section", { class: "card bw-card", "aria-label": "Bản gửi từ kho gốc" },
    el("div", {
      class: "card-title",
      "data-tip": "Kho gốc gửi phần mới của mỗi bản bao nhiêu lần. Lý tưởng: 1 bản mỗi phòng, phần còn lại các máy tự chia",
      "data-tip-pos": "bottom",
    }, "Bản gửi từ kho gốc", el("div", { class: "card-actions" }, simNote2)),
    el("div", { class: "card-body" }, barsHost));

  container.append(
    el("header", { class: "view-header" }, el("h1", ctx.title || "Băng thông")),
    el("div", { class: "grid grid-3" }, tOrigin.root, tP2P.root, tCross.root),
    el("div", { class: "bw-main" }, lineCard, barsCard));

  const line = createLineChart(plot);
  const bars = createCopiesChart(barsHost);
  let lastSeries = [];

  function setView(next) {
    view = next;
    btnChart.setAttribute("aria-pressed", String(next === "chart"));
    btnTable.setAttribute("aria-pressed", String(next === "table"));
    show(plot, next === "chart");
    show(legend, next === "chart");
    show(tableWrap, next === "table");
    if (next === "table") renderTable(lastSeries);
  }

  function renderTable(rows) {
    const recent = rows.slice(-12).reverse();
    const s = recent.map((r) => r.join(",")).join("|");
    if (s === tableSig) return;
    tableSig = s;
    syncList(tbody, recent, (r) => String(r[0]),
      () => el("tr", null, el("td", { class: "num" }), ...SERIES.map(() => el("td", { class: "num" }))),
      (tr, r) => {
        const cells = tr.children;
        setText(cells[0], fmt.num(r[0], 1));
        SERIES.forEach((sr, k) => setText(cells[k + 1], isNum(r[sr.i]) ? fmt.num(r[sr.i], 2) : "—"));
      });
  }

  function renderTiles(bw) {
    const mbFmt = (v) => fmt.num(v, v >= 100 ? 0 : 2);
    countUp(tOrigin.value, isNum(bw.origin_mb) ? bw.origin_mb : null, { format: mbFmt });
    setText(originSub, isNum(bw.origin_files) ? `≈ ${fmt.num(bw.origin_files, 2)} bản gói` : "—");
    countUp(tP2P.value, isNum(bw.p2p_mb) ? bw.p2p_mb : null, { format: mbFmt });
    setText(p2pSub, isNum(bw.p2p_files) ? `≈ ${fmt.num(bw.p2p_files, 2)} bản gói` : "—");

    const cross = bw.cross_room_mb;
    const mode = !isNum(cross) ? "na" : cross === 0 ? "zero" : "some";
    if (mode !== tCross.mode) {
      tCross.mode = mode;
      tCross.value.classList.toggle("is-na", mode === "na");
      show(tCross.unit, mode !== "na");
      if (mode === "na") {
        countUp(tCross.value, null);
        setText(tCross.value, "không đo được");
        tCross.sub.replaceChildren(el("span", { class: "faint" }, "Cụm này không có số đo giữa phòng"));
      } else if (mode === "zero") {
        tCross.sub.replaceChildren(el("span", { class: "badge badge--good" }, icon("check", 12), "Không băng qua phòng"));
      } else {
        tCross.crossSub = el("span", { class: "num" });
        tCross.sub.replaceChildren(tCross.crossSub);
      }
    }
    if (mode === "zero") {
      countUp(tCross.value, 0, { format: () => "0" });
    } else if (mode === "some") {
      countUp(tCross.value, cross, { format: mbFmt });
      setText(tCross.crossSub, isNum(bw.cross_room_files) ? `≈ ${fmt.num(bw.cross_room_files, 2)} bản gói` : "—");
    }
  }

  return {
    update(frame) {
      if (!alive || !frame) return;
      const bw = frame.bandwidth || {};
      const sim = frame.mode === "sim";
      show(simNote, sim);
      show(simNote2, sim);
      renderTiles(bw);
      lastSeries = Array.isArray(bw.series) ? bw.series.filter((r) => Array.isArray(r) && isNum(r[0])) : [];
      line.update(lastSeries);
      if (view === "table") renderTable(lastSeries);
      const rooms = (frame.scale && frame.scale.rooms) || ((frame.raft && frame.raft.rooms) || []).length || 0;
      bars.update(bw.copies, rooms);
    },
    unmount() {
      alive = false;
      line.destroy();
      bars.destroy();
    },
  };
}
