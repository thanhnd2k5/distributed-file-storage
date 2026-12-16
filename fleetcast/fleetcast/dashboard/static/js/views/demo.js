/**
 * "Demo": the presenter screen for the class demo.
 *
 *   toolbar   scene picker · bug picker (scene 6) · pace (Thường | Chậm) · "Chạy" · "Trực tiếp | Giải thích"
 *             · status + timer · "Trình chiếu" (hides the sidebar and top bar; Esc leaves)
 *   stage     one card per node (js/views/demo/stage.js): publisher, the three origins (Raft role, term,
 *             commit, last entry), validator, judge, gateways; the rooms with their machines (version,
 *             download, 2PC vote, faults, "what just happened"). Messages are arrows between cards.
 *   beat bar  "Bước k/N", the beat's title and why, ← ▶ →, beat length (2/4/6 s), the beat list, "Chi tiết"
 *   dock      (closed by default) "Nhật ký": the scene's trace records, the current beat's ones marked;
 *             "Kết quả": the scene's key facts
 *   drawer    a card's own timeline for the scene (click a card)
 *
 * Data: GET /api/story (fleetcast/dashboard/story.py) turns the recorded events into numbered beats with
 * the messages of each beat and every card's state after it. While a scene runs the stage is live (the
 * newest beat's messages are drawn as they come); when it ends the screen switches to "Giải thích" at
 * beat 1 and waits for → (or ▶ to play the beats one after the other).
 */
import { el, icon, fmt, api, setText, syncList, injectCSS, prefersReducedMotion } from "../core.js";
import { STORY, pullStory, foldStates, topologyFromFrame, statesFromFrame, cardView, kindResolver, kindWord, openBarrier } from "./demo/model.js";
import { createStage } from "./demo/stage.js";

injectCSS("demo", `
.v-demo { max-width: none; height: 100%; min-height: 0; gap: 10px; padding: 12px 16px 12px; }

/* toolbar */
.v-demo .dm-bar { flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 8px 10px; min-height: 32px; }
.v-demo .dm-bar h1 { font-size: var(--fs-xl); margin-right: 6px; }
.v-demo .dm-scene { width: 300px; max-width: 30vw; }
.v-demo .dm-bug { width: 230px; max-width: 24vw; }
.v-demo .dm-note { display: inline-flex; align-items: center; gap: 6px; font-size: var(--fs-sm); color: var(--text-2); white-space: nowrap; }
.v-demo .dm-note svg { width: 14px; height: 14px; }
.v-demo .dm-note.is-warn svg { color: var(--warning); }
.v-demo .dm-status { display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-md); color: var(--text-2); white-space: nowrap; }
.v-demo .dm-status .status-dot.dm-dot-live { --dot: var(--accent); }

/* main: stage + drawer */
.v-demo .dm-main { position: relative; flex: 1 1 0; min-height: 0; display: flex; flex-direction: column; }
.v-demo .dm-drawer {
  position: absolute; top: 0; right: 0; bottom: 0; z-index: 6; width: min(400px, 40%);
  display: flex; flex-direction: column; background: var(--raised-2); border: 1px solid var(--border-strong);
  border-radius: var(--r-card); box-shadow: var(--shadow-overlay);
}
.v-demo .dm-dr-head { flex: none; display: flex; align-items: flex-start; gap: 8px; padding: 12px 8px 10px 14px; border-bottom: 1px solid var(--border); }
.v-demo .dm-dr-title { font-size: var(--fs-lg); line-height: 24px; font-weight: 600; }
.v-demo .dm-dr-sub { font-size: var(--fs-sm); color: var(--text-3); }
.v-demo .dm-dr-now { flex: none; padding: 10px 14px; border-bottom: 1px solid var(--border); font-size: var(--fs-md); line-height: 20px; color: var(--text-2); }
.v-demo .dm-dr-now b { font-weight: 500; color: var(--text); }
.v-demo .dm-dr-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; list-style: none; margin: 0; padding: 6px 6px 10px; }
.v-demo .dm-dr-beat { padding: 6px 8px; border-radius: var(--r-ctl); cursor: pointer; }
.v-demo .dm-dr-beat:hover { background: var(--raised); }
.v-demo .dm-dr-beat.is-current { background: var(--bg); box-shadow: inset 0 0 0 1px var(--border-strong); }
.v-demo .dm-dr-beat.is-future { opacity: 0.45; }
.v-demo .dm-dr-k { font-size: var(--fs-sm); color: var(--text-3); font-variant-numeric: tabular-nums; }
.v-demo .dm-dr-k b { font-weight: 500; color: var(--text-2); }
.v-demo .dm-dr-line { font-size: var(--fs-md); line-height: 20px; color: var(--text); }
.v-demo .dm-dr-empty { padding: 12px 14px; font-size: var(--fs-md); color: var(--text-3); }

/* beat bar */
.v-demo .dm-beat { flex: none; position: relative; padding: 0; }
.v-demo .dm-track { display: flex; gap: 2px; height: 14px; padding: 5px 12px 5px; cursor: pointer; }
.v-demo .dm-seg { flex: 1 1 0; min-width: 2px; height: 4px; border-radius: 2px; background: var(--border-strong); }
.v-demo .dm-seg.is-done { background: var(--text-3); }
.v-demo .dm-seg.is-current { background: var(--text); }
.v-demo .dm-seg:hover { background: var(--text-2); }
.v-demo .dm-beat-row { display: flex; align-items: center; gap: 16px; padding: 2px 12px 10px; min-width: 0; }
.v-demo .dm-nav { flex: none; display: flex; align-items: center; gap: 6px; }
.v-demo .dm-flip svg { transform: scaleX(-1); }
.v-demo .dm-beat-text { flex: 1 1 auto; min-width: 0; }
.v-demo .dm-kicker { display: flex; align-items: center; gap: 8px; min-height: 16px; font-size: var(--fs-sm); line-height: 16px; color: var(--text-3); font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; }
.v-demo .dm-kicker b { font-weight: 500; color: var(--text-2); }
.v-demo .dm-kicker .dm-hint { color: var(--text-2); }
.v-demo .dm-title { margin-top: 2px; font-size: clamp(16px, 1.25vw, 22px); line-height: 1.35; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-demo .dm-why { min-height: 20px; font-size: clamp(13px, 0.9vw, 16px); line-height: 1.45; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-demo .dm-side { flex: none; display: flex; align-items: center; gap: 8px; }
.v-demo .dm-pop {
  position: absolute; right: 12px; bottom: calc(100% + 6px); z-index: 7; width: min(560px, 70vw); max-height: min(60vh, 520px);
  display: flex; flex-direction: column; background: var(--raised-2); border: 1px solid var(--border-strong);
  border-radius: var(--r-card); box-shadow: var(--shadow-overlay);
}
.v-demo .dm-pop-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; list-style: none; margin: 0; padding: 6px; }
.v-demo .dm-pop-step { padding: 8px 8px 2px; font-size: var(--fs-sm); color: var(--text-3); }
.v-demo .dm-pop-step:first-child { padding-top: 2px; }
.v-demo .dm-pop-row {
  display: grid; grid-template-columns: 28px minmax(0, 1fr) auto; gap: 8px; align-items: baseline;
  padding: 5px 8px; border-radius: var(--r-ctl); cursor: pointer; font-size: var(--fs-md); line-height: 20px; color: var(--text-2);
}
.v-demo .dm-pop-row:hover { background: var(--raised); color: var(--text); }
.v-demo .dm-pop-row.is-current { background: var(--bg); color: var(--text); box-shadow: inset 0 0 0 1px var(--border-strong); }
.v-demo .dm-pop-row .num { color: var(--text-3); text-align: right; font-size: var(--fs-sm); }
.v-demo .dm-pop-row span:nth-child(2) { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* dock: log + result */
.v-demo .dm-dock {
  position: absolute; left: 0; right: 0; bottom: 0; z-index: 5; height: min(240px, 50%);
  display: flex; flex-direction: column; background: var(--raised-2); border-color: var(--border-strong);
  box-shadow: var(--shadow-overlay);
}
.v-demo .dm-dock-head { flex: none; display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-bottom: 1px solid var(--border); }
.v-demo .dm-dock-body { position: relative; flex: 1 1 auto; min-height: 0; }
.v-demo .dm-logwrap { position: absolute; inset: 0; overflow-y: auto; }
.v-demo .dm-log { list-style: none; margin: 0; padding: 4px 0; }
.v-demo .dm-log-row {
  display: grid; grid-template-columns: 64px 92px minmax(0, 1fr); gap: 10px; align-items: center;
  height: 28px; padding: 0 12px; font-size: var(--fs-md); color: var(--text-3); cursor: pointer;
}
.v-demo .dm-log-row:hover { background: var(--raised); }
.v-demo .dm-log-row.is-in { color: var(--text); background: var(--raised); }
.v-demo .dm-log-row.is-step { font-weight: 500; }
.v-demo .dm-log-t { text-align: right; font-family: var(--font-mono); font-size: var(--fs-sm); }
.v-demo .dm-log-n { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-demo .dm-log-x { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-demo .dm-empty { position: absolute; inset: 0; display: grid; place-items: center; font-size: var(--fs-md); color: var(--text-3); }
.v-demo .dm-result { position: absolute; inset: 0; overflow-y: auto; padding: 12px 16px; }
.v-demo .dm-result-h { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; font-size: var(--fs-md); color: var(--text-2); }
.v-demo .dm-result-h b { color: var(--text); font-weight: 500; }
.v-demo .dm-facts { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px 16px; }
.v-demo .dm-fact-v { font-size: var(--fs-2xl); line-height: 32px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-demo .dm-fact-l { font-size: var(--fs-sm); color: var(--text-3); }
.v-demo .dm-result-msg { font-size: var(--fs-md); line-height: 1.5; color: var(--text-2); }

@media (max-width: 900px) {
  .v-demo .dm-scene { width: 220px; max-width: none; }
  .v-demo .dm-side .seg { display: none; }
}
`);

