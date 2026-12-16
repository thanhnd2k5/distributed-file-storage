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
 *   views     "Kiến trúc" (the diagram) or "Chia khối" (js/views/live/chunks.js: rooms as rings, numbered chunk
 *             tiles travelling, machine × chunk matrix); while chunks of the release in flight are moving the
 *             screen follows them automatically unless the presenter picked a view
 *   judge     the validator's questions, A4's answers and the judge's marks (js/views/live/validation.js) in a
 *             side panel while a release is being judged; a held verdict puts a "Tiếp" button in the banner
 */
import { el, icon, setText, injectCSS, versionColor, VERSION_OTHER, prefersReducedMotion } from "../core.js";
import { STORY, pullStory, topologyFromFrame, kindWord } from "./demo/model.js";
import { createDiagram, legend } from "./live/diagram.js";
import { releases, inFlight, storyLine, holdOf, heldWords, continueHeld, uploadProgress } from "./live/release.js";
import { createChunkView } from "./live/chunks.js";
import { createValidation } from "./live/validation.js";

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
.v-system .sy-seg > button { height: 30px; padding: 0 12px; font-size: var(--fs-md); }
.v-system .sy-go { height: 34px; padding: 0 16px; font-size: var(--fs-base); font-weight: 600; gap: 8px; flex: none; }
.v-system .sy-go svg { width: 16px; height: 16px; }
.v-system .sy-val {
  flex: 0 0 min(400px, 38%); min-height: 0; display: flex; flex-direction: column;
  background: var(--panel); border: 1px solid var(--border); border-radius: var(--r-card);
}
.v-system .sy-val .vd { flex: 1 1 0; }
.v-system .sy-val-head { flex: none; display: flex; justify-content: flex-end; padding: 6px 6px 0; margin-bottom: -38px; position: relative; z-index: 1; }
@media (max-width: 900px) {
  .v-system .sy-body { flex-direction: column; overflow-y: auto; }
  .v-system .sy-main { flex: none; min-height: 420px; }
  .v-system .sy-val { flex: none; max-height: 70vh; }
}
.v-system .sy-legend { padding: 0 2px; }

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
.v-system .sy-dr-head { flex: none; display: flex; align-items: flex-start; gap: 8px; padding: 12px 8px 10px 14px; border-bottom: 1px solid var(--border); }
.v-system .sy-dr-title { font-size: var(--fs-lg); line-height: 24px; font-weight: 600; }
.v-system .sy-dr-sub { font-size: var(--fs-sm); color: var(--text-3); }
.v-system .sy-dr-now { flex: none; display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 14px; border-bottom: 1px solid var(--border); }
.v-system .sy-dr-now span {
  display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: var(--r-sm);
  border: 1px solid var(--border-strong); font-size: var(--fs-sm); color: var(--text);
}
.v-system .sy-dr-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; list-style: none; margin: 0; padding: 6px 0 10px; }
.v-system .sy-dr-row { display: grid; grid-template-columns: 64px minmax(0, 1fr); gap: 10px; padding: 5px 14px; font-size: var(--fs-md); line-height: 20px; color: var(--text); }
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
/** Story messages too small to draw (Raft acknowledgements and commit notices, room heartbeats). */
const STORY_NOISE = new Set(["ack", "commit", "room"]);

