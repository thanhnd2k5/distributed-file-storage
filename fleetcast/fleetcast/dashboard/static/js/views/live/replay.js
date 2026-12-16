/**
 * "Mô phỏng" on "Hệ thống": a recorded release played back step by step on the diagram, from the dashboard's
 * hop log (GET /api/sim/run?version=). The fleet keeps running; only the blocks on the diagram come from the
 * recording. Built on the diagram's own blocks (diagram.js setReplay / replayDraw).
 *
 *   createReplay({ diagram, mapNode, onPick, onNarrate, onRuns }) → { root, setActive(on), load(version), redraw(),
 *                                                                   active, version, destroy() }
 *     mapNode(id)        a node id of the run ("publisher") as a diagram node id
 *     onPick(ev)         a row or a block was chosen: ev = { chunk, version } (the page opens "Hành trình khối N")
 *     onNarrate(n)       the current event in words for the line above the diagram: { idx, version, src, dst, kind }
 *                        for a hop, { text } for a milestone, null before the first event
 *     onRuns(runs, v)    the recorded runs ([{ version, hops }], newest first) and the one shown (the toolbar picker)
 *
 *   "Danh sách sự kiện"  a card under the diagram: controls (Về đầu, Lùi 1 sự kiện, Phát / Tạm dừng, Tiến 1 sự
 *                        kiện, speed 0,25×–4×, the clock "+12,4 s / 48,0 s"), filters by kind, and the events
 *                        (Lúc, Từ, Tới, Loại, Nội dung): the current one highlighted, the past ones plain, the
 *                        future ones muted; a click jumps there. The list folds (folded at first on a screen
 *                        under 800 px tall, so the diagram stays whole); the controls stay.
 *   playing              along a play line made from the run's own times, except that events starting together
 *                        are spread 0,3 s apart, a hop takes at least 1,2 s and no block leaves a machine before
 *                        the block it forwards has landed there (a release at full speed lasts about a second;
 *                        played back it can be followed). Every hop in flight is a block at its place; one that
 *                        lands flashes its receiver. The clock shows the run's own time.
 *   stepping             one event at a time: a hop's block crosses in ~1,2 s (scaled by the speed) while every
 *                        other hop in flight at that moment waits where it is; a milestone flashes its node
 *   keys                 Space plays / pauses, ← and → step (not while typing or in a menu)
 *
 * Filtering a kind hides its rows and its blocks, and stepping skips it.
 */
import { el, icon, setText, injectCSS, prefersReducedMotion } from "../../core.js";

