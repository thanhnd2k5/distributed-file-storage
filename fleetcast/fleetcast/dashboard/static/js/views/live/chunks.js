/**
 * Where every chunk of a release goes, for "Hệ thống" (system.js). The tiles themselves travel on the
 * architecture diagram (diagram.js sendChunks); this module turns frame.flows into hops and keeps the
 * compact machine × chunk matrix in a collapsible card.
 *
 *   createChunkPanel({ onJobs, onChange, onPick, mini }) → { root, update(frame), landed(job), heldOf(id), moving, lastFlowAt,
 *                                                            open, version, destroy() }
 *     onJobs(jobs)   new hops since the last frame, oldest first: [{ src, dst, idx, key, version, id, from }]
 *                    (src as in the frame: "@origin", "@push", "publisher" or a node id; from: a push's leader;
 *                    id: the hop's transfer id, the same as in frame.transfers)
 *     landed(job)    the tile of a hop has arrived: its matrix cell fills
 *     onPick(idx)    a chunk's column was clicked: show that chunk's journey
 *     heldOf(id)     what machine id holds of the shown release as the screen shows it: { v, n, got, pre, have }:
 *                    got leaves out chunks whose block is still on its way on the diagram (the count follows the
 *                    landing, never ahead of it), pre the chunks it already had from the previous version (reused:
 *                    identical, never sent), have what the server says it holds
 *     moving         chunks of the shown release moved in the last few seconds, are on their way
 *                    (frame.transfers) or tiles are still flying
 *
 *   card     "Khối trên từng máy" with one summary line (version, new chunks, machines holding every chunk);
 *            opens by itself while chunks move and folds again a few seconds after they stop, unless the
 *            presenter opened or closed it for this release
 *   matrix   machine × chunk of frame.release_chunks: cells fill from `have` (reused chunks hatched grey), a
 *            cell whose chunk is being sent (frame.transfers) or whose tile is still on its way shows as
 *            arriving and fills when it lands; per-row counts
 *
 * mini: docked in the diagram's free slot: thin rows (one per machine, room letters at the side), no
 * per-row counts or key; the summary line carries the count of machines holding every chunk.
 *
 * With reduced motion nothing travels: cells fill directly.
 *
 *   createChunkStrip({ onPick }) → { root, update(frame, sel), destroy() }
 *     "Hành trình khối": one numbered square per chunk of the current (or last) release, the new chunks in the
 *     version's colour, the reused ones (every machine already had them) muted, "có sẵn"; a click (or Enter) asks for
 *     that chunk's journey: onPick({ idx, version }). It stays in the cards' column, so the trace is one click away
 *     without having to catch a moving block. sel: the chunk whose journey is open (outlined).
 */
import { el, icon, setText, injectCSS, prefersReducedMotion, versionColor, fmt } from "../../core.js";

const FOLD_AFTER_MS = 6000;