/* Presenter mode: the shell (index.html, main.js) is someone else's; hide it from here by a class. */
injectCSS("demo-presenter", `
html.fc-presenter { --sidebar-w: 0px; --topbar-h: 0px; }
html.fc-presenter .app { grid-template-columns: 0 minmax(0, 1fr) !important; grid-template-rows: 0 minmax(0, 1fr) !important; }
html.fc-presenter .topbar, html.fc-presenter .sidebar { display: none !important; }
html.fc-presenter .v-demo { padding: 10px 12px 10px; }
`);

/* ----------------------------------------------------------------- constants */

/* One-line explanations (hover) per scene, from the scene docstrings in dashboard/scenes.py. */
const SCENE_TIPS = {
  1: "Bản đầu tiên: Raft giao trưởng phòng; kho gốc gửi khoảng 1 bản mỗi phòng, các máy tự chia nhau phần còn lại",
  2: "v2 vào phòng thử, giám khảo chấm bộ đề cố định, rào sẵn sàng 2PC rồi một điểm chốt duy nhất",
  3: "v3 hỏng: giám khảo đánh trượt, Raft ghi cờ thu hồi; máy đang tắt bật lại không tải v3",
  4: "Tắt trưởng phòng giữa lúc tải: Raft giao trưởng phòng mới (chỉ số cao hơn), việc tải vẫn tiếp tục",
  5: "Leader Raft chết giữa rào 2PC; máy kẹt làm rào bị hủy cho tới khi Raft cách ly nó",
  6: "Dựng đội máy có cài sẵn một lỗi; bộ kiểm tra bất biến phải bắt được",
  7: "Người phát hành đứt kết nối giữa chừng; chạy lại chỉ gửi những khối còn thiếu",
  10: "Bản lọt lưới đạt bộ đề, lên cả đội; bộ giám sát hỏi thăm dò, thấy sai ở nhiều phòng, gửi Telegram; người trực bấm quay lui",
  11: "Lời nhắc hỏng trên riêng một máy; bộ giám sát thấy chỉ máy đó sai và gợi ý cách ly máy đó thay vì quay lui",
};
/* Scenes whose story never calls the judge (manual approval or their own judge); any other may. */
const NOT_JUDGED = new Set([1, 4, 6]);
const BEAT_LENS = [2, 4, 6];
const TRAVEL = { 2: 0.7, 4: 1.1, 6: 1.5 };  // s a message takes to cross the stage, per beat length
const TRACE_MAX = 3000;
const PRESENTER = "fc-presenter";

/* ------------------------------------------------------------------- prefs */

const PREFS_KEY = "fc-demo";
const prefs = Object.assign({ pace: "normal", beatLen: 4, dock: false, dockTab: "log" }, readPrefs());
if (!BEAT_LENS.includes(prefs.beatLen)) prefs.beatLen = 4;

function readPrefs() {
  try {
    const v = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* private mode */ }
}

/* Survives tab switches. */
const memory = { selected: 0, bug: "", mode: "", k: 1, storyId: null, seenRun: "" };

/* ----------------------------------------------------------------- helpers */

const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const show = (node, on) => { if (node.hidden === on) node.hidden = !on; };
const sceneOf = (f) => (f && f.scene) || {};
const sceneKey = (s) => (s && s.n ? `${s.n}@${s.started}` : "");
const ridx = (n) => (isNum(n) && n > 0 ? `#${n}` : "—");
const txt = (x) => (x === null || x === undefined || x === "" ? "—" : String(x));
const secs = (t) => fmt.sec(isNum(t) ? Math.max(0, t) : t, 1);

function uncaught(s) {
  return s.n === 6 && s.status === "done" && !!s.result && s.result.caught === false;
}

