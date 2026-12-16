/**
 * "Hệ thống": the live fleet drawn as an architecture diagram (js/views/live/diagram.js).
 *
 *   banner    one sentence: what the system is doing now (from the frame's release lifecycle, Raft, isolation)
 *   diagram   category tiles in group boxes (Kho gốc, Kiểm định, Phòng A/B/C, Cổng) and the two people
 *             (người phát hành, khách hàng), joined by fixed connectors; one status line per node, a version
 *             dot, a download ring, a crown on leaders, a red slash on isolated nodes
 *   flows     dots that travel along the connectors with a label: while a scene or release trace runs, the
 *             newest beats of GET /api/story; otherwise built from frame changes (gói, ghi Raft, phòng thử,
 *             bộ đề, phán quyết, hỏi sẵn sàng, sẵn sàng, chốt, thu hồi, leader mới, khối, câu hỏi khách)
 *   legend    version dots, tile categories, flow colours
 *   strip     the current release in one line and the invariant lights I1–I8
 *   drawer    click a node: that node's own timeline (from the frame's event strip, kept while on screen)
 *   chunks    one view: numbered chunk tiles travel on the diagram's own connectors (kho gốc → room leader in
 *             blue, room leader → room leader on the relay arcs in purple, inside a room's ring in orange); a hop
 *             the server reports in progress (frame.transfers) moves with the real transfer, every
 *             machine shows a ring of the chunks it holds; the machine × chunk matrix is a collapsible card in
 *             card (js/views/live/chunks.js) in the diagram's free slot while chunks move
 *   narration one line above the diagram naming the chunk hop worth watching (a relay hop first, then one from
 *             the origins, then one inside a room), with its bytes so far and how many others move or wait; its
 *             chunk number is a button that opens the chunk's journey
 *   journey   click a block (or Enter), a column of "Khối trên từng máy" or the narration's chunk number: the slot
 *             shows "Hành trình khối N" (live/trace.js, GET /api/chunks/trace) instead of the matrix, every other
 *             block steps back and the chunk's hops are drawn with their step numbers; "Tất cả khối" or Esc closes
 *   replay    "Thời gian thực | Mô phỏng" in the toolbar: "Mô phỏng" plays a recorded release step by step
 *             (live/replay.js, GET /api/sim/run) with "Danh sách sự kiện" under the diagram; the rest of the page
 *             stays live
 *   relay     "Relay liên phòng: bật" in the legend once a chunk goes from one room to another
 *   judge     a compact card in the free slot under "Kiểm định" (validation.js createVerdictCard): one dot per
 *             question, the current question and answer, the verdict; "Xem từng câu" opens the full exchange
 *             in the drawer; a held verdict puts a "Tiếp" button in the banner
 *   toolbar   the operator's controls (js/views/live/toolbar.js): "Phát hành bản mới", the presenting switches,
 *             the judge, "Sự cố", and "Duyệt tay" / "Thu hồi" for the release in flight
 *   package   after an upload a small card shows the package being cut and sent to the origins (split.js, mini)
 *             that hides once written to Raft
 *   watch     "Giám sát sau phát hành" (watch.js): wrong probes by version and machine, customer reports, and a
 *             pending alert with "Duyệt thay trên màn hình"; an alert takes the slot first (after an upload)
 */
import { el, icon, setText, injectCSS, versionColor, VERSION_OTHER, prefersReducedMotion } from "../core.js";
import { STORY, pullStory, topologyFromFrame, kindWord } from "./demo/model.js";
import { createDiagram, legend, appsLine } from "./live/diagram.js";
import { releases, inFlight, storyLine, holdOf, heldWords, continueHeld, uploadProgress } from "./live/release.js";
import { createChunkPanel } from "./live/chunks.js";
import { createValidation, createVerdictCard } from "./live/validation.js";
import { createToolbar } from "./live/toolbar.js";
import { createSplit } from "./live/split.js";
import { createWatchCard } from "./live/watch.js";
import { createTraceCard } from "./live/trace.js";
import { createReplay } from "./live/replay.js";

injectCSS("system", `
.v-system { max-width: none; height: 100%; min-height: 0; gap: 10px; padding: 12px 16px 12px; }
.v-system .sy-head { flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 8px 16px; min-height: 36px; }
.v-system .sy-head h1 { font-size: var(--fs-xl); line-height: var(--lh-xl); font-weight: 600; letter-spacing: -0.012em; }
.v-system .sy-banner {
  flex: 1 1 360px; min-width: 0; display: flex; align-items: center; gap: 10px;
  font-size: 16px; line-height: 24px; font-weight: 500; color: var(--text);
}
.v-system .sy-banner .status-dot { flex: none; width: 10px; height: 10px; }
.v-system .sy-mode { font-size: var(--fs-sm); color: var(--text-3); white-space: nowrap; }
.v-system .sy-body { flex: 1 1 0; min-height: 0; display: flex; gap: 12px; }
.v-system .sy-main { position: relative; flex: 1 1 0; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.v-system .sy-go { height: 34px; padding: 0 16px; font-size: var(--fs-base); font-weight: 600; gap: 8px; flex: none; }
.v-system .sy-go svg { width: 16px; height: 16px; }
.v-system .sy-dock { display: flex; flex-direction: column; gap: 8px; min-height: 0; }
.v-system .sy-dock[hidden] { display: none; }
.v-system .sy-dock > * { flex: none; }
.v-system .sy-dock.dg-dock .card { box-shadow: var(--shadow-overlay); }
.v-system .sy-dock.dg-dock .vc { box-shadow: inset 3px 0 0 var(--vc-tone, var(--cat-gate)), var(--shadow-overlay); }
/* no slot in the diagram (narrow): below it, in the flow */
.v-system .sy-main > .sy-dock { flex: none; max-height: 45%; overflow-y: auto; margin-top: 8px; }
.v-system .sy-dr-val { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.v-system .sy-dr-val .vd { flex: 1 1 0; }
@media (max-width: 900px) {
  .v-system .sy-body { flex-direction: column; overflow-y: auto; }
  .v-system .sy-main { flex: none; min-height: 420px; }
  /* the diagram keeps its height; the cards follow it and the page scrolls */
  .v-system .sy-main > .dg { flex: none; height: min(72vh, 520px); }
  .v-system .sy-main > .sy-dock { max-height: none; overflow: visible; }
}
.v-system .sy-legend { padding: 0 2px; }
/* one line above the diagram: the chunk hop worth watching right now, in words (its height never changes, so the
   diagram is not laid out again when it fills or empties) */
.v-system .sy-narr {
  flex: none; display: flex; align-items: center; gap: 8px; height: 24px; padding: 0 2px; min-width: 0;
  font-size: 14px; line-height: 20px; color: var(--text); white-space: nowrap; overflow: hidden;
}
.v-system .sy-narr[data-empty] { visibility: hidden; }
/* "Mô phỏng": the replay's controls end the line, so it stays visible (and a little taller) */
.v-system .sy-narr.is-sim { height: 32px; }
.v-system .sy-narr.is-sim[data-empty] { visibility: visible; }
.v-system .sy-narr-k {
  flex: none; display: inline-grid; place-items: center; min-width: 24px; height: 20px; padding: 0 5px; border-radius: 4px;
  border: 2px solid var(--c); background: var(--panel); color: var(--c); font: inherit; font-size: 12px; font-weight: 700;
  line-height: 1; font-variant-numeric: tabular-nums; cursor: pointer;
}
.v-system .sy-narr-k:hover { background: var(--c); color: #fff; }
.v-system .sy-narr-k[hidden] { display: none; }
.v-system .sy-narr-m { flex: none; width: 9px; height: 9px; border-radius: 1px; transform: rotate(45deg); background: var(--c); }
.v-system .sy-narr-m[hidden] { display: none; }
.v-system .sy-narr-t { min-width: 0; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.v-system .sy-narr-x { color: var(--text-3); }

/* bottom strip */
.v-system .sy-foot {
  flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 8px 20px; min-height: 40px; padding: 8px 12px;
  background: var(--panel); border: 1px solid var(--border); border-radius: var(--r-card);
}
.v-system .sy-line { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; min-width: 0; flex: 1 1 360px; font-size: var(--fs-md); line-height: 20px; }
.v-system .sy-line .sy-p { color: var(--text-3); white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; }
.v-system .sy-line .sy-p.is-done { color: var(--text-2); }
.v-system .sy-line .sy-p.is-active { color: var(--text); font-weight: 500; }
.v-system .sy-line .sy-p.is-good { color: var(--good-ink, var(--good)); font-weight: 500; }
.v-system .sy-line .sy-p.is-critical { color: var(--critical-ink); font-weight: 500; }
.v-system .sy-line .sy-arrow { color: var(--text-3); }
.v-system .sy-line .sy-v { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; color: var(--text); }
.v-system .sy-line .sy-v i { width: 8px; height: 8px; border-radius: 50%; background: var(--c); }
.v-system .sy-line .sy-none { color: var(--text-3); }
.v-system .sy-inv { display: flex; align-items: center; gap: 10px; margin-left: auto; font-size: var(--fs-sm); color: var(--text-3); }
.v-system .sy-inv-i { display: inline-flex; align-items: center; gap: 4px; font-variant-numeric: tabular-nums; cursor: default; }
.v-system .sy-inv-i .status-dot { width: 7px; height: 7px; }
.v-system .sy-inv-i.is-fail { color: var(--critical-ink); font-weight: 600; }

/* drawer */
.v-system .sy-drawer {
  position: absolute; top: 0; right: 0; bottom: 0; z-index: 8; width: min(380px, 92%);
  display: flex; flex-direction: column; background: var(--raised-2); border: 1px solid var(--border-strong);
  border-radius: var(--r-card); box-shadow: var(--shadow-overlay);
}
.v-system .sy-dr-head a.btn { text-decoration: none; flex: none; }
/* a chunk's journey: under the narration line (the replay's controls stay in reach), above the event list */
.v-system .sy-drawer.sy-trdrawer { top: 40px; z-index: 9; width: min(460px, 92%); overflow: hidden; }  /* as wide as the event list it covers */
.v-system .sy-trdrawer .trc { flex: 1 1 auto; min-height: 0; overflow-y: auto; border: 0; border-radius: 0; background: transparent; box-shadow: none; }
.v-system .sy-trdrawer .trc > * { flex-shrink: 0; }  /* the panel scrolls as one; no part is squeezed under the next */
.v-system .sy-trdrawer .trc-tl { max-height: none; overflow: visible; }
.v-system .sy-dr-head { flex: none; display: flex; align-items: flex-start; gap: 8px; padding: 12px 8px 10px 14px; border-bottom: 1px solid var(--border); }
.v-system .sy-dr-title { font-size: var(--fs-lg); line-height: 24px; font-weight: 600; }
.v-system .sy-dr-sub { font-size: var(--fs-sm); color: var(--text-3); }
.v-system .sy-dr-now { flex: none; display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px 14px; margin: 0; padding: 12px 14px; border-bottom: 1px solid var(--border); }
.v-system .sy-dr-now dt { font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); white-space: nowrap; }
.v-system .sy-dr-now dd { margin: 0; display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; font-size: var(--fs-base); line-height: var(--lh-md); color: var(--text); font-weight: 500; min-width: 0; overflow-wrap: anywhere; }
.v-system .sy-dr-now dd i { width: 9px; height: 9px; border-radius: 50%; background: var(--c); flex: none; }
.v-system .sy-dr-now dd .faint { font-weight: 400; color: var(--text-2); }
.v-system .sy-dr-ring { flex: none; width: 22px; height: 22px; }
.v-system .sy-dr-ring circle { fill: none; stroke-width: 3.5; }
.v-system .sy-dr-ring .bg { stroke: var(--grid); }
.v-system .sy-dr-src { display: flex; flex-direction: column; gap: 2px; font-weight: 400; }
.v-system .sy-dr-src span { display: inline-flex; align-items: center; gap: 6px; }
.v-system .sy-dr-src b { width: 14px; height: 10px; border-radius: 2px; background: var(--k); flex: none; }
.v-system .sy-dr-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; list-style: none; margin: 0; padding: 6px 0 10px; }
.v-system .sy-dr-h2 { flex: none; padding: 10px 14px 2px; font-size: var(--fs-sm); line-height: var(--lh-sm); font-weight: 600; color: var(--text-2); }
.v-system .sy-dr-row { display: grid; grid-template-columns: 64px minmax(0, 1fr); gap: 10px; padding: 5px 14px; font-size: var(--fs-base); line-height: 22px; color: var(--text); }
.v-system .sy-dr-row time { font-size: var(--fs-sm); color: var(--text-3); font-variant-numeric: tabular-nums; }
.v-system .sy-dr-empty { padding: 12px 14px; font-size: var(--fs-md); color: var(--text-3); }
@media (max-width: 760px) {
  .v-system { padding: 10px 10px 10px; }
  .v-system .sy-legend { display: none; }
  .v-system .sy-banner { font-size: 15px; flex-basis: 100%; order: 3; }
  .v-system .sy-inv { margin-left: 0; }
}
`);