injectCSS("live-chunks", `
.ckp { flex: none; }
.ckp-head {
  display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 2px 8px; width: 100%; padding: 10px 12px 10px 14px;
  border: 0; background: transparent; color: var(--text); text-align: left; cursor: pointer; border-radius: var(--r-card);
}
.ckp-head:hover { background: var(--raised); }
.ckp-t { font-size: var(--fs-md); line-height: var(--lh-md); font-weight: 600; }
.ckp-s { grid-column: 1; display: flex; align-items: center; flex-wrap: wrap; gap: 0 8px; font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); font-variant-numeric: tabular-nums; }
.ckp-s i { width: 8px; height: 8px; border-radius: 50%; background: var(--c); display: inline-block; margin-right: 4px; }
.ckp-s b { color: var(--text); font-weight: 600; }
.ckp-chev { grid-column: 2; grid-row: 1 / span 2; color: var(--text-3); transition: transform var(--dur) var(--ease); }
.ckp-head[aria-expanded="true"] .ckp-chev { transform: rotate(180deg); }
.ckp-body { padding: 0 12px 12px 14px; }
.ckp-body[hidden] { display: none; }
.ck-mx { display: flex; flex-direction: column; gap: 2px; overflow-x: auto; }
.ck-row { display: grid; grid-template-columns: var(--tpl); column-gap: var(--cg, 1px); align-items: center; }
.ck-row.is-gap { margin-top: 5px; }
.ck-rl { font-size: var(--fs-sm); line-height: 12px; font-weight: 600; color: var(--text); white-space: nowrap; }
.ck-rl.is-muted { color: var(--text-3); font-weight: 400; }
.ck-rc { font-size: var(--fs-sm); line-height: 12px; color: var(--text-2); text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.ck-rc.is-full { color: var(--good); font-weight: 600; }
.ck-fh { min-width: 0; font-size: 11px; line-height: 14px; color: var(--text-2); white-space: nowrap; overflow: hidden; padding: 0 1px 2px; border-bottom: 2px solid var(--border-strong); }
.ck-c { height: 10px; border-radius: 2px; box-shadow: inset 0 0 0 1px var(--border); background: transparent; }
.ck-c.is-have { background: var(--c); box-shadow: none; }
.ck-c.is-reused { background: repeating-linear-gradient(135deg, var(--v-none) 0 2px, color-mix(in srgb, var(--v-none) 55%, var(--panel)) 2px 4px); box-shadow: none; }
/* "Hành trình khối": every chunk of the release as a numbered square */
.cks { flex: none; padding: 9px 10px 9px 12px; }
.cks-head { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 8px; }
.cks-t { font-size: var(--fs-md); line-height: var(--lh-md); font-weight: 600; color: var(--text); }
.cks-s { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); font-variant-numeric: tabular-nums; }
.cks-s i { display: inline-block; width: 8px; height: 8px; margin-right: 4px; border-radius: 50%; background: var(--c); }
.cks-grid { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 7px; }
.cks-b {
  min-width: 24px; height: 22px; padding: 0 4px; border: 0; border-radius: 4px; cursor: pointer;
  background: var(--c); color: #fff; font: inherit; font-size: 11px; font-weight: 700; line-height: 22px;
  font-variant-numeric: tabular-nums; text-align: center;
}
[data-theme="dark"] .cks-b:not(.is-reused) { background: color-mix(in srgb, var(--c) 62%, #000); }
.cks-b.is-reused { background: color-mix(in srgb, var(--text-3) 18%, var(--panel)); color: var(--text-2); box-shadow: inset 0 0 0 1px var(--border-strong); font-weight: 600; }
.cks-b:hover { filter: brightness(1.12); }
.cks-b:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.cks-b.is-sel { outline: 2px solid var(--text); outline-offset: 1px; }
.cks-hint { margin-top: 7px; font-size: 12px; line-height: 16px; color: var(--text-3); }
.ck-c.is-arriving { box-shadow: inset 0 0 0 1.5px var(--c); animation: ck-wait 1s ease-in-out infinite; }
.ck-c.is-pop { animation: ck-pop 420ms var(--ease); }
@keyframes ck-wait { 50% { opacity: 0.45; } }
@keyframes ck-pop { 0% { transform: scale(0.4); } 60% { transform: scale(1.35); } 100% { transform: none; } }
.ck-key { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 8px; font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); }
.ck-key span { display: inline-flex; align-items: center; gap: 6px; }
.ck-key .ck-c { width: 14px; height: 10px; display: inline-block; }
.ck-still { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; margin-bottom: 8px; padding: 6px 8px; border-radius: var(--r-ctl); background: var(--warning-soft); font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text); }
.ck-still[hidden] { display: none; }
[data-motion="reduced"] .ck-c.is-arriving, [data-motion="reduced"] .ck-c.is-pop { animation: none; }
.ckp--mini .ckp-head { display: flex; gap: 10px; padding: 6px 8px 4px 12px; }
.ckp--mini .ckp-head .ckp-t { flex: none; }
.ckp--mini .ckp-head .ckp-s { flex: 1 1 auto; min-width: 0; }
.ckp--mini .ckp-head .ckp-s { white-space: nowrap; }
.ckp--mini .ckp-body { padding: 0 12px 10px; }
.ckp--mini .ck-mx { gap: 1px; overflow: hidden; }
.ckp--mini .ck-row.is-gap { margin-top: 3px; }
.ckp--mini .ck-c { height: 5px; border-radius: 1px; box-shadow: none; }
.ckp--mini .ck-c:not(.is-have):not(.is-reused):not(.is-arriving) { background: var(--grid); }
.ckp--mini .ck-c.is-arriving { box-shadow: none; background: color-mix(in srgb, var(--c) 45%, transparent); }
.ckp--mini .ck-rl { font-size: 10px; line-height: 5px; overflow: visible; color: var(--text-2); }
.ckp--mini :is(.ck-rc, .ck-key, .ck-head-row) { display: none; }
/* a column is one chunk: clicking it shows that chunk's journey */
.ck-mx.is-pick .ck-c { cursor: pointer; }
.ck-mx.is-pick .ck-c.is-col { box-shadow: inset 0 0 0 1px var(--text-2); }
.ckp--mini .ck-mx.is-pick .ck-c.is-col:not(.is-have):not(.is-reused) { background: var(--text-3); }
`);

