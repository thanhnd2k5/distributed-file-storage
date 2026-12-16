/**
 * "Nhật ký": the event stream. Toolbar: "Sự kiện chính" (frame.events) / "Tất cả" (frame.events_all),
 * a node filter (every node id seen) and a pause toggle. Each frame carries only the newest 40
 * events, so the view keeps its own buffer (≤ 200 rows per stream, keyed by t+node+ev+text) and
 * diffs the list: new rows slide in at the top, nothing is rebuilt. While paused the list is frozen
 * and a "x sự kiện mới" pill resumes it. A fleet reset (frame.t going back) clears the buffers.
 */
import { el, icon, setText, syncList, injectCSS, prefersReducedMotion } from "../core.js";

injectCSS("logs", `
.v-logs { height: 100%; min-height: 520px; }
.v-logs .lg-card { flex: 1 1 0; min-height: 320px; }
.v-logs .lg-bar { flex-wrap: wrap; padding-bottom: 12px; border-bottom: 1px solid var(--border); font-weight: 400; }
.v-logs .lg-bar .select { height: 28px; font-size: var(--fs-sm); min-width: 150px; }
.v-logs .lg-count { font-size: var(--fs-sm); color: var(--text-3); white-space: nowrap; }
.v-logs .btn.lg-pause[aria-pressed="true"] { background: var(--raised-2); border-color: var(--border-hover); color: var(--text); }
.v-logs .lg-body { position: relative; display: flex; flex-direction: column; padding: 0; }
.v-logs .lg-scroll { flex: 1 1 0; min-height: 0; overflow: auto; overflow-anchor: none; padding: 4px 8px 8px; }
.v-logs .lg-list { list-style: none; margin: 0; padding: 0; will-change: transform; }
.v-logs .lg-row {
  display: grid; grid-template-columns: 64px 72px minmax(120px, 176px) minmax(0, 1fr); align-items: center; gap: 12px;
  height: 28px; padding: 0 8px; border-radius: var(--r-sm); font-size: var(--fs-sm); line-height: var(--lh-sm);
}
.v-logs .lg-row:hover { background: var(--raised); }
.v-logs .lg-t { color: var(--text-3); text-align: right; font-family: var(--font-mono); font-size: var(--fs-sm); font-variant-numeric: tabular-nums; white-space: nowrap; }
.v-logs .lg-node {
  justify-self: start; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--text); font-family: var(--font); font-size: var(--fs-md); font-weight: 500;
}
.v-logs .lg-ev {
  display: inline-flex; align-items: center; gap: 6px; justify-self: start; max-width: 100%; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-family: var(--font-mono); font-size: var(--fs-sm); color: var(--text-2);
}
.v-logs .lg-ev::before { content: ""; width: 6px; height: 6px; border-radius: 50%; flex: none; background: var(--border-hover); }
.v-logs .lg-ev--fault { color: var(--warning); }
.v-logs .lg-ev--fault::before { background: var(--warning); }
.v-logs .lg-ev--raft { color: var(--text); }
.v-logs .lg-ev--raft::before { background: var(--accent); }
.v-logs .lg-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-3); font-size: var(--fs-sm); }
.v-logs .lg-pill {
  position: absolute; top: 10px; left: 50%; transform: translateX(-50%); z-index: 2;
  height: 28px; padding: 0 12px; border-radius: var(--r-ctl);
  border: 1px solid var(--border-strong); background: var(--raised-2); color: var(--text);
  box-shadow: var(--shadow-overlay); font-size: var(--fs-sm); font-weight: 500; cursor: pointer;
  display: inline-flex; align-items: center; gap: 6px;
}
.v-logs .lg-pill:hover { border-color: var(--border-hover); }
.v-logs .lg-pill svg { width: 14px; height: 14px; }
.v-logs .lg-body > .empty { position: absolute; inset: 0; }
@media (max-width: 900px) {
  .v-logs .lg-row { grid-template-columns: 56px 64px minmax(0, 120px) minmax(0, 1fr); gap: 8px; }
}
`);

const CAP = 200;
const ROW_H = 28;
const FAULT_EVS = new Set([
  "fault_set", "slow", "partition", "heal", "node_killed", "node_restarted", "judge_blocked", "heartbeat_lost",
  "leader_unreachable", "quarantine", "quarantined", "quarantine_lifted", "false_suspicion",
]);
const RAFT_PREFIX = /^(raft_|tpc_|leader_|verdict_|version_)/;
const RAFT_EVS = new Set(["publish", "revocation_received", "room_assigned"]);

const keyOf = (e) => `${e.t}|${e.node}|${e.ev}|${e.text}`;

