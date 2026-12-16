/**
 * "Hành trình khối N": one chunk's journey, for "Hệ thống" (system.js), in a side panel over the diagram's right
 * column (details on demand: the diagram itself only draws the chunk's route).
 *
 *   createTraceCard({ groupOf, onBack, onHop, onData }) → { root, open({ idx, version }), close(), active, sel,
 *                                                           destroy() }
 *     groupOf(id)   the room of a machine ("" for anything else), for the plain words of each hop
 *     onBack()      the close button (or Esc, handled by the page)
 *     onHop(step)   a timeline row is hovered or focused (null when it is left): the diagram highlights that hop
 *                   and shows its step number there
 *     onData(trace) every answer of GET /api/chunks/trace (the diagram draws the journey from it)
 *
 *   head      "Khối 7 · v17", the file and where the chunk sits in it, its size
 *   summary   "12/12 máy có khối 7 · kho gốc gửi 1 lần · relay 2 · trong phòng 9"
 *   timeline  the hops in time order, numbered like the markers on the diagram: clock time, "origin-2 → C2", the
 *             kind in words ("kho gốc → trưởng phòng C", "relay C → A", "trong phòng A"), duration and size
 *             (hover a row: the diagram numbers that hop); a
 *             moving hop has a progress bar, a waiting one is dashed
 *   why       "Vì sao đi đường này": the server's plain reasons (home origin nodes, home room, hop kinds)
 *
 * Polls about once a second while the chunk still moves (every 3 s while machines still miss it and nothing
 * moves), stops when the chunk has spread, the card closes or the page goes.
 */
import { el, icon, setText, injectCSS, versionColor } from "../../core.js";

injectCSS("live-trace", `
.trc { flex: none; display: flex; flex-direction: column; min-height: 0; }
.trc-head { display: flex; align-items: center; gap: 8px; padding: 12px 8px 0 14px; }
.trc-back { flex: none; margin-left: auto; }
.trc-t { flex: 1 1 auto; min-width: 0; display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-lg); line-height: 24px; font-weight: 600; color: var(--text); white-space: nowrap; }
.trc-t i { width: 8px; height: 8px; border-radius: 50%; background: var(--c); flex: none; }
.trc-sub { padding: 0 12px 0 14px; font-size: 12px; line-height: 16px; color: var(--text-2); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.trc-sum { margin: 6px 12px 0 14px; font-size: 12px; line-height: 17px; color: var(--text); font-variant-numeric: tabular-nums; }
.trc-sum b { font-weight: 600; }
.trc-note { margin: 4px 12px 0 14px; font-size: 12px; line-height: 16px; color: var(--text-3); }
.trc-tl { list-style: none; margin: 8px 0 0; padding: 0 6px 4px 8px; display: flex; flex-direction: column; gap: 1px; overflow-y: auto; min-height: 0; max-height: 320px; }
.dg-dock .trc-tl { max-height: none; overflow: visible; }  /* docked in the diagram: the slot scrolls, once */
.trc-row {
  position: relative; display: grid; grid-template-columns: 22px minmax(0, 1fr) auto; column-gap: 8px; align-items: start;
  padding: 4px 6px; border-radius: var(--r-sm, 4px); font-size: 12px; line-height: 16px; color: var(--text); cursor: default; outline: none;
}
.trc-row:hover, .trc-row.is-hl { background: var(--raised); }
.trc-row:focus-visible { box-shadow: inset 0 0 0 2px var(--accent); }
.trc-n {
  grid-row: 1 / span 2; width: 20px; height: 20px; border-radius: 50%; display: grid; place-items: center;
  border: 2px solid var(--c); background: var(--panel); font-size: 11px; font-weight: 700; font-variant-numeric: tabular-nums; color: var(--text);
}
/* the timeline's spine between the step numbers */
.trc-row:not(:last-child)::before { content: ""; position: absolute; left: 16px; top: 25px; bottom: -4px; width: 2px; background: var(--border-strong); }
.trc-r { min-width: 0; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.trc-k { grid-column: 2; min-width: 0; display: flex; align-items: center; gap: 6px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.trc-k i { flex: none; width: 10px; height: 8px; border-radius: 2px; background: var(--c); }
.trc-time { grid-column: 3; grid-row: 1; color: var(--text-3); font-variant-numeric: tabular-nums; text-align: right; }
.trc-m { grid-column: 3; grid-row: 2; color: var(--text-2); font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.trc-bar { grid-column: 2 / span 2; height: 4px; margin-top: 4px; border-radius: 2px; background: var(--grid); overflow: hidden; }
.trc-bar > i { display: block; height: 100%; width: 0; background: var(--c); transition: width 900ms linear; }
.trc-row.is-waiting .trc-n { border-style: dashed; background: transparent; }
.trc-row.is-waiting { color: var(--text-2); }
.trc-row.is-waiting .trc-k { font-style: normal; }
.trc-empty { padding: 8px 14px; font-size: 12px; color: var(--text-3); }
.trc-why { margin: 6px 12px 10px 14px; padding-top: 8px; border-top: 1px solid var(--border); }
.trc-why h3 { margin: 0 0 4px; font-size: 12px; line-height: 16px; font-weight: 600; color: var(--text-2); }
.trc-why ul { margin: 0; padding-left: 16px; font-size: 12px; line-height: 17px; color: var(--text); }
.trc-why[hidden] { display: none; }
.trc-err { padding: 8px 14px 10px; font-size: 12px; color: var(--critical-ink, var(--critical)); }
[data-motion="reduced"] .trc-bar > i { transition: none; }
@media (prefers-reduced-motion: reduce) { html:not([data-motion="full"]) .trc-bar > i { transition: none; } }
`);