/** 2–4 key facts of a finished scene, read from scene.result (shape from dashboard/scenes.py). */
function factsFor(n, r) {
  if (!r || typeof r !== "object") return [];
  const ratio = (a, b) => (isNum(a) && isNum(b) && b > 0 ? a / b : null);
  switch (n) {
    case 1: return [
      { v: fmt.times(r.origin_copies), l: "kho gốc / cỡ gói", tip: "Kho gốc gửi bao nhiêu lần cỡ gói; lý tưởng ≈ 1 bản mỗi phòng" },
      { v: fmt.times(r.cross_room_copies), l: "giữa các phòng" },
      { v: fmt.bytes(r.bytes), l: `cỡ gói ${fmt.ver(r.version)}` },
      { v: ridx(r.commit_index), l: "chốt ở Raft" },
    ];
    case 2: return [
      { v: ridx(r.commit_index), l: "chốt v2 ở Raft" },
      { v: fmt.bytes(r.new_bytes), l: "phần đổi mới" },
      { v: fmt.times(ratio(r.origin_delta_bytes, r.new_bytes)), l: "kho gốc / phần đổi" },
      { v: fmt.num(r.mixed), l: "lần lẫn bản cũ", tip: "Phiên thấy bản cũ sau khi đã thấy bản mới (phải là 0)" },
    ];
    case 3: return [
      { v: ridx(r.revocation_index), l: `cờ thu hồi ${fmt.ver(r.revoked)}` },
      { v: fmt.num(r.user_replies_v3), l: "câu v3 tới người dùng" },
      { v: fmt.num(r.v3_chunks_fetched), l: `khối v3 ${txt(r.returned)} tải` },
      { v: fmt.num(r.mixed), l: "lần lẫn bản cũ" },
    ];
    case 4: return [
      { v: `${txt(r.killed)} · ${isNum(r.killed_at_percent) ? r.killed_at_percent + "%" : "—"}`, l: "trưởng phòng bị tắt" },
      { v: `${txt(r.new_leader)} · ${ridx(r.new_assign_index)}`, l: "trưởng phòng mới" },
      { v: txt(r.followed_after_restart), l: `${txt(r.killed)} bật lại theo` },
      { v: fmt.times(r.origin_copies), l: "kho gốc / cỡ gói" },
    ];
    case 5: return [
      { v: txt(r.new_leader), l: "leader Raft mới" },
      { v: fmt.num(r.aborts), l: "lần hủy rào" },
      { v: ridx(r.quarantined_at), l: "cách ly máy kẹt" },
      { v: ridx(r.commit_index), l: `chốt ${fmt.ver(r.current)} ở Raft` },
      // every machine runs the assistant: the stuck one answers nobody while quarantined
      ...(isNum(r.stuck_replies_while_quarantined) ? [
        { v: fmt.num(r.stuck_replies_while_quarantined), l: `câu ${txt(r.stuck)} trả lời khách khi bị cách ly`, tip: "Từ lúc chốt tới lúc gỡ cách ly (phải là 0)" },
        { v: fmt.num(r.stuck_replies_after_lift), l: `câu ${txt(r.stuck)} trả lời sau khi gỡ cách ly` },
      ] : []),
    ];
    case 7: return [
      { v: `${txt(r.first_ready)}/${txt(r.needed)}`, l: "đủ W=2 sau lần 1" },
      { v: fmt.num(r.resumed_sent_chunks), l: "lần 2 gửi thêm" },
      { v: `${txt(r.copies_placed)}/${txt(r.copies_needed)}`, l: "bản khối / cần" },
      { v: ridx(r.commit_index), l: "chốt ở Raft" },
    ];
    case 8:
    case 9: {
      const good = r.good || {}, bad = r.bad || {};
      const failed = (bad.checks || []).filter((c) => c && c.pass === false);
      const mixed = (isNum(good.mixed) ? good.mixed : 0) + (isNum(bad.mixed) ? bad.mixed : 0);
      return [
        { v: `${good.verdict === "pass" ? "Đạt" : "Trượt"} · ${ridx(good.commit_index)}`, l: `${fmt.ver(good.version)} bản tốt`, tip: `Giám khảo ${txt(good.judge)}` },
        { v: bad.revoked ? `Thu hồi · ${ridx(bad.revocation_index)}` : "Lọt", l: `${fmt.ver(bad.version)} bản xấu` },
        { v: fmt.num(failed.length), l: "mục trượt", tip: failed.map((c) => `${c.title}: ${c.why}`).join("\n") || "Không mục nào trượt" },
        { v: fmt.num(mixed), l: "lần lẫn bản cũ" },
      ];
    }
    default: {
      const out = [];
      for (const [k, x] of Object.entries(r)) {
        if (out.length >= 4) break;
        if (["string", "number", "boolean"].includes(typeof x)) out.push({ v: String(x), l: k });
      }
      return out;
    }
  }
}

/* ------------------------------------------------- trace store (module level) */

const TRACE = { id: null, seq: 0, records: [], busy: false, lastAt: 0, missing: false, version: 0, onChange: null };

/** Page GET /api/trace when the frame's trace head says there is something new. */
function pullTrace(f) {
  const head = f && f.trace;
  if (!head || typeof head !== "object" || TRACE.busy || TRACE.missing) return;
  const now = performance.now();
  if (now - TRACE.lastAt < 400) return;
  if (head.id === TRACE.id && !(isNum(head.seq) && head.seq > TRACE.seq)) return;
  TRACE.busy = true;
  TRACE.lastAt = now;
  const since = head.id === TRACE.id ? TRACE.seq : 0;
  fetch(`/api/trace?since=${since}`, { cache: "no-store" })
    .then((res) => {
      if (res.status === 404) TRACE.missing = true;
      return res.ok ? res.json() : null;
    })
    .then((page) => {
      if (!page) return;
      if (page.id !== TRACE.id) {
        TRACE.records = [];
        TRACE.seq = 0;
      }
      for (const r of page.records || []) if (r && r.seq > TRACE.seq) TRACE.records.push(r);
      if (TRACE.records.length > TRACE_MAX) TRACE.records.splice(0, TRACE.records.length - TRACE_MAX);
      TRACE.id = page.id;
      TRACE.seq = Math.max(TRACE.seq, page.seq || 0);
      TRACE.version += 1;
      if (TRACE.onChange) TRACE.onChange();
    })
    .catch(() => { /* next frame retries */ })
    .finally(() => { TRACE.busy = false; });
}

/* ------------------------------------------------------------------- view */