export function createChunkPanel(opts = {}) {
  let alive = true;
  let live = null;
  let lastSeq = -1;
  let rcKey = "";
  let cells = null;           // { rows, chunks, n, version, full }
  let open = false;
  let userSet = "";           // the release the presenter opened / closed the card for
  let foldTimer = 0;
  let inFlightTiles = 0;
  const pending = new Map();  // "<row>:<idx>" → expiry (performance.now)
  let sending = new Set();    // "<row>:<idx>" of the shown release being sent now (frame.transfers)
  const popped = new Set();

  const title = el("span", { class: "ckp-t" }, "Khối trên từng máy");
  const sum = el("span", { class: "ckp-s" });
  const head = el("button", {
    class: "ckp-head", type: "button", "aria-expanded": "false",
    onclick: () => { userSet = rcKey; setOpen(!open); },
  }, title, sum, el("span", { class: "ckp-chev", "aria-hidden": "true" }, icon("chevronDown", 16)));
  const mx = el("div", { class: ["ck-mx", opts.onPick && "is-pick"], role: "table", "aria-label": "Khối trên từng máy" });
  if (opts.onPick) {
    mx.title = "Bấm vào một cột để xem hành trình của khối đó";
    const colOf = (e) => {
      const c = e.target && e.target.closest ? e.target.closest(".ck-c[data-i]") : null;
      return c && mx.contains(c) ? c.getAttribute("data-i") : null;
    };
    let hot = null;
    const mark = (i) => {
      if (i === hot) return;
      for (const n of mx.querySelectorAll(".ck-c.is-col")) n.classList.remove("is-col");
      hot = i;
      if (i !== null) for (const n of mx.querySelectorAll(`.ck-c[data-i="${i}"]`)) n.classList.add("is-col");
    };
    mx.addEventListener("click", (e) => { const i = colOf(e); if (i !== null) opts.onPick(Number(i)); });
    mx.addEventListener("pointermove", (e) => mark(colOf(e)));
    mx.addEventListener("pointerleave", () => mark(null));
  }
  const still = el("div", { class: "ck-still", hidden: true, role: "note" },
    el("span", null, "Chuyển động đang tắt, nên khối không bay trên sơ đồ."),
    el("button", { class: "btn btn--sm", type: "button", onclick: () => { const b = document.getElementById("tb-motion"); if (b) b.click(); if (live) update(live); } }, "Bật chuyển động"));
  const body = el("div", { class: "ckp-body", hidden: true }, still, mx);
  const root = el("section", { class: ["card", "ckp", opts.mini && "ckp--mini"], hidden: true, "aria-label": "Khối trên từng máy" }, head, body);
  body.id = `ckp-body-${Math.random().toString(36).slice(2, 8)}`;
  head.setAttribute("aria-controls", body.id);

  function setOpen(on) {
    clearTimeout(foldTimer);
    foldTimer = 0;
    open = !!on;
    head.setAttribute("aria-expanded", String(open));
    body.hidden = !open;
    if (opts.onChange) opts.onChange();
  }

  /* ---- flows → hops */
  function absorbFlows(f) {
    const rc = f.release_chunks;
    const list = Array.isArray(f.flows) ? f.flows : [];
    const top = list.reduce((m, x) => Math.max(m, Number(x.seq) || 0), 0);
    if (lastSeq < 0 || top < lastSeq) { lastSeq = top; return; }  // first look (or a restart): no replay of history
    const jobs = [];
    const origins = new Set((f.origins || []).map((o) => o.id));
    for (const x of list) {
      const seq = Number(x.seq) || 0;
      if (seq <= lastSeq) continue;
      if (rc && x.version !== undefined && x.version !== null && Number(x.version) !== Number(rc.version)) continue;
      const idx = x.chunk === undefined ? null : x.chunk;
      const dst = String(x.dst || "");
      const src = String(x.src || "");
      const row = origins.has(dst) ? "@origin" : dst;
      jobs.push({ src, dst, idx, key: `${row}:${idx}`, version: x.version, file: x.file || "", hash: x.hash ? String(x.hash) : "",
        id: x.id ? String(x.id) : "", from: x.from ? String(x.from) : "" });
    }
    lastSeq = Math.max(lastSeq, top);
    if (!jobs.length) return;
    api.lastFlowAt = performance.now();
    const instant = prefersReducedMotion() || document.hidden;
    if (!instant) {
      for (const j of jobs) pending.set(j.key, performance.now() + 20000);
      inFlightTiles += jobs.length;
    }
    if (opts.onJobs) opts.onJobs(jobs);
  }

  function landed(job) {
    if (!job) return;
    if (inFlightTiles > 0) inFlightTiles -= 1;
    if (pending.delete(job.key)) popped.add(job.key);
    paintMatrix();
  }

  /* ---- matrix */
  function buildMatrix(f, rc) {
    const peers = (f.peers || []).slice().sort((a, b) => (a.group < b.group ? -1 : a.group > b.group ? 1 : a.id < b.id ? -1 : 1));
    const chunks = (rc.chunks || []).slice().sort((a, b) => a.index - b.index);
    const n = chunks.length;
    const files = (rc.files || []).slice().sort((a, b) => a.first - b.first);
    const mini = !!opts.mini;
    mx.style.setProperty("--tpl", mini ? `14px repeat(${Math.max(1, n)}, minmax(1px, 1fr)) 0px` : `34px repeat(${Math.max(1, n)}, minmax(2px, 14px)) 44px`);
    mx.style.setProperty("--cg", mini || n > 48 ? "0px" : "1px");
    const rows = [];
    const out = [];
    const fh = el("div", { class: "ck-row ck-head-row", role: "row" }, el("span", { role: "columnheader" }, el("span", { class: "sr-only" }, "Máy")));
    for (const file of files) {
      const name = String(file.path || "").split("/").pop();
      fh.append(el("span", { class: "ck-fh", role: "columnheader", title: `${file.path}: ${file.count} khối, ${fmt.bytes(file.bytes)}`, style: { gridColumn: `span ${Math.max(1, file.count)}` } }, file.count >= 6 ? name : ""));
    }
    fh.append(el("span", { role: "columnheader" }, el("span", { class: "sr-only" }, "Số khối")));
    out.push(fh);
    const addRow = (id, label, gap, muted) => {
      const nodes = chunks.map((c) => el("span", { class: "ck-c", role: "cell", "data-i": String(c.index) }));
      const count = el("span", { class: "ck-rc", role: "cell" });
      out.push(el("div", { class: ["ck-row", gap && "is-gap"], role: "row" }, el("span", { class: ["ck-rl", muted && "is-muted"], role: "rowheader" }, label), nodes, count));
      rows.push({ id, nodes, count });
    };
    if (!mini) addRow("@origin", "Gốc", false, true);
    let prevRoom = "";
    for (const p of peers) {
      addRow(p.id, mini ? (p.group !== prevRoom ? p.group : "") : p.id, p.group !== prevRoom && (!mini || prevRoom !== ""), false);
      prevRoom = p.group;
    }
    const c = versionColor(rc.version);
    const key = el("div", { class: "ck-key" },
      el("span", null, el("i", { class: "ck-c is-have", style: { "--c": c } }), "đã nhận"),
      el("span", null, el("i", { class: "ck-c is-reused" }), "có sẵn từ bản trước"),
      el("span", null, el("i", { class: "ck-c is-arriving", style: { "--c": c } }), "đang tới"),
      el("span", null, el("i", { class: "ck-c" }), "chưa có"));
    mx.replaceChildren(...out, key);
    cells = { rows, chunks, n, version: Number(rc.version) || 0, full: 0 };
    mx.style.setProperty("--c", c);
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
        const arriving = has ? pending.has(k) : sending.has(k);
        if (has && !arriving) got += 1;
        const cls = `ck-c${arriving ? " is-arriving" : has ? (reused.has(c.index) ? " is-reused" : " is-have") : ""}${popped.has(k) && has && !arriving ? " is-pop" : ""}`;
        const node = row.nodes[i];
        if (node.className !== cls) node.className = cls;
        if (popped.has(k) && has && !arriving) popped.delete(k);
      });
      const done = cells.n > 0 && got >= cells.n;
      if (row.id !== "@origin" && done) full += 1;
      setText(row.count, `${got}/${cells.n}`);
      row.count.classList.toggle("is-full", done);
    }
    cells.full = full;
    paintSummary(f, rc);
  }

  function paintSummary(f, rc) {
    const chunks = cells ? cells.chunks : [];
    const fresh = chunks.filter((c) => !c.reused);
    const machines = (f.peers || []).length;
    const k = JSON.stringify([rc.version, fresh.length, cells ? cells.full : 0, machines]);
    if (sum._k === k) return;
    sum._k = k;
    sum.replaceChildren(
      el("span", null, el("i", { style: { "--c": versionColor(rc.version) } }), el("b", null, `v${rc.version}`)),
      ...(opts.mini ? [] : [el("span", null, `${fresh.length} khối mới, ${fmt.bytes(fresh.reduce((a, c) => a + (Number(c.bytes) || 0), 0))}`)]),
      el("span", null, el("b", null, `${cells ? cells.full : 0}/${machines}`), " máy đủ khối"));
  }

  function update(f) {
    if (!alive || !f) return;
    live = f;
    const rc = f.release_chunks;
    const key = rc ? JSON.stringify([rc.version, (rc.chunks || []).length, (f.peers || []).map((p) => p.id)]) : "";
    if (key !== rcKey) {
      rcKey = key;
      pending.clear();
      popped.clear();
      inFlightTiles = 0;
      userSet = userSet === key ? userSet : "";
      if (rc) buildMatrix(f, rc);
      else { cells = null; mx.replaceChildren(); }
    }
    const reduce = prefersReducedMotion();
    if (still.hidden === reduce) still.hidden = !reduce;
    sending = new Set();
    if (rc && Array.isArray(f.transfers)) {
      const origins = new Set((f.origins || []).map((o) => o.id));
      for (const x of f.transfers) {
        if (!x || x.chunk === undefined || x.chunk === null) continue;
        if (x.version !== undefined && x.version !== null && Number(x.version) !== Number(rc.version)) continue;
        sending.add(`${origins.has(x.dst) ? "@origin" : x.dst}:${x.chunk}`);
      }
    }
    absorbFlows(f);
    paintMatrix();
    // open while chunks move, fold a while after they stop (unless the presenter decided)
    if (rc && userSet !== rcKey) {
      if (api.moving && !open) setOpen(true);
      else if (!api.moving && open && !foldTimer) foldTimer = setTimeout(() => { foldTimer = 0; if (!api.moving && userSet !== rcKey) setOpen(false); }, FOLD_AFTER_MS);
      else if (api.moving && foldTimer) { clearTimeout(foldTimer); foldTimer = 0; }
    }
  }

  function heldOf(id) {
    const rc = live && live.release_chunks;
    if (!cells || !rc || Number(rc.version) !== cells.version) return null;
    const own = new Set((rc.have || {})[id] || []);
    let got = 0, pre = 0;
    for (const c of cells.chunks) {
      if (!own.has(c.index) || pending.has(`${id}:${c.index}`)) continue;  // its block has not landed on the diagram yet
      got += 1;
      if (c.reused) pre += 1;
    }
    return { v: cells.version, n: cells.n, got, pre, have: own.size };
  }

  const api = {
    root,
    update,
    landed,
    heldOf,
    lastFlowAt: -1e9,
    get moving() { return inFlightTiles > 0 || sending.size > 0 || performance.now() - api.lastFlowAt < 3000; },
    get open() { return open; },
    get version() { return cells ? cells.version : 0; },
    destroy() {
      alive = false;
      clearTimeout(foldTimer);
      root.remove();
    },
  };
  return api;
}