/* Event kind = a 6 px dot before the event name: amber = fault, blue = Raft/2PC, grey = other. */
function evClass(ev) {
  if (FAULT_EVS.has(ev)) return "lg-ev lg-ev--fault";
  if (RAFT_PREFIX.test(ev) || RAFT_EVS.has(ev)) return "lg-ev lg-ev--raft";
  return "lg-ev";
}

function shortText(e) {
  const text = String(e.text ?? "");
  const prefix = `${e.node} ${e.ev}`;
  if (text.startsWith(prefix)) return text.slice(prefix.length).trim() || text;
  return text;
}

function nodeRank(id) {
  if (/^origin/.test(id)) return 0;
  if (/^[A-Z]\d+$/.test(id)) return 1;
  if (/^gw/.test(id)) return 2;
  if (id === "validator") return 3;
  return 4;
}

function sortNodes(ids) {
  return [...ids].sort((a, b) => nodeRank(a) - nodeRank(b) || a.localeCompare(b, "en", { numeric: true }));
}

function newBuffer() {
  return { items: [], keys: new Set() };
}

/** Prepend events not seen yet (frame lists are newest first); keep at most CAP. Returns the fresh ones. */
function merge(buf, list) {
  const fresh = [];
  for (const e of Array.isArray(list) ? list : []) {
    if (!e || typeof e !== "object") continue;
    const k = keyOf(e);
    if (buf.keys.has(k)) continue;
    buf.keys.add(k);
    fresh.push({ t: e.t, node: String(e.node ?? "?"), ev: String(e.ev ?? ""), text: String(e.text ?? ""), k });
  }
  if (fresh.length) {
    buf.items = fresh.concat(buf.items);
    if (buf.items.length > CAP) for (const x of buf.items.splice(CAP)) buf.keys.delete(x.k);
  }
  return fresh;
}