const KIND_COLOR = {
  upload: "var(--cat-people)", origin: "var(--cat-storage)", relay: "var(--cat-network)", peer: "var(--cat-compute)", push: "var(--cat-compute)",
};

/** "310 ms", "1,2 s", "16 s". */
function dur(s) {
  if (!(s >= 0)) return "";
  if (s < 1) return `${Math.max(1, Math.round(s * 1000))} ms`;
  if (s < 10) return `${String(Math.round(s * 10) / 10).replace(".", ",")} s`;
  return `${Math.round(s)} s`;
}

/** "64 KB", "8 MB", "3,1 MB". */
function size(b) {
  if (!(b > 0)) return "";
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${Math.round(b / 1024)} KB`;
  return `${String(Math.round((b / 1048576) * 10) / 10).replace(".", ",")} MB`;
}

const clockOf = (ms) => (ms ? new Date(ms).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }) : "");

export function createTraceCard(opts = {}) {
  const groupOf = opts.groupOf || (() => "");
  let sel = null;
  let data = null;
  let timer = 0;
  let token = 0;
  let structKey = "";
  let hl = null;
  let alive = true;

  const title = el("span", { class: "trc-t" });
  const back = el("button", { class: "btn btn--ghost btn--sm btn--icon trc-back", type: "button", "aria-label": "Đóng hành trình", title: "Đóng (Esc)",
    onclick: () => opts.onBack && opts.onBack() }, icon("x", 14));
  const sub = el("div", { class: "trc-sub" });
  const sum = el("div", { class: "trc-sum" });
  const note = el("div", { class: "trc-note", hidden: true });
  const list = el("ol", { class: "trc-tl", "aria-label": "Các chặng của khối, theo thời gian" });
  const empty = el("div", { class: "trc-empty", hidden: true });
  const whyList = el("ul");
  const why = el("section", { class: "trc-why", hidden: true }, el("h3", null, "Vì sao đi đường này"), whyList);
  const err = el("div", { class: "trc-err", hidden: true, role: "status" });
  const root = el("section", { class: "card trc", hidden: true, "aria-label": "Hành trình khối" },
    el("div", { class: "trc-head" }, title, back), sub, sum, note, list, empty, err, why);

  function hopWords(h) {
    const ga = groupOf(h.src), gb = groupOf(h.dst);
    const leaders = (data && data.leaders) || {};
    switch (h.kind) {
      case "upload": return "tải lên kho gốc";
      case "origin": return leaders[gb] === h.dst ? `kho gốc → trưởng phòng ${gb}` : gb ? `kho gốc → máy phòng ${gb}` : "kho gốc";
      case "relay": return ga && gb ? `relay ${ga} → ${gb}` : "relay";
      case "push": return gb ? `trong phòng ${gb}, trưởng phòng đẩy sang` : "trong phòng";
      default: return gb || ga ? `trong phòng ${gb || ga}` : "trong phòng";
    }
  }

  const srcName = (id) => (id === "publisher" ? "Người phát hành" : id);

  function row(h) {
    const c = KIND_COLOR[h.kind] || KIND_COLOR.peer;
    const state = h.state || "done";
    const seconds = state === "done"
      ? (h.ms !== undefined && h.ms !== null ? h.ms / 1000 : h.t_req !== undefined && h.t_req !== null ? h.t_land - h.t_req : null)
      : null;
    const meta = [state === "waiting" ? "đang chờ gửi" : state === "moving" ? `đang chuyển${h.progress ? ` ${Math.round(h.progress * 100)}%` : ""}` : dur(seconds), size(h.bytes)].filter(Boolean).join(" · ");
    const when = clockOf(state === "done" ? h.ts_land : h.ts_req);
    const route = `${srcName(h.src)} → ${h.dst}`;
    const words = hopWords(h);
    const r = el("li", {
      class: ["trc-row", `is-${state}`], tabindex: "0", "data-step": String(h.step), style: { "--c": c },
      "aria-label": `Bước ${h.step}: ${route}, ${words}${when ? `, lúc ${when}` : ""}${meta ? `, ${meta}` : ""}`,
      onpointerenter: () => setHl(h.step), onpointerleave: () => setHl(null),
      onfocus: () => setHl(h.step), onblur: () => setHl(null),
    },
    el("span", { class: "trc-n", "aria-hidden": "true" }, String(h.step)),
    el("span", { class: "trc-r", title: h.via_origin_home ? `${h.src} là nút nhà của khối; sự kiện không ghi nút nào thực sự gửi` : null }, route),
    el("span", { class: "trc-time" }, when),
    el("span", { class: "trc-k" }, el("i", { "aria-hidden": "true" }), words),
    el("span", { class: "trc-m" }, meta));
    if (state === "moving") {
      const fill = el("i");
      fill.style.width = `${Math.round((h.progress || 0) * 100)}%`;
      r.append(el("span", { class: "trc-bar", "aria-hidden": "true" }, fill));
    }
    return r;
  }

  function setHl(step) {
    hl = step === null || step === undefined ? null : String(step);
    for (const r of list.children) r.classList.toggle("is-hl", r.getAttribute("data-step") === hl);
    if (opts.onHop) opts.onHop(hl);
  }

  function paint() {
    const d = data;
    if (!d) return;
    setText(title, "");
    title.replaceChildren(el("i", { style: { "--c": versionColor(d.version) }, "aria-hidden": "true" }), `Khối ${d.chunk} · v${d.version}`);
    root.setAttribute("aria-label", `Hành trình khối ${d.chunk} của v${d.version}`);
    const file = d.file ? String(d.file) : "";
    const where = d.file_pos && d.file_chunks ? `phần ${d.file_pos}/${d.file_chunks} của ${file}` : file;
    setText(sub, [where, size(d.size)].filter(Boolean).join(" · "));
    const c = d.counts || {};
    const holders = d.holders || {};
    const nHave = (holders.have || []).length;
    const moving = (d.hops || []).filter((h) => h.state === "moving").length;
    const waiting = (d.hops || []).filter((h) => h.state === "waiting").length;
    const inRoom = (c.peer || 0) + (c.push || 0);
    const parts = [`${nHave}/${holders.machines || 0} máy có khối ${d.chunk}`, `kho gốc gửi ${c.origin || 0} lần`, `relay ${c.relay || 0}`, `trong phòng ${inRoom}`];
    if (moving) parts.push(`${moving} đang chuyển`);
    if (waiting) parts.push(`${waiting} chờ gửi`);
    setText(sum, parts.join(" · "));
    const reused = d.introduced && Number(d.introduced) !== Number(d.version);
    const missing = holders.missing || [];
    const noteText = reused ? `Khối này có từ v${d.introduced}: máy nào đã có thì không tải lại.`
      : missing.length && missing.length <= 4 && !moving && !waiting ? `Còn thiếu: ${missing.join(", ")}.` : "";
    setText(note, noteText);
    note.hidden = !noteText;
    // the rows are rebuilt only when the hops change; progress moves in place
    const hops = d.hops || [];
    const key = hops.map((h) => `${h.step}:${h.state}:${h.src}:${h.dst}`).join("|");
    if (key !== structKey) {
      structKey = key;
      const focused = document.activeElement && list.contains(document.activeElement) ? document.activeElement.getAttribute("data-step") : null;
      list.replaceChildren(...hops.map(row));
      if (focused) { const again = list.querySelector(`[data-step="${focused}"]`); if (again) again.focus(); }
      if (hl !== null) for (const r of list.children) r.classList.toggle("is-hl", r.getAttribute("data-step") === hl);
    } else {
      hops.forEach((h, i) => {
        const r = list.children[i];
        if (!r || h.state !== "moving") return;
        const fill = r.querySelector(".trc-bar > i");
        if (fill) fill.style.width = `${Math.round((h.progress || 0) * 100)}%`;
        const m = r.querySelector(".trc-m");
        if (m) setText(m, [`đang chuyển${h.progress ? ` ${Math.round(h.progress * 100)}%` : ""}`, size(h.bytes)].filter(Boolean).join(" · "));
      });
    }
    empty.hidden = hops.length > 0;
    setText(empty, reused ? `Lần phát v${d.version} không phải chuyển khối này.` : "Khối này chưa đi chặng nào.");
    const reasons = d.why || [];
    why.hidden = !reasons.length;
    const wk = reasons.join("|");
    if (whyList._k !== wk) { whyList._k = wk; whyList.replaceChildren(...reasons.map((t) => el("li", null, t))); }
  }

  async function load() {
    clearTimeout(timer);
    timer = 0;
    if (!sel || !alive) return;
    const my = ++token;
    let d = null;
    let problem = "";
    try {
      const res = await fetch(`/api/chunks/trace?version=${encodeURIComponent(sel.version || 0)}&chunk=${encodeURIComponent(sel.idx)}`, { cache: "no-store" });
      if (res.ok) d = await res.json();
      else problem = res.status === 404 ? "Máy chủ không còn giữ hành trình của khối này." : "Chưa lấy được hành trình của khối này.";
    } catch {
      problem = "Chưa lấy được hành trình của khối này.";
    }
    if (my !== token || !sel || !alive) return;
    setText(err, problem);
    err.hidden = !problem;
    if (d) {
      data = d;
      if (!sel.version) sel.version = d.version;
      paint();
      if (opts.onData) opts.onData(d);
    }
    // about once a second while it moves; slower while machines still miss it; done once it has spread
    const hops = (d && d.hops) || [];
    const busy = hops.some((h) => h.state !== "done");
    const missing = d ? ((d.holders || {}).missing || []).length : 0;
    const wait = !d ? 3000 : busy ? 1000 : missing ? 3000 : 0;
    if (wait) timer = setTimeout(load, wait);
  }

  function open(s) {
    if (!s || s.idx === null || s.idx === undefined) { close(); return; }
    const same = sel && Number(sel.idx) === Number(s.idx) && (!s.version || Number(sel.version) === Number(s.version));
    sel = { idx: Number(s.idx), version: s.version ? Number(s.version) : 0 };
    if (!same) {
      data = null;
      structKey = "";
      hl = null;
      list.replaceChildren();
      title.replaceChildren(`Khối ${sel.idx}${sel.version ? ` · v${sel.version}` : ""}`);
      setText(sub, "");
      setText(sum, "Đang lấy hành trình…");
      note.hidden = true;
      empty.hidden = true;
      why.hidden = true;
    }
    root.hidden = false;
    load();
  }

  function close() {
    sel = null;
    data = null;
    token += 1;
    clearTimeout(timer);
    timer = 0;
    root.hidden = true;
    if (hl !== null && opts.onHop) opts.onHop(null);
    hl = null;
  }

  return {
    root,
    open,
    close,
    get active() { return !!sel; },
    get sel() { return sel ? { ...sel } : null; },
    get data() { return data; },
    focus() { back.focus(); },
    destroy() {
      alive = false;
      close();
      root.remove();
    },
  };
}
