/**
 * "Thành phần": every component of the fleet on one page, and the full record of the one you pick.
 *
 *   roster   a rack: one row per group (Kho gốc, Phòng A/B/C, Cổng, Kiểm định và trợ lý), one tile per
 *            component with its icon, name, health (dot + word) and one key figure
 *   detail   the picked component:
 *              origin    Raft role and indexes, the chunks it holds, the placement map of a release
 *                        (3 origins × its chunks: who holds which, which two are each chunk's home
 *                        nodes) and the table of its chunks (version, file, chunk #, size, home node)
 *              machine   room and role, versions with chunk progress and where those chunks came from;
 *                        an app host adds the assistant (model, loaded versions, answers served)
 *              gateway   the version it pins, Raft index, answers delivered
 *              validator judge, hold, last verdict;  model: the llama.cpp server and its GGUF
 *
 * Data: GET /api/components (every 1.5 s) and GET /api/components/{id}?version= for the picked one.
 * Health words come from the server (ổn / chậm / mất liên lạc / bị cô lập).
 */
import { el, icon, setText, syncList, injectCSS, versionColor, fmt } from "../core.js";
import { nodeIcon } from "./live/icons.js";

injectCSS("components", `
.v-components { container: cp / inline-size; }
.v-components .cp-layout { display: grid; grid-template-columns: minmax(480px, 600px) minmax(0, 1fr); gap: 16px; align-items: start; }
.v-components .cp-roster { position: sticky; top: 0; }
.v-components .cp-roster .card-body { display: grid; gap: 8px; padding-top: 12px; }
.v-components .cp-group { display: grid; grid-template-columns: 70px minmax(0, 1fr); gap: 8px; align-items: stretch; }
.v-components .cp-glabel { display: flex; flex-direction: column; justify-content: center; gap: 2px; padding: 0 0 0 10px; border-left: 2px solid var(--gcat, var(--border-strong)); min-width: 0; }
.v-components .cp-gname { font-size: var(--fs-md); line-height: var(--lh-md); font-weight: 600; color: var(--text); overflow-wrap: anywhere; }
.v-components .cp-gsub { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); }
.v-components .cp-tiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; min-width: 0; }
.v-components .cp-tile {
  --cat: var(--text-3);
  display: grid; grid-template-rows: auto auto auto; gap: 2px; min-width: 0; padding: 7px 8px 8px;
  border: 1px solid var(--border); border-radius: var(--r-ctl); background: var(--panel);
  color: var(--text); font: inherit; text-align: left; cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease), background-color var(--dur-fast) var(--ease);
}
.v-components .cp-tile:hover { border-color: var(--border-hover); }
.v-components .cp-tile[aria-pressed="true"] { border-color: var(--cat); box-shadow: inset 0 0 0 1px var(--cat); background: color-mix(in srgb, var(--cat) 7%, var(--panel)); }
.v-components .cp-tile-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.v-components .cp-tile-head > svg.fc-tile { width: 18px; height: 18px; flex: none; border-radius: 4px; }
.v-components .cp-tile-name { font-size: var(--fs-md); line-height: 18px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.v-components .cp-tile-mark { display: inline-flex; color: var(--text-3); flex: none; margin-left: auto; }
.v-components .cp-tile-mark svg { width: 13px; height: 13px; }
.v-components .cp-health { display: inline-flex; align-items: center; gap: 6px; min-width: 0; font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); white-space: nowrap; }
.v-components .cp-health .status-dot { --dot: var(--good); }
.v-components .is-slow .cp-health, .v-components .cp-health.is-slow { color: var(--warning); }
.v-components .is-slow .cp-health .status-dot, .v-components .cp-health.is-slow .status-dot { --dot: var(--warning); }
.v-components .is-lost .cp-health, .v-components .cp-health.is-lost { color: var(--critical-ink); }
.v-components .is-lost .cp-health .status-dot, .v-components .cp-health.is-lost .status-dot { --dot: var(--critical); }
.v-components .is-cut .cp-health, .v-components .cp-health.is-cut { color: var(--serious); }
.v-components .is-cut .cp-health .status-dot, .v-components .cp-health.is-cut .status-dot { --dot: var(--serious); }
.v-components .cp-tile.is-lost .cp-tile-head > svg.fc-tile { filter: grayscale(1); opacity: 0.45; }
.v-components .cp-tile-metric { display: flex; align-items: center; gap: 5px; min-width: 0; font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); font-variant-numeric: tabular-nums; }
.v-components .cp-tile-metric > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.v-components .cp-vdot { width: 8px; height: 8px; border-radius: 50%; flex: none; display: inline-block; background: var(--c, var(--v-none)); }
.v-components .cp-roster-note { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); }
.v-components .cp-roster-note.is-error { color: var(--critical-ink); }

/* detail */
.v-components .cp-detail { min-height: 360px; }
.v-components .cp-head { display: grid; grid-template-columns: 40px minmax(0, 1fr) auto; gap: 4px 14px; align-items: center; padding: 16px 16px 14px; border-bottom: 1px solid var(--border); }
.v-components .cp-head > svg.fc-tile { width: 40px; height: 40px; grid-row: 1 / span 2; border-radius: 8px; }
.v-components .cp-head h2 { margin: 0; font-family: var(--font-display); font-size: var(--fs-xl); line-height: var(--lh-xl); font-weight: 600; overflow-wrap: anywhere; }
.v-components .cp-role { font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); overflow-wrap: anywhere; }
.v-components .cp-state { grid-column: 3; grid-row: 1 / span 2; display: flex; flex-direction: column; align-items: flex-end; gap: 2px; text-align: right; }
.v-components .cp-state .cp-health { font-size: var(--fs-base); line-height: var(--lh-lg); font-weight: 600; }
.v-components .cp-state .cp-health .status-dot { width: 10px; height: 10px; }
.v-components .cp-heard { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); }
.v-components .cp-sec { padding: 14px 16px 16px; border-top: 1px solid var(--border); min-width: 0; }
.v-components .cp-sec:first-of-type { border-top: 0; }
.v-components .cp-sec-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; margin-bottom: 10px; }
.v-components .cp-sec-head h3 { margin: 0; font-size: var(--fs-base); line-height: var(--lh-md); font-weight: 600; }
.v-components .cp-sec-head .cp-aside { margin-left: auto; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: var(--fs-sm); color: var(--text-2); }
.v-components .cp-facts { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 12px 20px; margin: 0; }
.v-components .cp-facts > div { min-width: 0; }
.v-components .cp-facts dt { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); }
.v-components .cp-facts dd { margin: 2px 0 0; font-size: var(--fs-base); line-height: var(--lh-lg); font-weight: 600; color: var(--text); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; }
.v-components .cp-facts dd > span { display: inline-flex; align-items: baseline; flex-wrap: wrap; gap: 2px 8px; }
.v-components .cp-facts dd small { font-size: var(--fs-sm); font-weight: 400; color: var(--text-2); }
.v-components .cp-facts dd.is-warn { color: var(--warning); }
.v-components .cp-facts dd.is-bad { color: var(--critical-ink); }
.v-components .cp-note { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); margin: 10px 0 0; max-width: 72ch; }
.v-components .cp-quote { margin: 8px 0 0; padding: 8px 12px; border-left: 2px solid var(--border-strong); font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); max-width: 80ch; }

/* placement map */
.v-components .cp-vseg { display: inline-flex; flex-wrap: wrap; gap: 4px; }
.v-components .cp-vseg button { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 9px; border: 1px solid var(--border-strong); border-radius: var(--r-ctl); background: var(--panel); color: var(--text-2); font: inherit; font-size: var(--fs-sm); cursor: pointer; }
.v-components .cp-vseg button:hover { color: var(--text); border-color: var(--border-hover); }
.v-components .cp-vseg button[aria-pressed="true"] { color: var(--text); background: var(--raised-2); border-color: var(--text-3); font-weight: 600; }
.v-components .cp-map { display: grid; gap: 12px; }
.v-components .cp-band { display: grid; grid-template-columns: 84px repeat(var(--n), minmax(9px, 22px)); column-gap: 3px; row-gap: 4px; align-items: center; }
.v-components .cp-tick { font-family: var(--font-mono); font-size: 11px; line-height: 14px; color: var(--text-3); text-align: center; white-space: nowrap; overflow: visible; }
.v-components .cp-tick.is-col { color: var(--text); font-weight: 600; }
.v-components .cp-olabel { display: flex; align-items: center; gap: 6px; font-size: var(--fs-md); line-height: 18px; color: var(--text-2); white-space: nowrap; min-width: 0; }
.v-components .cp-olabel.is-self { color: var(--text); font-weight: 600; }
.v-components .cp-olabel.is-self::before { content: ""; width: 3px; height: 14px; border-radius: 2px; background: var(--cat-storage); flex: none; }
.v-components .cp-cell { height: 18px; border-radius: 3px; background: var(--raised); }
.v-components .cp-cell.is-held { background: var(--cat-storage); }
.v-components .cp-cell.is-away { background: repeating-linear-gradient(135deg, var(--cat-storage) 0 3px, color-mix(in srgb, var(--cat-storage) 30%, var(--panel)) 3px 6px); }
.v-components .cp-cell.is-missing { background: var(--warning-soft); box-shadow: inset 0 0 0 1.5px var(--warning); }
.v-components .cp-cell.is-unknown { background: repeating-linear-gradient(45deg, var(--raised-2) 0 2px, var(--panel) 2px 5px); }
.v-components .cp-cell.is-col { outline: 2px solid var(--text); outline-offset: 1px; }
.v-components .cp-swatch { display: inline-block; width: 14px; height: 12px; border-radius: 3px; flex: none; }
.v-components .cp-caption { min-height: 20px; margin-top: 8px; font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); overflow-wrap: anywhere; }
.v-components .cp-caption b { color: var(--text); font-weight: 600; }

/* tables */
.v-components .cp-twrap { max-height: 340px; overflow: auto; border: 1px solid var(--border); border-radius: var(--r-ctl); }
.v-components .cp-twrap .table th { position: sticky; top: 0; background: var(--panel); z-index: 1; }
.v-components .cp-twrap .table td { padding: 6px 12px; vertical-align: middle; }
.v-components .cp-ver { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 0 6px; white-space: nowrap; font-weight: 600; }
.v-components .cp-ver .cp-also { flex-basis: 100%; }
/* a path stays on one line (never broken letter by letter); the table scrolls sideways if it must */
.v-components .cp-file { color: var(--text-2); white-space: nowrap; }
.v-components .cp-home { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.v-components .cp-home svg { width: 14px; height: 14px; }
.v-components .cp-home.is-yes { color: var(--good); }
.v-components .cp-home.is-no { color: var(--text-2); }
.v-components .cp-hash { color: var(--text-2); white-space: nowrap; }
.v-components .cp-also { font-size: var(--fs-sm); color: var(--text-2); font-weight: 400; }
.v-components .cp-select { height: 28px; }
.v-components .cp-prog { display: grid; grid-template-columns: minmax(60px, 120px) auto; align-items: center; gap: 8px; white-space: nowrap; }
.v-components .cp-prog .progress { height: 6px; border-radius: 3px; }
.v-components .cp-tags { display: flex; flex-wrap: wrap; gap: 4px; }
.v-components .cp-src { display: flex; height: 8px; min-width: 110px; max-width: 220px; border-radius: 4px; overflow: hidden; background: var(--raised-2); }
.v-components .cp-src > i { display: block; height: 100%; }
.v-components .cp-src-text { margin-top: 4px; font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); }
.v-components .src-origin { background: var(--cat-storage); }
.v-components .src-push { background: var(--cat-compute); }
.v-components .src-room { background: color-mix(in srgb, var(--cat-compute) 50%, var(--panel)); }
.v-components .src-relay { background: var(--cat-network); }
.v-components .src-unknown { background: var(--raised-2); box-shadow: inset 0 0 0 1px var(--border-strong); }
.v-components .cp-empty { padding: 24px 16px; color: var(--text-2); font-size: var(--fs-md); }

@container cp (max-width: 1000px) {
  .v-components .cp-layout { grid-template-columns: minmax(0, 1fr); }
  .v-components .cp-roster { position: static; }
}
@container cp (max-width: 600px) {
  .v-components .cp-group { grid-template-columns: 62px minmax(0, 1fr); gap: 6px; }
  .v-components .cp-tiles { gap: 4px; }
  .v-components .cp-tile { padding: 6px 6px 7px; }
  .v-components .cp-head { grid-template-columns: 40px minmax(0, 1fr); }
  .v-components .cp-state { grid-column: 1 / -1; grid-row: auto; align-items: flex-start; text-align: left; }
  .v-components .cp-col-hash, .v-components .cp-col-file { display: none; }
}
@container cp (max-width: 460px) {
  .v-components .cp-group { grid-template-columns: minmax(0, 1fr); }
  .v-components .cp-glabel { flex-direction: row; justify-content: flex-start; align-items: baseline; gap: 8px; }
  .v-components .cp-tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
`);

