/**
 * "Bất biến": eight status tiles I1–I8 (frame.invariants.items) with checked / violation counts, a
 * violations list (only while there are any, newest first), "Kiểm ngay" (POST /api/action/check)
 * and "Cài lỗi" (POST /api/reset with zero or one bug). A tile that turns red shakes and pulses once;
 * prefers-reduced-motion keeps the change instant. The header shows "x/8 đạt".
 */
import { el, icon, fmt, api, toast, setText, syncList, injectCSS, countUp, prefersReducedMotion } from "../core.js";

injectCSS("invariants", `
.v-invariants .iv-tiles { grid-template-columns: repeat(3, minmax(0, 1fr)); }
@media (max-width: 900px) { .v-invariants .iv-tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 640px) { .v-invariants .iv-tiles { grid-template-columns: minmax(0, 1fr); } }
.v-invariants .iv-tile {
  display: flex; flex-direction: column; justify-content: space-between; gap: 16px; min-width: 0;
  min-height: 116px;
  padding: 14px 16px 16px;
  background: var(--panel); border: 1px solid var(--border); border-radius: var(--r-card);
  transition: border-color var(--dur) var(--ease);
}
.v-invariants .iv-tile.is-fail { border-color: rgba(220, 60, 61, 0.55); }
.v-invariants .iv-top { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.v-invariants .iv-name { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.v-invariants .iv-id { font-size: var(--fs-sm); line-height: var(--lh-sm); font-weight: 500; color: var(--text-3); font-variant-numeric: tabular-nums; }
.v-invariants .iv-state {
  display: inline-flex; align-items: center; gap: 6px; margin-left: auto; flex: none;
  font-size: var(--fs-sm); line-height: var(--lh-md); font-weight: 500; color: var(--text-3);
}
.v-invariants .is-pass .iv-state { color: var(--good); }
.v-invariants .is-fail .iv-state { color: var(--critical-ink); }
.v-invariants .iv-title {
  align-self: flex-start; max-width: 100%;
  font-size: var(--fs-base); line-height: var(--lh-md); font-weight: 500; color: var(--text);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: help;
}
.v-invariants .iv-title[data-tip] { overflow: visible; }
.v-invariants .iv-counts { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 20px; font-size: var(--fs-sm); color: var(--text-3); }
.v-invariants .iv-counts b {
  font-family: var(--font-display); font-size: var(--fs-2xl); line-height: var(--lh-2xl); font-weight: 600;
  letter-spacing: -0.02em; color: var(--text); margin-right: 6px;
}
.v-invariants .iv-counts .iv-vio b { font-family: var(--font); font-size: var(--fs-base); line-height: var(--lh-md); letter-spacing: 0; color: var(--text-2); margin-right: 4px; }
.v-invariants .iv-counts .is-bad b { color: var(--critical-ink); }
.v-invariants .iv-lower { display: flex; align-items: flex-start; gap: 16px; min-width: 0; }
.v-invariants .iv-viol { flex: 2 1 0; min-width: 0; }
.v-invariants .iv-bugs { flex: 1 1 0; min-width: 300px; max-width: 460px; }
.v-invariants .iv-vcount { margin-left: 2px; font-weight: 500; color: var(--critical-ink); }
.v-invariants .iv-vlist { max-height: 264px; overflow: auto; }
.v-invariants .iv-vlist .list-row { align-items: center; }
.v-invariants .iv-vid { display: inline-flex; align-items: center; gap: 6px; flex: none; width: 36px; color: var(--text-2); font-weight: 500; }
.v-invariants .iv-vmsg { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.v-invariants .iv-vmeta { flex: none; font-size: var(--fs-sm); }
.v-invariants .iv-more { padding: 6px 10px 0; font-size: var(--fs-sm); }
.v-invariants .iv-bug-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.v-invariants .iv-bug-row .select { flex: 1 1 200px; }
.v-invariants .iv-installed { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; font-size: var(--fs-sm); }
.v-invariants .iv-installed .badge { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.v-invariants .iv-note { margin-top: 10px; font-size: var(--fs-sm); }
.v-invariants .iv-foot { font-size: var(--fs-sm); margin-top: auto; }
@media (max-width: 900px) {
  .v-invariants .iv-lower { flex-direction: column; align-items: stretch; }
  .v-invariants .iv-bugs { max-width: none; min-width: 0; }
}
`);

