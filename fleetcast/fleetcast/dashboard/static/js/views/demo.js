/**
 * "Demo": the presenter screen for the class demo.
 *
 *   toolbar  scene picker (frame.scenes, any count) · bug picker (scene 6 only) · pace (Thường | Chậm)
 *            · "Chạy" · status + timer · "Trình chiếu" (hides the sidebar and top bar; Esc leaves)
 *   stage    the animated fleet map (js/topology.js) with a subtitle band under it ("Bước k/n",
 *            the step's headline, one detail line) | the step list: every narration step as one
 *            headline, the current one highlighted with its detail; the result facts under it
 *   dock     transport (previous / play / next step, speed, "Dừng ở mỗi bước", "Về trực tiếp"), a time
 *            axis that is also the scrubber, then "Dấu vết" (a waterfall of the scene per lane: Raft,
 *            origin, rooms, judge, 2PC barrier, gateways, from GET /api/trace) or "Nhật ký" (the
 *            scene's records in order, filterable by lane, synced with the playhead)
 *
 * Replay: a module-level recorder keeps the frames of the last scene that ran while this page was
 * open (at most 600, only the new chunk flows per frame), so it survives tab switches. After a scene
 * the map replays them (particles, ripples, the switch wave) at 0.25×–2×; with "Dừng ở mỗi bước" the
 * replay stops at every narration step until → / Space / PageDown.
 * Everything shown comes from frames and the trace; "Chạy" POSTs /api/scene/{n} ({pace, bug?}).
 */
import {
  el, icon, fmt, api, setText, syncList, injectCSS, subscribe, versionColor,
} from "../core.js";

injectCSS("demo", `
.v-demo { max-width: none; height: 100%; min-height: 0; gap: 12px; padding: 12px 16px 14px; }

/* toolbar */
.v-demo .dm-bar { flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 8px 10px; min-height: 34px; }
.v-demo .dm-bar h1 { font-size: var(--fs-xl); margin-right: 6px; }
.v-demo .dm-scene { width: 300px; max-width: 32vw; }
.v-demo .dm-bug { width: 230px; max-width: 26vw; }
.v-demo .dm-note { display: inline-flex; align-items: center; gap: 6px; font-size: var(--fs-sm); color: var(--text-2); white-space: nowrap; }
.v-demo .dm-note svg { width: 14px; height: 14px; }
.v-demo .dm-note.is-warn svg { color: var(--warning); }
.v-demo .dm-status { display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-md); color: var(--text-2); white-space: nowrap; }
.v-demo .dm-status .status-dot.dm-dot-live { --dot: var(--accent); }

/* stage: map + steps */
.v-demo .dm-stage {
  flex: 1 1 0; min-height: 240px; display: grid; gap: 12px;
  grid-template-columns: minmax(0, 1fr) clamp(260px, 21vw, 360px); grid-template-rows: minmax(0, 1fr);
}
.v-demo .dm-map { min-height: 0; overflow: hidden; }
.v-demo .dm-mapcanvas { flex: 1 1 auto; min-height: 0; border-radius: 0; }
.v-demo .dm-layer { position: absolute; inset: 0; }
.v-demo .dm-mapcanvas .empty { height: 100%; }
.v-demo .dm-cap { flex: none; padding: 10px 20px 12px; border-top: 1px solid var(--border); background: var(--panel); }
.v-demo .dm-cap-kicker { display: flex; align-items: center; gap: 8px; min-height: 18px; font-size: var(--fs-sm); color: var(--text-3); font-variant-numeric: tabular-nums; }
.v-demo .dm-cap-kicker b { font-weight: 500; color: var(--text); }
.v-demo .dm-cap-head {
  margin-top: 2px; font-size: clamp(18px, 1.45vw, 30px); line-height: 1.3; font-weight: 600; letter-spacing: -0.01em;
  color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.v-demo .dm-cap-detail {
  min-height: 1.45em; font-size: clamp(13px, 0.95vw, 18px); line-height: 1.45; color: var(--text-2);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.v-demo .dm-cap.is-idle .dm-cap-head { color: var(--text-2); font-weight: 500; }

.v-demo .dm-side { min-height: 0; overflow: hidden; }
.v-demo .dm-side-head { flex: none; display: flex; align-items: baseline; gap: 8px; padding: 12px 14px 6px; font-size: var(--fs-base); font-weight: 600; }
.v-demo .dm-side-head .num { font-size: var(--fs-sm); font-weight: 400; color: var(--text-3); }
.v-demo .dm-side-empty { padding: 2px 14px; font-size: var(--fs-sm); color: var(--text-3); }
.v-demo .dm-steps { position: relative; flex: 1 1 auto; min-height: 0; overflow-y: auto; list-style: none; margin: 0; padding: 0 6px 8px; }
.v-demo .dm-step {
  display: grid; grid-template-columns: 20px minmax(0, 1fr) auto; column-gap: 10px; align-items: start;
  padding: 6px 8px; border-radius: var(--r-ctl); cursor: pointer;
}
.v-demo .dm-step:hover { background: var(--raised); }
.v-demo .dm-step-n {
  width: 20px; height: 20px; border-radius: 50%; display: grid; place-items: center; box-sizing: border-box;
  border: 1px solid var(--border-strong); color: var(--text-3); font-size: 12px; font-weight: 500; font-variant-numeric: tabular-nums;
}
.v-demo .dm-step-n svg { width: 12px; height: 12px; }
.v-demo .dm-step.is-done .dm-step-n { border-color: transparent; color: var(--good); }
.v-demo .dm-step.is-current { background: var(--raised-2); }
.v-demo .dm-step.is-current .dm-step-n { background: var(--text); border-color: var(--text); color: var(--bg); }
.v-demo .dm-step-h { font-size: var(--fs-md); line-height: 20px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-demo .dm-step.is-current .dm-step-h { color: var(--text); font-weight: 500; }
.v-demo .dm-step.is-future .dm-step-h { color: var(--text-3); }
.v-demo .dm-step-t { font-size: var(--fs-sm); line-height: 20px; color: var(--text-3); font-variant-numeric: tabular-nums; }
.v-demo .dm-step-d {
  grid-column: 2 / 4; margin-top: 2px; font-size: var(--fs-sm); line-height: 1.5; color: var(--text-2);
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 5; overflow: hidden;
}
.v-demo .dm-result { flex: none; border-top: 1px solid var(--border); padding: 10px 14px 12px; }
.v-demo .dm-result-h { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; font-size: var(--fs-md); color: var(--text-2); }
.v-demo .dm-result-h b { color: var(--text); font-weight: 500; }
.v-demo .dm-facts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 12px; }
.v-demo .dm-fact { min-width: 0; }
.v-demo .dm-fact-v { font-size: var(--fs-lg); font-weight: 600; line-height: 1.3; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-demo .dm-fact-l { font-size: var(--fs-sm); color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-demo .dm-result-msg { font-size: var(--fs-sm); color: var(--text-2); line-height: 1.5; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; }

/* dock: transport + axis + trace / log */
.v-demo .dm-dock { flex: none; position: relative; min-height: 0; }
.v-demo .dm-grip { position: absolute; left: 0; right: 0; top: -10px; height: 12px; z-index: 3; cursor: ns-resize; touch-action: none; }
.v-demo .dm-grip::after {
  content: ""; position: absolute; left: 50%; top: 5px; width: 44px; height: 3px; margin-left: -22px; border-radius: 2px;
  background: var(--border-hover, var(--border-strong)); opacity: 0; transition: opacity var(--dur-fast) var(--ease);
}
.v-demo .dm-grip:hover::after, .v-demo .dm-grip.is-drag::after { opacity: 1; }
.v-demo .dm-dock-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; padding: 6px 8px; border-bottom: 1px solid var(--border); }
.v-demo .dm-flip svg { transform: scaleX(-1); }
.v-demo .dm-check {
  display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 8px; border-radius: var(--r-ctl);
  font-size: var(--fs-sm); color: var(--text-2); cursor: pointer; user-select: none; white-space: nowrap;
}
.v-demo .dm-check:hover { color: var(--text); background: var(--raised); }
.v-demo .dm-check input { margin: 0; width: 14px; height: 14px; accent-color: var(--text); cursor: pointer; }
.v-demo .dm-mode { padding: 0 4px; font-size: var(--fs-sm); color: var(--text-2); white-space: nowrap; font-variant-numeric: tabular-nums; }
.v-demo .dm-mode b { color: var(--text); font-weight: 500; }
.v-demo .dm-lanesel { height: 28px; font-size: var(--fs-sm); }
.v-demo .dm-fold svg { transition: transform var(--dur) var(--ease); }
.v-demo .dm-dock.is-collapsed .dm-fold svg { transform: rotate(180deg); }
.v-demo .dm-axis { position: relative; flex: none; height: 30px; cursor: ew-resize; touch-action: none; }
.v-demo .dm-axis.is-off { cursor: default; }
.v-demo .dm-axis canvas, .v-demo .dm-lanes canvas { display: block; }
.v-demo .dm-body { position: relative; flex: none; min-height: 0; border-top: 1px solid var(--border); }
.v-demo .dm-dock.is-collapsed .dm-body { display: none; }
.v-demo .dm-lanes, .v-demo .dm-logwrap { position: absolute; inset: 0; overflow-y: auto; overflow-x: hidden; }
.v-demo .dm-empty { position: absolute; inset: 0; display: grid; place-items: center; font-size: var(--fs-sm); color: var(--text-3); pointer-events: none; }
.v-demo .dm-log { list-style: none; margin: 0; padding: 4px 0; }
.v-demo .dm-log-row {
  display: grid; grid-template-columns: 64px 84px 6px minmax(0, 1fr); gap: 10px; align-items: center;
  height: 28px; padding: 0 12px; font-size: var(--fs-md); color: var(--text-2); cursor: pointer;
}
.v-demo .dm-log-row:hover { background: var(--raised); }
.v-demo .dm-log-t { text-align: right; font-family: var(--font-mono); font-size: var(--fs-sm); color: var(--text-3); }
.v-demo .dm-log-n { font-weight: 500; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-demo .dm-log-k { width: 6px; height: 6px; border-radius: 50%; background: var(--text-4, var(--text-3)); }
.v-demo .dm-log-k.is-raft { background: var(--accent); }
.v-demo .dm-log-k.is-fault { background: var(--warning); }
.v-demo .dm-log-k.is-step { background: transparent; }
.v-demo .dm-log-x { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-demo .dm-log-row.is-step { color: var(--text); font-weight: 500; }
.v-demo .dm-log-row.is-current { background: var(--raised-2); color: var(--text); }
.v-demo .dm-log-row.is-future { opacity: 0.4; }
.v-demo .dm-tip { max-width: 360px; white-space: normal; z-index: 6; }
.v-demo .dm-tip b { display: block; font-weight: 600; }
.v-demo .dm-tip div { color: var(--text-2); }
.v-demo .dm-detail {
  position: absolute; top: 6px; right: 6px; bottom: 6px; z-index: 5; width: min(380px, 48%);
  display: flex; flex-direction: column; background: var(--raised-2); border: 1px solid var(--border-strong);
  border-radius: var(--r-card); box-shadow: var(--shadow-overlay);
}
.v-demo .dm-detail-head { flex: none; display: flex; align-items: flex-start; gap: 8px; padding: 10px 6px 8px 12px; border-bottom: 1px solid var(--border); }
.v-demo .dm-detail-title { font-size: var(--fs-md); font-weight: 600; line-height: 1.4; }
.v-demo .dm-detail-sub { font-size: var(--fs-sm); color: var(--text-3); }
.v-demo .dm-detail-lines { flex: none; padding: 8px 12px 2px; font-size: var(--fs-sm); line-height: 1.5; color: var(--text-2); }
.v-demo .dm-detail-recs { flex: 1 1 auto; min-height: 0; overflow: auto; list-style: none; margin: 0; padding: 4px 6px 8px; }
.v-demo .dm-detail-recs li { display: grid; grid-template-columns: 56px minmax(0, 1fr); gap: 8px; padding: 4px 6px; font-size: var(--fs-sm); line-height: 1.45; }
.v-demo .dm-detail-recs .num { color: var(--text-3); text-align: right; }
.v-demo .dm-detail-recs .mono { color: var(--text-3); overflow-wrap: anywhere; }
.v-demo .dm-detail-foot { flex: none; display: flex; gap: 8px; padding: 8px; border-top: 1px solid var(--border); }

@media (max-width: 900px) {
  .v-demo .dm-stage { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(300px, 1fr) 220px; }
  .v-demo .dm-scene { width: 220px; max-width: none; }
}
`);