const POLL_MS = 1500;
const ICON_KIND = { origin: "origin", machine: "machine", app: "app", gateway: "gateway", validator: "validator", llm: "app" };
const KIND_CAT = { origin: "storage", machine: "compute", app: "app", gateway: "network", validator: "gate", llm: "app" };
const SECTION_CAT = { origins: "storage", gateways: "network", checks: "gate" };
const KIND_WORD = { origin: "Kho gốc", machine: "Máy thường", app: "Máy chạy trợ lý", gateway: "Cổng", validator: "Kiểm định", llm: "Mô hình ngôn ngữ" };
const STATE_WORD = {
  uploaded: "đã tải lên", trial: "đang thử", approved: "đã duyệt", committing: "đang chốt",
  current: "hiện hành", retired: "đã thay", dead: "đã thu hồi",
};
const FLYING = new Set(["uploaded", "trial", "approved", "committing"]);
const HEALTH_COUNT = { ok: "ổn", slow: "chậm", lost: "mất liên lạc", cut: "bị cô lập" };
const HEALTH_BADGE = { ok: "badge--good", slow: "badge--warning", lost: "badge--critical", cut: "badge--serious" };
const SOURCE_WORD = { origin: "kho gốc", push: "trưởng phòng đẩy", room: "máy cùng phòng", relay: "phòng khác", unknown: "chưa ghi nhận" };
const SOURCE_ORDER = ["origin", "push", "room", "relay", "unknown"];