injectCSS("live-replay", `
.rp { flex: 0 1 auto; display: flex; flex-direction: column; min-height: 0; max-height: 42%; margin-top: 8px; }  /* the diagram keeps the most room */
.rp-head { flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; padding: 6px 10px 6px 6px; }
.rp-fold { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 8px; border: 0; border-radius: var(--r-ctl); background: transparent; color: var(--text); font-size: var(--fs-md); font-weight: 600; cursor: pointer; }
.rp-fold:hover { background: var(--raised); }
.rp-fold svg { color: var(--text-3); transition: transform var(--dur) var(--ease); }
.rp-fold[aria-expanded="false"] svg { transform: rotate(-90deg); }
.rp-ctl { display: inline-flex; align-items: center; gap: 4px; }
.rp-ctl .btn { height: 28px; }
.rp-ctl .btn--icon { width: 28px; padding: 0; justify-content: center; }
.rp-play { min-width: 92px; justify-content: center; font-weight: 600; }
.rp-ico { width: 14px; height: 14px; fill: currentColor; }
.rp-head .seg > button { height: 26px; padding: 0 7px; font-size: var(--fs-sm); font-variant-numeric: tabular-nums; }
.rp-clock { font-size: var(--fs-md); line-height: 20px; color: var(--text); font-variant-numeric: tabular-nums; white-space: nowrap; }
.rp-clock span { color: var(--text-3); }
.rp-run { margin-left: auto; font-size: var(--fs-sm); color: var(--text-3); white-space: nowrap; }
.rp-head .tl-run { height: 28px; min-width: 128px; margin-left: auto; font-size: var(--fs-md); }
.rp-head .tl-run[hidden] { display: none; }
.rp-head .tl-run:not([hidden]) + .rp-run { margin-left: 0; }
.rp-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; border-top: 1px solid var(--border); }
.rp-body[hidden] { display: none; }
.rp-filters { flex: none; display: flex; flex-wrap: wrap; gap: 4px 14px; padding: 6px 12px; font-size: 12px; line-height: 16px; color: var(--text-2); }
.rp-filters label { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; white-space: nowrap; }
.rp-filters input { margin: 0; accent-color: var(--accent); }
.rp-filters b { font-weight: 400; color: var(--text-3); font-variant-numeric: tabular-nums; }
.rp-sw { flex: none; width: 10px; height: 8px; border-radius: 2px; background: var(--c); display: inline-block; }
.rp-sw.is-mark { width: 8px; height: 8px; border-radius: 1px; transform: rotate(45deg); }
.rp-list { position: relative; flex: 1 1 auto; min-height: 48px; max-height: 210px; overflow-y: auto; overscroll-behavior: contain; padding: 0 6px 6px; }
.rp-row, .rp-th {
  display: grid; grid-template-columns: 64px minmax(64px, 0.9fr) minmax(48px, 0.7fr) minmax(96px, 1fr) minmax(0, 2fr); column-gap: 10px;
  align-items: center; width: 100%; min-height: 24px; padding: 2px 6px; border: 0; border-radius: var(--r-sm, 4px);
  background: transparent; color: var(--text); text-align: left; font-size: 12px; line-height: 16px; font-variant-numeric: tabular-nums;
}
.rp-th { position: sticky; top: 0; z-index: 1; background: var(--panel); color: var(--text-3); font-weight: 600; }
.rp-row { cursor: pointer; }
.rp-row > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rp-row:hover { background: var(--raised); }
.rp-row.is-future { color: var(--text-3); }
.rp-row.is-cur { background: color-mix(in srgb, var(--accent) 16%, transparent); box-shadow: inset 3px 0 0 var(--accent); color: var(--text); font-weight: 600; }
.rp-row .rp-k { display: inline-flex; align-items: center; gap: 6px; }
.rp-row[hidden] { display: none; }
.rp-empty { padding: 10px 12px; font-size: 12px; color: var(--text-3); }
/* on the narration line above the diagram: one row, no wrap (the words before it shrink first) */
.sy-narr .rp-head { flex: none; flex-wrap: nowrap; margin-left: auto; padding: 0; gap: 10px; }
.sy-narr .rp-head .rp-run { display: none; }
.rp-head[hidden] { display: none; }
/* the event list in a side panel over the diagram's right edge (like a node's details) */
.sy-evdrawer .rp-body { border-top: 0; }
.sy-evdrawer .rp-list { max-height: none; }
.v-system .sy-drawer.sy-evdrawer { top: 40px; width: min(460px, 92%); }  /* under the line with the controls */
.sy-evdrawer .rp-body { flex: 1 1 auto; min-height: 0; }
.sy-evdrawer .rp-row, .sy-evdrawer .rp-th { grid-template-columns: 48px minmax(0, 0.8fr) minmax(0, 0.7fr) minmax(0, 0.9fr) minmax(0, 1.2fr); column-gap: 6px; }
@media (max-width: 900px) {
  .rp-row, .rp-th { grid-template-columns: 56px minmax(52px, 0.8fr) minmax(44px, 0.7fr) minmax(70px, 0.8fr) minmax(0, 1.6fr); column-gap: 6px; }
  .rp-run { margin-left: 0; }
}
@media (max-width: 600px) {
  .rp-row > :nth-child(4), .rp-th > :nth-child(4) { display: none; }
  .rp-row, .rp-th { grid-template-columns: 52px minmax(48px, 1fr) minmax(40px, 1fr) minmax(0, 2fr); }
}
[data-motion="reduced"] .rp-fold svg { transition: none; }
`);

const KINDS = [
  { key: "origin", word: "kho gốc", color: "var(--cat-storage)" },
  { key: "relay", word: "relay", color: "var(--cat-network)" },
  { key: "room", word: "trong phòng", color: "var(--cat-compute)" },
  { key: "upload", word: "tải lên", color: "var(--cat-people)" },
  { key: "raft", word: "raft", color: "var(--flow-control, #7a63d8)", mark: true },
  { key: "barrier", word: "hàng rào", color: "var(--warning, #fbb315)", mark: true },
  { key: "judge", word: "kiểm định", color: "var(--cat-gate, #0e9384)", mark: true },
];
const KIND = Object.fromEntries(KINDS.map((k) => [k.key, k]));
const SPEEDS = [0.25, 0.5, 1, 2, 4];
const STEP_MS = 1200;   // a stepped hop crosses in this long at 1×
const MIN_GAP = 0.3;    // play s between two events that really started together
const MIN_DUR = 1.2;    // play s a hop takes at least, however fast it really was
const START = -1e-3;    // the play position before the first event
// blocks drawn at once while playing: the current hop, then relay and kho gốc. A viewer follows about four
// moving things, up to about eight when they move slowly (multiple-object tracking); the list has every hop
const MAX_BLOCKS = 6;