/* Presenter mode: the shell (index.html, main.js) is someone else's; hide it from here by a class. */
injectCSS("demo-presenter", `
html.fc-presenter { --sidebar-w: 0px; --topbar-h: 0px; }
html.fc-presenter .app { grid-template-columns: 0 minmax(0, 1fr) !important; grid-template-rows: 0 minmax(0, 1fr) !important; }
html.fc-presenter .topbar, html.fc-presenter .sidebar { display: none !important; }
html.fc-presenter .v-demo { padding: 10px 12px 12px; }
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
};
/* Scenes whose story never calls the judge (manual approval or their own judge); any other may. */
const NOT_JUDGED = new Set([1, 4, 6]);
const SPEEDS = [0.25, 0.5, 1, 2];
const REC_MAX = 600;
const TRACE_MAX = 3000;
const PRESENTER = "fc-presenter";
const GUTTER = 112;
const PAD_R = 16;
const AXIS_H = 30;
const LANE_H = 22;
const LANE_FILTERS = [
  ["all", "Tất cả"], ["step", "Các bước"], ["raft", "Raft"], ["origin", "Kho gốc"],
  ["room:A", "Phòng A"], ["room:B", "Phòng B"], ["room:C", "Phòng C"],
  ["judge", "Giám khảo"], ["tpc", "Rào 2PC"], ["gateway", "Gateway"], ["fleet", "Khác"],
];

/* ------------------------------------------------------------------- prefs */

const PREFS_KEY = "fc-demo";
const prefs = Object.assign(
  { pace: "normal", speed: 0.5, stepPause: true, dockOpen: null, dockH: 204, tab: "trace", lane: "all" },
  readPrefs());
if (!SPEEDS.includes(prefs.speed)) prefs.speed = 0.5;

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
const memory = { selected: 0, bug: "", expanded: new Set() };

/* ----------------------------------------------------------------- helpers */

const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const show = (node, on) => { if (node.hidden === on) node.hidden = !on; };
const sceneOf = (f) => (f && f.scene) || {};
const sceneKey = (s) => (s && s.n ? `${s.n}@${s.started}` : "");
const natural = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });
const ridx = (n) => (isNum(n) && n > 0 ? `#${n}` : "—");
const txt = (x) => (x === null || x === undefined || x === "" ? "—" : String(x));
const secs = (t) => fmt.sec(isNum(t) ? Math.max(0, t) : t, 1);

function tickLabel(t) {
  if (t < 60) return `${Math.round(t * 10) / 10} s`;
  return `${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, "0")}`;
}

function niceStep(span, px) {
  const want = (span * 72) / Math.max(1, px);
  for (const s of [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300]) if (s >= want) return s;
  return 600;
}

/** Headline + detail of a narration step: the backend's `head` when present, else its first clause. */
function splitStep(step) {
  const text = String((step && step.text) || "").trim();
  const head = String((step && step.head) || "").trim();
  if (head) return { head, detail: text === head ? "" : text };
  const m = text.match(/^(.{6,}?)(?:[.:;!?](?=\s|$)|\s[—–]\s)\s*/);
  let h = m ? m[1] : text;
  let detail = m ? text.slice(m[0].length).trim() : "";
  if (h.length > 60) {
    let cut = h.slice(0, 58);
    const sp = cut.lastIndexOf(" ");
    if (sp > 30) cut = cut.slice(0, sp);
    detail = "…" + text.slice(cut.length).trim();
    h = cut.replace(/[\s,(]+$/, "") + "…";
  }
  return { head: h, detail };
}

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
        { v: `${good.verdict === "pass" ? "Đạt" : "Trượt"} · ${ridx(good.commit_index)}`,
          l: `${fmt.ver(good.version)} bản tốt`, tip: `Giám khảo ${txt(good.judge)}` },
        { v: bad.revoked ? `Thu hồi · ${ridx(bad.revocation_index)}` : "Lọt",
          l: `${fmt.ver(bad.version)} bản xấu` },
        { v: fmt.num(failed.length), l: "mục trượt",
          tip: failed.map((c) => `${c.title}: ${c.why}`).join("\n") || "Không mục nào trượt" },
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

/* --------------------------------------------- frame recorder (module level) */

/* Frames of the last scene run seen by this page, for the replay. Compact: no event strips, no
 * bandwidth series, and only the chunk flows that are new since the previous recorded frame. */
const rec = { key: "", started: null, frames: [], lastSeq: -1, ended: false };
let recOn = false;

function startRecorder() {
  if (recOn) return;
  recOn = true;
  subscribe(recordFrame);
}

function recordFrame(f) {
  const s = sceneOf(f);
  if (!s.n || !isNum(s.started) || !isNum(f.t)) return;
  const key = sceneKey(s);
  const running = s.status === "running";
  if (running && rec.key !== key) {
    rec.key = key;
    rec.started = s.started;
    rec.frames = [];
    rec.lastSeq = -1;
    rec.ended = false;
  }
  if (rec.key !== key || rec.ended) return;
  if (!running) rec.ended = true;  // keep the final frame, then stop
  const last = rec.frames[rec.frames.length - 1];
  if (last && last.t >= f.t) return;
  rec.frames.push(compactFrame(f));
  if (rec.frames.length > REC_MAX) decimate();
}

function compactFrame(f) {
  const out = Object.assign({}, f);
  delete out.events;
  delete out.events_all;
  if (out.bandwidth && typeof out.bandwidth === "object") {
    out.bandwidth = Object.assign({}, out.bandwidth);
    delete out.bandwidth.series;
  }
  const flows = Array.isArray(f.flows) ? f.flows : [];
  let max = rec.lastSeq;
  const fresh = [];
  for (const fl of flows) {
    const q = Number(fl && fl.seq);
    if (!Number.isFinite(q)) continue;
    if (rec.lastSeq >= 0 && q > rec.lastSeq) fresh.push(fl);
    if (q > max) max = q;
  }
  rec.lastSeq = max;
  out.flows = fresh;
  return { t: f.t, maxSeq: max, f: out };
}

/* Over the cap: drop every other frame, handing its flows to the next one (no particle is lost). */
function decimate() {
  const src = rec.frames;
  const out = [];
  for (let i = 0; i < src.length; i++) {
    if (i % 2 === 1 && i < src.length - 1) {
      const next = src[i + 1];
      next.f = Object.assign({}, next.f, { flows: src[i].f.flows.concat(next.f.flows) });
      continue;
    }
    out.push(src[i]);
  }
  rec.frames = out;
}

/* ------------------------------------------------- trace store (module level) */

const TRACE = { id: null, seq: 0, meta: null, records: [], spans: [], version: 0, busy: false, lastAt: 0, missing: false, onChange: null };

/** Page GET /api/trace when the frame's trace head says there is something new (or spans grew). */
function pullTrace(f) {
  const head = f && f.trace;
  if (!head || typeof head !== "object" || TRACE.busy || TRACE.missing) return;
  const now = performance.now();
  if (now - TRACE.lastAt < 300) return;
  const meta = TRACE.meta;
  const changed = head.id !== TRACE.id || (isNum(head.seq) && head.seq > TRACE.seq) || !meta || head.status !== meta.status;
  const growing = head.status === "running" && now - TRACE.lastAt > 600;  // spans grow without new records
  if (!changed && !growing) return;
  TRACE.busy = true;
  TRACE.lastAt = now;
  const since = head.id === TRACE.id ? TRACE.seq : 0;
  fetch(`/api/trace?since=${since}`, { cache: "no-store" })
    .then((res) => {
      if (res.status === 404) TRACE.missing = true;
      return res.ok ? res.json() : null;
    })
    .then((page) => { if (page) mergeTrace(page); })
    .catch(() => { /* next frame retries */ })
    .finally(() => { TRACE.busy = false; });
}

function mergeTrace(page) {
  if (page.id !== TRACE.id) {
    TRACE.records = [];
    TRACE.seq = 0;
  }
  for (const r of page.records || []) if (r && r.seq > TRACE.seq) TRACE.records.push(r);
  if (TRACE.records.length > TRACE_MAX) TRACE.records.splice(0, TRACE.records.length - TRACE_MAX);
  TRACE.id = page.id;
  TRACE.seq = Math.max(TRACE.seq, page.seq || 0);
  TRACE.spans = Array.isArray(page.spans) ? page.spans : [];
  TRACE.meta = { id: page.id, n: page.n, title: page.title, status: page.status, pace: page.pace, started: page.started, ended: page.ended };
  TRACE.version += 1;
  if (TRACE.onChange) TRACE.onChange();
}

/* ------------------------------------------------------------------- view */

/** Mount the demo into container; returns { update(frame), unmount() }. */
export function mount(container, ctx = {}) {
  startRecorder();
  let alive = true;
  let live = null;
  let model = null;
  let selected = memory.selected || 0;
  let pending = false;
  let presenter = false;
  let seenRun = "";
  let scenesKey = "";
  let bugsKey = "";
  let stepsKey = "";
  let curStepNode = null;
  let capKey = "";
  let resultKey = "";
  let transportKey = "";
  let lanesData = null;
  let lanesDataKey = "";
  let cacheKey = "";
  let contentH = 0;
  let hits = [];
  let hover = null;
  let detailItem = null;
  let hlIds = null;
  let logKey = "";
  let logItems = [];
  let logRows = [];
  let logBoundary = -2;
  let paintRaf = 0;
  let dragging = false;
  let palette = null;
  let paletteAt = 0;
  const rp = { on: false, playing: false, t: 0, idx: -1, step: -1, raf: 0, lastTs: 0, seekAt: 0, seekTimer: 0 };
  const cacheCv = document.createElement("canvas");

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
    el("span", { class: "spacer" }), status, presBtn);

  /* ---- stage: map + caption | steps */
  const mapHost = el("div", { class: "map-host" });
  const mapCanvas = el("div", { class: "map-frame dm-mapcanvas" }, mapHost);
  const capKicker = el("div", { class: "dm-cap-kicker" });
  const capHead = el("div", { class: "dm-cap-head" });
  const capDetail = el("div", { class: "dm-cap-detail" });
  const cap = el("div", { class: "dm-cap", "aria-live": "polite" }, capKicker, capHead, capDetail);
  const mapCard = el("section", { class: "card dm-map", "aria-label": "Bản đồ cụm" }, mapCanvas, cap);

  const stepsCount = el("span", { class: "num" });
  const stepsEmpty = el("div", { class: "dm-side-empty" }, "Chưa có bước nào");
  const stepsList = el("ol", { class: "dm-steps", "aria-label": "Các bước của cảnh" });
  const resultHead = el("div", { class: "dm-result-h" });
  const resultBody = el("div");
  const result = el("div", { class: "dm-result", hidden: true }, resultHead, resultBody);
  const side = el("aside", { class: "card dm-side", "aria-label": "Các bước" },
    el("div", { class: "dm-side-head" }, el("span", null, "Các bước"), stepsCount),
    stepsEmpty, stepsList, result);
  const stage = el("div", { class: "dm-stage" }, mapCard, side);

  /* ---- dock */
  const prevBtn = el("button", {
    class: "btn btn--sm btn--icon dm-flip", type: "button", "aria-label": "Bước trước", "data-tip": "Bước trước (←)",
    onclick: () => prevStep(),
  }, icon("chevronRight", 14));
  const playIcon = el("span", { style: "display:flex" }, icon("play", 14));
  const playLabel = el("span", null, "Xem lại");
  const playBtn = el("button", { class: "btn btn--sm", type: "button", onclick: () => togglePlay() }, playIcon, playLabel);
  const nextBtn = el("button", {
    class: "btn btn--sm btn--icon", type: "button", "aria-label": "Bước sau", "data-tip": "Bước sau (→)",
    onclick: () => nextStep(),
  }, icon("chevronRight", 14));
  const speedBtns = SPEEDS.map((s) => el("button", { type: "button", "aria-pressed": "false", onclick: () => setSpeed(s) }, `${s}×`));
  const speedSeg = el("div", { class: "seg", role: "group", "aria-label": "Tốc độ xem lại" }, speedBtns);
  const stepChk = el("input", { type: "checkbox", onchange: () => setStepPause(stepChk.checked) });
  const stepLabel = el("label", {
    class: "dm-check", "data-tip": "Xem lại dừng ở mỗi bước; nhấn → hoặc Space để đi tiếp", "data-tip-pos": "bottom",
  }, stepChk, "Dừng ở mỗi bước");
  const modeText = el("span", { class: "dm-mode", "aria-live": "polite" });
  const liveBtn = el("button", { class: "btn btn--ghost btn--sm", type: "button", hidden: true, onclick: () => exitReplay() }, "Về trực tiếp");
  const tabTrace = el("button", { type: "button", onclick: () => setTab("trace") }, "Dấu vết");
  const tabLog = el("button", { type: "button", onclick: () => setTab("log") }, "Nhật ký");
  const tabs = el("div", { class: "seg", role: "group", "aria-label": "Xem" }, tabTrace, tabLog);
  const laneSel = el("select", {
    class: "select dm-lanesel", "aria-label": "Lọc theo làn",
    onchange: () => { prefs.lane = laneSel.value; savePrefs(); logKey = ""; paint(); },
  }, LANE_FILTERS.map(([v, l]) => el("option", { value: v }, l)));
  laneSel.value = LANE_FILTERS.some(([v]) => v === prefs.lane) ? prefs.lane : "all";
  const foldBtn = el("button", {
    class: "btn btn--ghost btn--sm btn--icon dm-fold", type: "button", onclick: () => setDockOpen(!dockOpen()),
  }, icon("chevronDown", 14));
  const head = el("div", { class: "dm-dock-head" },
    prevBtn, playBtn, nextBtn, speedSeg, stepLabel, modeText, liveBtn,
    el("span", { class: "spacer" }), tabs, laneSel, foldBtn);
  const axisCv = el("canvas");
  const axis = el("div", { class: "dm-axis", role: "slider", "aria-label": "Thời gian trong cảnh", tabindex: "-1" }, axisCv);
  const lanesCv = el("canvas");
  const lanesBox = el("div", { class: "dm-lanes" }, lanesCv);
  const logList = el("ol", { class: "dm-log" });
  const logBox = el("div", { class: "dm-logwrap", hidden: true }, logList);
  const bodyEmpty = el("div", { class: "dm-empty", hidden: true });
  const tip = el("div", { class: "tooltip dm-tip", role: "tooltip" });
  const detail = el("div", { class: "dm-detail", hidden: true });
  const body = el("div", { class: "dm-body" }, lanesBox, logBox, bodyEmpty, tip, detail);
  const grip = el("div", { class: "dm-grip", "aria-hidden": "true", title: "Kéo để đổi chiều cao" });
  const dock = el("section", { class: "card dm-dock", "aria-label": "Dấu vết và nhật ký" }, grip, head, axis, body);

  container.append(bar, stage, dock);

  /* ---- map: one topology per layer; a seek builds a fresh one so nothing animates backwards */
  let topoMod = null;
  let topo = null;
  let topoLayer = null;
  let topoErr = false;

  function feed(frame) {
    if (!topo || !frame) return;
    try {
      topo.update(frame);
    } catch (err) {
      if (!topoErr) {
        topoErr = true;
        console.error("[fleetcast] demo: map update failed:", err);
      }
    }
  }

  function makeTopo(frame) {
    if (!topoMod || !alive) return;
    const layer = el("div", { class: "dm-layer" });
    mapHost.append(layer);
    let next;
    try {
      next = topoMod.createTopology(layer, { mode: "view" });
    } catch (err) {
      layer.remove();
      mapUnavailable(err);
      return;
    }
    const old = topo;
    const oldLayer = topoLayer;
    topo = next;
    topoLayer = layer;
    if (hlIds && typeof next.highlight === "function") next.highlight(hlIds);
    feed(frame);
    if (old) {
      // drop the old map once the new one has painted (no blank frame in between)
      requestAnimationFrame(() => requestAnimationFrame(() => {
        try { old.destroy(); } catch { /* ignore */ }
        if (oldLayer) oldLayer.remove();
      }));
    }
  }

  function mapUnavailable(err) {
    console.warn("[fleetcast] demo: map unavailable:", err && err.message ? err.message : err);
    if (topo) {
      try { topo.destroy(); } catch { /* ignore */ }
      topo = null;
    }
    topoMod = null;
    mapHost.replaceChildren(el("div", { class: "empty" },
      el("div", { class: "empty-icon" }, icon("broadcast", 22)),
      el("div", { class: "empty-title" }, "Bản đồ chưa sẵn sàng"),
      el("div", { class: "empty-sub" }, "Các bước và dấu vết vẫn cập nhật.")));
  }

  import("../topology.js").then((mod) => {
    if (!alive) return;
    if (typeof mod.createTopology !== "function") {
      mapUnavailable(new Error("topology.js has no createTopology export"));
      return;
    }
    topoMod = mod;
    const frames = framesNow();
    if (rp.on && frames[rp.idx]) makeTopo(seedFrame(frames[rp.idx]));
    else makeTopo(live);
  }, (err) => {
    if (alive) mapUnavailable(err);
  });

  /* First frame for a fresh map at a recorded frame: its flows only set the map's "last drawn" mark. */
  function seedFrame(r) {
    return Object.assign({}, r.f, { flows: [{ seq: Math.max(0, r.maxSeq), t: r.t }] });
  }

  function setHighlight(ids) {
    hlIds = Array.isArray(ids) && ids.length ? ids : null;
    if (topo && typeof topo.highlight === "function") topo.highlight(hlIds);
  }

  /* ---- model of the shown scene */
  function rebuildModel() {
    const f = live;
    const s = sceneOf(f);
    if (!s.n || !isNum(s.started)) {
      model = null;
      return;
    }
    const tm = TRACE.meta;
    const useTrace = !!(tm && tm.n === s.n && isNum(tm.started) && Math.abs(tm.started - s.started) < 3);
    const origin = useTrace ? tm.started : s.started;
    const steps = [];
    if (useTrace) {
      for (const r of TRACE.records) {
        if (r.lane === "step") steps.push({ k: steps.length + 1, t: r.t, text: r.text || "", head: r.head || "" });
      }
    }
    // the frame's log may be a beat ahead of the last trace page
    for (const e of Array.isArray(s.log) ? s.log : []) {
      const t = isNum(e.t) ? Math.max(0, e.t - origin) : 0;
      const text = String(e.text || "");
      if (steps.some((x) => x.text === text && Math.abs(x.t - t) < 0.6)) continue;
      if (steps.length && t < steps[steps.length - 1].t - 0.01) continue;
      steps.push({ k: steps.length + 1, t, text, head: String(e.head || "") });
    }
    const running = s.status === "running";
    const now = isNum(f.t) ? f.t - origin : 0;
    const end = running ? now : isNum(s.ended) ? s.ended - origin : now;
    model = {
      key: sceneKey(s), n: s.n, title: s.title || (f.scenes || {})[s.n] || "", status: s.status || "idle",
      origin, steps, end: Math.max(0.1, end), running, useTrace,
    };
  }

  const framesNow = () => (model && rec.key === model.key ? rec.frames : []);
  const canReplay = () => !!model && !model.running && model.status !== "idle";

  function stepIndexAt(t) {
    const steps = model ? model.steps : [];
    let i = -1;
    for (let j = 0; j < steps.length; j++) if (steps[j].t <= t + 1e-6) i = j;
    return i;
  }

  function curStep() {
    if (!model || !model.steps.length) return -1;
    return rp.on ? rp.step : model.steps.length - 1;
  }

  function domain() {
    if (!model) return 10;
    if (model.running) return Math.max(10, Math.ceil((model.end + 1.5) / 10) * 10);
    return Math.max(1, model.end);
  }

  const playheadT = () => (!model ? 0 : rp.on ? rp.t : model.end);

  /* ---- replay */
  function frameAt(frames, abs) {
    let lo = 0;
    let hi = frames.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (frames[mid].t <= abs) { best = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return best;
  }

  function enterReplay(t, step) {
    if (!canReplay()) return false;
    rp.on = true;
    rp.playing = false;
    logBoundary = -2;
    seek(t, step);
    return true;
  }

  function seek(t, step) {
    if (!model) return;
    rp.t = clamp(isNum(t) ? t : 0, 0, model.end);
    rp.step = step !== undefined ? step : stepIndexAt(rp.t);
    rp.lastTs = 0;
    const frames = framesNow();
    if (frames.length) {
      rp.idx = frameAt(frames, rp.t + model.origin);
      scheduleMapReset();
    }
    paint();
  }

  function scheduleMapReset() {
    clearTimeout(rp.seekTimer);
    const go = () => {
      rp.seekTimer = 0;
      rp.seekAt = performance.now();
      const frames = framesNow();
      if (rp.on && frames[rp.idx]) makeTopo(seedFrame(frames[rp.idx]));
    };
    const wait = 110 - (performance.now() - rp.seekAt);
    if (wait <= 0) go();
    else rp.seekTimer = setTimeout(go, wait);
  }

  function advance(target) {
    const frames = framesNow();
    if (!frames.length || !model) return;
    const abs = target + model.origin;
    let fed = 0;
    while (rp.idx + 1 < frames.length && frames[rp.idx + 1].t <= abs && fed < 6) {
      rp.idx += 1;
      fed += 1;
      if (!rp.seekTimer) feed(frames[rp.idx].f);
    }
    if (rp.idx + 1 < frames.length && frames[rp.idx + 1].t <= abs) {  // far behind (hidden tab): jump
      rp.idx = frameAt(frames, abs);
      scheduleMapReset();
    }
  }

  function setPlaying(on) {
    rp.playing = !!on && rp.on;
    rp.lastTs = 0;
    if (rp.playing && !rp.raf) rp.raf = requestAnimationFrame(tick);
    if (!rp.playing && rp.raf) {
      cancelAnimationFrame(rp.raf);
      rp.raf = 0;
    }
    paint();
  }

  function tick(ts) {
    rp.raf = 0;
    if (!alive || !rp.on || !rp.playing || !model) return;
    const dt = rp.lastTs ? Math.min(0.25, (ts - rp.lastTs) / 1000) : 0;
    rp.lastTs = ts;
    let target = rp.t + dt * prefs.speed;
    let stopAt = -1;
    if (prefs.stepPause) {
      const nx = model.steps[rp.step + 1];
      if (nx && nx.t <= target) {
        target = Math.max(rp.t, nx.t);
        stopAt = rp.step + 1;
      }
    }
    let atEnd = false;
    if (target >= model.end) {
      target = model.end;
      atEnd = true;
    }
    advance(target);
    rp.t = target;
    if (stopAt >= 0) {
      rp.step = stopAt;
      rp.playing = false;
    } else if (!prefs.stepPause) {
      rp.step = stepIndexAt(rp.t);
    }
    if (atEnd) rp.playing = false;
    paintNow();
    if (rp.playing) rp.raf = requestAnimationFrame(tick);
  }

  function togglePlay() {
    if (!canReplay()) return;
    if (!rp.on) {
      enterReplay(0, -1);
      setPlaying(true);
      return;
    }
    if (rp.playing) {
      setPlaying(false);
      return;
    }
    if (rp.t >= model.end - 0.01) {
      seek(0, -1);
      setPlaying(true);
      return;
    }
    if (prefs.stepPause) {
      nextStep();
      return;
    }
    setPlaying(true);
  }

  function nextStep() {
    if (!canReplay() || !model.steps.length) return;
    if (!rp.on) {
      enterReplay(model.steps[0].t, 0);
      return;
    }
    const j = rp.step + 1;
    const nx = model.steps[j];
    if (!nx) {
      if (rp.t < model.end - 0.01 && !rp.playing) setPlaying(true);  // after the last step: to the end
      return;
    }
    if (prefs.stepPause) {
      if (nx.t <= rp.t + 0.05) {  // said at the same moment: just the next line
        rp.step = j;
        paint();
        return;
      }
      if (!rp.playing) setPlaying(true);  // plays until steps[j], then stops there
      return;
    }
    seek(nx.t, j);
  }

  function prevStep() {
    if (!canReplay() || !model.steps.length) return;
    if (!rp.on) {
      const k = model.steps.length - 1;
      enterReplay(model.steps[k].t, k);
      return;
    }
    setPlaying(false);
    const cur = model.steps[rp.step];
    if (cur && rp.t > cur.t + 0.3) {  // first back to the start of the current step
      seek(cur.t, rp.step);
      return;
    }
    const j = Math.max(0, rp.step - 1);
    seek(model.steps[j].t, j);
  }

  function goStep(i) {
    if (!canReplay() || !model.steps[i]) return;
    if (!rp.on) enterReplay(model.steps[i].t, i);
    else {
      setPlaying(false);
      seek(model.steps[i].t, i);
    }
  }

  function seekTo(t) {
    if (!canReplay()) return;
    if (!rp.on) enterReplay(t);
    else {
      setPlaying(false);
      seek(t);
    }
  }

  function exitReplay() {
    if (!rp.on) return;
    rp.on = false;
    setPlaying(false);
    clearTimeout(rp.seekTimer);
    rp.seekTimer = 0;
    logBoundary = -2;
    if (topoMod && live) makeTopo(live);
    paint();
  }

  function setSpeed(s) {
    prefs.speed = s;
    savePrefs();
    paint();
  }

  function setStepPause(on) {
    prefs.stepPause = !!on;
    savePrefs();
    if (rp.on && prefs.stepPause) rp.step = stepIndexAt(rp.t);
    paint();
  }

  /* ---- actions */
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
    if (!f || pending || !selected || f.mode !== "sim" || sceneOf(f).status === "running") return;
    const reqBody = {};
    if (f.trace) reqBody.pace = prefs.pace === "slow" ? "slow" : "normal";
    if (selected === 6) reqBody.bug = bugSel.value || f.bug_default;
    pending = true;
    exitReplay();
    closeDetail();
    paintNow();
    await api.post(`scene/${selected}`, reqBody);
    pending = false;
    if (alive) paintNow();
  }

  function setPresenter(on) {
    presenter = !!on;
    document.documentElement.classList.toggle(PRESENTER, presenter);
    presBtn.setAttribute("aria-pressed", String(presenter));
    setText(presBtn, presenter ? "Thoát trình chiếu" : "Trình chiếu");
    presBtn.dataset.tip = presenter ? "Hiện lại thanh bên và thanh trên (Esc)" : "Ẩn thanh bên và thanh trên; Esc để thoát";
    paint();
  }

  function setTab(t) {
    prefs.tab = t === "log" ? "log" : "trace";
    savePrefs();
    if (!dockOpen()) prefs.dockOpen = true;
    closeDetail();
    applyDock();
  }

  function dockOpen() {
    return prefs.dockOpen === null || prefs.dockOpen === undefined ? window.innerHeight >= 820 : !!prefs.dockOpen;
  }

  function setDockOpen(on) {
    prefs.dockOpen = !!on;
    savePrefs();
    applyDock();
  }

  function clampDockH(h) {
    const room = (container.clientHeight || window.innerHeight) - 360;
    return clamp(Math.round(h), 96, Math.max(120, room));
  }

  function applyDock() {
    const open = dockOpen();
    dock.classList.toggle("is-collapsed", !open);
    body.style.height = open ? `${clampDockH(prefs.dockH)}px` : "";
    foldBtn.setAttribute("aria-label", open ? "Thu gọn" : "Mở rộng");
    foldBtn.dataset.tip = open ? "Thu gọn" : "Mở rộng";
    const isLog = prefs.tab === "log";
    show(lanesBox, !isLog);
    show(logBox, isLog);
    show(laneSel, isLog);
    tabTrace.setAttribute("aria-pressed", String(!isLog));
    tabLog.setAttribute("aria-pressed", String(isLog));
    cacheKey = "";
    logKey = "";
    paint();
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
    rebuildModel();
    if (rp.on && !canReplay()) {  // a new run started under the replay
      rp.on = false;
      rp.playing = false;
    }
    paintBar();
    paintSteps();
    paintCaption();
    paintResult();
    paintTransport();
    drawAxis();
    drawLanes();
    paintLog();
  }

  function paintBar() {
    const f = live;
    const s = sceneOf(f);
    const running = s.status === "running" && !!s.n;
    const sim = f.mode === "sim";
    const list = Object.entries(f.scenes || {})
      .map(([n, title]) => ({ n: Number(n), title: String(title ?? "") }))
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
    sceneSel.disabled = running || pending;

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
    bugSel.disabled = !sim || running || pending;

    const paceOK = !!f.trace;  // a server without the trace also ignores the pace
    paceNormal.setAttribute("aria-pressed", String(prefs.pace !== "slow" || !paceOK));
    paceSlow.setAttribute("aria-pressed", String(prefs.pace === "slow" && paceOK));
    paceNormal.disabled = !sim || running || pending;
    paceSlow.disabled = !sim || running || pending || !paceOK;
    paceSlow.dataset.tip = paceOK ? "Các máy gửi khối chậm 4× trong lúc chạy cảnh" : "Máy chủ này chưa hỗ trợ (cần khởi động lại)";

    runBtn.disabled = !sim || running || pending || !selected;
    setText(runLabel, running ? "Đang chạy…" : pending ? "Đang gửi…" : "Chạy");

    let noteMsg = "";
    let warn = false;
    const judge = f.validator && f.validator.judge_kind;
    if (!sim) noteMsg = "Chỉ chạy ở chế độ mô phỏng";
    else if (!running && judge === "claude" && !NOT_JUDGED.has(selected)) {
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
      if (running) { word = "Đang chạy"; dot += " dm-dot-live is-pulsing"; }
      else if (uncaught(s)) { word = "Không bắt được"; dot += " status-dot--critical"; }
      else if (s.status === "done") { word = "Xong"; dot += " status-dot--good"; }
      else if (s.status === "failed") { word = "Lỗi"; dot += " status-dot--critical"; }
      else if (s.status === "cancelled") word = "Đã dừng";
      const el0 = isNum(s.started) ? (running ? f.t : isNum(s.ended) ? s.ended : f.t) - s.started : null;
      line = [`Cảnh ${s.n}`, word, isNum(el0) ? secs(el0) : "", s.pace === "slow" ? "chậm 4×" : ""].filter(Boolean).join(" · ");
    }
    if (statusDot.className !== dot) statusDot.className = dot;
    setText(statusText, line);
  }

  function renderStep(st) {
    const n = el("span", { class: "dm-step-n" });
    const h = el("span", { class: "dm-step-h" });
    const t = el("span", { class: "dm-step-t" });
    const d = el("div", { class: "dm-step-d", hidden: true });
    const li = el("li", { class: "dm-step", onclick: () => goStep(st.k - 1) }, n, h, t, d);
    li._p = { n, h, t, d, mk: "" };
    return li;
  }

  function paintSteps() {
    const steps = model ? model.steps : [];
    const cur = curStep();
    const key = `${model ? model.key : ""}|${steps.length}|${steps.length ? steps[steps.length - 1].text : ""}|${cur}|${rp.on}`;
    if (key === stepsKey) return;
    stepsKey = key;
    show(stepsEmpty, !steps.length);
    setText(stepsCount, steps.length ? `${Math.max(0, cur + 1)}/${steps.length}` : "");
    let curNode = null;
    syncList(stepsList, steps, "k", renderStep, (li, st, i) => {
      const p = li._p;
      const parts = splitStep(st);
      setText(p.h, parts.head);
      setText(p.t, secs(st.t));
      if (li.title !== st.text) li.title = st.text;
      const done = i < cur;
      const current = i === cur;
      li.classList.toggle("is-done", done);
      li.classList.toggle("is-current", current);
      li.classList.toggle("is-future", rp.on && i > cur);
      if (current) {
        li.setAttribute("aria-current", "step");
        curNode = li;
      } else li.removeAttribute("aria-current");
      const mk = done ? "done" : String(st.k);
      if (p.mk !== mk) {
        p.mk = mk;
        p.n.replaceChildren(done ? icon("check", 12) : String(st.k));
      }
      show(p.d, current && !!parts.detail);
      if (current) setText(p.d, parts.detail);
    });
    curStepNode = curNode;
    if (curNode) scrollCurrentStep();
    else if (!steps.length) stepsList.scrollTop = 0;
  }

  /* Keep the current step in view (also when the list shrinks: the result shows, the dock opens). */
  function scrollCurrentStep() {
    const node = curStepNode;
    if (!node || !node.isConnected) return;
    const top = node.offsetTop;
    const bottom = top + node.offsetHeight;
    if (top < stepsList.scrollTop + 4) stepsList.scrollTop = Math.max(0, top - 8);
    else if (bottom > stepsList.scrollTop + stepsList.clientHeight - 4) stepsList.scrollTop = bottom - stepsList.clientHeight + 8;
  }

  function paintCaption() {
    let kicker = "";
    let mode = "";
    let headText = "";
    let detailText = "";
    let idle = false;
    if (!model) {
      headText = "Chọn cảnh rồi bấm Chạy";
      idle = true;
    } else {
      const i = curStep();
      const st = model.steps[i];
      kicker = i >= 0 ? `Bước ${i + 1}/${model.steps.length}` : `Cảnh ${model.n}`;
      if (rp.on) mode = `Xem lại ${prefs.speed}×`;
      else if (model.running) mode = "Trực tiếp";
      if (st) {
        const p = splitStep(st);
        headText = p.head;
        detailText = p.detail;
      } else {
        headText = `Cảnh ${model.n} · ${model.title}`;
        detailText = rp.on ? "Nhấn → để bắt đầu" : model.running ? "Đang chuẩn bị…" : "";
        idle = !rp.on && !model.running;
      }
      if (!rp.on && model.status === "failed") detailText = sceneOf(live).error || detailText;
    }
    const key = [kicker, mode, headText, detailText, idle].join("\u0001");
    if (key === capKey) return;
    capKey = key;
    capKicker.replaceChildren(...[kicker ? el("span", null, kicker) : null, mode ? el("b", null, mode) : null].filter(Boolean));
    setText(capHead, headText);
    capHead.title = headText;
    setText(capDetail, detailText);
    capDetail.title = detailText;
    cap.classList.toggle("is-idle", idle);
  }

  function paintResult() {
    const s = sceneOf(live);
    // hidden while replaying: the story first, the outcome at the end
    const ended = !!s.n && (s.status === "done" || s.status === "failed") && !rp.on;
    const key = ended ? `${sceneKey(s)}|${s.status}` : "";
    if (key === resultKey) return;
    resultKey = key;
    show(result, ended);
    if (!ended) return;
    const r = s.result && typeof s.result === "object" ? s.result : null;
    let good = s.status === "done";
    let word = good ? "Xong" : "Lỗi";
    let content = null;
    if (s.status === "failed") {
      content = el("div", { class: "dm-result-msg", title: s.error || "" }, s.error || "Cảnh gặp lỗi.");
    } else if (s.n === 6 && r) {
      good = r.caught === true;
      word = good ? `Bắt được ${r.invariant || ""}` : "Không bắt được";
      const label = (live.bug_labels || {})[r.bug] || r.bug || "";
      content = el("div", { class: "dm-result-msg", title: r.message || "" }, [label, r.message].filter(Boolean).join(" · "));
    } else {
      const facts = factsFor(s.n, r);
      if (facts.length) {
        content = el("div", { class: "dm-facts" }, facts.map((x) => el("div", { class: "dm-fact", title: [x.l, x.tip].filter(Boolean).join(" · ") },
          el("div", { class: "dm-fact-v" }, x.v), el("div", { class: "dm-fact-l" }, x.l))));
      }
    }
    resultHead.replaceChildren(
      el("span", { class: `status-dot status-dot--${good ? "good" : "critical"}`, "aria-hidden": "true" }),
      el("b", null, "Kết quả"), el("span", null, word));
    resultBody.replaceChildren(...(content ? [content] : []));
  }

  function paintTransport() {
    const can = canReplay();
    const has = !!(model && model.steps.length);
    const frames = framesNow();
    const atEnd = rp.on && model && rp.t >= model.end - 0.01;
    const waiting = rp.on && !rp.playing && prefs.stepPause && model && rp.step + 1 < model.steps.length;
    const key = [can, has, rp.on, rp.playing, atEnd, waiting, prefs.speed, prefs.stepPause, frames.length > 0,
      model ? model.running : "", rp.step, model ? model.steps.length : 0].join("|");
    if (key === transportKey) return;
    transportKey = key;
    prevBtn.disabled = !can || !has;
    nextBtn.disabled = !can || !has;
    playBtn.disabled = !can;
    playBtn.classList.toggle("btn--primary", can && !rp.on);
    const playing = rp.on && rp.playing;
    const label = !rp.on ? "Xem lại" : playing ? "Tạm dừng" : atEnd ? "Xem lại" : waiting ? "Tiếp" : "Phát";
    setText(playLabel, label);
    if (playIcon.dataset.k !== String(playing)) {
      playIcon.dataset.k = String(playing);
      playIcon.replaceChildren(icon(playing ? "pause" : "play", 14));
    }
    speedBtns.forEach((b, i) => b.setAttribute("aria-pressed", String(SPEEDS[i] === prefs.speed)));
    stepChk.checked = prefs.stepPause;
    const parts = [];
    if (model && model.running) parts.push(el("b", null, "Trực tiếp"), " · đang ghi để xem lại");
    else if (rp.on) {
      parts.push(el("b", null, `Đang xem lại · ${prefs.speed}×`));
      if (waiting) parts.push(` · bước ${rp.step + 1}/${model.steps.length}, nhấn → để tiếp`);
      else if (!frames.length) parts.push(" · bản đồ giữ trạng thái cuối");
    } else if (can) parts.push(frames.length ? "Có thể xem lại" : "Chỉ có dấu vết");
    modeText.title = can && !rp.on && !frames.length ? "Cảnh chạy trước khi mở trang: bản đồ không có hình để xem lại" : "";
    modeText.replaceChildren(...parts);
    show(liveBtn, rp.on);
  }

  /* ---- colors from the CSS tokens (so the canvas follows the design refresh) */
  function pal() {
    const now = performance.now();
    if (palette && now - paletteAt < 2000) return palette;
    const cs = getComputedStyle(document.documentElement);
    const v = (name, fallback) => (cs.getPropertyValue(name) || "").trim() || fallback;
    const text3 = v("--text-3", "#7d8088");
    palette = {
      text: v("--text", "#ededef"), text2: v("--text-2", "#a1a3aa"), text3, text4: v("--text-4", text3),
      border: v("--border", "#232428"), strong: v("--border-strong", "#2e3035"), grid: v("--grid", "#1a1b1e"),
      panel: v("--panel", "#111214"), raised: v("--raised", "#18191c"), raised2: v("--raised-2", "#1e1f23"),
      good: v("--good", "#0aac23"), warning: v("--warning", "#fbb315"), serious: v("--serious", "#f18a59"),
      critical: v("--critical", "#dc3c3d"), font: v("--font", "system-ui, sans-serif"), mono: v("--font-mono", "monospace"),
    };
    paletteAt = now;
    return palette;
  }

  function prep(cv, w, h) {
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const W = Math.max(1, Math.round(w * dpr));
    const H = Math.max(1, Math.round(h * dpr));
    if (cv.width !== W) cv.width = W;
    if (cv.height !== H) cv.height = H;
    if (cv.style.width !== `${w}px`) cv.style.width = `${w}px`;
    if (cv.style.height !== `${h}px`) cv.style.height = `${h}px`;
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    return g;
  }

  const xOf = (t, w) => GUTTER + (clamp(t, 0, domain()) / domain()) * Math.max(1, w - GUTTER - PAD_R);
  const tOf = (x, w) => clamp(((x - GUTTER) / Math.max(1, w - GUTTER - PAD_R)) * domain(), 0, model ? model.end : 0);

  /* ---- time axis + scrubber */
  function drawAxis() {
    const w = axis.clientWidth;
    if (!w) return;
    const g = prep(axisCv, w, AXIS_H);
    const c = pal();
    g.clearRect(0, 0, w, AXIS_H);
    axis.classList.toggle("is-off", !canReplay());
    if (!model) return;
    const T = domain();
    const now = playheadT();
    g.textBaseline = "middle";
    g.font = `500 12px ${c.font}`;
    g.fillStyle = c.text2;
    g.textAlign = "left";
    g.fillText(`${secs(now)} / ${secs(model.end)}`, 12, AXIS_H / 2);
    // ticks
    const span = w - GUTTER - PAD_R;
    const step = niceStep(T, span);
    g.font = `400 12px ${c.font}`;
    g.fillStyle = c.text3;
    g.textAlign = "center";
    for (let t = 0; t <= T + 1e-6; t += step) {
      const x = xOf(t, w);
      g.fillRect(Math.round(x), AXIS_H - 4, 1, 4);
      if (t > 0 && x < w - PAD_R - 10) g.fillText(tickLabel(t), x, AXIS_H - 11);
    }
    // narration steps: numbered marks on top
    const cur = curStep();
    let lastX = -Infinity;
    model.steps.forEach((st, i) => {
      const x = xOf(st.t, w);
      const isCur = i === cur;
      g.fillStyle = isCur ? c.text : c.text4;
      g.fillRect(Math.round(x), 0, 1, 6);
      if (isCur || x - lastX >= 16) {
        const label = String(st.k);
        g.font = `${isCur ? 600 : 500} 12px ${c.font}`;
        if (isCur) {
          const tw = Math.max(16, g.measureText(label).width + 8);
          g.fillStyle = c.text;
          roundRect(g, x - tw / 2, 5, tw, 15, 4);
          g.fill();
          g.fillStyle = c.panel;
        } else g.fillStyle = c.text3;
        g.fillText(label, x, 13);
        lastX = x;
      }
    });
    // playhead
    const px = xOf(now, w);
    g.fillStyle = c.text;
    g.fillRect(Math.round(px) - 1, 0, 2, AXIS_H);
    axis.setAttribute("aria-valuemin", "0");
    axis.setAttribute("aria-valuemax", model.end.toFixed(1));
    axis.setAttribute("aria-valuenow", now.toFixed(1));
    axis.setAttribute("aria-valuetext", secs(now));
  }

  function roundRect(g, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    g.beginPath();
    g.moveTo(x + rr, y);
    g.arcTo(x + w, y, x + w, y + h, rr);
    g.arcTo(x + w, y + h, x, y + h, rr);
    g.arcTo(x, y + h, x, y, rr);
    g.arcTo(x, y, x + w, y, rr);
    g.closePath();
  }

  /* ---- trace lanes: data */
  function laneData() {
    const f = live || {};
    const useTrace = !!(model && model.useTrace);
    const key = [useTrace ? TRACE.version : "none", model ? model.key : "", (f.peers || []).length, f.trial_group,
      [...memory.expanded].join(",")].join("|");
    if (key === lanesDataKey && lanesData) return lanesData;
    lanesDataKey = key;
    const recs = useTrace ? TRACE.records : [];
    const spans = useTrace ? TRACE.spans : [];
    const rooms = new Map();
    const addMember = (g, id) => {
      if (!g || !id) return;
      if (!rooms.has(g)) rooms.set(g, new Set());
      rooms.get(g).add(id);
    };
    for (const p of f.peers || []) addMember(p.group, p.id);
    for (const sp of spans) if (sp.kind === "chunks" && String(sp.lane).startsWith("room:")) addMember(sp.lane.slice(5), sp.node);
    const gws = new Set((f.gateways || []).map((g) => g.id).filter(Boolean));
    for (const sp of spans) if (sp.lane === "gateway") gws.add(sp.node);
    const byLane = new Map();
    for (const r of recs) {
      if (r.lane === "step") continue;
      if (!byLane.has(r.lane)) byLane.set(r.lane, []);
      byLane.get(r.lane).push(r);
    }
    const lanes = [{ id: "raft", label: "Raft", kind: "raft" }, { id: "origin", label: "Kho gốc", kind: "origin" }];
    for (const g of [...rooms.keys()].sort(natural)) {
      lanes.push({ id: `room:${g}`, label: `Phòng ${g}`, sub: g === f.trial_group ? "thử" : "", kind: "room", room: g, members: [...rooms.get(g)].sort(natural) });
    }
    lanes.push({ id: "judge", label: "Giám khảo", kind: "judge" }, { id: "tpc", label: "Rào 2PC", kind: "tpc" },
      { id: "gateway", label: "Gateway", kind: "gateway", members: [...gws].sort(natural) });
    if (byLane.has("fleet")) lanes.push({ id: "fleet", label: "Khác", kind: "fleet" });
    // geometry
    let y = 2;
    for (const L of lanes) {
      L.y = y;
      if (L.kind === "room") {
        const n = Math.max(1, L.members.length);
        if (memory.expanded.has(L.room)) {
          L.h = 22 + n * 18;
          L.tracks = L.members.map((id, i) => ({ id, y: y + 22 + i * 18 + 5, h: 8 }));
        } else {
          L.h = Math.max(LANE_H, 4 + n * 5 + 3);
          L.tracks = L.members.map((id, i) => ({ id, y: y + 4 + i * 5, h: 3 }));
        }
      } else if (L.kind === "origin") {
        L.h = LANE_H;
        L.tracks = [{ id: "upload", y: y + 6, h: 4 }, { id: "serve", y: y + 12, h: 4 }];
      } else if (L.kind === "gateway") {
        const n = Math.max(1, L.members.length);
        L.h = Math.max(LANE_H, 6 + n * 6);
        const top = y + (L.h - n * 6) / 2 + 1;
        L.tracks = L.members.map((id, i) => ({ id, y: top + i * 6, h: 4 }));
      } else {
        L.h = LANE_H;
      }
      y += L.h;
    }
    contentH = y + 4;
    const raft = byLane.get("raft") || [];
    lanesData = { lanes, byLane, spans, judge: deriveJudge(raft, byLane.get("judge") || []), tpc: deriveTpc(raft, byLane.get("tpc") || []) };
    cacheKey = "";
    return lanesData;
  }

  function deriveJudge(raft, judge) {
    const by = new Map();
    const get = (v) => {
      if (!by.has(v)) by.set(v, { v, t0: Infinity, t1: null, verdict: "", manual: false, recs: [] });
      return by.get(v);
    };
    for (const r of raft) {
      if (!r.version) continue;
      if (r.cmd === "set_trial") {
        const j = get(r.version);
        j.t0 = Math.min(j.t0, r.t);
        j.recs.push(r);
      } else if (r.cmd === "verdict" || r.cmd === "approve") {
        const j = get(r.version);
        j.t0 = Math.min(j.t0, r.t);
        j.t1 = r.t;
        j.verdict = r.state === "approved" ? "pass" : "fail";
        j.manual = r.cmd === "approve";
        j.recs.push(r);
      }
    }
    for (const r of judge) {
      if (!r.version) {
        continue;
      }
      const j = get(r.version);
      j.t0 = Math.min(j.t0, r.t);
      j.recs.push(r);
    }
    const out = [...by.values()].filter((j) => Number.isFinite(j.t0));
    for (const j of out) j.recs.sort((a, b) => a.seq - b.seq);
    return out;
  }

  function deriveTpc(raft, tpc) {
    const by = new Map();
    const get = (id) => {
      if (!by.has(id)) by.set(id, { txid: id, t0: null, t1: null, version: null, decision: "", recs: [], voters: new Set(), blame: [] });
      return by.get(id);
    };
    for (const r of raft) {
      if (!r.txid) continue;
      const x = get(r.txid);
      x.recs.push(r);
      if (r.cmd === "tpc_start") {
        x.t0 = r.t;
        x.version = r.version;
      } else if (r.cmd === "tpc_decide") {
        x.t1 = r.t;
        x.decision = r.state === "current" ? "commit" : "abort";
        if (!x.version) x.version = r.version;
        if (Array.isArray(r.ids)) x.blame = r.ids;
      }
    }
    for (const r of tpc) {
      if (!r.txid) continue;
      const x = get(r.txid);
      x.recs.push(r);
      if (r.ev === "tpc_vote") x.voters.add(r.node);
    }
    const out = [...by.values()].filter((x) => x.t0 !== null);
    for (const x of out) x.recs.sort((a, b) => a.seq - b.seq);
    return out;
  }

  /* ---- trace lanes: drawing */
  function markStyle(r, c) {
    const vc = r.version ? versionColor(r.version) : c.text2;
    switch (r.ev) {
      case "raft_commit":
        if (r.state === "dead") return { shape: "x", color: c.critical, size: 4 };
        if (r.state === "abort") return { shape: "diamond", color: c.critical, size: 4, hollow: true };
        if (r.state === "current") return { shape: "diamond", color: vc, size: 5.5 };
        if (r.state) return { shape: "diamond", color: vc, size: 4 };
        return { shape: "tick", color: c.text3, size: 6 };
      case "raft_leader": return { shape: "dot", color: c.text, size: 3.5, hollow: true };
      case "publish": return { shape: "diamond", color: vc, size: 4 };
      case "upload_interrupted": return { shape: "x", color: c.warning, size: 4 };
      case "version_switch": return { shape: "dot", color: vc, size: 3 };
      case "version_complete": return null;  // the end of the machine's bar shows it
      case "app_load": return { shape: "dot", color: vc, size: 2.5, hollow: true };
      case "app_unload": return { shape: "dot", color: c.text3, size: 2.5, hollow: true };
      case "app_load_failed": case "revocation_received": case "chunk_rejected": case "bad_signature":
        return { shape: "x", color: c.critical, size: 3.5 };
      case "node_killed": return { shape: "x", color: c.critical, size: 4.5 };
      case "node_restarted": return { shape: "dot", color: c.good, size: 3.5, hollow: true };
      case "quarantined": return { shape: "square", color: c.serious, size: 3.5 };
      case "quarantine_lifted": return { shape: "square", color: c.text2, size: 3.5, hollow: true };
      case "slow": case "fault_set": return { shape: "x", color: r.fault === false ? c.text3 : c.serious, size: 3.5 };
      case "room_assigned": return { shape: "line", color: c.text2 };
      case "partition": return { shape: "line", color: c.critical };
      case "heal": return { shape: "line", color: c.good };
      case "eval_answers": return { shape: "dot", color: c.text2, size: 2.5 };
      case "judge_start": return { shape: "tick", color: c.text, size: 7 };
      case "judge_verdict": return { shape: "diamond", color: r.verdict === "pass" ? c.good : c.critical, size: 4 };
      case "verdict_submitted": return { shape: "tick", color: c.text2, size: 6 };
      case "verdict_rejected": case "judge_unavailable": case "eval_set_invalid": return { shape: "x", color: c.warning, size: 3.5 };
      case "judge_blocked": return { shape: "x", color: r.fault ? c.warning : c.text3, size: 3.5 };
      case "tpc_vote": return { shape: "dot", color: c.text2, size: 1.6 };
      case "tpc_votes": return { shape: "diamond", color: c.text, size: 3.5 };
      case "tpc_broadcast": return { shape: "tick", color: c.text3, size: 5 };
      case "tpc_done": case "tpc_asked_raft": return { shape: "dot", color: c.text3, size: 1.4 };
      case "gateway_view": return { shape: "tick", color: vc, size: 8 };
      case "mixed_blocked": return { shape: "x", color: c.warning, size: 3.5 };
      case "fleet_reset": return { shape: "line", color: c.text3 };
      default: return { shape: "dot", color: c.text3, size: 2 };
    }
  }

  function drawMark(g, st, x, y, y0, y1) {
    const s = st.size || 3;
    g.fillStyle = st.color;
    g.strokeStyle = st.color;
    g.lineWidth = 1.5;
    switch (st.shape) {
      case "diamond":
        g.beginPath();
        g.moveTo(x, y - s); g.lineTo(x + s, y); g.lineTo(x, y + s); g.lineTo(x - s, y); g.closePath();
        if (st.hollow) g.stroke(); else g.fill();
        break;
      case "x":
        g.beginPath();
        g.moveTo(x - s, y - s); g.lineTo(x + s, y + s); g.moveTo(x + s, y - s); g.lineTo(x - s, y + s);
        g.stroke();
        break;
      case "square":
        if (st.hollow) g.strokeRect(x - s, y - s, s * 2, s * 2); else g.fillRect(x - s, y - s, s * 2, s * 2);
        break;
      case "tick":
        g.fillRect(Math.round(x) - 0.5, y - s / 2, 1.5, s);
        break;
      case "line":
        g.fillRect(Math.round(x) - 0.5, y0 + 1, 1.5, y1 - y0 - 2);
        break;
      default:
        g.beginPath();
        g.arc(x, y, s, 0, Math.PI * 2);
        if (st.hollow) g.stroke(); else g.fill();
    }
  }

  function recItem(r, extraIds) {
    const ids = new Set([...(Array.isArray(r.ids) ? r.ids : []), ...(extraIds || [])]);
    return { title: r.text || r.ev, sub: `+${secs(r.t)}${r.node ? " · " + r.node : ""}`, recs: [r], ids: [...ids], t: r.t, lines: [] };
  }

  function renderLanes(g, w, H) {
    const c = pal();
    const data = laneData();
    const nowT = model ? model.end : 0;
    const X = (t) => xOf(t, w);
    hits = [];
    const hit = (x0, y0, x1, y1, item) => hits.push(Object.assign({ x0, y0, x1, y1 }, item));
    g.clearRect(0, 0, w, H);
    g.textBaseline = "middle";

    // narration step lines behind everything
    if (model) {
      g.fillStyle = c.grid;
      for (const st of model.steps) g.fillRect(Math.round(X(st.t)), 0, 1, H);
    }
    for (const r of data.byLane.get("raft") || []) {  // a fleet rebuilt inside the scene
      if (r.ev !== "fleet_reset") continue;
      g.fillStyle = c.strong;
      const x = Math.round(X(r.t));
      for (let y = 0; y < H; y += 6) g.fillRect(x, y, 1, 3);
    }

    for (const L of data.lanes) {
      const y0 = L.y;
      const y1 = L.y + L.h;
      const mid = L.kind === "room" && memory.expanded.has(L.room) ? y0 + 11 : y0 + L.h / 2;
      // separator + label
      g.fillStyle = c.grid;
      g.fillRect(0, y1 - 0.5, w, 1);
      g.font = `500 12px ${c.font}`;
      g.textAlign = "left";
      g.fillStyle = c.text2;
      let lx = 12;
      if (L.kind === "room") {
        const open = memory.expanded.has(L.room);
        g.strokeStyle = c.text3;
        g.lineWidth = 1.25;
        g.beginPath();
        if (open) { g.moveTo(10, mid - 2); g.lineTo(13, mid + 1.5); g.lineTo(16, mid - 2); } else { g.moveTo(11, mid - 3.5); g.lineTo(14.5, mid); g.lineTo(11, mid + 3.5); }
        g.stroke();
        lx = 22;
        hit(0, y0, GUTTER, open ? y0 + 22 : y1, { toggle: L.room, title: open ? `Thu gọn phòng ${L.room}` : `Mở từng máy của phòng ${L.room}`, sub: "", lines: [] });
      }
      g.fillText(L.label, lx, mid);
      if (L.sub) {
        const tw = g.measureText(L.label).width;
        g.font = `400 12px ${c.font}`;
        g.fillStyle = c.text3;
        g.fillText(L.sub, lx + tw + 6, mid);
      }
      if (L.kind === "room" && memory.expanded.has(L.room)) {
        g.font = `400 12px ${c.mono}`;
        g.fillStyle = c.text3;
        for (const tr of L.tracks) g.fillText(tr.id, 30, tr.y + tr.h / 2);
      }
      drawLane(g, L, data, c, X, nowT, hit, y0, y1, mid);
    }
  }

  function drawLane(g, L, data, c, X, nowT, hit, y0, y1, mid) {
    const recs = data.byLane.get(L.id) || [];
    const bar = (x0, x1, y, h, color, alpha) => {
      g.globalAlpha = alpha;
      g.fillStyle = color;
      roundRect(g, x0, y, Math.max(2, x1 - x0), h, Math.min(2, h / 2));
      g.fill();
      g.globalAlpha = 1;
    };
    const labelIn = (x0, x1, text) => {
      g.font = `500 12px ${c.font}`;
      if (x1 - x0 < g.measureText(text).width + 10) return;
      g.fillStyle = c.text;
      g.textAlign = "left";
      g.fillText(text, x0 + 5, mid);
    };
    const marks = (list, yFor, extraIds) => {
      for (const r of list) {
        const st = markStyle(r, c);
        if (!st) continue;
        const x = X(r.t);
        const y = yFor(r);
        if (y === null) continue;
        drawMark(g, st, x, y, y0, y1);
        const half = st.shape === "line" ? 0 : (st.size || 3) + 3;
        hit(x - 4, st.shape === "line" ? y0 : y - half, x + 4, st.shape === "line" ? y1 : y + half, recItem(r, extraIds));
      }
    };

    if (L.kind === "raft") {
      let lastLabel = -Infinity;
      for (const r of recs) {
        if (r.ev === "fleet_reset") continue;
        if (r.ev === "raft_commit" && r.index && r.state) {
          const x = X(r.t);
          if (x - lastLabel > 30) {
            const label = `#${r.index}`;
            g.font = `400 12px ${c.font}`;
            g.fillStyle = c.text3;
            const tw = g.measureText(label).width;
            const right = x + 8 + tw > g.canvas.width / Math.max(1, window.devicePixelRatio || 1) - 2;
            g.textAlign = right ? "right" : "left";
            g.fillText(label, right ? x - 8 : x + 8, mid);
            g.textAlign = "left";
            lastLabel = x;
          }
        }
      }
      marks(recs.filter((r) => r.ev !== "fleet_reset"), () => mid, ["origin"]);
      for (const r of recs) {
        if (r.ev === "fleet_reset") hit(X(r.t) - 4, y0, X(r.t) + 4, y1, recItem(r, ["origin"]));
      }
    } else if (L.kind === "origin") {
      const uploads = new Map();
      for (const sp of data.spans) {
        if (sp.kind !== "upload") continue;
        const u = uploads.get(sp.version) || { version: sp.version, t0: Infinity, t1: -Infinity, count: 0, bytes: 0, nodes: [] };
        u.t0 = Math.min(u.t0, sp.t0);
        u.t1 = Math.max(u.t1, sp.t1);
        u.count += sp.count;
        u.bytes += sp.bytes;
        u.nodes.push(sp.node);
        uploads.set(sp.version, u);
      }
      const [up, serve] = L.tracks;
      for (const u of uploads.values()) {
        const x0 = X(u.t0);
        const x1 = X(u.t1);
        bar(x0, x1, up.y, up.h, u.version ? versionColor(u.version) : c.text3, 0.55);
        hit(x0 - 2, up.y - 3, Math.max(x1, x0 + 4) + 2, up.y + up.h + 3, {
          title: `Tải lên kho gốc ${fmt.ver(u.version)}`, sub: `+${secs(u.t0)} → +${secs(u.t1)}`,
          lines: [`${u.count} bản khối · ${fmt.bytes(u.bytes)} (mỗi khối 2 nút, W=2)`, `Vào ${u.nodes.sort(natural).join(", ")}`],
          recs: recs.filter((r) => r.version === u.version), ids: u.nodes, t: u.t0,
        });
      }
      for (const sp of data.spans) {
        if (sp.kind !== "serve") continue;
        const x0 = X(sp.t0);
        const x1 = X(sp.t1);
        bar(x0, x1, serve.y, serve.h, sp.version ? versionColor(sp.version) : c.text3, 0.95);
        hit(x0 - 2, serve.y - 3, Math.max(x1, x0 + 4) + 2, serve.y + serve.h + 3, {
          title: `Kho gốc gửi ${fmt.ver(sp.version)} cho các phòng`, sub: `+${secs(sp.t0)} → +${secs(sp.t1)}`,
          lines: [`${sp.count} khối · ${fmt.bytes(sp.bytes)}`, "Trưởng phòng kéo mỗi khối một lần rồi chia trong phòng"],
          recs: [], ids: ["origin"], t: sp.t0,
        });
      }
      marks(recs, () => mid, ["origin"]);
    } else if (L.kind === "room") {
      const open = memory.expanded.has(L.room);
      const trackOf = new Map(L.tracks.map((tr) => [tr.id, tr]));
      for (const sp of data.spans) {
        if (sp.kind !== "chunks" || sp.lane !== L.id) continue;
        const tr = trackOf.get(sp.node);
        if (!tr) continue;
        const end = sp.done !== null && sp.done !== undefined ? sp.done : model && model.running ? nowT : sp.t1;
        const x0 = X(sp.t0);
        const x1 = X(end);
        bar(x0, x1, tr.y, tr.h, sp.version ? versionColor(sp.version) : c.text3, sp.done !== null && sp.done !== undefined ? 0.95 : 0.55);
        const src = sp.src || {};
        hit(x0 - 2, tr.y - (open ? 4 : 1), Math.max(x1, x0 + 4) + 2, tr.y + tr.h + (open ? 4 : 1), {
          title: `${sp.node} nhận ${fmt.ver(sp.version)}`,
          sub: `+${secs(sp.t0)} → ${sp.done !== null && sp.done !== undefined ? "+" + secs(sp.done) + " đủ khối" : "chưa đủ"}`,
          lines: [`${sp.count} khối · ${fmt.bytes(sp.bytes)}`,
            `Từ kho gốc ${src.origin || 0} · trưởng phòng đẩy ${src.push || 0} · máy khác ${src.peer || 0}`],
          recs: recs.filter((r) => r.node === sp.node && (!r.version || r.version === sp.version)), ids: [sp.node], t: sp.t0,
        });
      }
      const memberOf = (r) => {
        if (trackOf.has(r.node)) return r.node;
        return (Array.isArray(r.ids) ? r.ids : []).find((id) => trackOf.has(id)) || null;
      };
      marks(recs, (r) => {
        const m = memberOf(r);
        const st = markStyle(r, c);
        if (!m || (st && st.shape === "line")) return mid;
        const tr = trackOf.get(m);
        return tr.y + tr.h / 2;
      }, [L.room]);
    } else if (L.kind === "judge") {
      for (const j of data.judge) {
        const end = j.t1 !== null ? j.t1 : model && model.running ? nowT : Math.max(...j.recs.map((r) => r.t));
        const x0 = X(j.t0);
        const x1 = X(end);
        const color = versionColor(j.v);
        g.globalAlpha = 0.22;
        g.fillStyle = color;
        roundRect(g, x0, y0 + 4, Math.max(2, x1 - x0), L.h - 8, 3);
        g.fill();
        g.globalAlpha = 1;
        g.strokeStyle = j.verdict === "fail" ? c.critical : color;
        g.lineWidth = 1;
        roundRect(g, x0 + 0.5, y0 + 4.5, Math.max(2, x1 - x0) - 1, L.h - 9, 3);
        g.stroke();
        const word = j.manual ? "duyệt tay" : j.verdict === "pass" ? "ĐẠT" : j.verdict === "fail" ? "TRƯỢT" : "đang chấm";
        labelIn(x0, x1, `chấm ${fmt.ver(j.v)} · ${word}`);
        hit(x0 - 2, y0 + 2, Math.max(x1, x0 + 4) + 2, y1 - 2, {
          title: `Giám khảo · ${fmt.ver(j.v)} · ${word}`, sub: `+${secs(j.t0)} → ${j.t1 !== null ? "+" + secs(j.t1) : "chưa xong"}`,
          lines: j.manual ? ["Bản đầu tiên duyệt tay: chưa có gì để so"] : ["Phòng thử trả lời bộ đề cố định; giám khảo chấm; Raft ghi phán quyết"],
          recs: j.recs, ids: [(live.validator && live.validator.id) || "validator", live.trial_group].filter(Boolean), t: j.t0,
        });
      }
      marks(recs, () => mid, [(live.validator && live.validator.id) || "validator"]);
    } else if (L.kind === "tpc") {
      for (const x of data.tpc) {
        const end = x.t1 !== null ? x.t1 : model && model.running ? nowT : x.t0;
        const x0 = X(x.t0);
        const x1 = X(end);
        const color = x.decision === "abort" ? c.critical : versionColor(x.version);
        g.globalAlpha = x.decision === "commit" ? 0.3 : 0.18;
        g.fillStyle = color;
        roundRect(g, x0, y0 + 4, Math.max(2, x1 - x0), L.h - 8, 3);
        g.fill();
        g.globalAlpha = 1;
        g.strokeStyle = color;
        g.lineWidth = 1;
        roundRect(g, x0 + 0.5, y0 + 4.5, Math.max(2, x1 - x0) - 1, L.h - 9, 3);
        g.stroke();
        const word = x.decision === "commit" ? "chốt" : x.decision === "abort" ? "hủy" : "đang chờ";
        labelIn(x0, x1, `${x.txid} · ${word}`);
        const ids = [...x.voters, ...x.blame];
        hit(x0 - 2, y0 + 2, Math.max(x1, x0 + 4) + 2, y1 - 2, {
          title: `Rào ${x.txid} · ${fmt.ver(x.version)} · ${word}`,
          sub: `+${secs(x.t0)} → ${x.t1 !== null ? "+" + secs(x.t1) + ` (${secs(x.t1 - x.t0)})` : "đang mở"}`,
          lines: [`${x.voters.size} máy báo sẵn sàng`].concat(x.blame.length ? [`Cách ly: ${x.blame.join(", ")}`] : []),
          recs: x.recs, ids: ids.length ? ids : ["origin"], t: x.t0,
        });
      }
      marks(recs, (r) => (r.ev === "tpc_vote" || r.ev === "tpc_done" ? mid + 5 : mid), []);
    } else if (L.kind === "gateway") {
      const trackOf = new Map(L.tracks.map((tr) => [tr.id, tr]));
      for (const sp of data.spans) {
        if (sp.lane !== "gateway") continue;
        const tr = trackOf.get(sp.node);
        if (!tr) continue;
        const x0 = X(sp.t0);
        const x1 = X(sp.t1);
        const shadow = sp.kind === "shadow";
        bar(x0, x1, shadow ? tr.y + tr.h - 1.5 : tr.y, shadow ? 1.5 : tr.h, sp.version ? versionColor(sp.version) : c.text3, shadow ? 0.6 : 0.9);
        hit(x0 - 2, tr.y - 1, Math.max(x1, x0 + 4) + 2, tr.y + tr.h + 1, {
          title: shadow ? `${sp.node} sao chép câu hỏi sang ${fmt.ver(sp.version)} (shadow)` : `${sp.node} trả lời người dùng bằng ${fmt.ver(sp.version)}`,
          sub: `+${secs(sp.t0)} → +${secs(sp.t1)}`,
          lines: [`${sp.count} câu trả lời`].concat(shadow ? ["Chỉ để đếm và kiểm khói; người dùng không nhận"] : []),
          recs: recs.filter((r) => r.node === sp.node), ids: [sp.node], t: sp.t0,
        });
      }
      marks(recs, (r) => {
        const tr = trackOf.get(r.node);
        return tr ? tr.y + tr.h / 2 : mid;
      }, []);
    } else {
      marks(recs, () => mid, []);
    }
  }

  function drawLanes() {
    if (prefs.tab !== "trace" || !dockOpen()) return;
    const w = lanesBox.clientWidth;
    if (!w) return;
    const hasData = !!(model && model.useTrace && TRACE.records.length);
    const msg = !model ? "Chạy một cảnh để xem dấu vết" : TRACE.missing || !live.trace ? "Máy chủ này chưa có dấu vết (cần khởi động lại)" : hasData ? "" : "Đang tải dấu vết…";
    setText(bodyEmpty, msg);
    show(bodyEmpty, !!msg);
    const data = laneData();
    const H = Math.max(lanesBox.clientHeight, contentH);
    const c = pal();
    const key = [TRACE.version, lanesDataKey, w, H, domain(), model && model.running ? model.end.toFixed(1) : "e", c.text, window.devicePixelRatio].join("|");
    if (key !== cacheKey) {
      cacheKey = key;
      const g = prep(cacheCv, w, H);
      if (data) renderLanes(g, w, H);
    }
    const g = prep(lanesCv, w, H);
    g.clearRect(0, 0, w, H);
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(cacheCv, 0, 0);
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!model) return;
    const px = xOf(playheadT(), w);
    if (rp.on) {  // what has not happened yet at the playhead
      g.globalAlpha = 0.6;
      g.fillStyle = c.panel;
      g.fillRect(px, 0, w - px, H);
      g.globalAlpha = 1;
    }
    const cur = model.steps[curStep()];
    if (cur) {
      g.fillStyle = c.text4;
      g.fillRect(Math.round(xOf(cur.t, w)), 0, 1, H);
    }
    for (const it of [detailItem, hover]) {
      if (!it || it.toggle) continue;
      g.strokeStyle = c.text;
      g.lineWidth = 1;
      g.strokeRect(Math.round(it.x0) + 0.5, Math.round(it.y0) + 0.5, Math.max(3, it.x1 - it.x0), Math.max(3, it.y1 - it.y0));
    }
    g.fillStyle = c.text;
    g.fillRect(Math.round(px) - 1, 0, 2, H);
  }

  /* ---- hover, click, details */
  function hitAt(x, y) {
    let best = null;
    let bestArea = Infinity;
    for (const h of hits) {
      if (x < h.x0 || x > h.x1 || y < h.y0 || y > h.y1) continue;
      const area = (h.x1 - h.x0) * (h.y1 - h.y0);
      if (area < bestArea) { best = h; bestArea = area; }  // the smallest target wins (a mark over a bar)
    }
    return best;
  }

  function showTip(item, clientX, clientY) {
    if (!item || item.toggle) {
      tip.classList.remove("is-visible");
      return;
    }
    tip.replaceChildren(el("b", null, item.title), item.sub ? el("div", { class: "num" }, item.sub) : null,
      ...(item.lines || []).slice(0, 3).map((l) => el("div", null, l)));
    const box = body.getBoundingClientRect();
    tip.classList.add("is-visible");
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let left = clientX - box.left + 14;
    if (left + tw > box.width - 6) left = clientX - box.left - tw - 14;
    let top = clientY - box.top + 14;
    if (top + th > box.height - 4) top = Math.max(4, clientY - box.top - th - 10);
    tip.style.left = `${Math.max(4, left)}px`;
    tip.style.top = `${top}px`;
  }

  function onLanesMove(e) {
    const r = lanesCv.getBoundingClientRect();
    const item = hitAt(e.clientX - r.left, e.clientY - r.top);
    lanesCv.style.cursor = item ? "pointer" : "";
    if (item !== hover) {
      hover = item;
      drawLanes();
    }
    showTip(item, e.clientX, e.clientY);
  }

  function onLanesLeave() {
    hover = null;
    tip.classList.remove("is-visible");
    drawLanes();
  }

  function onLanesClick(e) {
    const r = lanesCv.getBoundingClientRect();
    const item = hitAt(e.clientX - r.left, e.clientY - r.top);
    if (item && item.toggle) {
      if (memory.expanded.has(item.toggle)) memory.expanded.delete(item.toggle);
      else memory.expanded.add(item.toggle);
      lanesDataKey = "";
      paint();
      return;
    }
    if (!item) {
      closeDetail();
      return;
    }
    openDetail(item);
  }

  function openDetail(item) {
    detailItem = item;
    tip.classList.remove("is-visible");
    const recs = (item.recs || []).slice(0, 300);
    const close = el("button", { class: "btn btn--ghost btn--sm btn--icon", type: "button", "aria-label": "Đóng", onclick: () => closeDetail() }, icon("x", 14));
    detail.replaceChildren(
      el("div", { class: "dm-detail-head" },
        el("div", { style: { flex: "1 1 auto", minWidth: "0" } },
          el("div", { class: "dm-detail-title" }, item.title),
          item.sub ? el("div", { class: "dm-detail-sub num" }, item.sub) : null),
        close),
      item.lines && item.lines.length ? el("div", { class: "dm-detail-lines" }, item.lines.map((l) => el("div", null, l))) : null,
      recs.length ? el("ol", { class: "dm-detail-recs" }, recs.map((r) => el("li", null,
        el("span", { class: "num" }, `+${secs(r.t)}`),
        el("div", null,
          el("div", null, r.text || r.ev),
          el("div", { class: "mono" }, [r.ev, r.node, r.index ? `#${r.index}` : "", r.txid].filter(Boolean).join(" · ")))))) : null,
      canReplay() && isNum(item.t) ? el("div", { class: "dm-detail-foot" },
        el("button", { class: "btn btn--sm", type: "button", onclick: () => seekTo(item.t) }, "Tua tới đây")) : null);
    show(detail, true);
    setHighlight(item.ids);
    drawLanes();
  }

  function closeDetail() {
    if (!detailItem && detail.hidden) return;
    detailItem = null;
    show(detail, false);
    setHighlight(null);
    drawLanes();
  }

  /* ---- log */
  function logFilter(r) {
    const L = prefs.lane;
    if (L === "all") return true;
    if (L === "step") return r.lane === "step";
    return r.lane === L || (Array.isArray(r.also) && r.also.includes(L));
  }

  function renderLogRow(r) {
    const t = el("span", { class: "dm-log-t" });
    const n = el("span", { class: "dm-log-n" });
    const k = el("span", { class: "dm-log-k", "aria-hidden": "true" });
    const x = el("span", { class: "dm-log-x" });
    const li = el("li", { class: "dm-log-row" }, t, n, k, x);
    li.addEventListener("click", () => seekTo(li._t));
    li._p = { t, n, k, x };
    return li;
  }

  /* Kind dot of a log row: amber for a fault or a refusal, blue for Raft and the barrier, grey otherwise. */
  const FAULT_EVS = new Set(["chunk_rejected", "quarantined", "mixed_blocked", "revocation_received", "app_load_failed",
    "bad_signature", "verdict_rejected", "judge_unavailable", "eval_set_invalid", "upload_interrupted"]);
  function logKind(r) {
    if (r.lane === "step") return "dm-log-k is-step";
    if (r.fault === true || FAULT_EVS.has(r.ev) || r.state === "dead" || r.state === "abort") return "dm-log-k is-fault";
    if (r.lane === "raft" || r.lane === "tpc") return "dm-log-k is-raft";
    return "dm-log-k";
  }

  function paintLog() {
    if (prefs.tab !== "log" || !dockOpen()) return;
    const useTrace = !!(model && model.useTrace);
    const key = [useTrace ? TRACE.version : "x", prefs.lane, model ? model.key : "", model ? model.steps.length : 0].join("|");
    if (key !== logKey) {
      logKey = key;
      const items = useTrace
        ? TRACE.records.filter(logFilter)
        : (model && (prefs.lane === "all" || prefs.lane === "step") ? model.steps : []).map((s) => ({ seq: `k${s.k}`, t: s.t, lane: "step", ev: "say", node: "", text: s.text, k: s.k }));
      const nearBottom = logBox.scrollHeight - logBox.scrollTop - logBox.clientHeight < 40;
      logItems = items;
      logRows = syncList(logList, items, "seq", renderLogRow, (li, r) => {
        li._t = r.t;
        const p = li._p;
        const step = r.lane === "step";
        setText(p.t, `+${(Math.round(r.t * 100) / 100).toFixed(2)}`);
        setText(p.n, step ? `Bước ${r.k || ""}` : r.node || "");
        const kind = logKind(r);
        if (p.k.className !== kind) p.k.className = kind;
        setText(p.x, r.text || r.ev || "");
        if (li.title !== (r.text || "")) li.title = r.text || "";
        li.classList.toggle("is-step", step);
      });
      logBoundary = -2;
      if (!rp.on && nearBottom) logBox.scrollTop = logBox.scrollHeight;
      setText(bodyEmpty, items.length ? "" : model ? "Không có mục nào" : "Chạy một cảnh để xem nhật ký");
      show(bodyEmpty, !items.length);
    }
    syncLogPlayhead();
  }

  function syncLogPlayhead() {
    const t = rp.on ? rp.t : Infinity;
    let lo = 0;
    let hi = logItems.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (logItems[mid].t <= t + 1e-6) lo = mid + 1; else hi = mid;
    }
    const b = lo;
    if (b === logBoundary) return;
    const prev = logBoundary;
    logBoundary = b;
    const from = prev < 0 ? 0 : Math.max(0, Math.min(prev, b) - 1);
    const to = prev < 0 ? logRows.length : Math.min(logRows.length, Math.max(prev, b) + 1);
    for (let i = from; i < to; i++) {
      logRows[i].classList.toggle("is-future", rp.on && i >= b);
      logRows[i].classList.toggle("is-current", rp.on && i === b - 1);
    }
    if (rp.on && b > 0 && logRows[b - 1]) {
      const row = logRows[b - 1];
      const top = row.offsetTop;
      if (top < logBox.scrollTop || top + row.offsetHeight > logBox.scrollTop + logBox.clientHeight) {
        logBox.scrollTop = Math.max(0, top - logBox.clientHeight / 2);
      }
    }
  }

  /* ---- input wiring */
  function scrubAt(e) {
    const r = axis.getBoundingClientRect();
    seekTo(tOf(e.clientX - r.left, r.width));
  }

  axis.addEventListener("pointerdown", (e) => {
    if (!canReplay() || e.button !== 0) return;
    dragging = true;
    try { axis.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    scrubAt(e);
  });
  axis.addEventListener("pointermove", (e) => { if (dragging) scrubAt(e); });
  const endDrag = () => { dragging = false; };
  axis.addEventListener("pointerup", endDrag);
  axis.addEventListener("pointercancel", endDrag);

  lanesCv.addEventListener("pointermove", onLanesMove);
  lanesCv.addEventListener("pointerleave", onLanesLeave);
  lanesCv.addEventListener("click", onLanesClick);

  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    try { grip.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    grip.classList.add("is-drag");
    const y0 = e.clientY;
    const h0 = dockOpen() ? body.offsetHeight : 0;
    const move = (ev) => {
      const h = h0 + (y0 - ev.clientY);
      if (h < 60) {
        if (dockOpen()) { prefs.dockOpen = false; applyDock(); }
        return;
      }
      prefs.dockOpen = true;
      prefs.dockH = clampDockH(h);
      applyDock();
    };
    const up = () => {
      grip.classList.remove("is-drag");
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
      savePrefs();
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  });

  const typing = (t) => !!t && (t.isContentEditable || t.tagName === "TEXTAREA" || t.tagName === "SELECT"
    || (t.tagName === "INPUT" && t.type !== "checkbox"));

  function onKey(e) {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "Escape") {
      if (presenter) { setPresenter(false); e.preventDefault(); }
      else if (detailItem) { closeDetail(); e.preventDefault(); }
      return;
    }
    if (typing(e.target)) return;
    if (e.key === "ArrowRight" || e.key === "PageDown") { e.preventDefault(); nextStep(); }
    else if (e.key === "ArrowLeft" || e.key === "PageUp") { e.preventDefault(); prevStep(); }
    else if (e.key === " " || e.key === "Spacebar") { e.preventDefault(); togglePlay(); }
  }

  /* Space on a focused button would also click it on keyup: our keydown already handled it. */
  function onKeyUp(e) {
    if ((e.key === " " || e.key === "Spacebar") && !typing(e.target) && e.target && e.target.closest && e.target.closest(".v-demo")) e.preventDefault();
  }

  document.addEventListener("keydown", onKey, true);
  document.addEventListener("keyup", onKeyUp, true);

  let ro = null;
  if (typeof ResizeObserver === "function") {
    ro = new ResizeObserver(() => { cacheKey = ""; scrollCurrentStep(); paint(); });
    ro.observe(axis);
    ro.observe(lanesBox);
    ro.observe(stepsList);
  }
  const onWinResize = () => { cacheKey = ""; applyDock(); };
  window.addEventListener("resize", onWinResize);

  TRACE.onChange = () => paint();
  applyDock();

  return {
    update(frame) {
      if (!alive || !frame) return;
      live = frame;
      pullTrace(frame);
      const s = sceneOf(frame);
      if (s.status === "running" && sceneKey(s) !== seenRun) {  // a new run: show it live
        seenRun = sceneKey(s);
        selected = memory.selected = s.n;
        if (rp.on) exitReplay();
        closeDetail();
      }
      if (!rp.on) feed(frame);
      paintNow();
    },
    unmount() {
      alive = false;
      if (rp.raf) cancelAnimationFrame(rp.raf);
      if (paintRaf) cancelAnimationFrame(paintRaf);
      clearTimeout(rp.seekTimer);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("resize", onWinResize);
      if (ro) ro.disconnect();
      document.documentElement.classList.remove(PRESENTER);
      if (TRACE.onChange) TRACE.onChange = null;
      for (const layer of [...mapHost.children]) layer.remove();
      if (topo) {
        try { topo.destroy(); } catch (err) { console.error("[fleetcast] demo: map destroy failed:", err); }
        topo = null;
      }
    },
  };
}