/* Survives tab switches. */
const memory = { sel: "", version: 0, filter: "" };

export function mount(container, ctx = {}) {
  let alive = true;
  let list = null;
  let detail = null;
  let timer = 0;
  let detailSeq = 0;
  let listBusy = false;
  let skeletonFor = "";
  const parts = {};

  const wanted = ctx.params && ctx.params.get ? ctx.params.get("id") : "";
  if (wanted) memory.sel = wanted;

  /* ---- static frame */
  const summary = el("div", { class: "view-actions", "aria-live": "polite" });
  const groupsHost = el("div", { class: "stack", style: { gap: "8px" } });
  const rosterNote = el("p", { class: "cp-roster-note", hidden: true });
  const detailHost = el("section", { class: "card cp-detail", "aria-label": "Chi tiết thành phần" },
    el("div", { class: "cp-empty" }, "Đang tải các thành phần…"));
  container.append(
    el("header", { class: "view-header" }, el("h1", ctx.title || "Thành phần"), summary),
    el("div", { class: "cp-layout" },
      el("section", { class: "card cp-roster", "aria-label": "Các thành phần" },
        el("div", { class: "card-body" }, groupsHost, rosterNote)),
      detailHost));

  /* ---- data */
  async function getJSON(url) {
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) {
      let text = "";
      try { text = (await res.json()).detail || ""; } catch { /* not JSON */ }
      throw new Error(text || `Lỗi ${res.status}`);
    }
    return res.json();
  }

  async function loadList() {
    if (listBusy) return;
    listBusy = true;
    try {
      list = await getJSON("/api/components");
      if (!alive) return;
      rosterNote.hidden = true;
      const fresh = !memory.sel || !list.items[memory.sel];
      if (fresh) memory.sel = defaultPick(list);
      paintRoster();
      paintSummary();
      if (fresh || !detail) loadDetail();
    } catch (err) {
      if (!alive) return;
      rosterNote.hidden = false;
      rosterNote.className = "cp-roster-note is-error";
      setText(rosterNote, `Không tải được danh sách thành phần (${err.message}). Đang thử lại.`);
    } finally {
      listBusy = false;
    }
  }

  async function loadDetail() {
    const id = memory.sel;
    if (!id) return;
    const seq = ++detailSeq;
    try {
      const data = await getJSON(`/api/components/${encodeURIComponent(id)}?version=${memory.version || 0}`);
      if (!alive || seq !== detailSeq || id !== memory.sel) return;
      detail = data;
      paintDetail();
    } catch (err) {
      if (!alive || seq !== detailSeq) return;
      if (!detail || detail.item.id !== id) {
        detailHost.replaceChildren(el("div", { class: "cp-empty" }, `Không tải được ${id}: ${err.message}`));
        skeletonFor = "";
      }
    }
  }

  async function tick() {
    timer = 0;
    if (!alive) return;
    if (!document.hidden) await Promise.all([loadList(), loadDetail()]);
    if (alive) timer = setTimeout(tick, POLL_MS);
  }

  function pick(id) {
    if (id === memory.sel) return;
    memory.sel = id;
    memory.version = 0;
    memory.filter = "";
    detail = null;
    paintRoster();
    detailHost.replaceChildren(el("div", { class: "cp-empty" }, `Đang tải ${id}…`));
    skeletonFor = "";
    loadDetail();
  }

  /* ---- roster */
  function paintSummary() {
    const counts = list.counts || {};
    const nodes = ["ok", "slow", "lost", "cut"].filter((s) => counts[s])
      .map((s) => el("span", { class: ["badge", HEALTH_BADGE[s]] }, `${counts[s]} ${HEALTH_COUNT[s]}`));
    if (list.mode === "sim") nodes.unshift(el("span", { class: "sim-note" }, icon("info", 12), "Dữ liệu mô phỏng"));
    const key = JSON.stringify([counts, list.mode]);
    if (summary._k !== key) { summary._k = key; summary.replaceChildren(...nodes); }
  }

  function paintRoster() {
    if (!list) return;
    syncList(groupsHost, list.sections, "id", (section) => {
      const tiles = el("div", { class: "cp-tiles", role: "group", "aria-label": section.title });
      const node = el("div", { class: "cp-group" },
        el("div", { class: "cp-glabel" }, el("span", { class: "cp-gname" }), el("span", { class: "cp-gsub" })),
        tiles);
      node._tiles = tiles;
      return node;
    }, (node, section) => {
      const cat = section.id.startsWith("room:") ? "compute" : SECTION_CAT[section.id] || "compute";
      node.style.setProperty("--gcat", `var(--cat-${cat})`);
      setText(node.querySelector(".cp-gname"), section.title);
      const sub = node.querySelector(".cp-gsub");
      setText(sub, section.trial ? "Phòng thử" : "");
      sub.hidden = !section.trial;
      syncList(node._tiles, section.items.map((id) => list.items[id]).filter(Boolean), "id", renderTile, updateTile);
    });
  }

  function renderTile(item) {
    const b = el("button", { class: "cp-tile", type: "button", "aria-pressed": "false" });
    b.addEventListener("click", () => pick(b._id));
    return b;
  }

  function updateTile(b, item) {
    b._id = item.id;
    const selected = item.id === memory.sel;
    const h = item.health || {};
    const key = JSON.stringify([item, selected]);
    if (b._k === key) return;
    b._k = key;
    b.setAttribute("aria-pressed", String(selected));
    b.className = `cp-tile cat--${KIND_CAT[item.kind] || "compute"} is-${h.state || "lost"}`;
    const lead = (item.badges || []).find((x) => x === "Leader Raft" || x === "Trưởng phòng");
    const quarantined = (item.badges || []).includes("Cách ly");
    b.setAttribute("aria-label", [item.name, KIND_WORD[item.kind], ...(item.badges || []), h.word,
      item.version ? `v${item.version}` : "", item.metric].filter(Boolean).join(", "));
    b.title = h.why ? `${h.word}: ${h.why}` : "";
    b.replaceChildren(
      el("span", { class: "cp-tile-head" }, nodeIcon(ICON_KIND[item.kind] || "machine", 18),
        el("span", { class: "cp-tile-name" }, item.name),
        lead ? el("span", { class: "cp-tile-mark", title: lead }, icon("crown", 13)) : null,
        quarantined ? el("span", { class: "cp-tile-mark", title: "Bị Raft cách ly" }, icon("lock", 13)) : null),
      el("span", { class: "cp-health" }, el("i", { class: "status-dot", "aria-hidden": "true" }), h.word || "—"),
      el("span", { class: "cp-tile-metric" },
        item.version ? el("i", { class: "cp-vdot", style: { "--c": versionColor(item.version) }, "aria-hidden": "true" }) : null,
        el("span", null, [item.version ? `v${item.version}` : "", item.metric].filter(Boolean).join(" "))));
  }

  /* ---- detail */
  function paintDetail() {
    if (!detail) return;
    const item = detail.item;
    const kind = item.kind;
    const sk = `${item.id}|${kind}`;
    if (skeletonFor !== sk) {
      skeletonFor = sk;
      for (const k of Object.keys(parts)) delete parts[k];
      parts.head = el("header", { class: "cp-head" });
      parts.facts = el("dl", { class: "cp-facts" });
      const nodes = [parts.head, el("div", { class: "cp-sec" }, parts.facts)];
      if (kind === "origin") nodes.push(...originSkeleton());
      if (kind === "machine" || kind === "app") nodes.push(...machineSkeleton(kind === "app"));
      if (kind === "validator") { parts.extra = el("div", { class: "cp-sec" }); nodes.push(parts.extra); }
      if (kind === "llm") { parts.extra = el("div", { class: "cp-sec" }); nodes.push(parts.extra); }
      detailHost.replaceChildren(...nodes);
    }
    paintHead(item);
    if (kind === "origin") paintOrigin(detail.origin);
    else if (kind === "machine" || kind === "app") paintMachine(detail.machine);
    else if (kind === "gateway") paintGateway(detail.gateway);
    else if (kind === "validator") paintValidator(detail.validator);
    else if (kind === "llm") paintLlm(detail.llm);
  }

  function paintHead(item) {
    const h = item.health || {};
    const role = roleLine(item, detail);
    const key = JSON.stringify([item, role]);
    if (parts.head._k === key) return;
    parts.head._k = key;
    const heard = h.state === "cut" ? cap(h.why) : h.age_s === null || h.age_s === undefined ? (h.why || "Chưa nghe thấy")
      : `Nghe lần cuối ${ago(h.age_s)}${h.rtt_ms !== null && h.rtt_ms !== undefined ? `, trả lời trong ${h.rtt_ms} ms` : ""}`;
    parts.head.className = `cp-head cat--${KIND_CAT[item.kind] || "compute"}`;
    parts.head.replaceChildren(
      nodeIcon(ICON_KIND[item.kind] || "machine", 40),
      el("h2", null, item.name),
      el("div", { class: "cp-role" }, role),
      el("div", { class: "cp-state" },
        el("span", { class: ["cp-health", `is-${h.state}`] }, el("i", { class: "status-dot", "aria-hidden": "true" }), h.word || "—"),
        el("span", { class: "cp-heard" }, h.state !== "ok" && h.why && h.state !== "cut" ? `${cap(h.why)}. ${heard}` : heard)));
  }

  function facts(rows) {
    const key = JSON.stringify(rows.map((r) => [r[0], typeof r[1] === "object" && r[1] ? r[1].textContent : r[1], r[2]]));
    if (parts.facts._k === key) return;
    parts.facts._k = key;
    parts.facts.replaceChildren(...rows.filter(Boolean).map(([dt, dd, tone]) =>
      el("div", null, el("dt", null, dt), el("dd", { class: tone ? `is-${tone}` : null }, dd ?? "—"))));
  }

  /* origin */
  function originSkeleton() {
    parts.vseg = el("div", { class: "cp-vseg", role: "group", "aria-label": "Phiên bản của bản đồ" });
    parts.mapTitle = el("h3");
    parts.map = el("div", { class: "cp-map" });
    parts.caption = el("div", { class: "cp-caption" });
    parts.legend = el("div", { class: "legend", style: { marginTop: "10px" } },
      legendItem("is-held", "Có khối, ở node nhà"),
      legendItem("is-away", "Có khối, ngoài node nhà"),
      legendItem("is-missing", "Node nhà nhưng chưa có"),
      legendItem("", "Không giữ"),
      legendItem("is-unknown", "Chưa đọc được"));
    parts.filter = el("select", { class: "select cp-select", "aria-label": "Lọc theo phiên bản" });
    parts.filter.addEventListener("change", () => { memory.filter = parts.filter.value; paintOrigin(detail.origin, true); });
    parts.count = el("span");
    parts.tbody = el("tbody");
    parts.tableTitle = el("h3");
    parts.scope = el("p", { class: "cp-note" });
    parts.map.addEventListener("mouseover", (e) => hoverCell(e.target));
    parts.map.addEventListener("mouseleave", () => hoverCell(null));
    return [
      el("div", { class: "cp-sec" },
        el("div", { class: "cp-sec-head" }, parts.mapTitle, el("div", { class: "cp-aside" }, parts.vseg)),
        parts.map, parts.caption, parts.legend),
      el("div", { class: "cp-sec" },
        el("div", { class: "cp-sec-head" }, parts.tableTitle, el("div", { class: "cp-aside" }, parts.count, parts.filter)),
        el("div", { class: "cp-twrap" },
          el("table", { class: "table" },
            el("thead", null, el("tr", null,
              el("th", null, "Phiên bản"), el("th", { class: "cp-col-file" }, "File"), el("th", { class: "num" }, "Khối #"),
              el("th", { class: "num" }, "Kích thước"), el("th", null, "Node nhà"), el("th", { class: "cp-col-hash" }, "Mã băm"))),
            parts.tbody)),
        parts.scope),
    ];
  }

  function legendItem(cls, text) {
    return el("span", { class: "legend-item" }, el("i", { class: ["cp-cell", "cp-swatch", cls], "aria-hidden": "true" }), text);
  }

  function paintOrigin(o, forceTable = false) {
    if (!o) return;
    const f = o.facts || {};
    const inv = o.inventory || {};
    const live = detail.mode === "live";
    facts([
      ["Vai trò Raft", f.role === "leader" ? "Leader" : f.role === "follower" ? "Follower" : f.role === "candidate" ? "Ứng viên" : "Không trả lời", f.alive ? null : "bad"],
      ["Nhiệm kỳ", f.term ?? "—"],
      [live ? "Đã áp dụng tới" : "Đã chốt tới", f.commit !== null && f.commit !== undefined ? `#${f.commit}` : "—"],
      ...(!live && f.applied !== null && f.applied !== undefined ? [["Đã áp dụng tới", `#${f.applied}`]] : []),
      ["Khối đang giữ", inv.chunks === null || inv.chunks === undefined ? "Chưa đọc được" : `${inv.chunks} khối`, inv.chunks === null ? "warn" : null],
      ["Dung lượng", inv.bytes === null || inv.bytes === undefined ? "—" : fmt.bytes(inv.bytes)],
      ["Là node nhà của", inv.home === null || inv.home === undefined ? "—" : `${inv.home} khối`],
      ["Ngoài node nhà", inv.away === null || inv.away === undefined ? "—" : `${inv.away} khối`, inv.away ? "warn" : null],
      ["Node nhà còn thiếu", inv.missing_home === null || inv.missing_home === undefined ? "—" : `${inv.missing_home} khối`, inv.missing_home ? "bad" : null],
    ]);

    // version buttons of the placement map
    const versions = o.versions || [];
    const pl = o.placement;
    const vkey = JSON.stringify([versions, pl && pl.version]);
    if (parts.vseg._k !== vkey) {
      parts.vseg._k = vkey;
      parts.vseg.replaceChildren(...versions.slice(0, 8).map((v) => el("button", {
        type: "button", "aria-pressed": String(!!pl && pl.version === v.version),
        title: v.state ? STATE_WORD[v.state] || v.state : "",
        onclick: () => { memory.version = v.version; loadDetail(); },
      }, el("i", { class: "cp-vdot", style: { "--c": versionColor(v.version) }, "aria-hidden": "true" }), v.label)));
      parts.vseg.hidden = versions.length < 2;
    }
    setText(parts.mapTitle, pl ? `Khối của ${pl.label} trên 3 kho gốc` : "Vị trí khối");
    paintMap(o, pl);

    // chunk table
    const filterOptions = [["", pl ? `${pl.label}${pl.state ? ` (${STATE_WORD[pl.state] || pl.state})` : ""}` : "Bản đang xem"],
      ...versions.filter((v) => !pl || v.version !== pl.version).map((v) => [String(v.version), `${v.label}${v.state ? ` (${STATE_WORD[v.state] || v.state})` : ""}`]),
      ["all", "Mọi bản"]];
    const fkey = JSON.stringify(filterOptions);
    if (parts.filter._k !== fkey) {
      parts.filter._k = fkey;
      parts.filter.replaceChildren(...filterOptions.map(([value, text]) => el("option", { value }, text)));
    }
    if ([...parts.filter.options].some((op) => op.value === memory.filter)) parts.filter.value = memory.filter;
    else { memory.filter = ""; parts.filter.value = ""; }
    const want = memory.filter === "all" ? 0 : memory.filter ? Number(memory.filter) : pl ? pl.version : 0;
    const rows = [];
    for (const r of o.rows || []) {
      const use = want ? (r.uses || []).find((u) => u.version === want) : (r.uses || [])[0];
      if (!use) continue;
      rows.push({ r, use });
    }
    rows.sort((a, b) => (want ? 0 : a.use.version - b.use.version) || a.use.index - b.use.index);
    const tkey = JSON.stringify([want, rows.map((x) => [x.r.hash, x.r.home, x.use.index, x.use.version]), detail.item.id]);
    setText(parts.tableTitle, `Khối đang nằm trên ${detail.item.name}`);
    const total = rows.reduce((s, x) => s + (x.r.bytes || 0), 0);
    setText(parts.count, rows.length ? `${rows.length} khối, ${fmt.bytes(total)}` : "");
    if (parts.tbody._k !== tkey || forceTable) {
      parts.tbody._k = tkey;
      if (inv.chunks === null || inv.chunks === undefined) {
        parts.tbody.replaceChildren(el("tr", null, el("td", { colspan: "6", class: "cp-empty" },
          live ? "Chưa đọc được kho của node này: nó không trả lời câu hỏi khối nào đang có." : "Chưa đọc được kho của node này.")));
      } else if (!rows.length) {
        parts.tbody.replaceChildren(el("tr", null, el("td", { colspan: "6", class: "cp-empty" },
          want ? `Node này không giữ khối nào của v${want}.` : "Node này chưa giữ khối nào của các bản đã biết.")));
      } else {
        parts.tbody.replaceChildren(...rows.map(({ r, use }) => {
          const others = (r.uses || []).filter((u) => u.version !== use.version).map((u) => `v${u.version}`);
          return el("tr", null,
            el("td", null, el("span", { class: "cp-ver" }, el("i", { class: "cp-vdot", style: { "--c": versionColor(use.version) }, "aria-hidden": "true" }),
              `v${use.version}`, others.length ? el("span", { class: "cp-also" }, `cũng ở ${others.join(", ")}`) : null)),
            el("td", { class: "cp-col-file" }, el("span", { class: "cp-file" }, use.file || "—")),
            el("td", { class: "num mono" }, String(use.index)),
            el("td", { class: "num" }, fmt.bytes(r.bytes)),
            el("td", null, r.home
              ? el("span", { class: "cp-home is-yes" }, icon("check", 14), "Có")
              : el("span", { class: "cp-home is-no", title: "Node nhà của khối này không trả lời lúc tải lên, nên bản sao rơi sang đây" }, "Không")),
            el("td", { class: "cp-col-hash" }, el("span", { class: "mono cp-hash", title: r.hash }, r.hash.slice(0, 12))));
        }));
      }
    }
    const asOf = inv.as_of ? new Date(inv.as_of).toLocaleTimeString("vi-VN") : "";
    setText(parts.scope, live
      ? `Đếm bằng cách hỏi node này có những khối nào của các bản Raft còn giữ${asOf ? `, lần cuối lúc ${asOf}` : ""}. Node nhà của một khối là 2 kho gốc đầu tiên theo mã băm của nó; khi tải lên, khối nằm ở đó.`
      : "Đọc thẳng kho khối của node (mô phỏng). Node nhà của một khối là 2 kho gốc đầu tiên theo mã băm của nó; khi tải lên, khối nằm ở đó.");
  }

  function paintMap(o, pl) {
    const width = parts.map.clientWidth || 600;
    if (!pl) {
      const key = "none";
      if (parts.map._k !== key) { parts.map._k = key; parts.map.replaceChildren(el("div", { class: "cp-empty" }, "Chưa có phiên bản nào: phát hành bản đầu tiên ở màn hình Hệ thống.")); }
      setText(parts.caption, "");
      return;
    }
    const per = Math.max(8, Math.min(64, Math.floor((width - 87) / 15)));
    const key = JSON.stringify([pl.version, pl.known, pl.chunks.map((c) => c.held), per, detail.item.id]);
    if (parts.map._k === key) return;
    parts.map._k = key;
    parts.map._pl = pl;
    const self = detail.item.id;
    const bands = [];
    for (let start = 0; start < pl.chunks.length; start += per) {
      const slice = pl.chunks.slice(start, start + per);
      const band = el("div", { class: "cp-band", style: { "--n": String(slice.length) } });
      band.append(el("span", { "aria-hidden": "true" }));
      const step = per > 32 ? 10 : 5;
      for (const c of slice) {
        band.append(el("span", { class: "cp-tick", "data-col": String(c.index), "aria-hidden": "true" },
          c.index % step === 0 || slice.length <= 12 ? String(c.index) : ""));
      }
      for (const origin of pl.origins) {
        const known = pl.known.includes(origin);
        band.append(el("span", { class: ["cp-olabel", origin === self && "is-self"] }, origin));
        for (const c of slice) {
          const held = c.held.includes(origin);
          const home = c.home.includes(origin);
          const cls = !known ? "is-unknown" : held && home ? "is-held" : held ? "is-away" : home ? "is-missing" : "";
          band.append(el("span", { class: ["cp-cell", cls], "data-col": String(c.index), "data-origin": origin }));
        }
      }
      bands.push(band);
    }
    const missing = pl.chunks.filter((c) => c.home.some((h) => pl.known.includes(h) && !c.held.includes(h))).length;
    const short = pl.chunks.filter((c) => c.held.length < 2).length;
    parts.map.setAttribute("role", "img");
    parts.map.setAttribute("aria-label", `${pl.label}: ${pl.chunks.length} khối. ` +
      pl.origins.map((og) => `${og} giữ ${pl.chunks.filter((c) => c.held.includes(og)).length}`).join(", ") +
      (short ? `. ${short} khối có ít hơn 2 bản.` : ". Mọi khối đều có ít nhất 2 bản."));
    parts.map.replaceChildren(...bands);
    const extra = pl.chunks.filter((c) => c.held.some((h) => !c.home.includes(h))).length;
    parts.map._summary = `${pl.chunks.length} khối. ` + (short
      ? `${short} khối đang có ít hơn 2 bản sao.`
      : missing ? `Mọi khối đều có ít nhất 2 bản; ${missing} khối chưa nằm đủ ở node nhà.` : "Mọi khối nằm đúng trên 2 node nhà của nó.") +
      (extra ? ` ${extra} khối có thêm bản ngoài node nhà: kho gốc chép bù khi một node nhà không liên lạc được.` : "");
    hoverCell(null);
  }

  function hoverCell(target) {
    const map = parts.map;
    if (!map) return;
    const col = target && target.dataset ? target.dataset.col : undefined;
    for (const n of map.querySelectorAll(".is-col")) n.classList.remove("is-col");
    const pl = map._pl;
    if (col === undefined || !pl) {
      setText(parts.caption, map._summary || "");
      return;
    }
    for (const n of map.querySelectorAll(`[data-col="${col}"]`)) n.classList.add("is-col");
    const c = pl.chunks[Number(col)];
    if (!c) return;
    parts.caption.replaceChildren(
      el("b", null, `Khối #${c.index}`), ` của ${c.file || "gói"}, ${fmt.bytes(c.bytes)}. Node nhà: ${c.home.join(", ")}. Đang nằm trên: ${c.held.length ? c.held.join(", ") : "chưa node nào"}.`);
  }

  /* machine */
  function machineSkeleton(app) {
    parts.vbody = el("tbody");
    const out = [el("div", { class: "cp-sec" },
      el("div", { class: "cp-sec-head" }, el("h3", null, "Các phiên bản trên máy")),
      el("div", { class: "cp-twrap", style: { maxHeight: "none" } },
        el("table", { class: "table" },
          el("thead", null, el("tr", null, el("th", null, "Phiên bản"), el("th", null, "Khối đã có"), el("th", null, "Trạng thái"), el("th", null, "Khối lấy từ"))),
          parts.vbody)))];
    if (app) {
      parts.appFacts = el("dl", { class: "cp-facts" });
      parts.appNote = el("p", { class: "cp-note" });
      out.push(el("div", { class: "cp-sec" }, el("div", { class: "cp-sec-head" }, el("h3", null, "Trợ lý trên máy này")), parts.appFacts, parts.appNote));
    }
    return out;
  }

  function paintMachine(m) {
    if (!m) return;
    const f = m.facts || {};
    const roles = [f.room_leader ? "Trưởng phòng" : "Máy thường", f.app ? "chạy trợ lý" : ""].filter(Boolean).join(", ");
    facts([
      ["Phòng", el("span", null, `Phòng ${f.room}`, f.trial_room ? el("small", null, "phòng thử") : null)],
      ["Vai trò", roles],
      ["Bản đang chạy", f.active ? verNode(f.active) : "Chưa có"],
      ["Theo trưởng phòng", f.follows || "—"],
      ["Trạng thái Raft đã thấy", f.view_index !== null && f.view_index !== undefined ? `#${f.view_index}` : f.assign_index ? `#${f.assign_index}` : "—"],
      ["Thu hồi đã biết", f.dead && f.dead.length ? f.dead.map((v) => `v${v}`).join(", ") : "Không có"],
      ["Cách ly", f.quarantined ? "Có, Raft đã cách ly máy" : "Không", f.quarantined ? "bad" : null],
      ["Mạng", f.cut ? "Bị cắt" : "Bình thường", f.cut ? "warn" : null],
    ]);
    const key = JSON.stringify(m.versions);
    if (parts.vbody._k !== key) {
      parts.vbody._k = key;
      parts.vbody.replaceChildren(...(m.versions.length ? m.versions.map((v) => {
        const tags = [];
        if (v.active) tags.push(el("span", { class: "badge badge--good" }, "Đang chạy"));
        if (v.loaded && !v.active) tags.push(el("span", { class: "badge" }, "Đã nạp"));
        if (v.dead) tags.push(el("span", { class: "badge badge--critical" }, "Đã thu hồi"));
        if (!tags.length && v.complete) tags.push(el("span", { class: "badge" }, FLYING.has(v.state) ? "Đủ khối, chờ chốt" : "Còn giữ khối"));
        if (!tags.length) tags.push(el("span", { class: "badge badge--accent" }, "Đang tải"));
        const p = v.total ? Math.min(1, (v.have || 0) / v.total) : 0;
        return el("tr", null,
          el("td", null, el("span", { class: "cp-ver" }, el("i", { class: "cp-vdot", style: { "--c": versionColor(v.version) }, "aria-hidden": "true" }), v.label),
            v.state ? el("div", { class: "cp-also" }, STATE_WORD[v.state] || v.state) : null),
          el("td", null, el("div", { class: "cp-prog" },
            el("div", { class: "progress", style: { "--p": String(p), "--c": v.complete ? "var(--good)" : "var(--cat-compute)" }, role: "progressbar",
              "aria-valuemin": "0", "aria-valuemax": String(v.total || 0), "aria-valuenow": String(v.have || 0) }, el("span")),
            el("span", { class: "num" }, v.total ? `${v.have ?? "?"}/${v.total}` : "—"))),
          el("td", null, el("div", { class: "cp-tags" }, tags)),
          el("td", null, sourcesNode(v)));
      }) : [el("tr", null, el("td", { colspan: "4", class: "cp-empty" }, "Máy chưa biết phiên bản nào."))]));
    }
    if (m.app && parts.appFacts) {
      const a = m.app;
      const last = a.last_event;
      const lastText = !last ? "Chưa có" : last.ev === "app_load_failed" ? `Nạp v${last.version} lỗi` : last.ev === "app_unload" ? `Gỡ v${last.version}` : `Nạp v${last.version}`;
      const model = a.model;
      const modelName = a.engine === "llama.cpp" && model ? model.name : a.engine === "mock" && detail.mode === "sim" ? "Trợ lý giả lập" : a.engine === "mock" ? "Trợ lý giả lập" : "—";
      const appKey = JSON.stringify([a, modelName]);
      if (parts.appFacts._k !== appKey) {
        parts.appFacts._k = appKey;
        parts.appFacts.replaceChildren(...[
          ["Mô hình", modelName],
          ["Cách chạy", a.engine_word || "—"],
          ["Đã nạp", a.loaded && a.loaded.length ? a.loaded.map((v) => `v${v}`).join(", ") : "Chưa nạp bản nào"],
          ["Câu trả lời cho khách", fmt.num(a.answers ? a.answers.user : 0)],
          ["Câu trả lời ở phòng thử", fmt.num(a.answers ? a.answers.shadow : 0)],
          ["Lần nạp gần nhất", lastText, last && last.ev === "app_load_failed" ? "bad" : null],
        ].map(([dt, dd, tone]) => el("div", null, el("dt", null, dt), el("dd", { class: tone ? `is-${tone}` : null }, dd))));
        setText(parts.appNote, last && last.error ? `Lỗi: ${last.error}` : a.engine === "llama.cpp" && model
          ? `Máy hỏi máy chủ llama.cpp dùng chung (${[model.size_label, model.quant].filter(Boolean).join(", ") || model.file || "GGUF"}); gói phát hành mang lời nhắc, bảng giá và lớp tinh chỉnh.`
          : detail.mode === "sim" ? "Trong mô phỏng, trợ lý trả lời theo luật từ lời nhắc và bảng giá của bản đã nạp." : "Không gọi được máy chủ mô hình, nên máy dùng trợ lý giả lập nếu không đặt LLAMA_URL.");
      }
    }
  }

  function sourcesNode(v) {
    const s = v.sources || {};
    const total = SOURCE_ORDER.reduce((n, k) => n + (s[k] || 0), 0);
    if (!total) return el("span", { class: "faint" }, "—");
    const bar = el("div", { class: "cp-src", role: "img", "aria-label": sourceText(v) },
      SOURCE_ORDER.filter((k) => s[k]).map((k) => el("i", { class: `src-${k}`, style: { flexGrow: String(s[k]) }, title: `${cap(SOURCE_WORD[k])}: ${s[k]}` })));
    return el("div", null, bar, el("div", { class: "cp-src-text" }, sourceText(v)));
  }

  function sourceText(v) {
    const s = v.sources || {};
    return SOURCE_ORDER.filter((k) => s[k]).map((k) => {
      let t = `${SOURCE_WORD[k]} ${s[k]}`;
      if (k === "origin") {
        const per = Object.entries(v.origins || {}).filter(([o]) => o !== "?").map(([o, n]) => `${o}: ${n}`);
        if (per.length) t += ` (${per.join(", ")})`;
      }
      return t;
    }).join(", ").replace(/^./, (c) => c.toUpperCase());
  }

  /* gateway, validator, model */
  function paintGateway(g) {
    if (!g) return;
    facts([
      ["Bản hiện hành đang ghim", g.current ? verNode(g.current) : "Chưa có"],
      ["Chỉ số Raft đã ghim", g.current_index ? `#${g.current_index}` : "—"],
      ["Bản đang thử", g.trial ? verNode(g.trial) : "Không có"],
      ["Câu trả lời đã giao", fmt.num(g.delivered ?? 0)],
      ["Câu nhân đôi sang phòng thử", fmt.num(g.mirrored ?? 0)],
      ...(g.ready !== undefined && g.ready !== null ? [["Máy trợ lý sẵn sàng", String(g.ready)]] : []),
      ["Mạng", g.cut ? "Bị cô lập" : "Bình thường", g.cut ? "warn" : null],
    ]);
  }

  function paintValidator(v) {
    if (!v) return;
    const hold = v.hold || {};
    const lv = v.last_verdict;
    facts([
      ["Giám khảo", el("span", null, v.judge_kind === "rules" ? "Bộ luật" : v.judge_kind === "claude" ? "Claude" : v.judge_kind === "sim" ? "Mô phỏng" : v.judge_kind || "—",
        v.judge ? el("small", null, v.judge) : null)],
      ["Dừng sau giám khảo", hold.waiting ? `Đang giữ phán quyết v${hold.waiting.version}` : hold.on ? "Bật" : "Tắt", hold.waiting ? "warn" : null],
      ["Phán quyết gần nhất", lv ? `${lv.label} ${lv.verdict === "pass" ? "đạt" : "trượt"}${lv.of ? ` ${lv.passed}/${lv.of}` : ""}` : "Chưa chấm bản nào", lv && lv.verdict !== "pass" ? "bad" : null],
      ["Bản đang ở phòng thử", v.in_trial ? verNode(v.in_trial) : "Không có"],
      ["Mạng tới giám khảo", v.blocked ? "Bị chặn" : v.remote ? "Bình thường" : "Không cần mạng", v.blocked ? "warn" : null],
      ["Ký phán quyết", v.signs ? "Có khóa validator" : "Không có khóa", v.signs ? null : "bad"],
    ]);
    const errors = Object.entries(v.errors || {});
    const key = JSON.stringify([lv, errors]);
    if (parts.extra._k === key) return;
    parts.extra._k = key;
    parts.extra.replaceChildren(
      el("div", { class: "cp-sec-head" }, el("h3", null, "Lý do của phán quyết gần nhất")),
      lv && lv.reason ? el("blockquote", { class: "cp-quote" }, lv.reason) : el("p", { class: "cp-note" }, "Chưa có phán quyết."),
      ...errors.map(([ver, text]) => el("p", { class: "cp-note" }, `Lỗi khi chấm v${ver}: ${text}`)));
  }

  function paintLlm(m) {
    if (!m) return;
    const model = m.model || {};
    const sim = detail.mode === "sim";
    const hosts = list ? Object.values(list.items).filter((i) => i.kind === "app").map((i) => i.id) : [];
    const shared = `${hosts.length} máy dùng chung 1 tiến trình llama (giả lập)`;
    facts(sim ? [
      ["Mô hình", "Trợ lý giả lập"],
      ["Cách chạy", m.engine_word || "Mô phỏng"],
      ["Dùng bởi", hosts.join(", ") || "—"],
    ] : [
      ["Dùng chung", hosts.length ? shared : "—"],
      ["Mô hình", model.name || "Không rõ"],
      ["Kích cỡ", [model.size_label, model.params ? `${fmt.num(model.params / 1e9, 2)} tỷ tham số` : ""].filter(Boolean).join(", ") || "—"],
      ["Lượng tử hoá", model.quant || "—"],
      ["Tệp", model.file ? el("span", null, model.file, model.bytes ? el("small", null, fmt.bytes(model.bytes)) : null) : "—"],
      ["Ngữ cảnh", model.context ? `${fmt.num(model.context)} token` : "—"],
      ["Địa chỉ", m.url || "—"],
      ["Liên lạc", m.reachable ? "Được" : "Không gọi được", m.reachable ? null : "bad"],
      ["Luồng song song (slot)", Number.isFinite(m.slots) ? String(m.slots) : "—"],
      ["Dùng bởi", hosts.join(", ") || "—"],
    ]);
    const text = sim
      ? "Mô phỏng không chạy mô hình thật: mỗi máy chạy trợ lý trả lời theo luật từ lời nhắc và bảng giá của bản đã nạp."
      : m.reachable
        ? `${hosts.length ? `${shared}: ` : ""}một máy chủ llama.cpp dùng chung cho các máy chạy trợ lý, thay cho mô hình riêng trên từng máy${Number.isFinite(m.slots) ? ` (${m.slots} câu một lúc)` : ""}; FleetCast chỉ phát lời nhắc, bảng giá và lớp tinh chỉnh, còn tệp GGUF nằm sẵn trên máy chủ.${model.name && model.name !== model.file ? "" : " Tên mô hình lấy từ tên tệp vì dashboard không đọc được phần đầu GGUF (đặt FLEETCAST_MODEL_FILE để đọc)."}`
        : `Không gọi được ${m.url || "máy chủ mô hình"}${m.error ? ` (${m.error})` : ""}. Chạy cụm với profile llm để dùng mô hình thật; không có nó, máy chạy trợ lý dùng trợ lý giả lập.`;
    const key = text;
    if (parts.extra._k === key) return;
    parts.extra._k = key;
    parts.extra.replaceChildren(el("p", { class: "cp-note", style: { marginTop: "0" } }, text));
  }

  function roleLine(item, d) {
    if (item.kind === "origin") {
      const f = d.origin && d.origin.facts;
      return `Kho gốc, ${f && f.leader ? "leader Raft" : f && f.role === "follower" ? "follower Raft" : "không rõ vai trò Raft"}`;
    }
    if (item.kind === "machine" || item.kind === "app") {
      const f = d.machine && d.machine.facts;
      if (!f) return KIND_WORD[item.kind];
      return [`Phòng ${f.room}`, f.room_leader ? "trưởng phòng" : "máy thường", f.app ? "chạy trợ lý" : ""].filter(Boolean).join(", ");
    }
    if (item.kind === "gateway") return "Cổng: ghim mỗi câu hỏi vào bản hiện hành và chỉ số Raft";
    if (item.kind === "validator") return "Kiểm định: chấm bản ở phòng thử, ký phán quyết gửi Raft";
    return d.mode === "sim" ? "Mô hình ngôn ngữ (mô phỏng)" : "Mô hình ngôn ngữ của trợ lý";
  }

  function verNode(v) {
    return el("span", { class: "cp-ver" }, el("i", { class: "cp-vdot", style: { "--c": versionColor(v) }, "aria-hidden": "true" }), `v${v}`);
  }

  /* ---- resize: the placement map re-bands to the pane width */
  let ro = null;
  if (typeof ResizeObserver === "function") {
    let lastW = 0;
    ro = new ResizeObserver((entries) => {
      const w = Math.round(entries[0].contentRect.width);
      if (Math.abs(w - lastW) < 15) return;
      lastW = w;
      if (detail && detail.origin && parts.map) { parts.map._k = ""; paintMap(detail.origin, detail.origin.placement); }
    });
    ro.observe(detailHost);
  }

  const onVisible = () => {
    if (document.hidden || !alive) return;
    if (timer) clearTimeout(timer);
    tick();
  };
  document.addEventListener("visibilitychange", onVisible);
  tick();

  return {
    update() { /* the page polls its own endpoints (they read the origins' chunk stores) */ },
    unmount() {
      alive = false;
      if (timer) clearTimeout(timer);
      timer = 0;
      if (ro) ro.disconnect();
      document.removeEventListener("visibilitychange", onVisible);
    },
  };
}

function defaultPick(list) {
  const leader = list.leader && list.items[list.leader] ? list.leader : "";
  if (leader) return leader;
  const first = (list.sections || []).find((s) => s.items.length);
  return first ? first.items[0] : "";
}

function ago(s) {
  if (s === null || s === undefined) return "—";
  if (s < 1) return "vừa xong";
  if (s < 60) return `${fmt.num(s, s < 10 ? 1 : 0)} s trước`;
  if (s < 3600) return `${Math.floor(s / 60)} ph trước`;
  return `${Math.floor(s / 3600)} giờ trước`;
}

function cap(t) {
  return t ? t[0].toUpperCase() + t.slice(1) : t;
}