export function createChunkStrip(opts = {}) {
  let last = null;  // the release shown: { version, chunks } (kept once the frame no longer lists it)
  let key = "";
  const sum = el("span", { class: "cks-s" });
  const grid = el("div", { class: "cks-grid", role: "list", "aria-label": "Các khối của bản phát hành" });
  const root = el("section", { class: "card cks", hidden: true, "aria-label": "Hành trình khối" },
    el("div", { class: "cks-head" }, el("span", { class: "cks-t" }, "Hành trình khối"), sum),
    grid,
    el("div", { class: "cks-hint" }, "Bấm một khối để xem nó đi đường nào"));
  grid.addEventListener("click", (e) => {
    const b = e.target && e.target.closest ? e.target.closest(".cks-b[data-i]") : null;
    if (b && last && opts.onPick) opts.onPick({ idx: Number(b.getAttribute("data-i")), version: last.version });
  });

  function build() {
    const v = last.version;
    const c = versionColor(v);
    const reused = last.chunks.filter((x) => x.reused).length;
    sum.replaceChildren(el("i", { style: { "--c": c } }), `v${v}: ${last.chunks.length - reused} mới${reused ? `, ${reused} có sẵn` : ""}`);
    grid.replaceChildren(...last.chunks.map((x) => el("button", {
      type: "button", role: "listitem", class: ["cks-b", x.reused && "is-reused"], "data-i": String(x.index), style: { "--c": c },
      title: x.reused ? `Khối ${x.index}: có sẵn từ bản trước, không gửi lại` : `Khối ${x.index}: khối mới của v${v}`,
      "aria-label": `Xem hành trình khối ${x.index}${x.reused ? " (có sẵn từ bản trước)" : ""}`,
    }, String(x.index))));
  }

  function update(f, sel) {
    const rc = f && f.release_chunks;
    if (rc && (rc.chunks || []).length) last = { version: Number(rc.version) || 0, chunks: rc.chunks.slice().sort((a, b) => a.index - b.index) };
    root.hidden = !last;
    if (!last) return;
    const k = JSON.stringify([last.version, last.chunks.map((x) => (x.reused ? 1 : 0))]);
    if (k !== key) { key = k; build(); }
    for (const b of grid.children) {
      const on = !!sel && Number(sel.version) === last.version && Number(sel.idx) === Number(b.getAttribute("data-i"));
      if (b.classList.contains("is-sel") !== on) b.classList.toggle("is-sel", on);
    }
  }

  return {
    root,
    update,
    get version() { return last ? last.version : 0; },
    destroy() { root.remove(); },
  };
}
