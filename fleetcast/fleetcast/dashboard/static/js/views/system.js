/**
 * "Hệ thống": the live fleet, watched as it works (no scene picker: it just shows the real system).
 *
 *   stage     the Demo stage (js/views/demo/stage.js): publisher, origins (Raft role, term, commit), validator,
 *             judge, gateways; rooms A, B, C with four machines each (version, download, barrier vote, flags,
 *             last event). Cards come from every frame; arrows show what just happened.
 *   arrows    while a scene runs: the newest beats of GET /api/story; otherwise built from frame changes
 *             (manifest → Raft, trial, eval questions, verdict, PREPARE, votes, COMMIT, revocation, chunk
 *             transfers from frame.flows, customer questions from user_reply events).
 *   strip     the current release in one line ("v3 tải lên #29 → thử ở phòng A → ĐẠT 6/6 → rào 12/12 →
 *             chốt #31") and the invariant lights I1–I8.
 *   drawer    click a card: that node's own timeline (from the frame's event strip, kept while on screen).
 */
import { el, icon, setText, injectCSS, versionColor, prefersReducedMotion } from "../core.js";
import { STORY, pullStory, topologyFromFrame, statesFromFrame, cardView, kindResolver, kindWord, openBarrier } from "./demo/model.js";
import { createStage } from "./demo/stage.js";
import { releases, inFlight, storyLine, STAGE_WORD } from "./live/release.js";