/* Short names for the tiles; the backend's full title goes in the tooltip. */
const SHORT = {
  I1: "Không lùi phiên bản",
  I2: "Khối đúng hash",
  I3: "Tôn trọng thu hồi",
  I4: "Hội tụ sau lỗi",
  I5: "Duyệt rồi mới chạy",
  I6: "Trưởng phòng theo Raft",
  I7: "Đọc mới nhất",
  I8: "Một leader mỗi nhiệm kỳ",
};
const STATES = {
  pass: { word: "Đạt", dot: "status-dot status-dot--good" },
  fail: { word: "Vi phạm", dot: "status-dot status-dot--critical" },
  idle: { word: "Chưa kiểm", dot: "status-dot" },
};
const stateOf = (s) => (s === "pass" || s === "fail" ? s : "idle");
const show = (node, on) => { if (node.hidden === on) node.hidden = !on; };

/* A tile that turns red gets one short critical ring (no shake). */
function alarm(node) {
  if (prefersReducedMotion() || typeof node.animate !== "function") return;
  node.animate(
    [{ boxShadow: "0 0 0 1px rgba(220, 60, 61, 0.9)" }, { boxShadow: "0 0 0 6px rgba(220, 60, 61, 0)" }],
    { duration: 700, easing: "cubic-bezier(0.2, 0, 0, 1)" },
  );
}