/** Mount the demo into container; returns { update(frame), unmount() }. */
export function mount(container, ctx = {}) {
  let alive = true;
  let live = null;
  let selected = memory.selected || 0;
  let pending = false;
  let presenter = false;
  let scenesKey = "";
  let bugsKey = "";
  let paintRaf = 0;
  let story = null;  // the story shown (STORY.data when it belongs to the scene on screen)
  let states = [];   // states[k]: every card after beat k
  let storyVer = -1;
  let mode = memory.mode || "explain";
  let drawerId = "";
  let popOpen = false;
  let wasRunning = false;
  let hint = "";
  const ex = { k: memory.k || 1, auto: false, ctl: null, timer: 0, done: true, startedAt: 0, shown: "" };
  const lv = { lastT: -1, id: null, playedAt: 0 };

  /* ---- toolbar */
  const sceneSel = el("select", { class: "select dm-scene", "aria-label": "Cảnh", onchange: () => select(Number(sceneSel.value)) });
  const bugSel = el("select", {
    class: "select dm-bug", "aria-label": "Lỗi cài sẵn cho cảnh 6", hidden: true,
    onchange: () => { memory.bug = bugSel.value; bugSel.title = bugSel.value; },
  });
  const paceNormal = el("button", { type: "button", "data-tip": "Tốc độ mô phỏng gốc", "data-tip-pos": "bottom", onclick: () => setPace("normal") }, "Thường");
  const paceSlow = el("button", { type: "button", "data-tip-pos": "bottom", onclick: () => setPace("slow") }, "Chậm");
  const paceSeg = el("div", { class: "seg", role: "group", "aria-label": "Tốc độ chạy cảnh" }, paceNormal, paceSlow);
  const runLabel = el("span", null, "Chạy");
  const runBtn = el("button", { class: "btn btn--primary", type: "button", onclick: () => run() }, icon("play", 16), runLabel);
  const noteText = el("span");
  const noteIcon = el("span", { style: "display:flex" });
  const note = el("span", { class: "dm-note", hidden: true }, noteIcon, noteText);
  const modeLive = el("button", { type: "button", "data-tip": "Các máy cập nhật theo thời gian thực", "data-tip-pos": "bottom", onclick: () => setMode("live") }, "Trực tiếp");
  const modeExplain = el("button", { type: "button", "data-tip": "Đi từng bước: ai gửi gì cho ai, máy nào đổi gì", "data-tip-pos": "bottom", onclick: () => setMode("explain") }, "Giải thích");
  const modeSeg = el("div", { class: "seg", role: "group", "aria-label": "Chế độ xem" }, modeLive, modeExplain);
  const statusDot = el("span", { class: "status-dot", "aria-hidden": "true" });
  const statusText = el("span", { class: "num" });
  const status = el("span", { class: "dm-status", role: "status" }, statusDot, statusText);
  const presBtn = el("button", {
    class: "btn btn--ghost btn--sm", type: "button", "aria-pressed": "false",
    "data-tip": "Ẩn thanh bên và thanh trên; Esc để thoát", "data-tip-pos": "bottom-end",
    onclick: () => setPresenter(!presenter),
  }, "Trình chiếu");
  const bar = el("div", { class: "dm-bar" },
    el("h1", null, ctx.title || "Demo"), sceneSel, bugSel, paceSeg, runBtn, note,
    el("span", { class: "spacer" }), modeSeg, status, presBtn);

  /* ---- stage + drawer */
  const main = el("div", { class: "dm-main" });
  const stage = createStage(main, { onCard: (id) => openDrawer(id) });
  const drTitle = el("div", { class: "dm-dr-title" });
  const drSub = el("div", { class: "dm-dr-sub" });
  const drNow = el("div", { class: "dm-dr-now" });
  const drList = el("ol", { class: "dm-dr-list" });
  const drEmpty = el("div", { class: "dm-dr-empty", hidden: true }, "Máy này chưa làm gì trong cảnh.");
  const drawer = el("aside", { class: "dm-drawer", hidden: true, "aria-label": "Diễn biến của một máy" },
    el("div", { class: "dm-dr-head" }, el("div", { style: "flex:1 1 auto; min-width:0" }, drTitle, drSub),
      el("button", { class: "btn btn--ghost btn--sm btn--icon", type: "button", "aria-label": "Đóng", "data-tip": "Đóng (Esc)", "data-tip-pos": "bottom-end", onclick: () => closeDrawer() }, icon("x", 14))),
    drNow, drEmpty, drList);
  main.append(drawer);

  /* ---- dock: log + result */
  const tabLog = el("button", { type: "button", onclick: () => setDockTab("log") }, "Nhật ký");
  const tabResult = el("button", { type: "button", onclick: () => setDockTab("result") }, "Kết quả");
  const logList = el("ol", { class: "dm-log" });
  const logBox = el("div", { class: "dm-logwrap" }, logList);
  const logEmpty = el("div", { class: "dm-empty", hidden: true }, "Chưa có nhật ký");
  const resultBox = el("div", { class: "dm-result", hidden: true });
  const dock = el("section", { class: "card dm-dock", hidden: true, "aria-label": "Chi tiết" },
    el("div", { class: "dm-dock-head" }, el("div", { class: "seg", role: "group", "aria-label": "Chi tiết" }, tabLog, tabResult),
      el("span", { class: "spacer" }),
      el("button", { class: "btn btn--ghost btn--sm btn--icon", type: "button", "aria-label": "Đóng", "data-tip": "Đóng", "data-tip-pos": "bottom-end", onclick: () => setDock(false) }, icon("x", 14))),
    el("div", { class: "dm-dock-body" }, logBox, logEmpty, resultBox));

  /* ---- beat bar */
  const track = el("div", { class: "dm-track", role: "group", "aria-label": "Các bước" });
  const prevBtn = el("button", { class: "btn btn--sm btn--icon dm-flip", type: "button", "aria-label": "Bước trước", "data-tip": "Bước trước (←)", onclick: () => prev() }, icon("chevronRight", 14));
  const playIcon = el("span", { style: "display:flex" }, icon("play", 14));
  const playBtn = el("button", { class: "btn btn--sm btn--icon", type: "button", "aria-label": "Tự chạy các bước", "data-tip": "Tự chạy từng bước (Space)", onclick: () => toggleAuto() }, playIcon);
  const nextBtn = el("button", { class: "btn btn--sm btn--icon", type: "button", "aria-label": "Bước sau", "data-tip": "Bước sau (→)", onclick: () => next() }, icon("chevronRight", 14));
  const kicker = el("div", { class: "dm-kicker" });
  const title = el("div", { class: "dm-title" });
  const why = el("div", { class: "dm-why" });
  const lenBtns = BEAT_LENS.map((s) => el("button", { type: "button", "aria-pressed": "false", onclick: () => setBeatLen(s) }, `${s} s`));
  const lenSeg = el("div", { class: "seg", role: "group", "aria-label": "Thời lượng mỗi bước", "data-tip": "Thời lượng mỗi bước khi tự chạy", "data-tip-pos": "top" }, lenBtns);
  const listBtn = el("button", { class: "btn btn--sm", type: "button", "aria-expanded": "false", onclick: () => setPop(!popOpen) }, "Danh sách bước");
  const dockBtn = el("button", { class: "btn btn--sm", type: "button", "aria-pressed": "false", onclick: () => setDock(!prefs.dock) }, "Chi tiết");
  const popList = el("ol", { class: "dm-pop-list" });
  const pop = el("div", { class: "dm-pop", hidden: true, role: "dialog", "aria-label": "Danh sách bước" }, popList);
  const beatBar = el("section", { class: "card dm-beat", "aria-label": "Bước" },
    track,
    el("div", { class: "dm-beat-row" },
      el("div", { class: "dm-nav" }, prevBtn, playBtn, nextBtn),
      el("div", { class: "dm-beat-text", "aria-live": "polite" }, kicker, title, why),
      el("div", { class: "dm-side" }, lenSeg, listBtn, dockBtn)),
    pop);

  main.append(dock); // over the lower part of the stage: the stage keeps its layout
  container.append(bar, main, beatBar);

  /* ---- story on screen */
  const beats = () => (story ? story.beats || [] : []);
  const N = () => beats().length;
  const running = () => sceneOf(live).status === "running";
  const topoNow = () => (story && story.topology && (story.topology.origins || []).length ? story.topology : topologyFromFrame(live));

  /** Take the latest fetched story when it is the scene on screen (the trace id of the frame). */
  function syncStory() {
    const data = STORY.data;
    const head = live && live.trace;
    const ok = !!(data && head && data.id === head.id && data.n && (data.topology.origins || []).length);
    if (!ok) {
      if (story) {
        story = null;
        states = [];
        storyVer = -1;
      }
      return false;
    }
    if (STORY.version === storyVer) return false;
    const fresh = !story || story.id !== data.id;
    story = data;
    storyVer = STORY.version;
    states = foldStates(story);
    if (fresh) {
      lv.lastT = -1;
      lv.id = data.id;
      if (memory.storyId !== data.id) {
        memory.storyId = data.id;
        ex.k = 1;
      }
    }
    ex.k = Math.max(1, Math.min(ex.k, Math.max(1, N())));
    return true;
  }

  /* ---- explain mode */
  function stopBeat() {
    clearTimeout(ex.timer);
    ex.timer = 0;
    if (ex.ctl) {
      ex.ctl.cancel();
      ex.ctl = null;
    }
    ex.done = true;
  }

  /** Show beat k: cards as after beat k-1, then the beat's messages; each card changes when its message arrives. */
  function goBeat(k, o = {}) {
    if (!story || !N()) return;
    stopBeat();
    ex.k = memory.k = Math.max(1, Math.min(N(), k));
    ex.shown = `${story.id}`;
    hint = "";
    const beat = beats()[ex.k - 1];
    const before = states[ex.k - 1] || {};
    const after = states[ex.k] || before;
    const cur = Object.assign({}, before);
    const touched = new Set();
    stage.setTopology(topoNow());
    stage.paint(cur, { touched });
    stage.setFocus(beat.focus);
    ex.done = false;
    ex.startedAt = performance.now();
    const msgs = beat.messages || [];
    const changed = Object.keys(beat.changes || {});
    // a card changes at its last arrival in this beat, else when it first sends, else at the end
    const arrivals = new Map();
    const senders = new Set();
    for (const m of msgs) {
      senders.add(m.from);
      for (const to of m.to) arrivals.set(to, (arrivals.get(to) || 0) + 1);
    }
    const apply = (node) => {
      if (!(node in (beat.changes || {})) || touched.has(node)) return;
      touched.add(node);
      cur[node] = after[node];
      stage.paint(cur, { touched, flash: new Set([node]) });
    };
    const finishBeat = () => {
      for (const node of changed) apply(node);
      stage.paint(after, { touched });
      ex.ctl = null;
      ex.done = true;
      paintBeatBar();
      if (ex.auto) scheduleNext();
    };
    if (!msgs.length) {
      for (const node of changed) apply(node);
      finishBeat();
    } else {
      const D = TRAVEL[prefs.beatLen] || 1.1;
      ex.ctl = stage.play(msgs, {
        D, gap: 0.2, instant: !!o.instant || prefersReducedMotion(),
        onDepart: (m) => { if (!arrivals.has(m.from)) apply(m.from); },
        onArrive: (m, node) => {
          const left = (arrivals.get(node) || 1) - 1;
          arrivals.set(node, left);
          if (left <= 0) apply(node);
        },
        onDone: finishBeat,
      });
    }
    paintBeatBar();
    paintDrawer();
    paintLog();
  }

  function scheduleNext() {
    clearTimeout(ex.timer);
    const spent = (performance.now() - ex.startedAt) / 1000;
    const wait = Math.max(0.8, prefs.beatLen - spent);
    ex.timer = setTimeout(() => {
      ex.timer = 0;
      if (!alive || !ex.auto || mode !== "explain") return;
      if (ex.k >= N()) {
        ex.auto = false;
        paintBeatBar();
        return;
      }
      goBeat(ex.k + 1);
    }, wait * 1000);
  }

  function next() {
    if (!story || !N()) return;
    if (mode !== "explain") return setMode("explain", N());
    if (ex.k >= N()) {
      if (ex.ctl) ex.ctl.finish();
      return;
    }
    goBeat(ex.k + 1);
  }

  function prev() {
    if (!story || !N()) return;
    if (mode !== "explain") return setMode("explain", Math.max(1, N() - 1));
    goBeat(Math.max(1, ex.k - 1));
  }

  function toggleAuto() {
    if (!story || !N()) return;
    if (mode !== "explain") {
      ex.auto = true;
      setMode("explain", 1);
      return;
    }
    ex.auto = !ex.auto;
    if (ex.auto) {
      if (ex.k >= N() && ex.done) goBeat(1);
      else if (ex.done) scheduleNext();
    } else clearTimeout(ex.timer);
    paintBeatBar();
  }

  /* ---- live mode */
  function paintLive() {
    stage.setTopology(topoNow());
    if (!story || !N()) {
      const topo = topoNow();
      stage.paint(statesFromFrame(live, topo), { touched: new Set() });
      stage.setFocus(null);
      return;
    }
    const last = states[N()] || {};
    const lastBeat = beats()[N() - 1];
    stage.paint(last, { touched: new Set(Object.keys(lastBeat.changes || {})) });
    stage.setFocus(null);
    // draw the newest beat that has messages, at most every ~0.9 s
    const now = performance.now();
    const fresh = beats().filter((b) => b.t0 > lv.lastT);
    if (!fresh.length || now - lv.playedAt < 900) return;
    lv.lastT = Math.max(...fresh.map((b) => b.t0));
    const withMsgs = fresh.filter((b) => (b.messages || []).length && b.ph !== "setup");
    const pick = withMsgs[withMsgs.length - 1];
    if (!pick) return;
    lv.playedAt = now;
    stage.play(pick.messages, { D: 0.6, gap: 0.1, instant: prefersReducedMotion() });
  }

  function setMode(m, k) {
    const nextMode = m === "live" ? "live" : "explain";
    stopBeat();
    if (nextMode === "live") ex.auto = false;
    mode = memory.mode = nextMode;
    stage.clearWires();
    if (mode === "explain" && story && N()) goBeat(k || ex.k || 1);
    else {
      lv.lastT = -1;
      lv.playedAt = 0;
      paintLive();
    }
    paint();
  }

  /* ---- toolbar actions */
  function select(n) {
    if (!Number.isFinite(n) || selected === n) return;
    selected = memory.selected = n;
    paint();
  }

  function setPace(p) {
    prefs.pace = p === "slow" ? "slow" : "normal";
    savePrefs();
    paint();
  }

  async function run() {
    const f = live;
    if (!f || pending || !selected || f.mode !== "sim" || running()) return;
    const body = {};
    if (f.trace) body.pace = prefs.pace === "slow" ? "slow" : "normal";
    if (selected === 6) body.bug = bugSel.value || f.bug_default;
    pending = true;
    stopBeat();
    ex.auto = false;
    closeDrawer();
    setPop(false);
    paint();
    await api.post(`scene/${selected}`, body);
    pending = false;
    if (alive) paint();
  }

  function setPresenter(on) {
    presenter = !!on;
    document.documentElement.classList.toggle(PRESENTER, presenter);
    presBtn.setAttribute("aria-pressed", String(presenter));
    setText(presBtn, presenter ? "Thoát trình chiếu" : "Trình chiếu");
    presBtn.dataset.tip = presenter ? "Hiện lại thanh bên và thanh trên (Esc)" : "Ẩn thanh bên và thanh trên; Esc để thoát";
    stage.clearWires();  // the cards moved
    if (mode === "explain" && story && N()) goBeat(ex.k, { instant: true });
  }

  function setBeatLen(s) {
    prefs.beatLen = BEAT_LENS.includes(s) ? s : 4;
    savePrefs();
    paintBeatBar();
  }

  function setDock(on) {
    prefs.dock = !!on;
    savePrefs();
    applyDock();
    if (mode === "explain" && story && N()) goBeat(ex.k, { instant: true });  // the stage got smaller
  }

  function setDockTab(t) {
    prefs.dockTab = t === "result" ? "result" : "log";
    savePrefs();
    applyDock();
  }

  function applyDock() {
    show(dock, prefs.dock);
    dockBtn.setAttribute("aria-pressed", String(prefs.dock));
    const isLog = prefs.dockTab !== "result";
    tabLog.setAttribute("aria-pressed", String(isLog));
    tabResult.setAttribute("aria-pressed", String(!isLog));
    show(logBox, isLog);
    show(resultBox, !isLog);
    logKey = "";
    resultKey = "";
    paintLog();
    paintResult();
  }

  function setPop(on) {
    popOpen = !!on && !!story && N() > 0;
    show(pop, popOpen);
    listBtn.setAttribute("aria-expanded", String(popOpen));
    if (popOpen) {
      popKey = "";
      paintPop();
    }
  }

  /* ---- drawer */
  function openDrawer(id) {
    drawerId = drawerId === id ? "" : id;
    stage.setSelected(drawerId);
    show(drawer, !!drawerId);
    paintDrawer();
  }

  function closeDrawer() {
    drawerId = "";
    stage.setSelected("");
    show(drawer, false);
  }

  function paintDrawer() {
    if (!drawerId) return;
    const topo = topoNow();
    const kindOf = kindResolver(topo);
    const stateNow = mode === "explain" && story && N() ? states[ex.k] : story && N() ? states[N()] : statesFromFrame(live, topo);
    const s = (stateNow || {})[drawerId] || {};
    const kind = s.kind || kindOf(drawerId);
    const vm = cardView(drawerId, s, { openTx: openBarrier(stateNow), kindOf });
    setText(drTitle, vm.name);
    setText(drSub, kindWord(kind, s, topo));
    const parts = [vm.sub, vm.chip && vm.chip.text, vm.l2 && vm.l2.text, vm.l3 && vm.l3.text, ...vm.flags.map((f) => f.text)].filter(Boolean);
    drNow.replaceChildren(el("b", null, mode === "explain" && story ? `Sau bước ${ex.k}: ` : "Bây giờ: "), parts.join(" · ") || "—");
    const lines = story && story.index ? story.index[drawerId] || [] : [];
    const groups = [];
    for (const [k, t, text] of lines) {
      const g = groups[groups.length - 1];
      if (g && g.k === k) g.lines.push(text);
      else groups.push({ k, t, lines: [text] });
    }
    show(drEmpty, !groups.length);
    const curK = mode === "explain" ? ex.k : N();
    let current = null;
    syncList(drList, groups, (g) => String(g.k), (g) => {
      const li = el("li", { class: "dm-dr-beat", onclick: () => { if (mode !== "explain") setMode("explain", g.k); else goBeat(g.k); } });
      li._k = el("div", { class: "dm-dr-k" });
      li._lines = el("div");
      li.append(li._k, li._lines);
      return li;
    }, (li, g) => {
      const beat = beats()[g.k - 1];
      li._k.replaceChildren(el("b", null, `Bước ${g.k}`), ` · ${secs(g.t)}${beat ? ` · ${beat.title}` : ""}`);
      li._k.title = beat ? beat.title : "";
      const key = g.lines.join("\n");
      if (li._key !== key) {
        li._key = key;
        li._lines.replaceChildren(...g.lines.map((x) => el("div", { class: "dm-dr-line" }, x)));
      }
      li.classList.toggle("is-current", g.k === curK);
      li.classList.toggle("is-future", mode === "explain" && g.k > curK);
      if (g.k === curK) current = li;
    });
    if (current) {
      const top = current.offsetTop;
      if (top < drList.scrollTop || top + current.offsetHeight > drList.scrollTop + drList.clientHeight) drList.scrollTop = Math.max(0, top - 40);
    }
  }

  /* ---- painting */
  function paint() {
    if (paintRaf || !alive) return;
    paintRaf = requestAnimationFrame(() => {
      paintRaf = 0;
      paintNow();
    });
  }

  function paintNow() {
    if (!alive || !live) return;
    const changed = syncStory();
    const isRunning = running();
    if (isRunning) {
      if (!wasRunning) {  // a run started: show it live
        wasRunning = true;
        if (mode !== "live") setMode("live");
      }
    } else if (wasRunning && story && STORY.status !== "running") {
      // the run ended and its final story is here: explain it from beat 1, one → at a time
      wasRunning = false;
      ex.auto = false;
      mode = memory.mode = "explain";
      stage.clearWires();
      goBeat(1);
      hint = "Bấm → để đi từng bước";
    }
    if (mode === "live") paintLive();
    else if (story && N()) {
      if (ex.shown !== `${story.id}`) goBeat(ex.k, { instant: true });  // first look at this story
      else if (changed && ex.done && !ex.ctl) {
        // the story grew (explain during a run): keep the beat, refresh the cards
        stage.setTopology(topoNow());
        stage.paint(states[ex.k] || {}, { touched: new Set(Object.keys((beats()[ex.k - 1] || {}).changes || {})) });
      }
    } else {
      stage.setTopology(topoNow());
      stage.paint(statesFromFrame(live, topoNow()), { touched: new Set() });
      stage.setFocus(null);
    }
    paintBar();
    paintBeatBar();
    if (popOpen) paintPop();
    if (drawerId) paintDrawer();
    paintLog();
    paintResult();
  }

  function paintBar() {
    const f = live;
    const s = sceneOf(f);
    const isRunning = s.status === "running" && !!s.n;
    const sim = f.mode === "sim";
    const list = Object.entries(Object.assign({}, f.scenes || {}, f.more_scenes || {}))
      .map(([n, t]) => ({ n: Number(n), title: String(t ?? "") }))
      .filter((x) => x.n > 0)
      .sort((a, b) => a.n - b.n);
    const key = list.map((x) => `${x.n}:${x.title}`).join("|");
    if (key !== scenesKey) {
      scenesKey = key;
      sceneSel.replaceChildren(...list.map((x) => el("option", { value: String(x.n), title: SCENE_TIPS[x.n] || x.title }, `${x.n} · ${x.title}`)));
    }
    if (!list.some((x) => x.n === selected)) selected = memory.selected = list.some((x) => x.n === s.n) ? s.n : list.length ? list[0].n : 0;
    if (sceneSel.value !== String(selected)) sceneSel.value = String(selected);
    const pick = list.find((x) => x.n === selected);
    sceneSel.title = SCENE_TIPS[selected] || (pick ? pick.title : "");
    sceneSel.disabled = isRunning || pending;

    const names = Array.isArray(f.bug_names) ? f.bug_names : [];
    const labels = f.bug_labels || {};
    const bkey = names.map((b) => `${b}:${labels[b] || ""}`).join("|");
    if (bkey !== bugsKey) {
      bugsKey = bkey;
      const want = names.includes(memory.bug) ? memory.bug : names.includes(f.bug_default) ? f.bug_default : names[0] || "";
      bugSel.replaceChildren(...names.map((b) => el("option", { value: b }, labels[b] || b)));
      bugSel.value = want;
      bugSel.title = want;
    }
    show(bugSel, selected === 6);
    bugSel.disabled = !sim || isRunning || pending;

    const paceOK = !!f.trace;
    paceNormal.setAttribute("aria-pressed", String(prefs.pace !== "slow" || !paceOK));
    paceSlow.setAttribute("aria-pressed", String(prefs.pace === "slow" && paceOK));
    paceNormal.disabled = !sim || isRunning || pending;
    paceSlow.disabled = !sim || isRunning || pending || !paceOK;
    paceSlow.dataset.tip = paceOK ? "Các máy gửi khối chậm 4× trong lúc chạy cảnh" : "Máy chủ này chưa hỗ trợ (cần khởi động lại)";

    runBtn.disabled = !sim || isRunning || pending || !selected;
    setText(runLabel, isRunning ? "Đang chạy…" : pending ? "Đang gửi…" : "Chạy");

    modeLive.setAttribute("aria-pressed", String(mode === "live"));
    modeExplain.setAttribute("aria-pressed", String(mode === "explain"));
    modeExplain.disabled = !story || !N();

    let noteMsg = "";
    let warn = false;
    const judge = f.validator && f.validator.judge_kind;
    if (!sim) noteMsg = "Chỉ chạy ở chế độ mô phỏng";
    else if (!isRunning && judge === "claude" && !NOT_JUDGED.has(selected)) {
      noteMsg = "Giám khảo Claude: mỗi lần chấm tính phí";
      warn = true;
    }
    show(note, !!noteMsg);
    note.classList.toggle("is-warn", warn);
    if (noteIcon.dataset.k !== String(warn)) {
      noteIcon.dataset.k = String(warn);
      noteIcon.replaceChildren(icon(warn ? "alert" : "info", 14));
    }
    setText(noteText, noteMsg);

    let dot = "status-dot";
    let line = "Chưa chạy cảnh nào";
    if (s.n) {
      let word = "";
      if (isRunning) { word = "Đang chạy"; dot += " dm-dot-live is-pulsing"; }
      else if (uncaught(s)) { word = "Không bắt được"; dot += " status-dot--critical"; }
      else if (s.status === "done") { word = "Xong"; dot += " status-dot--good"; }
      else if (s.status === "failed") { word = "Lỗi"; dot += " status-dot--critical"; }
      else if (s.status === "cancelled") word = "Đã dừng";
      const el0 = isNum(s.started) ? (isRunning ? f.t : isNum(s.ended) ? s.ended : f.t) - s.started : null;
      line = [`Cảnh ${s.n}`, word, isNum(el0) ? secs(el0) : "", s.pace === "slow" ? "chậm 4×" : ""].filter(Boolean).join(" · ");
    }
    if (statusDot.className !== dot) statusDot.className = dot;
    setText(statusText, line);
  }

  let trackKey = "";
  let barKey = "";

  function paintBeatBar() {
    const list = beats();
    const n = list.length;
    const curK = mode === "explain" ? ex.k : n;
    // track: one segment per beat
    const tk = `${story ? story.id : ""}|${n}|${curK}|${mode}`;
    if (tk !== trackKey) {
      trackKey = tk;
      syncList(track, list, (b) => String(b.k), (b) => el("span", { class: "dm-seg", onclick: (e) => { e.stopPropagation(); jump(b.k); } }), (node, b) => {
        node.title = `${b.k}. ${b.title}`;
        node.classList.toggle("is-done", b.k < curK);
        node.classList.toggle("is-current", b.k === curK);
      });
    }
    const s = sceneOf(live);
    let kick = [];
    let head = "";
    let sub = "";
    if (!n) {
      head = s.status === "running" ? `Cảnh ${s.n} · ${s.title || ""}` : "Chọn cảnh rồi bấm Chạy";
      sub = s.status === "running" ? "Đang chuẩn bị…" : SCENE_TIPS[selected] || "";
      kick = [el("span", null, s.status === "running" ? "Trực tiếp" : "Giải thích từng bước sau khi cảnh chạy xong")];
    } else {
      const beat = list[curK - 1] || list[n - 1];
      const step = story.steps && beat.step ? story.steps.find((x) => x.k === beat.step) : null;
      const label = mode === "live" ? (running() ? "Trực tiếp" : "Trạng thái cuối") : "Giải thích";
      kick = [el("b", null, label), el("span", null, `Bước ${beat.k}/${n}`), el("span", null, secs(beat.t0))];
      if (step) kick.push(el("span", null, `· ${step.head || step.text}`));
      if (hint && mode === "explain") kick.push(el("span", { class: "dm-hint" }, `· ${hint}`));
      head = beat.title;
      sub = beat.why || "";
    }
    const key = [kick.map((x) => x.textContent).join("|"), head, sub].join("\u0001");
    if (key !== barKey) {
      barKey = key;
      kicker.replaceChildren(...kick);
      setText(title, head);
      title.title = head;
      setText(why, sub);
      why.title = sub;
    }
    const can = !!n;
    prevBtn.disabled = !can || (mode === "explain" && ex.k <= 1);
    nextBtn.disabled = !can || (mode === "explain" && ex.k >= n && ex.done);
    playBtn.disabled = !can;
    const auto = ex.auto && mode === "explain";
    if (playIcon.dataset.k !== String(auto)) {
      playIcon.dataset.k = String(auto);
      playIcon.replaceChildren(icon(auto ? "pause" : "play", 14));
    }
    playBtn.setAttribute("aria-label", auto ? "Dừng tự chạy" : "Tự chạy các bước");
    playBtn.dataset.tip = auto ? "Dừng tự chạy (Space)" : "Tự chạy từng bước (Space)";
    lenBtns.forEach((b, i) => b.setAttribute("aria-pressed", String(BEAT_LENS[i] === prefs.beatLen)));
    listBtn.disabled = !can;
  }

  function jump(k) {
    setPop(false);
    if (mode !== "explain") setMode("explain", k);
    else goBeat(k);
  }

  let popKey = "";

  function paintPop() {
    const list = beats();
    const key = `${story ? story.id : ""}|${list.length}|${ex.k}|${mode}`;
    if (key === popKey) return;
    popKey = key;
    const steps = (story && story.steps) || [];
    const rows = [];
    let lastStep = -1;
    for (const b of list) {
      if (b.step !== lastStep) {
        lastStep = b.step;
        const st = steps.find((x) => x.k === b.step);
        rows.push(el("li", { class: "dm-pop-step" }, st ? `${st.k}. ${st.head || st.text}` : "Chuẩn bị"));
      }
      rows.push(el("li", { class: `dm-pop-row${mode === "explain" && b.k === ex.k ? " is-current" : ""}`, onclick: () => jump(b.k), title: b.why || "" },
        el("span", { class: "num" }, String(b.k)), el("span", null, b.title), el("span", { class: "num" }, secs(b.t0))));
    }
    popList.replaceChildren(...rows);
    const cur = popList.querySelector(".is-current");
    if (cur) popList.scrollTop = Math.max(0, cur.offsetTop - popList.clientHeight / 2);
  }

  let logKey = "";

  function paintLog() {
    if (!prefs.dock || prefs.dockTab === "result") return;
    const s = sceneOf(live);
    const recs = TRACE.records;
    const beat = mode === "explain" && story ? beats()[ex.k - 1] : null;
    const key = `${TRACE.version}|${beat ? beat.k : -1}|${mode}`;
    if (key === logKey) return;
    logKey = key;
    show(logEmpty, !recs.length || !s.n);
    let first = null;
    syncList(logList, recs, "seq", (r) => {
      const li = el("li", { class: `dm-log-row${r.lane === "step" ? " is-step" : ""}`, onclick: () => jumpToTime(r.t) },
        el("span", { class: "dm-log-t" }, secs(r.t)), el("span", { class: "dm-log-n" }, r.lane === "step" ? "Bước" : r.node || ""),
        el("span", { class: "dm-log-x" }, r.text || r.ev || ""));
      li.title = r.text || "";
      return li;
    }, (li, r) => {
      const inBeat = !!beat && r.t >= beat.t0 - 0.02 && r.t <= beat.t1 + 0.02;
      li.classList.toggle("is-in", inBeat);
      if (inBeat && !first) first = li;
    });
    if (first) {
      const top = first.offsetTop;
      if (top < logBox.scrollTop || top > logBox.scrollTop + logBox.clientHeight - 30) logBox.scrollTop = Math.max(0, top - 30);
    } else if (mode === "live") logBox.scrollTop = logBox.scrollHeight;
  }

  function jumpToTime(t) {
    if (!story || !N()) return;
    let k = 1;
    for (const b of beats()) if (b.t0 <= t + 0.02) k = b.k;
    jump(k);
  }

  let resultKey = "";

  function paintResult() {
    if (!prefs.dock || prefs.dockTab !== "result") return;
    const s = sceneOf(live);
    const ended = !!s.n && (s.status === "done" || s.status === "failed");
    const key = ended ? `${sceneKey(s)}|${s.status}` : `none|${s.status}`;
    if (key === resultKey) return;
    resultKey = key;
    if (!ended) {
      resultBox.replaceChildren(el("div", { class: "dm-empty" }, s.status === "running" ? "Đang chạy…" : "Chưa có kết quả"));
      return;
    }
    const r = s.result && typeof s.result === "object" ? s.result : null;
    let good = s.status === "done";
    let word = good ? "Xong" : "Lỗi";
    let content = null;
    if (s.status === "failed") content = el("div", { class: "dm-result-msg" }, s.error || "Cảnh gặp lỗi.");
    else if (s.n === 6 && r) {
      good = r.caught === true;
      word = good ? `Bắt được ${r.invariant || ""}` : "Không bắt được";
      const label = (live.bug_labels || {})[r.bug] || r.bug || "";
      content = el("div", { class: "dm-result-msg" }, [label, r.message].filter(Boolean).join(" · "));
    } else {
      const facts = factsFor(s.n, r);
      if (facts.length) {
        content = el("div", { class: "dm-facts" }, facts.map((x) => el("div", { title: [x.l, x.tip].filter(Boolean).join(" · ") },
          el("div", { class: "dm-fact-v" }, x.v), el("div", { class: "dm-fact-l" }, x.l))));
      }
    }
    resultBox.replaceChildren(
      el("div", { class: "dm-result-h" }, el("span", { class: `status-dot status-dot--${good ? "good" : "critical"}`, "aria-hidden": "true" }),
        el("b", null, `Cảnh ${s.n}`), el("span", null, word)),
      ...(content ? [content] : []));
  }

  /* ---- input */
  const typing = (t) => !!t && (t.isContentEditable || t.tagName === "TEXTAREA" || t.tagName === "SELECT"
    || (t.tagName === "INPUT" && t.type !== "checkbox"));

  function onKey(e) {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (!container.isConnected) return;
    if (e.key === "Escape") {
      if (popOpen) { setPop(false); e.preventDefault(); }
      else if (drawerId) { closeDrawer(); e.preventDefault(); }
      else if (presenter) { setPresenter(false); e.preventDefault(); }
      return;
    }
    if (typing(e.target)) return;
    if (e.key === "ArrowRight" || e.key === "PageDown") { e.preventDefault(); next(); }
    else if (e.key === "ArrowLeft" || e.key === "PageUp") { e.preventDefault(); prev(); }
    else if (e.key === " " || e.key === "Spacebar") { e.preventDefault(); toggleAuto(); }
    else if (e.key === "Home" && story && N()) { e.preventDefault(); jump(1); }
    else if (e.key === "End" && story && N()) { e.preventDefault(); jump(N()); }
  }

  /* Space on a focused button would also click it on keyup: our keydown already handled it. */
  function onKeyUp(e) {
    if ((e.key === " " || e.key === "Spacebar") && !typing(e.target) && e.target && e.target.closest && e.target.closest(".v-demo")) e.preventDefault();
  }

  function onDocClick(e) {
    if (popOpen && !pop.contains(e.target) && !listBtn.contains(e.target)) setPop(false);
  }

  document.addEventListener("keydown", onKey, true);
  document.addEventListener("keyup", onKeyUp, true);
  document.addEventListener("click", onDocClick, true);

  /* The cards move when the window changes size: redraw the current beat's wires without animation. */
  let resizeTimer = 0;
  let lastSize = "";
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
    const size = `${Math.round(stage.root.clientWidth)}x${Math.round(stage.root.clientHeight)}`;
    if (size === lastSize) return;
    lastSize = size;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!alive) return;
      stage.clearWires();
      if (mode === "explain" && story && N()) goBeat(ex.k, { instant: true });
    }, 150);
  }) : null;
  if (ro) ro.observe(stage.root);

  STORY.onChange = () => paint();
  TRACE.onChange = () => { logKey = ""; paint(); };
  applyDock();

  return {
    update(frame) {
      if (!alive || !frame) return;
      live = frame;
      pullStory(frame);
      if (prefs.dock) pullTrace(frame);
      const s = sceneOf(frame);
      if (s.status === "running" && sceneKey(s) !== memory.seenRun) {  // a new run: show it live
        memory.seenRun = sceneKey(s);
        selected = memory.selected = s.n;
        closeDrawer();
        setPop(false);
      }
      paint();
    },
    unmount() {
      alive = false;
      stopBeat();
      clearTimeout(resizeTimer);
      if (paintRaf) cancelAnimationFrame(paintRaf);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("keyup", onKeyUp, true);
      document.removeEventListener("click", onDocClick, true);
      if (ro) ro.disconnect();
      document.documentElement.classList.remove(PRESENTER);
      if (STORY.onChange) STORY.onChange = null;
      if (TRACE.onChange) TRACE.onChange = null;
      stage.destroy();
    },
  };
}