const groupOf = (e) => (e.type === "hop" && (e.kind === "peer" || e.kind === "push") ? "room" : e.kind);
const diagramKind = (k) => (k === "relay" ? "cross" : k === "push" ? "peer" : k);
const comma = (x, d = 1) => x.toFixed(d).replace(".", ",");
const speedWord = (s) => `${String(s).replace(".", ",")}×`;

function size(b) {
  if (!(b > 0)) return "";
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${Math.round(b / 1024)} KB`;
  return `${String(Math.round((b / 1048576) * 10) / 10).replace(".", ",")} MB`;
}

/** Small glyphs for the step controls (the icon set has no skip / step marks). */
function glyph(kind) {
  const paths = {
    start: '<rect x="5" y="5" width="2.6" height="14" rx="1"/><path d="M19 5.5v13L9.2 12z"/>',
    back: '<path d="M12.5 5.5v13L3.5 12z"/><path d="M21 5.5v13L12 12z"/>',
    fwd: '<path d="M3 5.5v13L12 12z"/><path d="M11.5 5.5v13l9-6.5z"/>',
  };
  const svg = el("svg:svg", { class: "rp-ico", viewBox: "0 0 24 24", "aria-hidden": "true" });
  svg.innerHTML = paths[kind];
  return svg;
}

export function createReplay(opts = {}) {
  const diagram = opts.diagram;
  const mapNode = opts.mapNode || ((id) => id);
  let alive = true;
  let active = false;
  let run = null;          // the answer of GET /api/sim/run
  let events = [];
  let rows = [];
  let vis = [];            // indexes of the events the filters let through, in order
  const off = new Set();   // filtered-out kinds
  let cur = -1;            // the current event (index into events), -1 before the first
  let pos = START;         // the play position (s at 1×) on the play line, see schedule()
  let sched = new Map();   // event index → { P, D }: where it starts on the play line, how long a hop takes there
  let playEnd = 0;
  let playing = false;
  let speed = 1;
  let step = null;         // { i, t0, D }: the hop crossing on its own after a step
  let raf = 0;
  let last = 0;
  let refreshTimer = 0;
  // a short screen keeps the diagram whole: the list starts folded there (the controls stay)
  let open = false;  // the event list opens only when asked (the page shows it in a side panel)
  let token = 0;

  /* ---- header: fold, controls, speed, clock */
  const fold = el("button", { class: "rp-fold", type: "button", "aria-expanded": String(open), onclick: () => setOpen(!open) },
    icon("chevronDown", 16), "Danh sách sự kiện");
  const startBtn = el("button", { class: "btn btn--ghost btn--icon", type: "button", "aria-label": "Về đầu", "data-tip": "Về đầu", "data-tip-pos": "bottom", onclick: () => toStart() }, glyph("start"));
  const backBtn = el("button", { class: "btn btn--ghost btn--icon", type: "button", "aria-label": "Lùi 1 sự kiện", "data-tip": "Lùi 1 sự kiện (←)", "data-tip-pos": "bottom", onclick: () => stepBy(-1) }, glyph("back"));
  const playText = el("span", null, "Phát");
  const playIcon = el("span", { style: "display: inline-flex" }, icon("play", 14));
  const playBtn = el("button", { class: "btn btn--sm rp-play", type: "button", "aria-keyshortcuts": "Space", onclick: () => toggle() }, playIcon, playText);
  const fwdBtn = el("button", { class: "btn btn--ghost btn--icon", type: "button", "aria-label": "Tiến 1 sự kiện", "data-tip": "Tiến 1 sự kiện (→)", "data-tip-pos": "bottom", onclick: () => stepBy(1) }, glyph("fwd"));
  const speedBtns = SPEEDS.map((s) => el("button", { type: "button", "aria-pressed": String(s === speed), "aria-label": `Tốc độ ${speedWord(s)}`, onclick: () => setSpeed(s) }, speedWord(s)));
  const speedSeg = el("div", { class: "seg", role: "group", "aria-label": "Tốc độ phát lại" }, speedBtns);
  const clockNow = el("b", { style: "font-weight: 600" }, "+0,0 s");
  const clockAll = el("span", null, " / 0,0 s");
  const clockEl = el("span", { class: "rp-clock", "aria-label": "Thời điểm phát lại" }, clockNow, clockAll);
  const runWord = el("span", { class: "rp-run" });
  const head = el("div", { class: "rp-head" }, fold,
    el("span", { class: "rp-ctl", role: "group", "aria-label": "Điều khiển phát lại" }, startBtn, backBtn, playBtn, fwdBtn),
    speedSeg, clockEl, runWord);

  /* ---- filters and the list */
  const counts = {};
  const filters = el("div", { class: "rp-filters", role: "group", "aria-label": "Lọc theo loại" }, KINDS.map((k) => {
    const box = el("input", { type: "checkbox", checked: true, onchange: () => { if (box.checked) off.delete(k.key); else off.add(k.key); applyFilter(); } });
    counts[k.key] = el("b");
    return el("label", null, box, el("i", { class: ["rp-sw", k.mark && "is-mark"], style: { "--c": k.color }, "aria-hidden": "true" }), k.word, counts[k.key]);
  }));
  const th = el("div", { class: "rp-th", "aria-hidden": "true" }, el("span", null, "Lúc"), el("span", null, "Từ"), el("span", null, "Tới"), el("span", null, "Loại"), el("span", null, "Nội dung"));
  const listBox = el("div", { class: "rp-rows", role: "list", "aria-label": "Sự kiện của lần phát" });
  const empty = el("div", { class: "rp-empty", hidden: true });
  const list = el("div", { class: "rp-list" }, th, listBox, empty);
  const body = el("div", { class: "rp-body", hidden: !open }, filters, list);
  const root = el("section", { class: "card rp", hidden: true, "aria-label": "Mô phỏng: danh sách sự kiện" }, head, body);

  function setOpen(on) {
    open = !!on;
    fold.setAttribute("aria-expanded", String(open));
    body.hidden = !open;
    if (opts.onOpen) opts.onOpen(open);
    if (open && cur >= 0 && rows[cur]) requestAnimationFrame(() => { if (rows[cur]) keepInView(rows[cur]); });
  }

  /* ---- loading a run */
  async function load(version) {
    const my = ++token;
    clearTimeout(refreshTimer);
    refreshTimer = 0;
    let data = null;
    try {
      const res = await fetch(`/api/sim/run${version ? `?version=${encodeURIComponent(version)}` : ""}`, { cache: "no-store" });
      data = res.ok ? await res.json() : null;
    } catch { data = null; }
    if (my !== token || !alive || !active) return;
    if (!data) {
      setText(empty, "Chưa lấy được lần phát này từ máy chủ.");
      empty.hidden = false;
      refreshTimer = setTimeout(() => load(version), 4000);
      return;
    }
    const same = run && run.version === data.version;
    const keep = same && cur >= 0 ? keyOf(events[cur]) : "";
    run = data;
    events = data.events || [];
    if (opts.onRuns) opts.onRuns(data.runs || [], data.version);
    buildRows();
    if (same) {
      // the run grew (a release still spreading): stay where we were
      const i = keep ? events.findIndex((e) => keyOf(e) === keep) : -1;
      cur = i;
    } else {
      cur = -1;
      playing = false;
      step = null;
    }
    applyFilter();
    // a release still spreading: read it again in a while
    if (data.moving > 0 || (!events.length && active)) refreshTimer = setTimeout(() => load(data.version || 0), 3000);
  }

  const keyOf = (e) => (e ? `${e.type}|${e.t_start}|${e.src || e.node || ""}|${e.dst || ""}|${e.chunk ?? ""}|${e.text || ""}` : "");

  function buildRows() {
    for (const k of KINDS) counts[k.key].textContent = "";
    const n = {};
    rows = events.map((e, i) => {
      const g = groupOf(e);
      n[g] = (n[g] || 0) + 1;
      const k = KIND[g] || KIND.room;
      const from = e.type === "hop" ? (e.src === "publisher" ? "Người phát hành" : e.src) : e.node || "";
      const to = e.type === "hop" ? e.dst : "";
      const what = e.type === "hop" ? [`khối ${e.chunk ?? "?"}`, size(e.bytes)].filter(Boolean).join(" · ") : e.text;
      const at = `+${comma(e.t_start)} s`;
      return el("button", {
        class: "rp-row is-future", type: "button", role: "listitem", "data-i": String(i),
        "aria-label": `${at}, ${k.word}${from ? `, từ ${from}` : ""}${to ? ` tới ${to}` : ""}: ${what}`,
        onclick: () => jump(i, true),
      },
      el("span", null, at), el("span", null, from), el("span", null, to),
      el("span", { class: "rp-k" }, el("i", { class: ["rp-sw", e.type === "mark" && "is-mark"], style: { "--c": k.color }, "aria-hidden": "true" }), k.word),
      el("span", { title: what }, what));
    });
    listBox.replaceChildren(...rows);
    for (const k of KINDS) counts[k.key].textContent = n[k.key] ? `(${n[k.key]})` : "(0)";
    const nHops = events.filter((e) => e.type === "hop").length;
    setText(runWord, run && run.version ? `Lần phát v${run.version}: ${nHops} chặng${run.truncated ? " (đã cắt bớt)" : ""}${run.moving ? ", còn đang chạy" : ""}` : "");
    setText(empty, run && run.version ? "Không có sự kiện nào qua bộ lọc." : "Chưa có lần phát nào được ghi lại. Phát hành một bản rồi xem lại ở đây.");
    setText(clockAll, ` / ${comma(duration())} s`);
  }

  const duration = () => (run ? Number(run.duration) || 0 : 0);

  function applyFilter() {
    vis = [];
    events.forEach((e, i) => {
      const on = !off.has(groupOf(e));
      if (rows[i]) rows[i].hidden = !on;
      if (on) vis.push(i);
    });
    empty.hidden = vis.length > 0;
    schedule();
    // the current event hidden: the last one still shown before it
    if (cur >= 0 && off.has(groupOf(events[cur]))) {
      const at = events[cur].t_start;
      let found = -1;
      for (const i of vis) {
        if (events[i].t_start <= at) found = i;
        else break;
      }
      cur = found;
      narrateCur();
    }
    if (step && off.has(groupOf(events[step.i]))) step = null;
    if (!playing || cur < 0) pos = cur >= 0 ? sched.get(cur).P : START;
    paintRows(true);
    draw();
    paintControls();
  }

  /** The play line over the visible events: the run's own time, except that events starting together are
   *  MIN_GAP apart, a hop takes at least MIN_DUR, and a hop does not leave a machine before the block it forwards
   *  has landed there (its chunk's hop to that machine). */
  function schedule() {
    sched = new Map();
    const landed = new Map();  // "chunk|node" → where on the play line the chunk landed there
    let prevP = null, prevT = 0, end = 0;
    for (const i of vis) {
      const e = events[i];
      let P = prevP === null ? 0 : prevP + Math.max(MIN_GAP, e.t_start - prevT);
      let D = 0;
      if (e.type === "hop") {
        const c = e.hash || e.chunk;
        const need = landed.get(`${c}|${e.src}`);
        if (need !== undefined && need > P) P = need;
        D = Math.max(MIN_DUR, (Number(e.t_end) || 0) - (Number(e.t_start) || 0));
        const k = `${c}|${e.dst}`;
        if (!(landed.get(k) <= P + D)) landed.set(k, P + D);
      }
      sched.set(i, { P, D });
      end = Math.max(end, P + D);
      prevP = P;
      prevT = e.t_start;
    }
    playEnd = end;
  }

  /** The last visible event that has started by play position p (-1 if none). */
  function lastVisibleAt(p) {
    let found = -1;
    for (const i of vis) {
      if (sched.get(i).P <= p + 1e-9) found = i;
      else break;
    }
    return found;
  }

  /** The run's own time at play position p, for the clock. */
  function runAt(p) {
    let prev = -1;
    for (const i of vis) {
      const P = sched.get(i).P;
      if (P <= p + 1e-9) { prev = i; continue; }
      return prev < 0 ? 0 : Math.min(events[i].t_start, events[prev].t_start + (p - sched.get(prev).P));
    }
    return prev < 0 ? 0 : Math.min(duration(), events[prev].t_start + (p - sched.get(prev).P));
  }

  /* ---- rows: past, current, future */
  let painted = -2;
  function paintRows(all) {
    if (!rows.length) { painted = cur; return; }
    const lo = all || painted < -1 ? 0 : Math.max(0, Math.min(painted, cur));
    const hi = all || painted < -1 ? rows.length - 1 : Math.min(rows.length - 1, Math.max(painted, cur));
    for (let i = lo; i <= hi; i++) {
      const cls = `rp-row ${i === cur ? "is-cur" : i < cur ? "is-past" : "is-future"}`;
      if (rows[i].className !== cls) rows[i].className = cls;
      if (i === cur) rows[i].setAttribute("aria-current", "step"); else rows[i].removeAttribute("aria-current");
    }
    painted = cur;
    if (cur >= 0 && rows[cur] && open) keepInView(rows[cur]);
  }

  function keepInView(row) {
    const top = row.offsetTop - th.offsetHeight, bottom = row.offsetTop + row.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }

  /* ---- the clock */
  function paintControls() {
    setText(clockNow, `+${comma(Math.max(0, Math.min(runAt(pos), duration())))} s`);
    const label = playing ? "Tạm dừng" : "Phát";
    if (playText.textContent !== label) {
      setText(playText, label);
      playIcon.replaceChildren(icon(playing ? "pause" : "play", 14));
    }
    playBtn.setAttribute("aria-pressed", String(playing));
    const none = !vis.length;
    playBtn.disabled = none;
    fwdBtn.disabled = none || (cur >= 0 && vis.indexOf(cur) === vis.length - 1 && !step);
    backBtn.disabled = none || cur < 0 || vis.indexOf(cur) <= 0;
    startBtn.disabled = none || (cur < 0 && pos <= 0);
  }

  function narrateCur() {
    if (!opts.onNarrate) return;
    const e = cur >= 0 ? events[cur] : null;
    if (!e) { opts.onNarrate(null); return; }
    if (e.type === "mark") opts.onNarrate({ text: e.text, replay: true });
    else opts.onNarrate({ idx: e.chunk ?? null, version: run && run.version, src: mapNode(e.src), dst: e.dst, kind: diagramKind(e.kind), replay: true });
  }

  function setCur(i) {
    if (i === cur) return;
    cur = i;
    paintRows(false);
    narrateCur();
  }

  function itemOf(i, p, isCur) {
    const e = events[i];
    return { key: `r${run.version}:${i}`, src: mapNode(e.src), dst: e.dst, kind: diagramKind(e.kind), idx: e.chunk ?? null,
      version: run.version, p, cur: !!isCur };
  }

  /** Every visible hop in flight at the play position, at its place; the stepped hop at its own pace (paused,
   *  the current hop is drawn only while it crosses: then it has landed). */
  function draw() {
    if (!active || !diagram) return;
    if (!run) { diagram.replayDraw([]); return; }
    let items = [];
    for (const i of vis) {
      const s = sched.get(i);
      if (s.P > pos + 1e-9) break;
      const e = events[i];
      if (e.type !== "hop" || (step && step.i === i) || (!playing && i === cur)) continue;
      if (pos >= s.P + s.D) continue;
      items.push(itemOf(i, Math.max(0, (pos - s.P) / s.D), i === cur));
    }
    if (items.length > MAX_BLOCKS) {
      const rank = (it) => (it.cur ? -1 : it.kind === "cross" ? 0 : it.kind === "origin" || it.kind === "upload" ? 1 : 2);
      items = items.sort((a, b) => rank(a) - rank(b) || b.p - a.p).slice(0, MAX_BLOCKS);
    }
    if (step) {
      const k = Math.min(1, (performance.now() - step.t0) / step.D);
      const eased = prefersReducedMotion() ? 1 : k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      items.push(itemOf(step.i, eased, true));
    }
    diagram.replayDraw(items);
  }

  function loop(now) {
    raf = 0;
    if (!active) return;
    if (playing) {
      const dt = Math.min(0.25, (now - (last || now)) / 1000);
      last = now;
      const before = pos;
      pos = Math.min(playEnd, pos + dt * speed);
      // hops that landed and milestones that passed in this frame flash their node
      const flash = [];
      for (const i of vis) {
        const s = sched.get(i);
        if (s.P > pos) break;
        const e = events[i];
        if (e.type === "hop" && s.P + s.D > before && s.P + s.D <= pos) flash.push(e.dst);
        if (e.type === "mark" && s.P > before && s.P <= pos && e.node) flash.push(mapNode(e.node));
      }
      if (flash.length) diagram.flash([...new Set(flash)]);
      setCur(lastVisibleAt(pos));
      if (pos >= playEnd) playing = false;  // the end: the last blocks sink into their receivers
    }
    if (step && performance.now() - step.t0 >= step.D) {
      const e = events[step.i];
      step = null;
      if (e && e.type === "hop") diagram.flash([e.dst]);
    }
    draw();
    paintControls();
    if (playing || step) raf = requestAnimationFrame(loop);
    else last = 0;
  }

  function kick() {
    if (!raf && active) raf = requestAnimationFrame(loop);
  }

  /* ---- controls */
  function toggle() {
    if (!vis.length) return;
    if (playing) { playing = false; last = 0; paintControls(); draw(); return; }
    if (pos >= playEnd - 1e-6) { pos = START; setCur(-1); }
    step = null;
    playing = true;
    last = 0;
    kick();
    paintControls();
  }

  function setSpeed(s) {
    speed = s;
    for (const b of speedBtns) b.setAttribute("aria-pressed", String(b.textContent === speedWord(s)));
    if (step) {
      // the hop crossing keeps its place, at the new pace
      const k = Math.min(1, (performance.now() - step.t0) / step.D);
      step.D = STEP_MS / speed;
      step.t0 = performance.now() - k * step.D;
    }
  }

  /** Make event i the current one; a hop crosses on its own (animate), a milestone flashes its node. */
  function jump(i, pick) {
    const e = events[i];
    if (!e) return;
    if (!sched.has(i)) return;
    playing = false;
    last = 0;
    pos = sched.get(i).P;
    setCur(i);
    if (e.type === "hop") {
      step = { i, t0: performance.now(), D: STEP_MS / speed };
      if (prefersReducedMotion()) { step = null; diagram.flash([e.dst]); }
    } else {
      step = null;
      if (e.node) diagram.flash([mapNode(e.node)]);
    }
    if (pick && e.type === "hop" && opts.onPick) opts.onPick({ chunk: e.chunk, version: run && run.version });
    draw();
    paintControls();
    kick();
  }

  function stepBy(d) {
    if (!vis.length) return;
    const pos = cur < 0 ? -1 : vis.indexOf(cur);
    let next;
    if (pos < 0 && cur >= 0) next = d > 0 ? vis.find((i) => i > cur) : [...vis].reverse().find((i) => i < cur);
    else next = vis[pos + d];
    if (next === undefined) return;
    jump(next, false);
  }

  function toStart() {
    playing = false;
    last = 0;
    step = null;
    pos = START;
    setCur(-1);
    list.scrollTop = 0;
    draw();
    paintControls();
  }

  /* ---- keys: Space plays / pauses, ← → step */
  function onKey(e) {
    if (!active || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const t = e.target;
    const tag = t && t.tagName ? t.tagName : "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (t && t.isContentEditable)) return;
    if (t && t.closest && t.closest(".tl-pop, [role=dialog], [role=radiogroup], .sy-drawer")) return;
    if (e.key === " " || e.key === "Spacebar") {
      if (tag === "BUTTON" || tag === "A" || (t.getAttribute && t.getAttribute("role") === "button")) return;  // their own Space
      e.preventDefault();
      toggle();
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      stepBy(1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      stepBy(-1);
    }
  }
  document.addEventListener("keydown", onKey);

  function setActive(on, version) {
    on = !!on;
    if (on === active && !version) return;
    active = on;
    root.hidden = !on;
    if (diagram) diagram.setReplay(on);
    if (!on) {
      token += 1;
      clearTimeout(refreshTimer);
      refreshTimer = 0;
      playing = false;
      step = null;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      if (opts.onNarrate) opts.onNarrate(null);
      return;
    }
    load(version || 0);
  }

  return {
    setActive,
    load(version) { if (active) load(version); },
    /** After a new diagram layout: draw the paused state again. */
    redraw() { if (active) draw(); },
    get active() { return active; },
    /** Put a control (the run picker) in the header, before the run's summary. */
    slot(node) { if (node) head.insertBefore(node, runWord); },
    /** The filters and the event list (the page may show them beside the diagram instead of under it). */
    get body() { return body; },
    get head() { return head; },
    get root() { return root; },
    setOpen,
    get version() { return run ? run.version : 0; },
    destroy() {
      alive = false;
      setActive(false);
      document.removeEventListener("keydown", onKey);
      root.remove();
    },
  };
}