injectCSS("system", `
.v-system { max-width: none; height: 100%; min-height: 0; gap: 10px; padding: 12px 16px 12px; container-type: inline-size; }
.v-system .sy-head { flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px; min-height: 32px; }
.v-system .sy-head h1 { font-size: var(--fs-xl); line-height: var(--lh-xl); font-weight: 600; letter-spacing: -0.012em; }
.v-system .sy-facts { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 14px; font-size: var(--fs-md); color: var(--text-2); }
.v-system .sy-facts b { font-weight: 500; color: var(--text); }
.v-system .sy-facts i { display: inline-block; width: 8px; height: 8px; margin-right: 6px; border-radius: 50%; background: var(--c, var(--v-none)); }
.v-system .sy-main { position: relative; flex: 1 1 0; min-height: 0; display: flex; flex-direction: column; }
.v-system .sy-host.v-demo { flex: 1 1 0; min-height: 0; height: auto; max-width: none; margin: 0; padding: 0; gap: 0; display: flex; flex-direction: column; }

/* bottom strip */
.v-system .sy-foot {
  flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 8px 20px; min-height: 40px; padding: 8px 12px;
  background: var(--panel); border: 1px solid var(--border); border-radius: var(--r-card);
}
.v-system .sy-line { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; min-width: 0; flex: 1 1 360px; font-size: var(--fs-md); line-height: 20px; }
.v-system .sy-line .sy-p { color: var(--text-4); white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; }
.v-system .sy-line .sy-p.is-done { color: var(--text-2); }
.v-system .sy-line .sy-p.is-active { color: var(--text); font-weight: 500; }
.v-system .sy-line .sy-p.is-good { color: var(--good); font-weight: 500; }
.v-system .sy-line .sy-p.is-critical { color: var(--critical-ink); font-weight: 500; }
.v-system .sy-line .sy-arrow { color: var(--text-4); }
.v-system .sy-line .sy-v { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; color: var(--text); }
.v-system .sy-line .sy-v i { width: 8px; height: 8px; border-radius: 50%; background: var(--c); }
.v-system .sy-line .sy-none { color: var(--text-3); }
.v-system .sy-inv { display: flex; align-items: center; gap: 10px; margin-left: auto; font-size: var(--fs-sm); color: var(--text-3); }
.v-system .sy-inv-i { display: inline-flex; align-items: center; gap: 4px; font-variant-numeric: tabular-nums; cursor: default; }
.v-system .sy-inv-i .status-dot { width: 7px; height: 7px; }
.v-system .sy-inv-i.is-fail { color: var(--critical-ink); font-weight: 600; }

/* drawer */
.v-system .sy-drawer {
  position: absolute; top: 0; right: 0; bottom: 0; z-index: 6; width: min(380px, 92%);
  display: flex; flex-direction: column; background: var(--raised-2); border: 1px solid var(--border-strong);
  border-radius: var(--r-card); box-shadow: var(--shadow-overlay);
}
.v-system .sy-dr-head { flex: none; display: flex; align-items: flex-start; gap: 8px; padding: 12px 8px 10px 14px; border-bottom: 1px solid var(--border); }
.v-system .sy-dr-title { font-size: var(--fs-lg); line-height: 24px; font-weight: 600; }
.v-system .sy-dr-sub { font-size: var(--fs-sm); color: var(--text-3); }
.v-system .sy-dr-now { flex: none; padding: 10px 14px; border-bottom: 1px solid var(--border); font-size: var(--fs-md); line-height: 20px; color: var(--text-2); }
.v-system .sy-dr-now b { font-weight: 500; color: var(--text); }
.v-system .sy-dr-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; list-style: none; margin: 0; padding: 6px 0 10px; }
.v-system .sy-dr-row { display: grid; grid-template-columns: 64px minmax(0, 1fr); gap: 10px; padding: 5px 14px; font-size: var(--fs-md); line-height: 20px; color: var(--text); }
.v-system .sy-dr-row time { font-family: var(--font-mono); font-size: var(--fs-sm); color: var(--text-3); }
.v-system .sy-dr-empty { padding: 12px 14px; font-size: var(--fs-md); color: var(--text-3); }

/* narrow windows (three presenter windows side by side): rooms stacked, top row in three bands */
@container (max-width: 980px) {
  .v-system .dm-top { grid-template-columns: repeat(4, minmax(0, 1fr)) !important; column-gap: 8px !important; row-gap: 10px; }
  .v-system .dm-top > .dm-grp:nth-child(1) { grid-column: span 1; }
  .v-system .dm-top > .dm-grp:nth-child(2) { grid-column: span 3; }
  .v-system .dm-top > .dm-grp:nth-child(3), .v-system .dm-top > .dm-grp:nth-child(4) { grid-column: span 2; }
  .v-system .dm-grp-cards { gap: 8px !important; }
  .v-system .dm-c-name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .v-system .dm-rooms { grid-template-columns: minmax(0, 1fr) !important; gap: 10px; }
  .v-system .dm-room-grid { grid-template-columns: repeat(4, minmax(0, 1fr)) !important; gap: 8px !important; }
  .v-system .dm-stage { gap: 16px !important; justify-content: flex-start !important; }
  .v-system .dm-room { padding: 6px 10px 10px !important; gap: 6px !important; }
  .v-system .dm-card { padding: 6px 8px 7px !important; }
  .v-system .sy-inv { margin-left: 0; }
  .v-system .sy-host.v-demo, .v-system .dm-stage { flex: none !important; }
  .v-system .sy-main { flex: none; min-height: 0; }
}
@media (max-width: 1100px) {
  .v-system { height: auto; }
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
const PLAY_GAP_MS = 900;
const TL_MAX = 80;

/* Per-node timelines survive tab switches (until the page reloads). */
const memory = { timelines: new Map(), seen: new Set(), seenOrder: [], presenter: false };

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
    case "origin_unreachable": return "không xác nhận được với Raft: báo bận";
    case "leader_elected": case "became_leader": return `thành leader nhiệm kỳ ${a.term || ""}`.trim();
    case "prepare_reply": return a.ready === "False" || a.vote === "no" ? "rào: CHƯA SẴN SÀNG" : "rào: SẴN SÀNG";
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
    case "tpc_vote": return a.ready === "False" || a.vote === "no" ? "rào: CHƯA SẴN SÀNG" : "rào: SẴN SÀNG";
    case "tpc_broadcast": return "gửi quyết định rào";
    case "tpc_waiting_quorum": return "rào chờ đủ máy";
    case "raft_role": return a.role ? `vai Raft: ${a.role}` : "";
    case "raft_leader": return `leader Raft${a.term ? ` nhiệm kỳ ${a.term}` : ""}`;
    case "raft_election": return `ứng cử nhiệm kỳ ${a.term || ""}`.trim();
    case "raft_vote": return "";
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
    case "shadow_reply": case "pair_collected": case "review_collected": case "blob_gc": case "sync_error":
    case "stale_notice_ignored": case "stale_leader_ignored": case "leader_follow": case "raft_follow": return "";
    case "revoked": case "death_applied": return `xoá v${a.version || ""} (thu hồi)`;
    case "peer_state": case "state_snapshot": case "heartbeat": case "raft_committed": return "";
    default: return "";
  }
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
  const facts = el("div", { class: "sy-facts" });
  const presBtn = el("button", { class: "btn btn--ghost btn--sm", type: "button", onclick: () => setPresenter(!memory.presenter) });
  container.append(el("header", { class: "sy-head" }, el("h1", ctx.title || "Hệ thống"), facts, el("span", { class: "spacer" }), presBtn));

  /* ---- stage + drawer */
  const host = el("div", { class: "v-demo sy-host" });
  const drTitle = el("div", { class: "sy-dr-title" });
  const drSub = el("div", { class: "sy-dr-sub" });
  const drNow = el("div", { class: "sy-dr-now" });
  const drList = el("ol", { class: "sy-dr-list" });
  const drEmpty = el("div", { class: "sy-dr-empty" }, "Chưa có sự kiện nào từ lúc mở màn hình này.");
  const drawer = el("aside", { class: "sy-drawer", hidden: true, "aria-label": "Diễn biến của một nút" },
    el("div", { class: "sy-dr-head" }, el("div", { style: "flex: 1 1 auto; min-width: 0" }, drTitle, drSub),
      el("button", { class: "btn btn--ghost btn--sm btn--icon", type: "button", "aria-label": "Đóng", onclick: () => openDrawer("") }, icon("x", 14))),
    drNow, drEmpty, drList);
  const main = el("div", { class: "sy-main" }, host, drawer);
  const stage = createStage(host, { onCard: (id) => openDrawer(drawerId === id ? "" : id) });

  /* ---- strip */
  const line = el("div", { class: "sy-line", "aria-live": "polite" });
  const inv = el("div", { class: "sy-inv", "aria-label": "Bất biến" });
  const foot = el("footer", { class: "sy-foot" }, line, inv);
  container.append(main, foot);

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

  /* ---- arrows from frame changes */
  function leaderOf(f) { return (f.raft && f.raft.leader) || ((f.origins || []).find((o) => o.leader) || {}).id || ""; }

  function diff(f, fresh) {
    const raft = f.raft || {};
    const val = f.validator || {};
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

    // a new version: manifest to the leader, replicated
    for (const [v, st] of cur.versions) {
      if (prev.versions.has(v)) continue;
      const row = (raft.versions || []).find((r) => r.version === v) || {};
      add(msg("publisher", leader, `manifest v${v}`, "upload", 0, v), msg(leader, others, `AppendEntries #${row.index || ""}`, "raft", 1));
      touch(["publisher", leader, ...others]);
      if (st === "dead") continue;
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
        add(msg(f.validator && f.validator.id || "validator", appHost, "câu hỏi bộ đề", "eval", 0, Number(v)));
        touch(["validator", appHost]);
      } else if (a > (was || 0) && appHost && now - (prev.evalAt || 0) > 1500) {
        add(msg(appHost, f.validator && f.validator.id || "validator", `trả lời ${a}`, "eval", 0, Number(v)));
        touch(["validator", appHost]);
        cur.evalAt = now;
      }
    }
    cur.evalAt = cur.evalAt || prev.evalAt || 0;
    // verdict
    for (const v of cur.decided) {
      if (prev.decided.has(v)) continue;
      const d = (val.decided || {})[v] || {};
      const pass = d.verdict === "pass";
      const vid = (f.validator && f.validator.id) || "validator";
      add(msg(vid, "judge", `chấm ${d.total || ""} mục`, "judge", 0),
        msg("judge", vid, `${pass ? "ĐẠT" : "TRƯỢT"} ${d.passed}/${d.total}`, pass ? "verdict-pass" : "verdict-fail", 1),
        msg(vid, leader, `phán quyết ${pass ? "ĐẠT" : "TRƯỢT"} (ký)`, pass ? "verdict-pass" : "verdict-fail", 2));
      touch([vid, "judge", leader]);
    }
    // barrier opens: PREPARE
    if (cur.openTx && cur.openTx !== prev.openTx) {
      add(msg(leader, peerIds, `PREPARE ${cur.openTx}`, "prepare", 0, raft.open_tx && raft.open_tx.version));
      touch([leader, ...peerIds]);
    }
    // votes (a machine that just has every chunk while the barrier is open)
    if (cur.openTx) {
      const fresh2 = [...cur.ready].filter((id) => !(prev.openTx === cur.openTx && prev.ready.has(id)));
      if (fresh2.length) {
        add(...fresh2.map((id) => msg(id, leader, "SẴN SÀNG", "vote-yes", 0)));
        touch(fresh2);
      }
    }
    // commit
    if (cur.decision && cur.decision !== prev.decision) {
      const v = raft.last_tx && raft.last_tx.version;
      add(msg(leader, peerIds, `COMMIT #${cur.decision}`, "commit-tx", 0, v), msg(leader, gws, `hiện hành v${v} #${cur.decision}`, "commit-tx", 1, v));
      touch([leader, ...peerIds, ...gws]);
    }
    if (cur.abort && cur.abort !== prev.abort) {
      add(msg(leader, peerIds, `HUỶ ${cur.abort}`, "abort-tx", 0));
      touch([leader]);
    }
    // revocation
    for (const v of cur.deaths) {
      if (prev.deaths.has(v)) continue;
      add(msg(leader, [...peerIds, ...gws], `thu hồi v${v}`, "revoke", 0, v));
      touch([leader, ...peerIds, ...gws]);
    }
    // a new Raft leader
    if (cur.leader && prev.leader && cur.leader !== prev.leader) {
      add(msg(cur.leader, others, `leader mới · nhiệm kỳ ${cur.term}`, "raft", 0));
      touch([cur.leader]);
    }
    // chunk transfers
    if (cur.flowSeq > prev.flowSeq) {
      const pairs = new Map();
      for (const x of f.flows || []) {
        if (!(x.seq > prev.flowSeq) || !x.src || !x.dst) continue;
        const k = `${x.src}>${x.dst}`;
        const p = pairs.get(k) || { from: x.src, to: x.dst, n: 0, v: x.version, kind: x.kind };
        p.n += 1;
        pairs.set(k, p);
      }
      const list = [...pairs.values()].sort((a, b) => b.n - a.n).slice(0, 14);
      if (list.length) {
        add(...list.map((p) => Object.assign(msg(p.from, p.to, `${p.n} khối`, "chunk", 0, p.v), { n: p.n })));
        touch(list.flatMap((p) => [p.from, p.to]));
      }
    }
    // customer questions (at most one pair every ~1.5 s)
    if (now - lastChat > 1500) {
      const reply = fresh.filter((e) => e.ev === "user_reply").pop();
      if (reply) {
        const a = kv(reply.text);
        if (a.served_by && a.version) {
          lastChat = now;
          add(msg(reply.node, a.served_by, "câu hỏi khách", "ask", 0), msg(a.served_by, reply.node, `trả lời v${a.version}`, "read", 1, Number(a.version)));
          touch([reply.node, a.served_by]);
        }
      }
    }
    prev = cur;
    if (groups.length && !storyActive()) enqueue(groups.filter((g) => g.length));
  }

  function touch(ids) {
    const until = performance.now() + TOUCH_MS;
    for (const id of ids) if (id) touched.set(id, until);
  }

  /* ---- arrows from the scene story (while a scene runs) */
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
    const pick = beats.filter((b) => (b.messages || []).length && b.ph !== "setup").pop();
    if (!pick) return;
    enqueue([pick.messages.map((m) => Object.assign({}, m))]);
    touch(pick.focus || []);
  }

  /* ---- drawing queue: groups play one after the other as waves, at most ~1 batch per 0.9 s */
  function enqueue(groups) {
    for (const g of groups) if (g.length) queue.push(g);
    if (queue.length > 6) queue.splice(0, queue.length - 6);
    pump();
  }

  function pump() {
    if (!alive || playing || !queue.length) return;
    const wait = PLAY_GAP_MS - (performance.now() - playedAt);
    if (wait > 0) {
      setTimeout(pump, wait);
      return;
    }
    const batch = queue.splice(0, 3);
    const msgs = [];
    let base = 0;
    for (const g of batch) {
      let top = 0;
      for (const m of g) {
        const w = Math.min(3, base + (m.w || 0));
        msgs.push(Object.assign({}, m, { w }));
        top = Math.max(top, w);
      }
      base = Math.min(3, top + 1);
    }
    playedAt = performance.now();
    playing = stage.play(msgs, {
      D: 0.65, gap: 0.12, instant: prefersReducedMotion(),
      onDone: () => { playing = null; setTimeout(pump, 0); },
    });
    if (!playing || prefersReducedMotion()) { playing = null; setTimeout(pump, 0); }
  }

  /* ---- card states */
  function augment(f, states) {
    const raft = f.raft || {};
    const val = f.validator || {};
    const list = releases(f);
    const fl = inFlight(list);
    const newest = list[0] || null;
    const tx = raft.open_tx || null;
    const done = raft.last_tx && raft.last_tx.state === "commit" ? raft.last_tx : null;
    const freshDead = newest && newest.stage === "revoked" ? newest.v : 0;
    for (const p of f.peers || []) {
      const s = states[p.id];
      if (!s) continue;
      s.dead = (s.dead || []).filter((v) => v === freshDead);
      if (tx && p.alive) {
        const pr = (p.progress || {})[tx.version];
        const ready = pr && pr[1] > 0 && pr[0] >= pr[1];
        s.tpc = { st: ready ? "ready" : "wait", tx: tx.txid, v: tx.version };
      } else if (done && Number(p.active) === done.version && fl == null && newest && newest.v === done.version && newest.stage === "current") {
        s.tpc = { st: "done", tx: done.txid, v: done.version };
      }
      const tl = memory.timelines.get(p.id);
      s.last = tl && tl.length ? tl[tl.length - 1].text : "";
    }
    for (const o of f.origins || []) {
      const s = states[o.id];
      if (!s) continue;
      const tl = memory.timelines.get(o.id);
      s.last = tl && tl.length ? tl[tl.length - 1].text : "";
    }
    for (const g of f.gateways || []) {
      const s = states[g.id];
      if (!s) continue;
      const tl = memory.timelines.get(g.id);
      s.last = tl && tl.length ? tl[tl.length - 1].text : "";
    }
    const vid = val.id || "validator";
    const vs = states[vid];
    const judgeOn = fl && (fl.stage === "judging" || fl.stage === "trial");
    if (vs) {
      if (judgeOn) {
        vs.v = fl.v;
        const ev = fl.eval;
        vs.stage = !ev ? "chờ bản thử nạp xong" : ev.stage === "reading" ? "đọc bộ đề" : ev.total && ev.answered < ev.total ? `hỏi bộ đề ${ev.answered}/${ev.total}` : "gửi giám khảo chấm";
      } else if (newest && newest.decided) {
        vs.v = newest.v;
        vs.stage = `đã ký phán quyết v${newest.v}`;
      }
      vs.last = val.blocked ? "giám khảo đang bị chặn" : "";
    }
    const js = states.judge;
    if (js) {
      js.name = val.judge || js.name;
      const d = fl && fl.decided ? fl.decided : newest && newest.decided ? newest.decided : null;
      const subj = fl && (fl.decided || judgeOn) ? fl : newest;
      if (judgeOn && !fl.decided) {
        js.v = fl.v;
        js.stage = fl.eval && (fl.eval.stage === "judging" || fl.eval.stage === "judged") ? "đang chấm" : "chờ validator";
      } else if (d && subj) {
        js.v = subj.v;
        js.stage = d.reason ? String(d.reason) : "đã chấm";
        js.verdict = `${d.verdict === "pass" ? "ĐẠT" : "TRƯỢT"} ${d.passed}/${d.total}`;
      }
      js.last = val.blocked ? "bị chặn: không chấm được" : "";
    }
    const ps = states.publisher;
    if (ps) {
      const bw = f.bandwidth || {};
      const kb = (f.scale && f.scale.chunk_kb) || 64;
      ps.v = newest ? newest.v : 0;
      ps.sent = bw.upload_mb ? Math.round((bw.upload_mb * 1024) / kb) : 0;
      ps.stage = newest ? `v${newest.v}: ${(STAGE_WORD[newest.stage] || "").toLowerCase()}` : "";
      ps.last = newest && newest.notes ? newest.notes : "";
    }
    return states;
  }

  /* ---- painting */
  function paint() {
    if (raf || !alive) return;
    raf = requestAnimationFrame(() => { raf = 0; if (alive && live) paintNow(); });
  }

  function paintNow() {
    const f = live;
    const t = topologyFromFrame(f);
    if (t.origins.length || t.rooms.length) {
      if (stage.setTopology(t)) { playing = null; queue.length = 0; }
      topo = t;
    }
    if (!topo) return;
    const states = augment(f, statesFromFrame(f, topo));
    const now = performance.now();
    const hot = new Set();
    for (const [id, until] of touched) {
      if (until > now) hot.add(id);
      else touched.delete(id);
    }
    stage.paint(states, { touched: hot });
    paintFacts(f);
    paintStrip(f);
    if (drawerId) paintDrawer(states);
  }

  function paintFacts(f) {
    const raft = f.raft || {};
    const cur = raft.current || 0;
    const key = `${f.mode}|${cur}|${raft.current_index}|${raft.leader}|${raft.term}`;
    if (facts._k === key) return;
    facts._k = key;
    facts.replaceChildren(
      el("span", null, el("i", { style: { "--c": versionColor(cur) } }), "Hiện hành ", el("b", null, cur ? `v${cur}` : "—"), raft.current_index ? ` · #${raft.current_index}` : ""),
      el("span", null, "Leader ", el("b", null, raft.leader || "đang bầu"), raft.term ? ` · nhiệm kỳ ${raft.term}` : ""),
      el("span", { class: "faint" }, f.mode === "live" ? "Cụm thật" : "Mô phỏng"));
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
          title: `${it.id} · ${it.title}\n${it.state === "fail" ? `Vi phạm ${it.count}` : it.state === "pass" ? `Đạt · đã kiểm ${it.checked}` : "Chưa kiểm"}`,
        }, el("span", { class: `status-dot${tone ? ` status-dot--${tone}` : ""}`, "aria-hidden": "true" }), it.id);
      }));
    }
  }

  /* ---- drawer */
  function openDrawer(id) {
    drawerId = id || "";
    stage.setSelected(drawerId);
    show(drawer, !!drawerId);
    drList._k = "";
    if (drawerId && live && topo) paintDrawer(augment(live, statesFromFrame(live, topo)));
    if (drawerId) backfill();
  }

  /** The last 10 minutes of every node's timeline from GET /api/story?since= (once per ~20 s). */
  let backfilledAt = -1e9;
  async function backfill() {
    if (performance.now() - backfilledAt < 20000) return;
    backfilledAt = performance.now();
    const since = Date.now() - 10 * 60 * 1000;
    let page = null;
    try {
      const res = await fetch(`/api/story?since=${since}`, { cache: "no-store" });
      page = res.ok ? await res.json() : null;
    } catch { page = null; }
    if (!alive || !page || !page.index) return;
    const base = Number(page.since) || since;
    const cutoff = base + (Number(page.now) || 0) * 1000;  // the story covers everything up to here
    for (const [node, lines] of Object.entries(page.index)) {
      const mine = (memory.timelines.get(node) || []).filter((x) => x.at > cutoff);
      const tl = (lines || []).filter((x) => x && x[2]).map(([, t, text]) => ({ at: base + (Number(t) || 0) * 1000, text: String(text), n: 1 }));
      tl.push(...mine);
      tl.sort((a, b) => a.at - b.at);
      if (tl.length > TL_MAX) tl.splice(0, tl.length - TL_MAX);
      memory.timelines.set(node, tl);
    }
    drList._k = "";
    paint();
  }

  function paintDrawer(states) {
    const kindOf = kindResolver(topo);
    const s = states[drawerId] || {};
    const kind = s.kind || kindOf(drawerId);
    const vm = cardView(drawerId, s, { openTx: openBarrier(states), kindOf });
    setText(drTitle, vm.name);
    setText(drSub, kindWord(kind, s, topo));
    const parts = [vm.sub, vm.chip && vm.chip.text, vm.l2 && vm.l2.text, vm.l3 && vm.l3.text, ...vm.flags.map((x) => x.text)].filter(Boolean);
    const nowKey = parts.join(" · ");
    if (drNow._k !== nowKey) {
      drNow._k = nowKey;
      drNow.replaceChildren(el("b", null, "Bây giờ: "), nowKey || "—");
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

  /* ---- resize: drop arrows drawn for the old layout */
  let resizeTimer = 0;
  let lastSize = "";
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
    const size = `${Math.round(stage.root.clientWidth)}x${Math.round(stage.root.clientHeight)}`;
    if (size === lastSize) return;
    lastSize = size;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (alive) { stage.clearWires(); playing = null; } }, 150);
  }) : null;
  if (ro) ro.observe(stage.root);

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
      stage.destroy();
    },
  };
}