injectCSS("system-presenter", `
html.fc-presenter { --sidebar-w: 0px; --topbar-h: 0px; }
html.fc-presenter .app { grid-template-columns: 0 minmax(0, 1fr) !important; grid-template-rows: 0 minmax(0, 1fr) !important; }
html.fc-presenter .topbar, html.fc-presenter .sidebar { display: none !important; }
html.fc-presenter .v-system { padding: 10px 12px 10px; }
`);

const PRESENTER = "fc-presenter";
const TOUCH_MS = 2500;
const PLAY_GAP_MS = 500;
const TL_MAX = 80;
const CHAT_GAP_MS = 4000;
/** Story messages too small to draw (Raft acknowledgements and commit notices, room heartbeats), and chunk
 *  transfers, which travel as numbered tiles of their own (from frame.flows). */
const STORY_NOISE = new Set(["ack", "commit", "room", "chunk", "push", "repair"]);

/* Per-node timelines survive tab switches (until the page reloads). */
const memory = {
  timelines: new Map(), seen: new Set(), seenOrder: [], presenter: false, firstSeen: new Map(),
  valClosed: 0, pkg: null, relaySeen: false, sources: new Map(), storyFed: new Set(), mode: "live", run: 0,
};

const LOADED_AT = Date.now();

/** True when this browser saw a state begin (not merely found it at load) less than ms ago. */
function fresh(key, ms) {
  if (!memory.firstSeen.has(key)) {
    memory.firstSeen.set(key, Date.now());
    if (memory.firstSeen.size > 200) memory.firstSeen.delete(memory.firstSeen.keys().next().value);
  }
  const at = memory.firstSeen.get(key);
  return at > LOADED_AT + 2500 && Date.now() - at < ms;
}

/* ------------------------------------------------------------ event words */

function kv(text) {
  const out = {};
  const re = /(\w+)=("[^"]*"|\[[^\]]*\]|\{[^}]*\}…?|\S+)/g;
  let m;
  while ((m = re.exec(text || ""))) out[m[1]] = m[2];
  return out;
}

const CMD_WORD = {
  members: "danh sách máy", create: "tạo phiên bản", trial: "đưa vào phòng thử", approve: "duyệt", verdict: "phán quyết",
  revoke: "thu hồi", death: "thu hồi", tpc_start: "mở rào sẵn sàng", tpc_decide: "chốt rào", current: "đặt hiện hành",
  unquarantine: "bỏ cách ly", quarantine: "cách ly",
};