/** Mount the invariants view into container; returns { update(frame), unmount() }. */
export function mount(container, ctx = {}) {
  let alive = true;
  let checking = false;
  let resetting = false;
  let bugKey = "";
  let installedKey = null;
  let liveMode = null;
  let lastFrame = null;
  const tiles = new Map();  // id -> { root, badge, badgeIcon, word, title, checked, count, countWrap, state }

  /* ---- header */
  const score = el("span", { class: "badge iv-score", role: "status", "aria-live": "polite" });
  const checkBtn = el("button", {
    class: "btn btn--sm", type: "button",
    "data-tip": "Mọi máy chụp trạng thái rồi chạy bộ kiểm tra", "data-tip-pos": "bottom-end",
    onclick: onCheck,
  }, icon("camera", 14), el("span", null, "Kiểm ngay"));
  const header = el("header", { class: "view-header" },
    el("h1", ctx.title || "Bất biến"), score,
    el("div", { class: "view-actions" }, checkBtn));

  /* ---- tiles */
  const tileGrid = el("div", { class: "grid iv-tiles" });

  /* ---- violations */
  const vCount = el("span", { class: "iv-vcount num" });
  const vList = el("ul", { class: "list list--compact iv-vlist" });
  const vMore = el("div", { class: "iv-more faint", hidden: true });
  const violCard = el("section", { class: "card iv-viol", hidden: true, "aria-label": "Vi phạm" },
    el("div", { class: "card-title" }, "Vi phạm", vCount),
    el("div", { class: "card-body" }, vList, vMore));

  /* ---- install a bug */
  const bugSelect = el("select", { class: "select", "aria-label": "Lỗi cài vào đội máy" });
  const resetBtn = el("button", {
    class: "btn btn--danger", type: "button",
    "data-tip": "Dựng lại cả đội máy từ đầu, có hoặc không có lỗi. Cảnh đang chạy sẽ dừng.",
    onclick: onReset,
  }, icon("refresh", 16), el("span", null, "Khởi động lại đội máy"));
  const installed = el("div", { class: "iv-installed" });
  const liveNote = el("div", { class: "iv-note faint", hidden: true }, "Cụm thật: chỉ dựng lại được ở chế độ mô phỏng.");
  const bugCard = el("section", { class: "card iv-bugs", "aria-label": "Cài lỗi" },
    el("div", { class: "card-title" },
      el("span", { "data-tip": "Cài một lỗi có chủ đích để xem bất biến nào bắt được", tabindex: "0" }, "Cài lỗi")),
    el("div", { class: "card-body" },
      el("div", { class: "iv-bug-row" }, bugSelect, resetBtn),
      installed, liveNote));

  /* ---- footer */
  const foot = el("div", { class: "iv-foot faint num" });

  container.append(header, tileGrid, el("div", { class: "iv-lower" }, violCard, bugCard), foot);

  /* ---- actions */
  async function onCheck() {
    if (checking) return;
    checking = true;
    checkBtn.disabled = true;
    try {
      const res = await api.post("action/check", {});
      if (res && alive) toast("Đã chụp trạng thái và kiểm tra", "good");
    } finally {
      checking = false;
      if (alive) checkBtn.disabled = false;
    }
  }

  async function onReset() {
    if (resetting || liveMode) return;
    const bug = bugSelect.value;
    const labels = (lastFrame && lastFrame.bug_labels) || {};
    resetting = true;
    resetBtn.disabled = true;
    try {
      const res = await api.post("/api/reset", { bugs: bug ? [bug] : [] });
      if (res && alive) {
        toast(bug ? `Đã dựng lại đội máy với lỗi: ${labels[bug] || bug}` : "Đã dựng lại đội máy, không cài lỗi",
          bug ? "warning" : "good");
      }
    } finally {
      resetting = false;
      if (alive) resetBtn.disabled = !!liveMode;
    }
  }

  /* ---- rendering */
  function makeTile(id) {
    const dot = el("span", { class: "status-dot", "aria-hidden": "true" });
    const word = el("span");
    const badge = el("span", { class: "iv-state" }, dot, word);
    const title = el("div", { class: "iv-title" });
    const checked = el("b", { class: "num" });
    const count = el("b", { class: "num" });
    const countWrap = el("span", { class: "iv-vio" }, count, "vi phạm");
    const root = el("article", { class: "iv-tile is-idle" },
      el("div", { class: "iv-top" },
        el("div", { class: "iv-name" }, el("span", { class: "iv-id" }, id), title),
        badge),
      el("div", { class: "iv-counts" }, el("span", null, checked, "lần kiểm"), countWrap));
    const t = { root, badge, dot, word, title, checked, count, countWrap, state: null };
    tiles.set(id, t);
    return root;
  }

  function updateTile(t, item) {
    const st = stateOf(item.state);
    const meta = STATES[st];
    if (t.state !== st) {
      const wasFail = t.state === "fail";
      const first = t.state === null;
      t.root.classList.remove("is-pass", "is-fail", "is-idle");
      t.root.classList.add("is-" + st);
      t.dot.className = meta.dot;
      setText(t.word, meta.word);
      if (st === "fail" && !wasFail && !first) alarm(t.root);
      t.state = st;
    }
    const full = item.title || "";
    const short = SHORT[item.id] || full || item.id;
    setText(t.title, short);
    if (t.title.dataset.tip !== full && full && full !== short) t.title.dataset.tip = full;
    countUp(t.checked, Number(item.checked) || 0);
    countUp(t.count, Number(item.count) || 0);
    t.countWrap.classList.toggle("is-bad", (Number(item.count) || 0) > 0);
    t.root.setAttribute("aria-label", `${item.id} ${short}: ${meta.word}`);
  }

  function renderTiles(items) {
    syncList(tileGrid, items, "id", (item) => makeTile(item.id), (node, item) => updateTile(tiles.get(item.id), item));
    const pass = items.filter((it) => stateOf(it.state) === "pass").length;
    const fail = items.filter((it) => stateOf(it.state) === "fail").length;
    const total = items.length || 8;
    const tone = fail ? "badge badge--critical" : pass === total && items.length ? "badge badge--good" : "badge";
    const key = `${tone}|${pass}/${total}`;
    if (score.dataset.key !== key) {
      score.dataset.key = key;
      score.className = tone + " iv-score num";
      score.replaceChildren(icon(fail ? "x" : pass === total ? "check" : "clock", 12), `${pass}/${total} đạt`);
    }
  }

  function renderViolations(items) {
    const rows = [];
    let seq = 0;
    let hidden = 0;
    for (const it of items) {
      const vs = Array.isArray(it.violations) ? it.violations : [];
      hidden += Math.max(0, (Number(it.count) || 0) - vs.length);
      for (const v of vs) {
        const ev = (v && v.event) || {};
        const ts = typeof ev.ts === "number" ? ev.ts : -Infinity;
        rows.push({ id: it.id, message: String((v && v.message) || ""), node: ev.node || "", ev: ev.ev || "", ts, seq: seq++ });
      }
    }
    rows.sort((a, b) => (b.ts - a.ts) || (b.seq - a.seq));
    const total = items.reduce((n, it) => n + (Number(it.count) || 0), 0);
    show(violCard, rows.length > 0 || total > 0);
    if (!rows.length && !total) {
      syncList(vList, [], "k", () => el("li"));
      return;
    }
    setText(vCount, String(total));
    syncList(vList, rows, (r) => `${r.id}|${r.ts}|${r.node}|${r.message}`,
      (r) => el("li", { class: "list-row" },
        el("span", { class: "iv-vid num" }, el("span", { class: "status-dot status-dot--critical", "aria-hidden": "true" }), r.id),
        el("span", { class: "iv-vmsg", title: r.message }, r.message),
        el("span", { class: "iv-vmeta faint mono" }, [r.node, r.ev].filter(Boolean).join(" · "))));
    show(vMore, hidden > 0);
    if (hidden > 0) setText(vMore, `… và ${hidden} vi phạm khác`);
  }

  function renderBugs(f) {
    const names = Array.isArray(f.bug_names) ? f.bug_names : [];
    const labels = f.bug_labels || {};
    const key = JSON.stringify([names, labels]);
    if (key !== bugKey) {
      bugKey = key;
      const keep = bugSelect.value;
      bugSelect.replaceChildren(
        el("option", { value: "" }, "Không cài lỗi"),
        ...names.map((n) => el("option", { value: n }, labels[n] ? `${cap(labels[n])} · ${n}` : n)));
      bugSelect.value = names.includes(keep) ? keep : "";
    }
    const bugs = Array.isArray(f.bugs) ? f.bugs : [];
    const iKey = bugs.join(",");
    if (iKey !== installedKey) {
      installedKey = iKey;
      installed.replaceChildren(...(bugs.length
        ? bugs.map((b) => el("span", { class: "badge badge--warning", title: b },
          icon("alert", 12), `Đang cài: ${labels[b] || b}`))
        : [el("span", { class: "faint" }, "Không có lỗi cài sẵn")]));
    }
    const live = f.mode === "live";
    if (live !== liveMode) {
      liveMode = live;
      bugSelect.disabled = live;
      resetBtn.disabled = live || resetting;
      show(liveNote, live);
    }
  }

  function renderFoot(inv) {
    const parts = [`${fmt.num(inv.events)} sự kiện đã kiểm`, `${fmt.num(inv.snapshots)} snapshot`];
    if (typeof inv.updated === "number") parts.push(`kiểm lúc ${fmt.sec(inv.updated)}`);
    setText(foot, parts.join(" · "));
    foot.title = inv.settle_window ? `I4 chỉ xét trạng thái chụp ${inv.settle_window} s sau lỗi cuối` : "";
  }

  return {
    update(frame) {
      if (!alive || !frame) return;
      lastFrame = frame;
      const inv = frame.invariants || {};
      const items = Array.isArray(inv.items) ? inv.items : [];
      renderTiles(items);
      renderViolations(items);
      renderBugs(frame);
      renderFoot(inv);
    },
    unmount() {
      alive = false;
      tiles.clear();
    },
  };
}

function cap(s) {
  s = String(s || "");
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}