/** Mount the logs view into container; returns { update(frame), unmount() }. */
export function mount(container, ctx = {}) {
  let alive = true;
  let mode = "main";
  let nodeFilter = "";
  let paused = false;
  let frozen = null;  // { main: [], all: [] } snapshot while paused
  let lastT = null;
  let nodesKey = "";
  let listAnim = null;
  let rendered = false;
  const buffers = { main: newBuffer(), all: newBuffer() };
  const nodes = new Set();

  /* ---- toolbar */
  const btnMain = el("button", { type: "button", "aria-pressed": "true", "data-tip": "Bỏ lưu lượng khối và nhịp trạng thái" }, "Sự kiện chính");
  const btnAll = el("button", { type: "button", "aria-pressed": "false", "data-tip": "Kèm từng khối được gửi, nhận" }, "Tất cả");
  btnMain.addEventListener("click", () => setMode("main"));
  btnAll.addEventListener("click", () => setMode("all"));
  const nodeSelect = el("select", { class: "select", "aria-label": "Lọc theo nút" }, el("option", { value: "" }, "Tất cả nút"));
  nodeSelect.addEventListener("change", () => {
    nodeFilter = nodeSelect.value;
    render(false);
  });
  const count = el("span", { class: "lg-count num" });
  const pauseIcon = el("span", { style: "display:contents" }, icon("pause", 14));
  const pauseText = el("span", null, "Tạm dừng");
  const pauseBtn = el("button", { class: "btn btn--sm lg-pause", type: "button", "aria-pressed": "false" }, pauseIcon, pauseText);
  pauseBtn.addEventListener("click", () => setPaused(!paused));

  /* ---- list */
  const list = el("ol", { class: "lg-list", "aria-label": "Sự kiện, mới nhất trên cùng" });
  const scroller = el("div", { class: "lg-scroll" }, list);
  const pillCount = el("span", { class: "num" });
  const pill = el("button", { class: "lg-pill", type: "button", hidden: true }, icon("play", 14), pillCount);
  pill.addEventListener("click", () => setPaused(false));
  const emptyTitle = el("div", { class: "empty-title" }, "Chưa có sự kiện");
  const empty = el("div", { class: "empty", hidden: true }, el("div", { class: "empty-icon" }, icon("logs", 20)), emptyTitle);

  container.append(
    el("header", { class: "view-header" }, el("h1", ctx.title || "Nhật ký")),
    el("section", { class: "card lg-card", "aria-label": "Sự kiện" },
      el("div", { class: "card-title lg-bar" },
        el("div", { class: "seg", role: "group", "aria-label": "Loại sự kiện" }, btnMain, btnAll),
        nodeSelect,
        el("span", { class: "spacer" }),
        count, pauseBtn),
      el("div", { class: "card-body lg-body" }, scroller, pill, empty)));

  /* ---- state changes */
  function setMode(next) {
    if (next === mode) return;
    mode = next;
    btnMain.setAttribute("aria-pressed", String(mode === "main"));
    btnAll.setAttribute("aria-pressed", String(mode === "all"));
    render(false);
  }

  function setPaused(on) {
    if (on === paused) return;
    paused = on;
    frozen = on ? { main: buffers.main.items.slice(), all: buffers.all.items.slice() } : null;
    pauseBtn.setAttribute("aria-pressed", String(on));
    setText(pauseText, on ? "Tiếp tục" : "Tạm dừng");
    pauseIcon.replaceChildren(icon(on ? "play" : "pause", 14));
    if (!on) scroller.scrollTop = 0;
    render(!on);
  }

  function visible(items) {
    return nodeFilter ? items.filter((e) => e.node === nodeFilter) : items;
  }

  function renderRow(e) {
    const li = el("li", { class: "lg-row" },
      el("span", { class: "lg-t" }, typeof e.t === "number" ? `${e.t.toFixed(2)} s` : "—"),
      el("span", { class: "lg-node", title: e.node }, e.node),
      el("span", { class: evClass(e.ev), title: e.ev }, e.ev || "—"),
      el("span", { class: "lg-text mono", title: e.text }, shortText(e)));
    return li;
  }

  function render(animate) {
    const source = paused && frozen ? frozen[mode] : buffers[mode].items;
    const items = visible(source);
    const prevFirst = list.firstElementChild;
    const prevTop = scroller.scrollTop;
    syncList(list, items, "k", renderRow);
    setText(count, `${items.length} dòng`);
    const isEmpty = items.length === 0;
    if (empty.hidden !== !isEmpty) empty.hidden = !isEmpty;
    if (isEmpty) setText(emptyTitle, nodeFilter ? `Chưa có sự kiện của ${nodeFilter}` : "Chưa có sự kiện");

    if (paused && frozen) {
      const shown = new Set(items.map((e) => e.k));
      const fresh = visible(buffers[mode].items).filter((e) => !shown.has(e.k)).length;
      if (pill.hidden !== !fresh) pill.hidden = !fresh;
      if (fresh) setText(pillCount, `${fresh}${fresh >= CAP ? "+" : ""} sự kiện mới`);
    } else if (!pill.hidden) {
      pill.hidden = true;
    }

    if (!animate || !rendered || !prevFirst || !prevFirst.isConnected) {
      rendered = true;
      return;
    }
    let added = 0;
    for (let n = list.firstElementChild; n && n !== prevFirst; n = n.nextElementSibling) added++;
    if (!added) return;
    const rowH = prevFirst.offsetHeight || ROW_H;
    if (prevTop > 4) {
      scroller.scrollTop = prevTop + added * rowH;  // keep the rows being read in place
      return;
    }
    if (prefersReducedMotion() || added > 40 || typeof list.animate !== "function") return;
    if (listAnim) listAnim.cancel();
    listAnim = list.animate(
      [{ transform: `translateY(${-added * rowH}px)` }, { transform: "translateY(0)" }],
      { duration: 200, easing: "cubic-bezier(0.2, 0, 0, 1)" },
    );
    let n = list.firstElementChild;
    for (let i = 0; i < added && n; i++, n = n.nextElementSibling) {
      n.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, easing: "ease-out" });
    }
  }

  function syncNodes(f) {
    for (const p of f.peers || []) nodes.add(p.id);
    for (const o of f.origins || []) nodes.add(o.id);
    for (const g of f.gateways || []) nodes.add(g.id);
    if (f.validator && f.validator.id) nodes.add(f.validator.id);
    const ids = sortNodes([...nodes].filter(Boolean));
    const key = ids.join(",");
    if (key === nodesKey) return;
    nodesKey = key;
    const keep = nodeSelect.value;
    nodeSelect.replaceChildren(el("option", { value: "" }, "Tất cả nút"), ...ids.map((id) => el("option", { value: id }, id)));
    nodeSelect.value = ids.includes(keep) ? keep : "";
    if (nodeSelect.value !== nodeFilter) nodeFilter = nodeSelect.value;
  }

  return {
    update(frame) {
      if (!alive || !frame) return;
      if (typeof frame.t === "number") {
        if (lastT !== null && frame.t < lastT - 1) {
          // fleet reset: times restart from 0, old rows would interleave wrongly
          buffers.main = newBuffer();
          buffers.all = newBuffer();
          if (frozen) frozen = { main: [], all: [] };
          rendered = false;
        }
        lastT = frame.t;
      }
      const freshMain = merge(buffers.main, frame.events);
      const freshAll = merge(buffers.all, frame.events_all);
      for (const e of freshMain) nodes.add(e.node);
      for (const e of freshAll) nodes.add(e.node);
      syncNodes(frame);
      const changed = (mode === "main" ? freshMain : freshAll).length > 0;
      if (changed || !rendered) render(true);
    },
    unmount() {
      alive = false;
      if (listAnim) listAnim.cancel();
      listAnim = null;
    },
  };
}