/** One line of a node's timeline for an event, or "" to skip it (noise). */
function eventWord(e) {
  const a = kv(e.text);
  switch (e.ev) {
    case "version_switch": return `chuyển sang v${a.to}${a.raft_index ? ` (Raft #${a.raft_index})` : ""}`;
    case "downgrade_refused": return `từ chối lùi về v${a.offered}`;
    case "raft_commit": return `ghi Raft #${a.index}: ${CMD_WORD[a.cmd] || a.cmd || "lệnh"}`;
    case "room_assigned": return `trưởng phòng ${a.group}: ${a.leader}`;
    case "gateway_view": return `thấy hiện hành v${a.current} (#${a.current_index})`;
    case "user_reply": return a.version ? `trả lời khách bằng v${a.version} (máy ${a.served_by})` : "";
    case "serve": return a.shadow === "True" ? "" : `trả lời câu hỏi bằng v${a.version}`;
    case "lease_wait": return `chờ lease ${a.seconds} s`;
    case "origin_unreachable": return "không xác nhận được với Raft, báo bận";
    case "leader_elected": case "became_leader": return `thành leader nhiệm kỳ ${a.term || ""}`.trim();
    case "prepare_reply": case "tpc_vote": return a.ready === "False" || a.vote === "no" ? "rào: chưa sẵn sàng" : "rào: sẵn sàng";
    case "chunk_done": return `đủ khối v${a.version || ""}`;
    case "version_complete": return `đủ khối ${String(a.versions || a.version || "").replace(/[[\]\s]/g, "").split(",").filter(Boolean).map((v) => "v" + v).join(", ")}`;
    case "app_load": return `nạp v${a.version} vào ứng dụng${a.role === "prepare" ? " (chuẩn bị chốt)" : a.role === "trial" ? " (thử)" : ""}`;
    case "publish": return `nhận gói v${a.version} (${a.chunks} khối mới)`;
    case "tpc_phase1": return `mở rào ${a.txid}: hỏi các máy`;
    case "tpc_votes": return `nhận phiếu rào ${a.txid}`;
    case "tpc_done": return "rào xong";
    case "isolate": return a.on === "False" ? "được nối lại mạng" : "bị cô lập khỏi mạng";
    case "revocation_received": return `nhận cờ thu hồi${a.version ? ` v${a.version}` : ""}`;
    case "app_unload": return `gỡ v${a.version} khỏi ứng dụng`;
    case "app_load_failed": return `nạp v${a.version || ""} lỗi`;
    case "verdict_submitted": return `gửi phán quyết v${a.version || ""}`;
    case "verdict_recorded": return `ghi phán quyết v${a.version || ""}`;
    case "verdict_rejected": case "verdict_refused": return "phán quyết bị từ chối";
    case "judge_start": return `giám khảo bắt đầu chấm${a.version ? ` v${a.version}` : ""}`;
    case "judge_unavailable": case "judge_blocked": return "không gọi được giám khảo";
    case "judge_switched": return `đổi giám khảo: ${a.judge || a.kind || ""}`;
    case "eval_answers": return "nhận câu trả lời bộ đề";
    case "tpc_broadcast": return "gửi quyết định rào";
    case "tpc_waiting_quorum": return "rào chờ đủ máy";
    case "raft_role": return a.role ? `vai Raft: ${a.role}` : "";
    case "raft_leader": return `leader Raft${a.term ? `, nhiệm kỳ ${a.term}` : ""}`;
    case "raft_election": return `ứng cử nhiệm kỳ ${a.term || ""}`.trim();
    case "quarantine": case "quarantined": return "bị cách ly";
    case "quarantine_lifted": return "hết cách ly";
    case "node_killed": return "bị tắt";
    case "node_restarted": case "node_start": case "peer_up": return "khởi động";
    case "heartbeat_lost": case "leader_unreachable": return "mất liên lạc trưởng phòng";
    case "mixed_blocked": return "chặn câu trả lời lẫn bản";
    case "behind_session": return "phiên khách mới hơn: chờ";
    case "stale_view_refused": return "từ chối dữ liệu cũ";
    case "partition": return "mạng bị chia";
    case "heal": return "mạng nối lại";
    case "revoked": case "death_applied": return `xoá v${a.version || ""} (thu hồi)`;
    default: return "";
  }
}

/** Story labels in the screen's own words: sentence case, no " · ". */
function normLabel(s) {
  let t = String(s || "").trim();
  if (/^PREPARE\b/.test(t)) return "hỏi sẵn sàng";
  t = t.replace(/^AppendEntries\s*/, "ghi Raft ").replace(/^RequestVote/, "xin phiếu");
  t = t.replace(/\s+·\s+/g, ", ");
  t = t.replace(/\p{Lu}{2,}(?:\s+\p{Lu}{2,})*/gu, (w) => w.toLowerCase());
  return t;
}

/* ------------------------------------------------------------ node views */

/** A download ring in the version colour; versions past the fixed palette (grey) use the data colour. */
const ringColor = (v) => (versionColor(v) === VERSION_OTHER ? "var(--accent)" : versionColor(v));

/** What every node of the diagram shows now: status parts, version dot, ring, crown, off / cut. */
function nodeViews(f, topo) {
  const out = {};
  const raft = f.raft || {};
  const cur = Number(raft.current) || 0;
  const list = releases(f);
  const fl = inFlight(list);
  const newest = list[0] || null;
  const tx = raft.open_tx || null;
  const trialV = Number(raft.trial) || 0;
  const leaders = {};
  for (const r of raft.rooms || []) leaders[r.room] = r.leader;
  const isolated = new Set(f.isolated || []);

  for (const o of f.origins || []) {
    const off = !o.alive;
    const cut = !off && (!!o.cut || isolated.has(o.id));
    let parts;
    if (off) parts = [{ t: "tắt", tone: "critical" }];
    else if (cut) parts = [{ t: "bị cô lập", tone: "critical" }];
    else if (o.role === "leader") parts = [{ t: "leader", tone: "strong" }, { t: `nhiệm kỳ ${o.term}`, tone: "muted" }];
    else if (o.role === "candidate") parts = [{ t: "ứng cử", tone: "warning" }, { t: `nhiệm kỳ ${o.term}`, tone: "muted" }];
    else parts = [{ t: "follower", tone: "muted" }];
    out[o.id] = { parts, lead: o.role === "leader" && !off && !cut, off, cut };
  }

  for (const p of f.peers || []) {
    const v = Number(p.active) || 0;
    const off = !p.alive;
    const cut = !off && (!!p.cut || isolated.has(p.id));
    const dead = (p.dead || []).map(Number);
    const prog = p.progress || {};
    let dl = null;
    for (const key of Object.keys(prog).sort((a, b) => Number(b) - Number(a))) {
      const [have, total] = prog[key] || [0, 0];
      if (Number(key) > v && !dead.includes(Number(key)) && have < total) {
        dl = { v: Number(key), have, total };
        break;
      }
    }
    const loaded = (p.loaded || []).map(Number);
    const has = (x) => { const pr = prog[x]; return !!(pr && pr[1] > 0 && pr[0] >= pr[1]); };
    let parts = [];
    let ring = null;
    if (off) parts = [{ t: "tắt", tone: "critical" }];
    else if (cut) parts = [{ t: "bị cô lập", tone: "critical" }];
    else if (tx && v !== tx.version) {
      const pr = prog[tx.version];
      if (has(tx.version)) parts = [{ t: "sẵn sàng ✓", tone: "good" }];
      else if (pr && pr[1]) {
        ring = { p: pr[0] / pr[1], c: ringColor(tx.version) };  // the ring round the tile says it, once (no "tải 5/12" too)
      } else parts = [{ t: "chờ khối", tone: "warning" }];
    } else if (dl) {
      ring = { p: dl.have / dl.total, c: ringColor(dl.v) };
    } else if (trialV && trialV !== v && loaded.includes(trialV)) parts = [{ t: `chạy thử v${trialV}`, tone: "warning" }];
    else if (p.quarantined) parts = [{ t: "cách ly", tone: "warning" }];
    else if (p.stalled) parts = [{ t: "kẹt tải", tone: "warning" }];
    else if (p.slow) parts = [{ t: "chậm", tone: "muted" }];
    else if (trialV && trialV > v && has(trialV)) parts = [{ t: `có sẵn v${trialV}`, tone: "muted" }];
    else if (!v) parts = [{ t: "chưa có bản", tone: "muted" }];
    else if (cur && v !== cur) parts = [{ t: `chạy v${v}`, tone: "strong" }];
    out[p.id] = { parts, vc: !off && v ? versionColor(v) : null, ring, lead: leaders[p.group] === p.id && !off, off, cut, v };
  }

  let asked = 0;
  for (const g of f.gateways || []) {
    const off = g.alive === false;
    const cut = !off && (!!g.cut || isolated.has(g.id));
    asked += Number(g.delivered) || 0;
    let parts;
    if (off) parts = [{ t: "tắt", tone: "critical" }];
    else if (cut) parts = [{ t: "bị cô lập", tone: "critical" }];
    else parts = g.current ? [{ t: `v${g.current}`, tone: "strong" }, { t: `${g.delivered || 0} câu`, tone: "muted" }] : [{ t: "chưa có bản", tone: "muted" }];
    out[g.id] = { parts, vc: !off && g.current ? versionColor(g.current) : null, off, cut };
  }

  const val = f.validator || {};
  const vid = (topo && topo.validator) || val.id || "validator";
  const judging = fl && (fl.stage === "trial" || fl.stage === "judging") ? fl : null;
  {
    const off = val.alive === false;
    const cut = !off && (!!val.cut || isolated.has(vid));
    let parts;
    if (off) parts = [{ t: "tắt", tone: "critical" }];
    else if (cut) parts = [{ t: "bị cô lập", tone: "critical" }];
    else if (val.blocked) parts = [{ t: "giám khảo lỗi", tone: "critical" }];
    else if (judging) {
      const ev = judging.eval;
      if (!ev || !ev.stage || ev.stage === "waiting") parts = [{ t: "chờ máy thử", tone: "muted" }];
      else if (ev.stage === "reading") parts = [{ t: "đọc bộ đề", tone: "strong" }];
      else if (ev.total && ev.answered < ev.total) parts = [{ t: `hỏi ${ev.answered}/${ev.total} câu`, tone: "strong" }];
      else parts = [{ t: "gửi chấm", tone: "strong" }];
    } else if (newest && newest.decided) parts = [{ t: `đã ký v${newest.v}`, tone: "muted" }];
    else parts = [{ t: "chờ bản mới", tone: "muted" }];
    out[vid] = { parts, vc: judging ? versionColor(judging.v) : null, off, cut };
  }
  {
    const d = fl && fl.decided ? fl.decided : newest && newest.decided && !fl ? newest.decided : null;
    let parts;
    if (judging && !judging.decided) {
      const st = judging.eval && judging.eval.stage;
      parts = st === "judging" || st === "judged" || st === "asking"
        ? [{ t: "đang chấm", tone: "strong" }]
        : [{ t: val.judge || "chờ validator", tone: "muted" }];
    } else if (d) {
      const pass = d.verdict === "pass";
      parts = [{ t: `${pass ? "đạt" : "trượt"} ${d.passed}/${d.total}`, tone: pass ? "good" : "critical" }];
    } else parts = [{ t: val.judge || "chờ validator", tone: "muted" }];
    out[topo.judge || "judge"] = { parts };
  }
  out[topo.publisher || "publisher"] = {
    parts: fl ? [{ t: `đang phát v${fl.v}`, tone: "strong" }] : newest ? [{ t: `bản gần nhất v${newest.v}`, tone: "muted" }] : [],
    vc: fl ? versionColor(fl.v) : null,
  };
  out.customer = { parts: [{ t: `${asked} câu đã hỏi`, tone: "muted" }] };
  return out;
}

/* ---------------------------------------------------------------- banner */

/** The one sentence at the top: { tone, text }. */
/**
 * The parts of the system the release's current step involves, or null (nothing in flight): the diagram keeps
 * them and lets the rest step back, so the eye goes where the step happens (signalling).
 *   upload: người phát hành + kho gốc · trial/judging: kho gốc + the trial room + validator + giám khảo, the
 *   other rooms half (their chunks load in the background) · approved/barrier: kho gốc + every room
 * Returns { on, half } (Sets) or null.
 */
function spotOf(f, topo) {
  if (!f || !topo) return null;
  const ids = new Set(topo.origins || []);
  const rooms = topo.rooms || [];
  const addRoom = (r) => { for (const m of (r && r.machines) || []) ids.add(m.id); };
  const up = uploadProgress(f);
  if (up && up.stage && up.stage !== "written") { ids.add(topo.publisher || "publisher"); return { on: ids }; }
  const fl = inFlight(releases(f));
  if (!fl) return null;
  if (fl.stage === "uploaded" || fl.stage === "trial" || fl.stage === "judging") {
    const trial = rooms.find((r) => r.trial) || rooms.find((r) => r.id === (f.trial_group || "A"));
    addRoom(trial);
    if (fl.stage !== "uploaded") { if (topo.validator) ids.add(topo.validator); ids.add(topo.judge || "judge"); }
    const half = new Set();
    for (const r of rooms) if (r !== trial) for (const m of r.machines || []) half.add(m.id);
    return { on: ids, half };
  }
  if (fl.stage === "approved" || fl.stage === "barrier") { rooms.forEach(addRoom); return { on: ids }; }
  return null;
}

function bannerOf(f) {
  const raft = f.raft || {};
  const list = releases(f);
  const fl = inFlight(list);
  const newest = list[0] || null;
  const cur = Number(raft.current) || 0;
  const leader = raft.leader || "";
  const trialRoom = f.trial_group || "A";
  const iso = (f.isolated || []).filter(Boolean);
  const peers = (f.peers || []).filter((p) => p.alive);
  const onCur = peers.filter((p) => Number(p.active) === cur).length;
  const pre = iso.length ? `${iso.join(", ")} đang bị cô lập. ` : "";
  const leaderNew = !!leader && fresh(`leader:${leader}:${raft.term}`, 45000);

  if (!list.length && !cur) return { tone: "", text: `${pre}Chưa có phiên bản nào. Bấm Phát hành bản mới để phát hành bản đầu tiên.` };
  if (!leader) return { tone: "warning", text: `${pre}Kho gốc đang bầu leader mới. Cổng vẫn trả lời bằng ${cur ? `v${cur}` : "bản cũ"}.` };
  const hold = holdOf(f);
  if (hold.waiting) {
    const w = heldWords(hold.waiting);
    return { tone: w.pass ? "good" : "critical", text: `${pre}${w.title}. Hệ thống đang dừng để trình bày.`, held: true };
  }
  const up = uploadProgress(f);
  if (up && up.stage && up.stage !== "written") {
    const word = { received: "đã tới máy chủ, đang cắt thành khối", chunked: "đã cắt thành khối", to_origin: "đang được gửi lên kho gốc" }[up.stage] || "đang tải lên";
    const tail = up.stage === "to_origin" && up.total ? `: ${up.done}/${up.total}` : "";
    return { tone: "accent", text: `${pre}Gói v${up.version} ${word}${tail}.` };
  }
  if (fl) {
    const v = `v${fl.v}`;
    const ev = fl.eval;
    let text;
    switch (fl.stage) {
      case "uploaded": text = `${v} vừa vào kho gốc và đang được đưa sang phòng thử ${trialRoom}.`; break;
      case "trial":
      case "judging":
        if (ev && ev.total && ev.answered < ev.total) text = `${v} đang thử ở phòng ${trialRoom}, validator đã hỏi ${ev.answered}/${ev.total} câu.`;
        else if (ev && (ev.stage === "judging" || ev.stage === "judged" || ev.stage === "asking")) text = `${v} đang thử ở phòng ${trialRoom}, giám khảo đang chấm ${ev.total || ""} câu.`.replace("  ", " ");
        else text = `${v} đang được nạp vào máy thử ở phòng ${trialRoom}.`;
        break;
      case "approved": text = fl.decided ? `${v} đạt ${fl.decided.passed}/${fl.decided.total}. Kho gốc sắp hỏi cả đội máy đã sẵn sàng chưa.` : `${v} đã được duyệt. Kho gốc sắp hỏi cả đội máy đã sẵn sàng chưa.`; break;
      case "barrier": text = `${v} đang chốt: ${fl.ready}/${(fl.tx && fl.tx.participants) || peers.length} máy đã đủ khối và sẵn sàng.`; break;
      default: text = `${v} đang được phát hành.`;
    }
    return { tone: iso.length ? "critical" : "accent", text: pre + text };
  }
  const lead = leaderNew ? `Leader mới là ${leader} (nhiệm kỳ ${raft.term}).` : `Leader là ${leader} (nhiệm kỳ ${raft.term}).`;
  if (iso.length) return { tone: "critical", text: `${pre}${lead} Đội máy vẫn chạy v${cur}.` };
  if (newest && newest.stage === "revoked" && fresh(`revoked:${newest.v}:${newest.index}`, 120000)) {
    const d = newest.decided;
    const why = d && d.verdict !== "pass" ? ` vì trượt ${d.passed}/${d.total}` : "";
    return { tone: "critical", text: `${pre}v${newest.v} bị thu hồi${why}. Đội máy vẫn chạy v${cur}.` };
  }
  if (newest && newest.stage === "current" && fresh(`current:${newest.v}:${newest.stateIndex}`, 20000)) {
    return { tone: "good", text: `v${newest.v} vừa thành bản hiện hành trên ${onCur}/${peers.length} máy.` };
  }
  if (leaderNew) return { tone: "warning", text: `${lead} Đội máy vẫn chạy v${cur}.` };
  return { tone: "good", text: `Ổn định: v${cur} là bản hiện hành trên ${onCur}/${peers.length} máy. ${lead}` };
}

/* ------------------------------------------------------------------- view */

export function mount(container, ctx = {}) {
  let alive = true;
  let live = null;
  let topo = null;
  let drawerId = "";
  let raf = 0;
  const touched = new Map();   // node → until (performance.now)
  const queue = [];            // message groups waiting to be drawn
  let playing = null;
  let playedAt = 0;
  let prev = null;             // what the last frame said (for diffs)
  let storyK = { id: null, k: 0 };
  let lastChat = 0;
  let relayShown = false;
  const show = (node, on) => { if (node.hidden === on) node.hidden = !on; };

  /* ---- header */
  const bannerDot = el("span", { class: "status-dot", "aria-hidden": "true" });
  const bannerText = el("span");
  const banner = el("div", { class: "sy-banner", role: "status", "aria-live": "polite" }, bannerDot, bannerText);
  const mode = el("span", { class: "sy-mode" });
  const presBtn = el("button", { class: "btn btn--ghost btn--sm", type: "button", onclick: () => setPresenter(!memory.presenter) });
  let goBusy = false;
  const goBtn = el("button", {
    class: "btn btn--primary sy-go", type: "button", hidden: true,
    onclick: async () => {
      if (goBusy || !live) return;
      goBusy = true;
      goBtn.disabled = true;
      try { await continueHeld(holdOf(live).waiting); } finally { goBusy = false; goBtn.disabled = false; }
    },
  }, icon("play", 16), "Tiếp");
  banner.append(goBtn);
  container.append(el("header", { class: "sy-head" }, el("h1", ctx.title || "Hệ thống"), banner, mode, presBtn));

  /* ---- operator toolbar and the uploaded package */
  const split = createSplit({ mini: true, onClose: () => { memory.pkg = null; }, onChange: () => paint() });
  if (memory.pkg) split.restore(memory.pkg.name, memory.pkg.reply);
  let replay = null;  // "Mô phỏng" (created with the diagram, below)
  const toolbar = createToolbar({
    split, onPackage: (pkg) => { memory.pkg = pkg; },
    onMode: (m) => setMode(m), onRun: (v) => { memory.run = v; if (replay) replay.load(v); },
  });
  container.append(toolbar.root);

  /* ---- diagram + drawer */
  const drTitle = el("div", { class: "sy-dr-title" });
  const drSub = el("div", { class: "sy-dr-sub" });
  const drNow = el("dl", { class: "sy-dr-now" });
  const drH2 = el("div", { class: "sy-dr-h2" }, "Diễn biến");
  // the full record of one component (its chunks, version, health) on "Thành phần"
  const drLink = el("a", { class: "btn btn--ghost btn--sm", href: "#/components", hidden: true }, "Xem chi tiết");
  const drList = el("ol", { class: "sy-dr-list" });
  const drEmpty = el("div", { class: "sy-dr-empty" }, "Chưa có sự kiện nào từ lúc mở màn hình này.");
  const valView = createValidation({ compact: true });
  const drVal = el("div", { class: "sy-dr-val", hidden: true }, valView.root);
  const drawer = el("aside", { class: "sy-drawer", hidden: true, "aria-label": "Chi tiết" },
    el("div", { class: "sy-dr-head" }, el("div", { style: "flex: 1 1 auto; min-width: 0" }, drTitle, drSub), drLink,
      el("button", { class: "btn btn--ghost btn--sm btn--icon", type: "button", "aria-label": "Đóng", onclick: () => openDrawer("") }, icon("x", 14))),
    drNow, drH2, drEmpty, drList, drVal);
  const main = el("div", { class: "sy-main" });
  // the narration line: the chunk's number (a button: its journey), a milestone mark in "Mô phỏng", the words
  const narrChip = el("button", { class: "sy-narr-k", type: "button", hidden: true, onclick: () => { if (narrChip._sel) selectChunk(narrChip._sel); } });
  const narrMark = el("i", { class: "sy-narr-m", hidden: true, "aria-hidden": "true" });
  const narrText = el("span", { class: "sy-narr-t" });
  const narr = el("div", { class: "sy-narr", "data-empty": "" }, narrChip, narrMark, narrText);
  const diagram = createDiagram(main, {
    onNode: (id) => openDrawer(drawerId === id ? "" : id),
    // in "Mô phỏng" the line tells the replay's current event, not the fleet's
    onNarrate: (n) => { if (memory.mode !== "sim") paintNarration(n); },
    onChunk: (c) => selectChunk(c),
    onRelayout: () => { if (replay) replay.redraw(); },
  });
  main.insertBefore(narr, diagram.root);
  main.append(drawer);

  /* ---- "Mô phỏng": a recorded release, step by step, with its event list under the diagram */
  replay = createReplay({
    diagram,
    mapNode: (id) => (id === "publisher" ? (topo && topo.publisher) || "publisher" : id),
    onPick: (ev) => selectChunk({ idx: ev.chunk, version: ev.version }),
    onNarrate: (n) => { if (memory.mode === "sim") paintNarration(n); },
    onRuns: (runs, v) => { memory.run = v; toolbar.setSim({ mode: memory.mode, runs, version: v }); },
    onOpen: (on) => { show(evDrawer, on); if (on) openDrawer(""); },
  });
  // the controls sit on the narration line (the diagram keeps the whole height); the event list opens on demand
  // in a side panel over the diagram's right edge, like a node's details
  replay.slot(toolbar.runPicker);
  narr.append(replay.head);
  const evDrawer = el("aside", { class: "sy-drawer sy-evdrawer", hidden: true, "aria-label": "Danh sách sự kiện" },
    el("div", { class: "sy-dr-head" },
      el("div", { style: "flex: 1 1 auto; min-width: 0" }, el("div", { class: "sy-dr-title" }, "Danh sách sự kiện"),
        el("div", { class: "sy-dr-sub" }, "Bấm một dòng để xem hành trình của khối")),
      el("button", { class: "btn btn--ghost btn--sm btn--icon", type: "button", "aria-label": "Đóng", onclick: () => replay.setOpen(false) }, icon("x", 14))),
    replay.body);
  main.append(evDrawer);
  function paintSimChrome() {
    const sim = memory.mode === "sim";
    replay.head.hidden = !sim;
    narr.classList.toggle("is-sim", sim);
    if (!sim) replay.setOpen(false);
  }
  paintSimChrome();

  /* ---- chunks: tiles on the diagram, the matrix in a small card */
  const chunkPanel = createChunkPanel({
    mini: true,
    onJobs: (jobs) => sendChunks(jobs),
    onChange: () => paint(),
    onPick: (idx) => selectChunk({ idx, version: chunkPanel.version }),
  });
  /* ---- one chunk's journey: takes the matrix's place while a chunk is selected */
  const traceCard = createTraceCard({
    groupOf: (id) => ((live && (live.peers || []).find((p) => p.id === id)) || {}).group || "",
    onBack: () => selectChunk(null),
    onHop: (step) => diagram.highlightHop(step),
    onData: (d) => {
      diagram.selectChunk({ idx: d.chunk, version: d.version });
      diagram.showJourney(journeyOf(d));
    },
  });
  // "Hành trình khối N": details on demand, in a side panel over the right column (never inside the diagram)
  const trDrawer = el("aside", { class: "sy-drawer sy-trdrawer", hidden: true, "aria-label": "Hành trình khối" }, traceCard.root);
  main.append(trDrawer);
  /* ---- the judge: a compact card under "Kiểm định" (below the diagram where there is no room) */
  let cardDocked = false;
  const verdictCard = createVerdictCard({
    onOpen: () => openDrawer("@validation"),
    onClose: () => { memory.valClosed = valVersion(); paint(); },
  });
  // one small card at a time in the diagram's free slot (under "Kiểm định"): the package being uploaded, else
  // the judge while it judges, else the chunks while they spread; where the layout has no slot, below the diagram
  const watchCard = createWatchCard();
  const dockStack = el("div", { class: "sy-dock", "aria-label": "Gói, kiểm định, khối và giám sát" },
    split.root, watchCard.root, verdictCard.root, chunkPanel.root);
  diagram.dock(dockStack, (docked) => {
    cardDocked = docked;
    if (!docked) {
      if (dockStack.parentNode === main) {
        // placed below, it squeezes the diagram: if that is the only reason there is no slot, take it out (the
        // next layout, at full height, docks it)
        if (diagram.wouldDock(dockStack.offsetHeight + 8)) dockStack.remove();
      } else main.insertBefore(dockStack, drawer);
    }
    paint();
  });
  const body = el("div", { class: "sy-body" }, main);
  const legendRow = el("div", { class: "dg-legend sy-legend", "aria-label": "Chú giải" });

  /* ---- strip */
  const line = el("div", { class: "sy-line", "aria-live": "polite" });
  const inv = el("div", { class: "sy-inv", "aria-label": "Bất biến" });
  const foot = el("footer", { class: "sy-foot" }, line, inv);
  container.append(body, legendRow, foot);

  function setPresenter(on) {
    memory.presenter = !!on;
    document.documentElement.classList.toggle(PRESENTER, memory.presenter);
    presBtn.replaceChildren(icon(memory.presenter ? "minus" : "plus", 14), memory.presenter ? "Hiện khung" : "Toàn màn hình");
  }
  setPresenter(memory.presenter || ctx.params?.get("bare") === "1");
  toolbar.setSim({ mode: memory.mode, runs: [], version: memory.run });
  const onKey = (e) => {
    if (e.key === "Escape") {
      if (traceCard.active) selectChunk(null);
      else if (drawerId) openDrawer("");
      else if (memory.presenter) setPresenter(false);
    }
  };

  /* ---- a chunk's journey */
  /** Open "Hành trình khối N" for { idx, version } (null closes it). */
  function selectChunk(c) {
    if (!c || c.idx === null || c.idx === undefined) {
      const had = traceCard.active;
      traceCard.close();
      diagram.selectChunk(null);
      diagram.showJourney(null);
      diagram.highlightHop(null);
      if (had) paint();
      return;
    }
    const s = { idx: Number(c.idx), version: Number(c.version) || chunkPanel.version || 0 };
    const was = traceCard.sel;
    if (!was || was.idx !== s.idx || (s.version && was.version !== s.version)) diagram.showJourney(null);
    diagram.selectChunk(s);
    traceCard.open(s);
    paint();
  }

  /** The trace's hops as diagram hops (node ids, the diagram's colour kinds). */
  function journeyOf(d) {
    const kind = { relay: "cross", push: "peer" };
    return (d.hops || []).map((h) => ({
      step: h.step, state: h.state, dst: h.dst, kind: kind[h.kind] || h.kind,
      src: h.src === "publisher" ? (topo && topo.publisher) || "publisher" : h.src,
    }));
  }

  /** "live": the diagram follows the fleet; "sim": a recorded run plays on it (the rest of the page stays live). */
  function setMode(m) {
    memory.mode = m === "sim" ? "sim" : "live";
    toolbar.setSim({ mode: memory.mode, runs: [], version: memory.run });
    paintNarration(null);
    replay.setActive(memory.mode === "sim", memory.mode === "sim" ? memory.run : 0);
    paintSimChrome();
    paint();
  }
  document.addEventListener("keydown", onKey);

  /* ---- timelines */
  function note(node, text, t) {
    if (!node || !text) return;
    let tl = memory.timelines.get(node);
    if (!tl) { tl = []; memory.timelines.set(node, tl); }
    const top = tl[tl.length - 1];
    if (top && top.text === text && Math.abs(top.at - t) < 4000) { top.at = t; top.n = (top.n || 1) + 1; return; }
    tl.push({ at: t, text, n: 1 });
    if (tl.length > TL_MAX) tl.splice(0, tl.length - TL_MAX);
  }

  function absorbEvents(f) {
    const now = Date.now();
    const all = [...(f.events_all || []), ...(f.events || [])];
    const fresh = [];
    for (const e of all) {
      if (!e || !e.node) continue;
      const k = `${e.t}|${e.node}|${e.ev}|${e.text}`;
      if (memory.seen.has(k)) continue;
      memory.seen.add(k);
      memory.seenOrder.push(k);
      fresh.push(e);
    }
    if (memory.seenOrder.length > 4000) for (const k of memory.seenOrder.splice(0, 1000)) memory.seen.delete(k);
    fresh.sort((a, b) => a.t - b.t);
    for (const e of fresh) {
      const at = now - Math.max(0, (Number(f.t) || 0) - (Number(e.t) || 0)) * 1000;
      // nodes the server's story covers get their lines from it (verbatim, once); the rest get a short word
      const w = memory.storyFed.has(e.node) ? "" : eventWord(e);
      if (w) note(e.node, w, at);
    }
    return fresh;
  }

  /* ---- flows from frame changes */
  function leaderOf(f) { return (f.raft && f.raft.leader) || ((f.origins || []).find((o) => o.leader) || {}).id || ""; }

  /** A story / flow endpoint as a diagram node id. */
  function nodeId(id, f) {
    if (id === "@origin" || id === "@push") return leaderOf(f) || ((f.origins || [])[0] || {}).id || "";
    if (id === "_client" || id === "client") return "customer";
    return id;
  }

  function diff(f, fresh) {
    const raft = f.raft || {};
    const val = f.validator || {};
    const vid = val.id || "validator";
    const peers = (f.peers || []).filter((p) => p.alive);
    const peerIds = peers.map((p) => p.id);
    const gws = (f.gateways || []).filter((g) => g.alive !== false).map((g) => g.id);
    const leader = leaderOf(f);
    const others = (f.origins || []).filter((o) => o.alive && o.id !== leader).map((o) => o.id);
    const trialRoom = f.trial_group || "A";
    // the machine the validator asked last (every machine of the trial room may run the assistant)
    const asked = (((f.validation || {}).items) || []).filter((it) => it && it.host).sort((a, b) => a.n - b.n);
    const appHost = (asked.length ? asked[asked.length - 1].host : "")
      || (peers.find((p) => p.group === trialRoom && p.app) || {}).id || "";
    const now = performance.now();
    const cur = {
      versions: new Map((raft.versions || []).map((r) => [r.version, r.state])),
      trial: raft.trial || 0,
      answered: Object.fromEntries(Object.entries(val.eval || {}).map(([v, e]) => [v, (e && e.answered) || 0])),
      decided: new Set(Object.keys(val.decided || {})),
      openTx: raft.open_tx ? raft.open_tx.txid : "",
      decision: raft.last_tx && raft.last_tx.state === "commit" ? raft.last_tx.decision_index : 0,
      abort: raft.last_tx && raft.last_tx.state === "abort" ? raft.last_tx.txid : "",
      deaths: new Set((raft.deaths || []).map((d) => d.version)),
      ready: new Set(),
      flowSeq: Math.max(0, ...(f.flows || []).map((x) => x.seq || 0)),
      leader, term: raft.term || 0,
    };
    if (raft.open_tx) {
      const v = raft.open_tx.version;
      for (const p of peers) {
        const pr = (p.progress || {})[v];
        if (pr && pr[1] > 0 && pr[0] >= pr[1]) cur.ready.add(p.id);
      }
    }
    if (!prev) { prev = cur; return; }
    const groups = [];
    const add = (...msgs) => groups.push(msgs.filter((m) => m && m.from && m.to && m.to.length));
    let n = 0;
    const msg = (from, to, label, mk, w = 0, v) => ({ id: `m${now}-${n++}`, from, to: [].concat(to).filter(Boolean), label, mk, w, v });

    // a new version: the package to the leader, replicated by Raft
    for (const [v] of cur.versions) {
      if (prev.versions.has(v)) continue;
      const row = (raft.versions || []).find((r) => r.version === v) || {};
      add(msg("publisher", leader, `gói v${v}`, "upload", 0, v), msg(leader, others, `ghi Raft #${row.index || ""}`, "append", 1));
      touch(["publisher", leader, ...others]);
    }
    // trial room
    if (cur.trial && cur.trial !== prev.trial) {
      const room = peers.filter((p) => p.group === trialRoom).map((p) => p.id);
      add(msg(leader, room, `v${cur.trial} vào phòng thử`, "trial", 0, cur.trial));
      touch([leader, ...room]);
    }
    // validator asking the trial machine
    for (const [v, a] of Object.entries(cur.answered)) {
      const was = prev.answered[v];
      if (was === undefined && appHost) {
        add(msg(vid, appHost, "câu hỏi bộ đề", "eval", 0, Number(v)));
        touch([vid, appHost]);
      } else if (a > (was || 0) && appHost && now - (prev.evalAt || 0) > 1500) {
        add(msg(vid, appHost, "câu hỏi bộ đề", "eval", 0, Number(v)), msg(appHost, vid, `đã trả lời ${a}`, "eval-reply", 1, Number(v)));
        touch([vid, appHost]);
        cur.evalAt = now;
      }
    }
    cur.evalAt = cur.evalAt || prev.evalAt || 0;
    // verdict
    for (const v of cur.decided) {
      if (prev.decided.has(v)) continue;
      const d = (val.decided || {})[v] || {};
      const pass = d.verdict === "pass";
      add(msg(vid, "judge", `chấm ${d.total || ""} câu`, "judge", 0),
        msg("judge", vid, `${pass ? "đạt" : "trượt"} ${d.passed}/${d.total}`, pass ? "verdict-pass" : "verdict-fail", 1),
        msg(vid, leader, `phán quyết: ${pass ? "đạt" : "trượt"}`, pass ? "verdict-pass" : "verdict-fail", 2));
      touch([vid, "judge", leader]);
    }
    // barrier opens
    if (cur.openTx && cur.openTx !== prev.openTx) {
      add(msg(leader, peerIds, "hỏi sẵn sàng", "prepare", 0, raft.open_tx && raft.open_tx.version));
      touch([leader, ...peerIds]);
    }
    // votes (a machine that just has every chunk while the barrier is open)
    if (cur.openTx) {
      const fresh2 = [...cur.ready].filter((id) => !(prev.openTx === cur.openTx && prev.ready.has(id)));
      if (fresh2.length) {
        add(...fresh2.map((id) => msg(id, leader, "sẵn sàng", "vote-yes", 0)));
        touch(fresh2);
      }
    }
    // commit
    if (cur.decision && cur.decision !== prev.decision) {
      const v = raft.last_tx && raft.last_tx.version;
      add(msg(leader, peerIds, `chốt #${cur.decision}`, "commit-tx", 0, v), msg(leader, gws, `hiện hành v${v}`, "commit-tx", 1, v));
      touch([leader, ...peerIds, ...gws]);
    }
    if (cur.abort && cur.abort !== prev.abort) {
      add(msg(leader, peerIds, "huỷ rào", "abort-tx", 0));
      touch([leader]);
    }
    // revocation
    for (const v of cur.deaths) {
      if (prev.deaths.has(v)) continue;
      add(msg(leader, [...peerIds, ...gws], `cờ thu hồi v${v}`, "revoke", 0, v));
      touch([leader, ...peerIds, ...gws]);
    }
    // a new Raft leader
    if (cur.leader && prev.leader && cur.leader !== prev.leader) {
      add(msg(cur.leader, others, `leader mới, nhiệm kỳ ${cur.term}`, "raft", 0));
      touch([cur.leader]);
    }
    // customer questions (one round trip every few seconds at most)
    let chat = null;
    if (now - lastChat > CHAT_GAP_MS) {
      const reply = fresh.filter((e) => e.ev === "user_reply").pop();
      if (reply) {
        const a = kv(reply.text);
        if (a.served_by && a.version) {
          lastChat = now;
          const gw = reply.node;
          const v = Number(a.version);
          chat = [msg("customer", gw, "câu hỏi", "ask", 0), msg(gw, a.served_by, "", "ask", 1),
            msg(a.served_by, gw, `trả lời v${v}`, "read", 2, v), msg(gw, "customer", "", "read", 3, v)];
          touch([gw, a.served_by, "customer"]);
        }
      }
    }
    prev = cur;
    if (groups.length && !storyActive()) enqueue(groups.filter((g) => g.length));
    if (chat) enqueue([chat]);
  }

  function touch(ids) {
    const until = performance.now() + TOUCH_MS;
    for (const id of ids) if (id) touched.set(id, until);
  }

  /* ---- flows from the scene story (while a scene or a release trace runs) */
  function storyActive() {
    return !!(live && live.trace && live.trace.status === "running" && STORY.data && STORY.data.id === live.trace.id);
  }

  function fromStory() {
    const s = STORY.data;
    if (!storyActive() || !s) return;
    if (storyK.id !== s.id) storyK = { id: s.id, k: 0 };
    const beats = (s.beats || []).filter((b) => b.k > storyK.k);
    if (!beats.length) return;
    storyK.k = Math.max(...beats.map((b) => b.k));
    // every new beat in order (a fast run can bring several at once); the queue keeps the newest
    const picks = beats.filter((b) => (b.messages || []).length && b.ph !== "setup");
    const groups = picks.map((b) => b.messages.map((m) => Object.assign({}, m, {
      from: nodeId(m.from, live),
      to: [].concat(m.to || []).map((x) => nodeId(x, live)).filter((x) => x && x !== nodeId(m.from, live)),
      label: normLabel(m.label),
    })).filter((m) => m.from && m.to.length && !STORY_NOISE.has(m.mk))).filter((g) => g.length);
    if (groups.length) enqueue(groups);
    for (const b of picks) touch((b.focus || []).map((x) => nodeId(x, live)));
  }

  /* ---- drawing queue: groups play one after the other */
  function enqueue(groups) {
    for (const g of groups) if (g.length) queue.push(g);
    if (queue.length > 10) queue.splice(0, queue.length - 10);
    pump();
  }

  function pump() {
    if (!alive || playing || !queue.length) return;
    const wait = PLAY_GAP_MS - (performance.now() - playedAt);
    if (wait > 0) {
      setTimeout(pump, wait);
      return;
    }
    const batch = queue.splice(0, queue.length > 6 ? 3 : 2);
    const msgs = [];
    let base = 0;
    for (const g of batch) {
      let top = 0;
      for (const m of g) {
        const w = Math.min(5, base + (m.w || 0));
        msgs.push(Object.assign({}, m, { w }));
        top = Math.max(top, w);
      }
      base = Math.min(5, top + 1);
    }
    playedAt = performance.now();
    const token = { ctl: null };
    playing = token;
    const ctl = diagram.play(msgs, {
      instant: prefersReducedMotion(),
      onDone: () => {
        if (playing !== token) return;
        playing = null;
        playedAt = performance.now();
        setTimeout(pump, 0);
      },
    });
    token.ctl = ctl;
  }

  /* ---- painting */
  function paint() {
    if (raf || !alive) return;
    raf = requestAnimationFrame(() => { raf = 0; if (alive && live) paintNow(); });
  }

  /* ---- chunk tiles */
  /** Where a chunk hop starts on the diagram: a push comes from its room's leader (flow.from when the server
   *  knows it); "@origin" is the chunk's first home node in the origin (origin_order: the origin list rotated
   *  by the hash, the node machines ask first, as the trace says), else the origins' Raft leader. */
  function chunkSrc(raw, from, dst, f, hash) {
    if (raw === "@push") {
      if (from) return String(from);
      const room = ((f.peers || []).find((p) => p.id === dst) || {}).group;
      const lead = (((f.raft && f.raft.rooms) || []).find((r) => r.room === room) || {}).leader;
      if (lead && lead !== dst) return lead;
    }
    if (raw === "@origin" && hash) {
      const ids = (f.origins || []).map((o) => o.id);
      const n = parseInt(String(hash).slice(0, 8), 16);
      if (ids.length) return ids[Number.isFinite(n) ? n % ids.length : 0];
    }
    return nodeId(raw, f);
  }

  /** The colour of a hop: upload (green), from the origins (blue), between rooms (purple), inside a room (orange). */
  function chunkKind(raw, src, dst, f) {
    const origins = new Set((f.origins || []).map((o) => o.id));
    const groups = Object.fromEntries((f.peers || []).map((p) => [p.id, p.group]));
    if (raw === "publisher" || src === "publisher" || src === (topo && topo.publisher)) return "upload";
    if (origins.has(src) || (raw.startsWith("@") && !groups[src])) return "origin";
    if (groups[src] && groups[dst] && groups[src] !== groups[dst]) return "cross";
    return "peer";
  }

  /** The hops in progress, followed on the diagram from the frame clock. */
  function syncTransfers(f) {
    const out = [];
    for (const x of f.transfers) {
      if (!x || !x.id || !x.dst) continue;
      const raw = String(x.src || "");
      const src = chunkSrc(raw, x.from, x.dst, f, x.hash);
      if (!src || src === x.dst) continue;
      const idx = x.chunk === undefined ? null : x.chunk;
      out.push({ id: String(x.id), src, dst: String(x.dst), idx, kind: chunkKind(raw, src, x.dst, f),
        t_start: x.t_start, t_end: x.t_end, bytes: x.bytes, version: x.version });
    }
    diagram.syncTransfers(out, f.t, { onLand: (job) => chunkPanel.landed(job) });
  }

  function sendChunks(jobs) {
    const f = live;
    if (!f) return;
    const groups = Object.fromEntries((f.peers || []).map((p) => [p.id, p.group]));
    const out = [];
    for (const j of jobs) {
      const src = chunkSrc(j.src, j.from, j.dst, f, j.hash);
      if (!src || !j.dst || src === j.dst) { chunkPanel.landed(j); continue; }
      const kind = chunkKind(j.src, src, j.dst, f);
      if (kind === "cross") memory.relaySeen = true;
      // where each machine's chunks came from (the drawer shows it)
      noteSource(j.dst, kind, src, groups[src]);
      out.push(Object.assign({}, j, { src, kind }));
    }
    if (out.length) diagram.sendChunks(out, { onLand: (job) => chunkPanel.landed(job) });
  }

  /** "5,1/8 MB", "310/512 KB". */
  function bytePair(done, total) {
    const mb = total >= 1048576;
    const u = mb ? 1048576 : 1024;
    const n = (b) => String(Math.round((b / u) * (mb ? 10 : 1)) / (mb ? 10 : 1)).replace(".", ",");
    return `${n(done)}/${n(total)} ${mb ? "MB" : "KB"}`;
  }

  /** The narration line: the hop the diagram names (or the replay's current event), in plain words. */
  function paintNarration(n) {
    const f = live;
    if (!n || !f) {
      narr.setAttribute("data-empty", "");
      narrChip.hidden = true;
      narrMark.hidden = true;
      setText(narrText, "");
      narr.removeAttribute("title");
      return;
    }
    if (n.text) {
      // a milestone of the replay: Raft, the barrier, the judge, the package in the origin
      narr.removeAttribute("data-empty");
      narrChip.hidden = true;
      narrMark.hidden = false;
      narrMark.style.setProperty("--c", "var(--text-2)");
      narr.setAttribute("title", n.text);
      narrText.replaceChildren(n.text);
      return;
    }
    const groups = Object.fromEntries((f.peers || []).map((p) => [p.id, p.group]));
    const leaders = new Set(((f.raft && f.raft.rooms) || []).map((r) => r.leader));
    const extra = [n.others ? `${n.others} khối khác đang chuyển` : "", n.waiting ? `${n.waiting} khối chờ gửi` : ""].filter(Boolean);
    let text = "";
    if (!n.kind) text = `${n.waiting} khối đang chờ gửi.`;
    else {
      const k = n.idx === null || n.idx === undefined ? "Một khối" : `Khối ${n.idx}`;
      const gs = groups[n.src] || "", gd = groups[n.dst] || "";
      const mb = n.bytes ? `, ${bytePair(n.done || 0, n.bytes)}` : "";
      if (n.kind === "cross") {
        const how = leaders.has(n.src) && leaders.has(n.dst) ? "relay giữa hai trưởng phòng" : "relay giữa hai phòng";
        text = `${k} đang đi từ ${n.src} (phòng ${gs}) sang ${n.dst} (phòng ${gd}): ${how}${mb}.`;
      } else if (n.kind === "origin") {
        text = `${k} đang đi từ kho gốc (${n.src}) xuống ${n.dst}${leaders.has(n.dst) ? `, trưởng phòng ${gd}` : gd ? ` ở phòng ${gd}` : ""}${mb}.`;
      } else if (n.kind === "upload") {
        text = `${k} đang được tải lên kho gốc (${n.dst})${mb}.`;
      } else {
        text = `${k} đang đi từ ${leaders.has(n.src) ? `trưởng phòng ${n.src}` : n.src} sang ${n.dst}, trong phòng ${gs || gd}${mb}.`;
      }
    }
    const tail = extra.length && n.kind ? ` Cùng lúc: ${extra.join(", ")}.` : "";
    narr.removeAttribute("data-empty");
    narr.setAttribute("title", text + tail);
    const hasChip = !!n.kind && n.idx !== null && n.idx !== undefined;
    narrChip.hidden = !hasChip;
    narrMark.hidden = true;
    if (hasChip) {
      narrChip._sel = { idx: n.idx, version: n.version || 0 };
      setText(narrChip, String(n.idx));
      narrChip.style.setProperty("--c", CHUNK_KIND[n.kind] || CHUNK_KIND.peer);
      narrChip.setAttribute("aria-label", `Xem hành trình khối ${n.idx}`);
      narrChip.title = `Xem hành trình khối ${n.idx}`;
    }
    narrText.replaceChildren(text, tail ? el("span", { class: "sy-narr-x" }, tail) : "");
  }

  /** Per machine: counts of chunks by where they came from, for the release shown (the drawer's summary). */
  function noteSource(dst, kind, src, srcRoom) {
    const v = chunkPanel.version;
    let rec = memory.sources.get(dst);
    if (!rec || rec.v !== v) { rec = { v, origin: 0, peer: new Map(), cross: new Map(), upload: 0 }; memory.sources.set(dst, rec); }
    if (kind === "origin") rec.origin += 1;
    else if (kind === "upload") rec.upload += 1;
    else if (kind === "cross") rec.cross.set(srcRoom || src, (rec.cross.get(srcRoom || src) || 0) + 1);
    else rec.peer.set(src, (rec.peer.get(src) || 0) + 1);
  }

  function valVersion() {
    const val = live && live.validation;
    return val ? Number(val.version) || 0 : 0;
  }
  function valWanted(f) {
    const val = f.validation;
    if (!val || !(val.items || []).length) return false;
    const v = Number(val.version) || 0;
    if (memory.valClosed === v) return false;
    if (holdOf(f).waiting) return true;
    const fl = inFlight(releases(f));
    if (fl && fl.v === v) return true;
    return val.verdict ? fresh(`verdict:${v}`, 20000) : false;  // revoked before a verdict: nothing to show
  }
  function chunksWanted(f) {
    const rc = f.release_chunks;
    if (!rc) return false;
    if (chunkPanel.moving) return true;
    const fl = inFlight(releases(f));
    return !!fl && fl.v === Number(rc.version) && ["approved", "barrier"].includes(fl.stage);
  }
  function paintSide(f) {
    chunkPanel.update(f);
    let wantPkg = split.active && !split.collapsed;
    let wantVal = valWanted(f) && verdictCard.update(f);
    let wantChunks = chunksWanted(f);
    const watch = watchCard.update(f);
    let wantWatch = watch.show;
    // a chunk's journey was asked for: its side panel covers the right column, so the slot's cards step aside. In
    // "Mô phỏng" no live card shows: they describe now, not the run being replayed
    const wantTrace = traceCard.active;
    if (wantTrace || memory.mode === "sim") { wantPkg = false; wantVal = false; wantChunks = false; wantWatch = false; }
    if (cardDocked) {
      // the slot holds one card: the package, else an alert waiting for a person, else the chunks while they
      // spread, the judge's once answers come in (or it holds), else the post-release watch
      const val = f.validation || {};
      const answered = !!val.verdict || (val.items || []).some((it) => it.state === "answered" || it.state === "judged");
      const judging = !!wantVal && (!!holdOf(f).waiting || answered || !chunkPanel.moving);
      if (wantPkg) { wantVal = false; wantChunks = false; wantWatch = false; }
      else if (watch.urgent) { wantVal = false; wantChunks = false; }
      else if (judging) { wantChunks = false; wantWatch = false; }
      else if (wantChunks) { wantVal = false; wantWatch = false; }
      else if (wantVal) wantWatch = false;
    }
    show(split.root, wantPkg);
    show(watchCard.root, wantWatch);
    show(verdictCard.root, !!wantVal);
    show(chunkPanel.root, wantChunks);
    show(trDrawer, wantTrace);
    if (drawerId === "@validation") valView.update(f);
    show(dockStack, wantPkg || wantChunks || !!wantVal || wantWatch);
    const held = !!holdOf(f).waiting;
    show(goBtn, held);
    // relay between rooms: from the frame when it says so, else once a chunk went from one room to another
    if (!((f.raft && f.raft.versions) || []).length) memory.relaySeen = false;  // a fresh cluster
    else if (!memory.relaySeen && (f.flows || []).length) {
      const groups = Object.fromEntries((f.peers || []).map((p) => [p.id, p.group]));
      memory.relaySeen = f.flows.some((x) => groups[x.src] && groups[x.dst] && groups[x.src] !== groups[x.dst]);
    }
    const relay = !!(f.relay ?? (f.spec && f.spec.relay)) || memory.relaySeen;
    if (relay !== relayShown) {
      relayShown = relay;
      diagram.setRelay(relay);
      legendRow._k = "";
    }
  }

  /** The topology with each room's leader first (the app host last), so origin → leader is one short hop. */
  function orderedTopology(f) {
    const t = topologyFromFrame(f);
    const leaders = {};
    for (const r of (f.raft && f.raft.rooms) || []) leaders[r.room] = r.leader;
    for (const r of t.rooms) {
      const lead = leaders[r.id];
      r.machines.sort((a, b) => (a.id === lead ? -1 : b.id === lead ? 1 : a.app !== b.app ? (a.app ? 1 : -1) : a.id.localeCompare(b.id)));
    }
    return t;
  }

  function paintNow() {
    const f = live;
    paintSide(f);
    const t = orderedTopology(f);
    if (t.origins.length || t.rooms.length) {
      if (diagram.setTopology(t)) { playing = null; queue.length = 0; legendRow._k = ""; }
      topo = t;
    }
    if (!topo) return;
    const now = performance.now();
    const hot = new Set();
    for (const [id, until] of touched) {
      if (until > now) hot.add(id);
      else touched.delete(id);
    }
    const views = nodeViews(f, topo);
    diagram.paint(views, { touched: hot });
    const spot = memory.mode === "sim" || traceCard.active ? null : spotOf(f, topo);
    diagram.spotlight(spot && spot.on, spot && spot.half);
    paintHead(f);
    paintLegend(f);
    paintStrip(f);
    if (drawerId) paintDrawer(views);
  }

  function paintHead(f) {
    const b = bannerOf(f);
    setText(bannerText, b.text);
    const cls = `status-dot${b.tone && b.tone !== "accent" ? ` status-dot--${b.tone}` : ""}${b.tone === "accent" ? " is-pulsing" : ""}`;
    if (bannerDot.className !== cls) bannerDot.className = cls;
    if (b.tone === "accent") bannerDot.style.setProperty("--dot", "var(--accent)");
    else bannerDot.style.removeProperty("--dot");
    setText(mode, f.mode === "live" ? "Cụm thật" : "Mô phỏng");
  }

  function paintLegend(f) {
    const cur = Number((f.raft || {}).current) || 0;
    const apps = appsLine(f);
    const k = `${cur}|${relayShown}|${apps}`;
    if (legendRow._k === k) return;
    legendRow._k = k;
    legendRow.replaceChildren(...legend(cur, versionColor, { relay: relayShown, apps }));
  }

  function paintStrip(f) {
    const list = releases(f);
    const r = inFlight(list) || list[0] || null;
    const parts = storyLine(r, f);
    const key = r ? JSON.stringify([r.v, parts]) : "none";
    if (line._k !== key) {
      line._k = key;
      if (!r) line.replaceChildren(el("span", { class: "sy-none" }, "Chưa có phiên bản nào"));
      else {
        const nodes = [el("span", { class: "sy-v", style: { "--c": versionColor(r.v) } }, el("i"), r.label)];
        parts.forEach((p, i) => {
          if (i) nodes.push(el("span", { class: "sy-arrow", "aria-hidden": "true" }, "→"));
          const cls = ["sy-p", p.done && "is-done", p.active && "is-active", p.tone && `is-${p.tone}`];
          nodes.push(el("span", { class: cls }, p.active && !p.done ? el("span", { class: "status-dot is-pulsing", "aria-hidden": "true" }) : null, p.text));
        });
        line.replaceChildren(...nodes);
      }
    }
    const items = (f.invariants && f.invariants.items) || [];
    const ik = items.map((it) => `${it.id}:${it.state}:${it.count}`).join("|");
    if (inv._k !== ik) {
      inv._k = ik;
      inv.replaceChildren(el("span", null, "Bất biến"), ...items.map((it) => {
        const tone = it.state === "fail" ? "critical" : it.state === "pass" ? "good" : "";
        return el("span", {
          class: ["sy-inv-i", it.state === "fail" && "is-fail"], role: "img",
          "aria-label": `${it.id} ${it.title}: ${it.state === "fail" ? "vi phạm" : it.state === "pass" ? "đạt" : "chưa kiểm"}`,
          title: `${it.id}: ${it.title}\n${it.state === "fail" ? `Vi phạm ${it.count}` : it.state === "pass" ? `Đạt, đã kiểm ${it.checked}` : "Chưa kiểm"}`,
        }, el("span", { class: `status-dot${tone ? ` status-dot--${tone}` : ""}`, "aria-hidden": "true" }), it.id);
      }));
    }
  }

  /* ---- drawer: one node (its summary and timeline), or the judge's full exchange ("@validation") */
  let drawerTimer = 0;
  function openDrawer(id) {
    drawerId = id || "";
    if (drawerId && replay) replay.setOpen(false);  // one side panel at a time
    if (drawerId && traceCard.active) selectChunk(null);
    const isVal = drawerId === "@validation";
    diagram.setSelected(isVal ? "" : drawerId);
    show(drawer, !!drawerId);
    show(drVal, isVal);
    const linkable = !!drawerId && !isVal && ["peer", "origin", "gateway"].includes(kindOf(drawerId));
    show(drLink, linkable);
    if (linkable) drLink.setAttribute("href", `#/components?id=${encodeURIComponent(drawerId)}`);
    for (const n of [drNow, drH2, drList]) show(n, !!drawerId && !isVal);
    if (isVal) show(drEmpty, false);
    drList._k = "";
    drNow._k = "";
    clearInterval(drawerTimer);
    drawerTimer = 0;
    if (isVal) {
      const v = valVersion();
      setText(drTitle, v ? `Kiểm định v${v}` : "Kiểm định");
      setText(drSub, "Câu hỏi của validator, câu trả lời của máy thử và điểm của giám khảo");
      if (live) valView.update(live);
      return;
    }
    if (drawerId && live && topo) paintDrawer(nodeViews(live, topo));
    if (drawerId) {
      backfill(true);
      drawerTimer = setInterval(() => backfill(false), 6000);  // the server's wording, kept fresh while open
    }
  }

  /** The last 10 minutes of every node's timeline from GET /api/story?since=. */
  let backfilledAt = -1e9;
  async function backfill(force) {
    if (!force && performance.now() - backfilledAt < 5000) return;
    if (force && performance.now() - backfilledAt < 1500) return;
    backfilledAt = performance.now();
    const sinceMs = Date.now() - 10 * 60 * 1000;
    let page = null;
    try {
      const res = await fetch(`/api/story?since=${sinceMs}`, { cache: "no-store" });
      page = res.ok ? await res.json() : null;
    } catch { page = null; }
    if (!alive || !page || !page.index) return;
    const base = Number(page.since) || sinceMs;
    const cutoff = base + (Number(page.now) || 0) * 1000;  // the story covers everything up to here
    for (const [node, lines] of Object.entries(page.index)) {
      // the story's sentences, as the server wrote them; once a node has them, this screen's own short
      // lines for it (eventWord) would say the same thing twice, so they go
      const tl = (lines || []).filter((x) => x && x[2]).map(([, t, text]) => ({ at: base + (Number(t) || 0) * 1000, text: String(text), n: 1 }));
      const fed = tl.length > 0;
      if (fed) memory.storyFed.add(node);
      const mine = fed ? [] : (memory.timelines.get(node) || []).filter((x) => x.at > cutoff && !x.sg);
      tl.push(...mine);
      tl.sort((a, b) => a.at - b.at);
      // the same line again and again (heartbeats, retries): one line with "(n lần)"; chunks received one
      // after another from the same place: one line that counts them ("Nhận 5 khối của v2 từ B3 (trong phòng)")
      const out = [];
      for (const x of tl) {
        const top = out[out.length - 1];
        const r = receivedOf(x.text);
        if (r && top && top.sg === r.key && x.at - top.at < 30000) {
          top.c += r.n;
          top.at = x.at;
          top.text = `Nhận ${top.c} khối${r.rest}`;
          continue;
        }
        if (!r && top && !top.sg && top.text === x.text && x.at - top.at < 30000) { top.n += x.n || 1; top.at = x.at; continue; }
        out.push(r ? { at: x.at, text: x.text, n: 1, sg: r.key, c: r.n, src: r.src, v: r.v } : Object.assign({}, x));
      }
      if (out.length > TL_MAX) out.splice(0, out.length - TL_MAX);
      memory.timelines.set(node, out);
    }
    drList._k = "";
    paint();
  }

  /** A story line about chunks received: "Nhận khối 4/9 của v2 từ B3 (trong phòng)", "Nhận 6/9 khối …",
   *  "Nhận khối 4, 5, 7 trong 9 khối …", "Nhận 6 khối …" → {n, rest: " của v2 từ …", key, src, v}. */
  function receivedOf(text) {
    const m = /^Nhận (?:khối (\d+)\/\d+|khối ([\d, ]+) trong \d+ khối|(\d+)\/\d+ khối|(\d+) khối)( của v(\d+))? (từ .+)$/.exec(text || "");
    if (!m || /chép bù/.test(m[7])) return null;
    const n = m[1] ? 1 : m[2] ? m[2].split(",").filter((x) => x.trim()).length : Number(m[3] || m[4]) || 0;
    const rest = `${m[5] || ""} ${m[7]}`;
    return { n, rest, key: rest, src: m[7], v: Number(m[6]) || 0 };
  }

  function kindOf(id) {
    if (!topo) return "peer";
    if ((topo.origins || []).includes(id)) return "origin";
    if ((topo.gateways || []).includes(id)) return "gateway";
    if (id === topo.validator) return "validator";
    if (id === "judge" || id === topo.judge) return "judge";
    if (id === "publisher" || id === topo.publisher) return "publisher";
    if (id === "customer") return "customer";
    return "peer";
  }

  const CHUNK_KIND = {
    origin: "var(--cat-storage)", peer: "var(--cat-compute)", cross: "var(--cat-network)", upload: "var(--cat-people)",
  };

  /** A small ring: k of n. */
  function ring(k, n, c) {
    const r = 8.5;
    const C = 2 * Math.PI * r;
    const frac = n ? Math.max(0, Math.min(1, k / n)) : 0;
    const svg = el("svg:svg", { class: "sy-dr-ring", viewBox: "0 0 22 22", "aria-hidden": "true" },
      el("svg:circle", { class: "bg", cx: "11", cy: "11", r: String(r) }),
      el("svg:circle", { cx: "11", cy: "11", r: String(r), stroke: c, "stroke-dasharray": `${(C * frac).toFixed(1)} ${C.toFixed(1)}`, transform: "rotate(-90 11 11)", "stroke-linecap": "round" }));
    return svg;
  }

  function verDot(v) {
    return el("i", { style: { "--c": versionColor(v) } });
  }

  /** Where a machine's chunks of version v came from: what this screen saw fly, else the story's lines. */
  function sourcesOf(id, v) {
    const seen = memory.sources.get(id);
    if (seen && (!v || seen.v === v) && (seen.origin || seen.peer.size || seen.cross.size)) return seen;
    const rec = { v, origin: 0, peer: new Map(), cross: new Map(), upload: 0 };
    for (const x of memory.timelines.get(id) || []) {
      if (!x.sg || (v && x.v && x.v !== v)) continue;
      let m;
      if (/^từ kho gốc/.test(x.src)) rec.origin += x.c;
      else if ((m = /^từ (\S+), phòng (\S+) \(relay/.exec(x.src))) rec.cross.set(m[2], (rec.cross.get(m[2]) || 0) + x.c);
      else if ((m = /^từ (\S+) \(trong phòng\)/.exec(x.src))) rec.peer.set(m[1], (rec.peer.get(m[1]) || 0) + x.c);
    }
    return rec;
  }

  /** The summary rows of the drawer for one node: [label, content] pairs. */
  function summaryOf(kind, v, f) {
    const rows = [];
    const raft = f.raft || {};
    const peer = (f.peers || []).find((p) => p.id === drawerId);
    const state = v.off ? "Đang tắt" : v.cut ? "Bị cô lập khỏi mạng" : "";
    if (kind === "peer" && peer) {
      const leaders = {};
      for (const r of raft.rooms || []) leaders[r.room] = r.leader;
      const lead = leaders[peer.group] === peer.id;
      const trial = (f.trial_group || "") === peer.group;
      const role = [lead ? "trưởng phòng" : "máy thường", peer.app ? "chạy trợ lý" : ""].filter(Boolean).join(", ");
      rows.push(["Vai trò", role.charAt(0).toUpperCase() + role.slice(1)]);
      rows.push(["Phòng", `Phòng ${peer.group}${trial ? " (phòng thử)" : ""}`]);
      if (state) rows.push(["Trạng thái", state]);
      const act = Number(peer.active) || 0;
      rows.push(["Đang chạy", act ? [verDot(act), `v${act}`] : [el("span", { class: "faint" }, "Chưa chạy phiên bản nào")]]);
      // chunks of the release in flight (or the newest release with chunks)
      const rc = f.release_chunks;
      const fl = inFlight(releases(f));
      const rv = Number(rc && rc.version) || (fl ? fl.v : 0);
      if (rv) {
        const pr = (peer.progress || {})[rv];
        const n = rc && Number(rc.version) === rv ? (rc.chunks || []).length : pr ? pr[1] : 0;
        const k = rc && Number(rc.version) === rv ? ((rc.have || {})[peer.id] || []).length : pr ? pr[0] : 0;
        if (n) rows.push([`Khối của v${rv}`, [ring(k, n, versionColor(rv)), `${k}/${n}`, k >= n ? el("span", { class: "faint" }, "đủ, sẵn sàng") : null]]);
      }
      const src = sourcesOf(peer.id, rv);
      if (src && (src.origin || src.peer.size || src.cross.size)) {
        const lines = [];
        const line = (kindKey, text) => lines.push(el("span", null, el("b", { style: { "--k": CHUNK_KIND[kindKey] } }), text));
        if (src.origin) line("origin", `${src.origin} khối từ kho gốc`);
        for (const [id, c] of src.peer) line("peer", `${c} khối từ ${id} trong phòng`);
        for (const [room, c] of src.cross) line("cross", `${c} khối từ phòng ${room} qua relay`);
        rows.push([rv ? `Khối v${rv} đến từ` : "Khối đến từ", [el("span", { class: "sy-dr-src" }, lines)]]);
      }
    } else if (kind === "origin") {
      const o = (f.origins || []).find((x) => x.id === drawerId) || {};
      rows.push(["Vai trò", o.role === "leader" ? "Leader Raft của kho gốc" : o.role === "candidate" ? "Đang ứng cử leader" : "Follower trong Raft"]);
      if (o.term) rows.push(["Nhiệm kỳ", String(o.term)]);
      if (state) rows.push(["Trạng thái", state]);
      const cur = Number(raft.current) || 0;
      rows.push(["Bản hiện hành", cur ? [verDot(cur), `v${cur}`] : [el("span", { class: "faint" }, "Chưa có")]]);
    } else if (kind === "gateway") {
      const g = (f.gateways || []).find((x) => x.id === drawerId) || {};
      rows.push(["Vai trò", "Cổng: nhận câu hỏi của khách, chuyển tới một máy"]);
      if (state) rows.push(["Trạng thái", state]);
      rows.push(["Trả lời bằng", g.current ? [verDot(g.current), `v${g.current}`] : [el("span", { class: "faint" }, "Chưa có bản hiện hành")]]);
      rows.push(["Đã trả lời", `${g.delivered || 0} câu`]);
    } else {
      const parts = (v.parts || []).map((p) => p.t).filter(Boolean);
      if (state) rows.push(["Trạng thái", state]);
      if (parts.length) rows.push(["Bây giờ", parts.join(", ")]);
    }
    return rows;
  }

  function paintDrawer(views) {
    if (!drawerId || drawerId === "@validation") return;
    const kind = kindOf(drawerId);
    const v = views[drawerId] || {};
    const peer = (live.peers || []).find((p) => p.id === drawerId);
    const names = { publisher: "Người phát hành", judge: "Giám khảo", customer: "Khách hàng", validator: "Validator" };
    setText(drTitle, names[kind] || drawerId);
    const room = peer ? { room: peer.group, app: !!peer.app } : null;
    setText(drSub, kind === "customer" ? "Khách hàng hỏi trợ lý qua cổng" : kind === "peer" ? `Máy trong phòng ${room.room}` : kindWord(kind, room, topo));
    const rows = summaryOf(kind, v, live);
    const holder = el("dl", null, ...rows.flatMap(([k, c]) => [el("dt", null, k), el("dd", null, ...(Array.isArray(c) ? c : [c]))]));
    if (drNow._k !== holder.innerHTML) {
      drNow._k = holder.innerHTML;
      drNow.replaceChildren(...holder.childNodes);
      show(drNow, rows.length > 0);
    }
    const tl = memory.timelines.get(drawerId) || [];
    const top = tl[tl.length - 1];
    const key = `${drawerId}|${tl.length}|${top ? `${top.at}:${top.n}:${top.text}` : ""}`;
    show(drEmpty, !tl.length);
    if (drList._k === key) return;
    drList._k = key;
    drList.replaceChildren(...tl.slice().reverse().map((x) => el("li", { class: "sy-dr-row" },
      el("time", null, new Date(x.at).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })),
      el("span", null, x.text, x.n > 1 ? el("span", { class: "faint" }, ` (${x.n} lần)`) : null))));
  }

  /* ---- resize: lay the diagram out again */
  let resizeTimer = 0;
  let lastSize = "";
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
    const size = `${Math.round(diagram.root.clientWidth)}x${Math.round(diagram.root.clientHeight)}`;
    if (size === lastSize) return;
    lastSize = size;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!alive) return;
      if (playing && playing.ctl) playing.ctl.cancel();
      playing = null;
      diagram.relayout();
      setTimeout(pump, 0);
    }, 120);
  }) : null;
  if (ro) ro.observe(diagram.root);

  if (memory.mode === "sim") setMode("sim");  // back on this tab in "Mô phỏng"

  const onStory = () => { fromStory(); };
  STORY.onChange = onStory;
  let tick = setInterval(paint, 500);  // touched highlights fade even without new frames

  return {
    update(frame) {
      if (!alive || !frame) return;
      live = frame;
      toolbar.update(frame);
      split.update(frame);
      const fresh = absorbEvents(frame);
      if (frame.trace && frame.trace.status === "running") pullStory(frame);
      diff(frame, fresh);
      fromStory();
      if (Array.isArray(frame.transfers) && topo) syncTransfers(frame);
      paint();
    },
    unmount() {
      alive = false;
      clearInterval(tick);
      tick = 0;
      clearTimeout(resizeTimer);
      clearInterval(drawerTimer);
      if (raf) cancelAnimationFrame(raf);
      if (ro) ro.disconnect();
      document.removeEventListener("keydown", onKey);
      document.documentElement.classList.remove(PRESENTER);
      if (STORY.onChange === onStory) STORY.onChange = null;
      traceCard.destroy();
      replay.destroy();
      diagram.destroy();
      chunkPanel.destroy();
      watchCard.destroy();
      toolbar.destroy();
    },
  };
}