/* Per-node timelines survive tab switches (until the page reloads). */
const memory = {
  timelines: new Map(), seen: new Set(), seenOrder: [], presenter: false, firstSeen: new Map(),
  view: "auto", pickedFor: "", movingUntil: 0, valClosed: 0, heldSeen: 0,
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
        parts = [{ t: `tải ${pr[0]}/${pr[1]}`, tone: "strong" }];
        ring = { p: pr[0] / pr[1], c: ringColor(tx.version) };
      } else parts = [{ t: "chờ khối", tone: "warning" }];
    } else if (dl) {
      parts = [{ t: `tải ${dl.have}/${dl.total}`, tone: "strong" }];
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

  if (!list.length && !cur) return { tone: "", text: `${pre}Chưa có phiên bản nào. Phát hành bản đầu tiên ở màn hình Quản trị phát hành.` };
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
  const segBtns = [["arch", "Kiến trúc"], ["chunks", "Chia khối"]].map(([id, word]) => el("button", {
    type: "button", "aria-pressed": "false", "data-view": id,
    onclick: () => { memory.view = id; memory.pickedFor = currentRelease(); paint(); },
  }, word));
  const seg = el("div", { class: "seg sy-seg", role: "group", "aria-label": "Cách xem" }, segBtns);
  container.append(el("header", { class: "sy-head" }, el("h1", ctx.title || "Hệ thống"), banner, seg, mode, presBtn));

  /* ---- diagram + drawer */
  const drTitle = el("div", { class: "sy-dr-title" });
  const drSub = el("div", { class: "sy-dr-sub" });
  const drNow = el("div", { class: "sy-dr-now" });
  const drList = el("ol", { class: "sy-dr-list" });
  const drEmpty = el("div", { class: "sy-dr-empty" }, "Chưa có sự kiện nào từ lúc mở màn hình này.");
  const drawer = el("aside", { class: "sy-drawer", hidden: true, "aria-label": "Diễn biến của một nút" },
    el("div", { class: "sy-dr-head" }, el("div", { style: "flex: 1 1 auto; min-width: 0" }, drTitle, drSub),
      el("button", { class: "btn btn--ghost btn--sm btn--icon", type: "button", "aria-label": "Đóng", onclick: () => openDrawer("") }, icon("x", 14))),
    drNow, drEmpty, drList);
  const main = el("div", { class: "sy-main" });
  const diagram = createDiagram(main, { onNode: (id) => openDrawer(drawerId === id ? "" : id) });
  const chunkView = createChunkView(main);
  main.append(drawer);
  const valView = createValidation({ compact: true });
  const valClose = el("button", {
    class: "btn btn--ghost btn--sm btn--icon", type: "button", "aria-label": "Ẩn khung kiểm định",
    onclick: () => { memory.valClosed = valVersion(); paint(); },
  }, icon("x", 14));
  const valPanel = el("aside", { class: "sy-val", hidden: true, "aria-label": "Kiểm định" }, el("div", { class: "sy-val-head" }, valClose), valView.root);
  const body = el("div", { class: "sy-body" }, main, valPanel);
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
  const onKey = (e) => {
    if (e.key === "Escape") {
      if (drawerId) openDrawer("");
      else if (memory.presenter) setPresenter(false);
    }
  };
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
      const w = eventWord(e);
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
    const appHost = (peers.find((p) => p.group === trialRoom && p.app) || {}).id || "";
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
    // chunk transfers
    if (cur.flowSeq > prev.flowSeq) {
      const pairs = new Map();
      for (const x of f.flows || []) {
        if (!(x.seq > prev.flowSeq) || !x.src || !x.dst) continue;
        const from = nodeId(x.src, f);
        const to = nodeId(x.dst, f);
        if (!from || !to || from === to) continue;
        const k = `${from}>${to}`;
        const p = pairs.get(k) || { from, to, n: 0, v: x.version, kind: x.kind };
        p.n += 1;
        pairs.set(k, p);
      }
      const list = [...pairs.values()].sort((a, b) => b.n - a.n).slice(0, 14);
      if (list.length) {
        add(...list.map((p) => Object.assign(msg(p.from, p.to, `${p.n} khối`, p.kind === "upload" ? "upload" : "chunk", 0, p.v), { n: p.n })));
        touch(list.flatMap((p) => [p.from, p.to]));
      }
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

  /* ---- which view: the presenter's pick, else follow the chunks while they move */
  function currentRelease() {
    const fl = live ? inFlight(releases(live)) : null;
    return fl ? `${fl.v}@${fl.index}` : "";
  }
  function chunksMoving(f) {
    const rc = f.release_chunks;
    if (!rc) return false;
    const v = Number(rc.version);
    const up = uploadProgress(f);
    if (up && Number(up.version) === v && up.stage !== "written") return true;
    const fl = inFlight(releases(f));
    if (!fl || fl.v !== v) return false;
    const n = (rc.chunks || []).length;
    const have = rc.have || {};
    return (f.peers || []).some((p) => p.alive && ((have[p.id] || []).length < n));
  }
  function viewOf(f) {
    if (memory.view !== "auto" && memory.pickedFor && memory.pickedFor !== currentRelease() && currentRelease()) {
      memory.view = "auto";  // a new release: follow it again
    }
    if (memory.view !== "auto") return memory.view;
    const now = Date.now();
    if (chunksMoving(f) || performance.now() - chunkView.lastFlowAt < 2500) memory.movingUntil = now + 15000;
    return now < (memory.movingUntil || 0) ? "chunks" : "arch";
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
    const recent = val.verdict ? fresh(`verdict:${v}`, 15000) : false;  // from the moment the verdict first showed
    if (holdOf(f).waiting) { memory.heldSeen = v; return true; }
    if (memory.heldSeen === v) return false;  // the presenter pressed Tiếp: make room for the chunks
    return !val.verdict || recent;
  }
  let shownView = "";
  function paintView(f) {
    const view = viewOf(f);
    for (const b of segBtns) b.setAttribute("aria-pressed", String(b.dataset.view === view));
    if (view !== shownView) {
      shownView = view;
      diagram.root.hidden = view !== "arch";
      chunkView.setActive(view === "chunks");
      show(legendRow, view === "arch");
      if (view !== "arch" && drawerId) openDrawer("");
    }
    chunkView.update(f);
    const wantVal = valWanted(f);
    show(valPanel, wantVal);
    if (wantVal || valPanel._was) valView.update(f);
    valPanel._was = wantVal;
    const held = !!holdOf(f).waiting;
    show(goBtn, held);
  }

  function paintNow() {
    const f = live;
    paintView(f);
    const t = topologyFromFrame(f);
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
    const k = String(cur);
    if (legendRow._k === k) return;
    legendRow._k = k;
    legendRow.replaceChildren(...legend(cur, versionColor));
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

  /* ---- drawer */
  function openDrawer(id) {
    drawerId = id || "";
    diagram.setSelected(drawerId);
    show(drawer, !!drawerId);
    drList._k = "";
    if (drawerId && live && topo) paintDrawer(nodeViews(live, topo));
    if (drawerId) backfill();
  }

  /** The last 10 minutes of every node's timeline from GET /api/story?since= (once per ~20 s). */
  let backfilledAt = -1e9;
  async function backfill() {
    if (performance.now() - backfilledAt < 20000) return;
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
      const mine = (memory.timelines.get(node) || []).filter((x) => x.at > cutoff);
      const tl = (lines || []).filter((x) => x && x[2]).map(([, t, text]) => ({ at: base + (Number(t) || 0) * 1000, text: normLabel(String(text)), n: 1 }));
      tl.push(...mine);
      tl.sort((a, b) => a.at - b.at);
      if (tl.length > TL_MAX) tl.splice(0, tl.length - TL_MAX);
      memory.timelines.set(node, tl);
    }
    drList._k = "";
    paint();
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

  function paintDrawer(views) {
    const kind = kindOf(drawerId);
    const v = views[drawerId] || {};
    const peer = (live.peers || []).find((p) => p.id === drawerId);
    const names = { publisher: "Người phát hành", judge: "Giám khảo", customer: "Khách hàng", validator: "Validator" };
    setText(drTitle, names[kind] || drawerId);
    const room = peer ? { room: peer.group, app: !!peer.app } : null;
    const peerWord = room ? [`Phòng ${room.room}`, topo && topo.trial === room.room ? "phòng thử" : "", room.app ? "máy chạy trợ lý" : ""].filter(Boolean).join(", ") : "";
    setText(drSub, kind === "customer" ? "Khách hàng hỏi trợ lý qua cổng" : kind === "peer" ? peerWord : kindWord(kind, room, topo));
    const facts = [];
    if (v.off) facts.push("tắt");
    if (v.cut) facts.push("bị cô lập");
    if (peer && peer.alive) facts.push(Number(peer.active) ? `đang chạy v${peer.active}` : "chưa chạy bản nào");
    if (v.lead) facts.push(kind === "origin" ? "leader Raft" : `trưởng phòng ${peer ? peer.group : ""}`.trim());
    for (const p of v.parts || []) if (p.t && !facts.includes(p.t)) facts.push(p.t);
    const nowKey = facts.join("|");
    if (drNow._k !== nowKey) {
      drNow._k = nowKey;
      drNow.replaceChildren(...facts.map((t) => el("span", null, t)));
      show(drNow, facts.length > 0);
    }
    const tl = memory.timelines.get(drawerId) || [];
    const key = `${drawerId}|${tl.length}|${tl.length ? tl[tl.length - 1].at + tl[tl.length - 1].n : 0}`;
    show(drEmpty, !tl.length);
    if (drList._k === key) return;
    drList._k = key;
    drList.replaceChildren(...tl.slice().reverse().map((x) => el("li", { class: "sy-dr-row" },
      el("time", null, new Date(x.at).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })),
      el("span", null, x.text, x.n > 1 ? el("span", { class: "faint" }, ` ×${x.n}`) : null))));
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

  const onStory = () => { fromStory(); };
  STORY.onChange = onStory;
  let tick = setInterval(paint, 500);  // touched highlights fade even without new frames

  return {
    update(frame) {
      if (!alive || !frame) return;
      live = frame;
      const fresh = absorbEvents(frame);
      if (frame.trace && frame.trace.status === "running") pullStory(frame);
      diff(frame, fresh);
      fromStory();
      paint();
    },
    unmount() {
      alive = false;
      clearInterval(tick);
      tick = 0;
      clearTimeout(resizeTimer);
      if (raf) cancelAnimationFrame(raf);
      if (ro) ro.disconnect();
      document.removeEventListener("keydown", onKey);
      document.documentElement.classList.remove(PRESENTER);
      if (STORY.onChange === onStory) STORY.onChange = null;
      diagram.destroy();
      chunkView.destroy();
    },
  };
}
