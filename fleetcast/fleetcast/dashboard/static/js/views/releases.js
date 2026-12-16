/**
 * "Phát hành": three things only.
 *   1. Version pipeline: one row per raft.versions entry (newest first) on a 5-stage track
 *      uploaded → trial → approved → committing → current, filled in the version colour up to its
 *      state, with the Raft index under each reached stage when it is known; dead/retired end in a badge.
 *   2. The last readiness barrier (2PC) from raft.open_tx / raft.last_tx, plus quarantined machines.
 *   3. The judge (frame.validator): switch kind (POST /api/action/judge), latest verdict per version,
 *      and a "Hỏi thử" box (POST /api/ask) that shows each room's reply.
 *
 * Stage indexes come from the frame (versions[].index / state_index, trial_index, the 2PC records),
 * from states observed while this tab is open, and from the scene's "Vòng đời vN …" line (the backend
 * reads that path back from the committed Raft log). An index that none of them gives stays blank.
 */
import {
  el, icon, fmt, api, toast, setText, syncList, injectCSS, countUp, versionColor, prefersReducedMotion,
  VERSION_STATE_VI,
} from "../core.js";

injectCSS("releases", `
.v-releases { gap: 16px; }
.v-releases .rl-lower { display: grid; gap: 16px; align-items: start; grid-template-columns: minmax(0, 5fr) minmax(0, 7fr); }
@media (max-width: 1000px) { .v-releases .rl-lower { grid-template-columns: minmax(0, 1fr); } }
.v-releases .rl-sec-label {
  display: flex; align-items: center; gap: 6px; align-self: flex-start;
  font-size: var(--fs-md); line-height: var(--lh-md); font-weight: 500; color: var(--text-2);
}
.v-releases .rl-sec { display: flex; flex-direction: column; gap: 8px; margin-top: 16px; }
.v-releases .rl-divider { height: 1px; background: var(--border); margin: 16px 0 0; }
.v-releases .rl-vchip { height: 20px; padding: 0 6px; font-size: var(--fs-sm); gap: 6px; border-radius: var(--r-sm); }
.v-releases .rl-vchip .chip-dot { width: 8px; height: 8px; }

/* pipeline */
.v-releases .rl-history { display: inline-flex; align-items: center; gap: 4px; font-variant-numeric: tabular-nums; }
.v-releases .rl-history { color: var(--text-2); }
.v-releases .rl-history-item { display: inline-flex; align-items: center; gap: 4px; }
.v-releases .rl-grid { display: grid; grid-template-columns: 150px minmax(0, 1fr) 136px; align-items: center; column-gap: 16px; }
@media (max-width: 760px) { .v-releases .rl-grid { grid-template-columns: 92px minmax(0, 1fr) 96px; column-gap: 8px; } }
.v-releases .rl-head { padding: 0 12px 6px; font-size: var(--fs-sm); line-height: var(--lh-sm); font-weight: 500; color: var(--text-3); }
.v-releases .rl-stages { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); }
.v-releases .rl-head .rl-stages > span { justify-self: center; white-space: nowrap; cursor: help; }
.v-releases .rl-row { padding: 12px; border-radius: var(--r-ctl); }
.v-releases .rl-row + .rl-row { box-shadow: inset 0 1px 0 var(--border); }
.v-releases .rl-row.is-current { background: var(--raised); box-shadow: none; }
.v-releases .rl-row.is-current + .rl-row { box-shadow: none; }
.v-releases .rl-row.is-new { animation: rl-in var(--dur-slow) var(--ease) both; }
@keyframes rl-in { from { opacity: 0; } to { opacity: 1; } }
.v-releases .rl-ver { display: flex; align-items: center; gap: 10px; min-width: 0; }
.v-releases .rl-sw { width: 10px; height: 10px; border-radius: 50%; }
.v-releases .rl-ver-text { display: flex; flex-direction: column; min-width: 0; }
.v-releases .rl-name { font-size: var(--fs-base); line-height: var(--lh-md); font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-releases .rl-state { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-3); white-space: nowrap; }
.v-releases .rl-track { position: relative; }
.v-releases .rl-st { position: relative; z-index: 1; display: flex; flex-direction: column; align-items: center; gap: 6px; }
.v-releases .rl-dot {
  width: 12px; height: 12px; border-radius: 50%; border: 1.5px solid var(--border-hover); background: var(--panel);
  transition: background-color var(--dur-slow) var(--ease) var(--d, 0ms), border-color var(--dur-slow) var(--ease) var(--d, 0ms), box-shadow var(--dur) var(--ease);
}
.v-releases .rl-dot.is-on { background: var(--c); border-color: var(--c); }
.v-releases .rl-dot.is-now { box-shadow: 0 0 0 2px var(--panel), 0 0 0 3px var(--c); }
.v-releases .rl-row.is-current .rl-dot.is-now { box-shadow: 0 0 0 2px var(--raised), 0 0 0 3px var(--c); }
.v-releases .rl-dot.is-pulse { animation: rl-pulse 2s var(--ease) infinite; }
@keyframes rl-pulse {
  0% { box-shadow: 0 0 0 2px var(--panel), 0 0 0 3px var(--c); }
  60%, 100% { box-shadow: 0 0 0 2px var(--panel), 0 0 0 7px color-mix(in srgb, var(--c) 0%, transparent); }
}
.v-releases .rl-idx { min-height: 16px; font-size: var(--fs-sm); line-height: 16px; color: var(--text-4); font-variant-numeric: tabular-nums; }
.v-releases .rl-dot.is-on + .rl-idx { color: var(--text-3); }
.v-releases .rl-seg {
  position: absolute; top: 5px; width: 20%; height: 2px; z-index: 0; overflow: hidden;
  border-radius: 1px; background: var(--border-strong);
}
.v-releases .rl-seg > i {
  display: block; height: 100%; background: var(--c); transform: scaleX(0); transform-origin: left center;
  transition: transform 300ms var(--ease) var(--d, 0ms);
}
.v-releases .rl-seg.is-on > i { transform: scaleX(1); }
.v-releases .rl-row.is-dead .rl-track, .v-releases .rl-row.is-retired .rl-track { opacity: 0.5; }
.v-releases .rl-term { display: flex; justify-content: flex-end; min-width: 0; }
.v-releases .rl-term .status-dot { --dot: var(--accent); width: 6px; height: 6px; }

/* 2PC */
.v-releases .rl-tx-head { display: flex; align-items: center; gap: 10px; min-width: 0; }
.v-releases .rl-txid { font-family: var(--font-mono); font-size: var(--fs-md); font-weight: 500; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-releases .rl-stats {
  display: grid; grid-template-columns: minmax(0, 0.8fr) minmax(0, 1.1fr) minmax(0, 1.1fr);
  margin-top: 12px; border: 1px solid var(--border); border-radius: var(--r-ctl);
}
.v-releases .rl-stats .kpi { padding: 10px 12px; gap: 2px; border: 0; border-radius: 0; background: transparent; }
.v-releases .rl-stats .kpi + .kpi { border-left: 1px solid var(--border); }
.v-releases .rl-stats .kpi-label { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-3); }
.v-releases .rl-stats .kpi-value { font-size: var(--fs-lg); line-height: var(--lh-lg); align-items: center; letter-spacing: -0.01em; }
.v-releases .rl-stats .kpi-value svg { width: 14px; height: 14px; stroke-width: 2.5; }
.v-releases .rl-decision { display: inline-flex; align-items: center; gap: 5px; min-width: 0; white-space: nowrap; }
.v-releases .rl-reason { display: flex; align-items: flex-start; gap: 6px; margin-top: 10px; font-size: var(--fs-sm); color: var(--text-2); }
.v-releases .rl-reason svg { width: 14px; height: 14px; margin-top: 3px; color: var(--critical-ink); }
.v-releases .rl-prev { margin-top: 8px; font-size: var(--fs-sm); color: var(--text-3); font-variant-numeric: tabular-nums; }
.v-releases .rl-chips { display: flex; flex-wrap: wrap; gap: 6px; min-height: 28px; align-items: center; }
.v-releases .rl-qchip, .v-releases .rl-strike { height: 24px; padding: 0 8px; border-radius: var(--r-sm); }
.v-releases .rl-qchip svg { color: var(--warning); }
.v-releases .rl-tx .empty { min-height: 120px; padding: 24px; }

/* judge */
.v-releases .rl-judge-ctl { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.v-releases .rl-judge-name { font-size: var(--fs-sm); color: var(--text-3); white-space: nowrap; }
.v-releases .seg > button.rl-paid svg { color: var(--warning); }
.v-releases .seg > button.is-arming { background: var(--warning-soft); color: var(--warning); box-shadow: inset 0 0 0 1px rgba(251, 179, 21, 0.45); }
.v-releases .seg > button.is-arming svg { color: var(--warning); }
.v-releases .rl-vd { align-items: flex-start; }
.v-releases .rl-vd-ver { display: flex; align-items: center; gap: 8px; width: 56px; flex: none; font-weight: 500; }
.v-releases .rl-vd-main { display: flex; flex-direction: column; gap: 6px; min-width: 0; flex: 1 1 auto; }
.v-releases .rl-vd-line { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; font-size: var(--fs-sm); color: var(--text-2); font-variant-numeric: tabular-nums; }
.v-releases .rl-vd-score { color: var(--text); font-weight: 600; }
.v-releases .rl-vd .progress { max-width: 240px; }
.v-releases .rl-vd-err { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: var(--fs-sm); color: var(--warning); }
.v-releases .rl-vd-err svg { width: 14px; height: 14px; }
.v-releases .rl-vd-err span { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-releases .rl-none { font-size: var(--fs-sm); color: var(--text-3); padding: 4px 0; }
.v-releases .rl-pairs { margin-top: 8px; }
.v-releases .rl-pairs > summary {
  display: inline-flex; align-items: center; gap: 6px; cursor: pointer; list-style: none;
  font-size: var(--fs-sm); color: var(--text-2); border-radius: 6px; padding: 2px 4px; margin-left: -4px;
}
.v-releases .rl-pairs > summary::-webkit-details-marker { display: none; }
.v-releases .rl-pairs > summary svg { width: 14px; height: 14px; transition: transform var(--dur-fast) var(--ease); }
.v-releases .rl-pairs[open] > summary svg { transform: rotate(90deg); }
.v-releases .rl-pairs > summary:hover { color: var(--text); }
.v-releases .rl-pair { flex-direction: column; align-items: stretch; gap: 4px; }
.v-releases .rl-pair-q { font-weight: 500; color: var(--text); }
.v-releases .rl-pair-a { display: flex; align-items: flex-start; gap: 8px; color: var(--text-2); }
.v-releases .rl-pair-a .chip { margin-top: 1px; }
.v-releases .rl-ask { display: flex; gap: 8px; }
.v-releases .rl-ask .input { flex: 1 1 auto; }
.v-releases .rl-replies:empty { display: none; }
.v-releases .rl-reply { flex-direction: column; align-items: stretch; gap: 4px; }
.v-releases .rl-reply-head { display: flex; align-items: center; gap: 8px; font-size: var(--fs-sm); color: var(--text-2); min-width: 0; }
.v-releases .rl-reply-head strong { color: var(--text); font-weight: 500; }
.v-releases .rl-reply-meta { margin-left: auto; color: var(--text-3); font-variant-numeric: tabular-nums; white-space: nowrap; }
.v-releases .rl-reply-text { color: var(--text); overflow-wrap: anywhere; }
.v-releases .rl-reply-err { display: flex; align-items: center; gap: 6px; color: var(--warning); font-size: var(--fs-sm); }
.v-releases .rl-reply-err svg { width: 14px; height: 14px; }
`);

const STAGES = ["uploaded", "trial", "approved", "committing", "current"];
const STAGE_LABEL = { uploaded: "Tải lên", trial: "Thử", approved: "Duyệt", committing: "Chốt 2PC", current: "Hiện hành" };
const STAGE_TIP = {
  uploaded: "Gói đã lên kho gốc (mỗi khối 2/3 nút, W=2) và Raft ghi phiên bản",
  trial: "Phòng thử nạp bản mới cạnh bản cũ; giám khảo hỏi bộ đề cố định",
  approved: "Giám khảo chấm ĐẠT (hoặc duyệt tay); phán quyết được ghi vào Raft",
  committing: "Leader Raft mở rào sẵn sàng 2PC: chờ mọi máy báo đủ khối",
  current: "Lệnh tpc_decide chốt: cả đội chuyển sang bản này cùng một lúc",
};
const JUDGE_LABEL = { rules: "Luật (offline)", sim: "Giả lập", claude: "Claude · tính phí" };
const JUDGE_TIP = {
  rules: "Chấm bằng luật cố định, chạy tại chỗ, không cần mạng",
  sim: "Giả lập một giám khảo từ xa qua mạng; không tốn phí",
  claude: "Gọi API Claude để chấm: mỗi lần chấm một bản thử là một lần gọi có tính phí. Bấm hai lần để bật",
};
const EVAL_STAGE = {
  waiting: "chờ", asking: "đang hỏi bản thử", judging: "đang chấm", judged: "đã chấm",
  decided: "đã gửi phán quyết", no_verdict: "chưa có phán quyết",
};
const TX_REASON = {
  timeout: "Hết giờ: còn máy chưa tải xong",
  stalled: "Có máy không tải thêm được khối nào",
  revoked: "Phiên bản bị thu hồi giữa rào",
};
/* Vietnamese stage names used by scenes.lifecycle_path(), mapped back to lifecycle states. */
const LOG_STAGE = {
  "đã tải lên": "uploaded", "đang thử": "trial", "đã duyệt": "approved", "đang chốt": "committing",
  "hiện hành": "current", "đã thu hồi": "dead", "hủy rào": "abort",
};
const LIFE_RE = /Vòng đời v(\d+)(?: trong Raft)?:\s*(.+?)\.?\s*$/;
const ARM_MS = 4000;

/* Stage indexes per version, kept across tab switches. Key "<version>@<create index>" (a fleet reset
   re-creates v1 at another index, so old entries never leak into a new fleet). */
const memo = new Map();

const show = (node, on) => { if (node.hidden === on) node.hidden = !on; };
const isIdx = (x) => typeof x === "number" && Number.isFinite(x) && x > 0;
const pick = (...xs) => { for (const x of xs) if (isIdx(x)) return x; return null; };
const memoKey = (v) => `${v.version}@${v.index}`;

function memoOf(v) {
  const k = memoKey(v);
  let m = memo.get(k);
  if (!m) {
    if (memo.size > 64) memo.delete(memo.keys().next().value);
    m = { obs: {}, log: {}, aborts: new Set(), logAborts: 0 };
    memo.set(k, m);
  }
  return m;
}

function versionName(raft, v) {
  const row = ((raft && raft.versions) || []).find((x) => x.version === v);
  return (row && row.label) || "v" + v;
}

function vchip(version, label) {
  const node = el("span", { class: "chip chip--version rl-vchip", style: { "--c": versionColor(version) } },
    el("span", { class: "chip-dot", "aria-hidden": "true" }), el("b", null, label || fmt.ver(version)));
  return node;
}

function txReason(reason) {
  if (!reason) return "";
  return TX_REASON[reason] || reason;
}

/** Per-frame facts about the Raft log that several rows need. */
function raftFacts(raft) {
  const versions = raft.versions || [];
  let trialOwner = raft.trial || 0;
  if (!trialOwner && isIdx(raft.trial_index)) {
    // The latest trial belongs to the newest version created before it (one version in flight at a time).
    let best = -1;
    for (const v of versions) {
      if (isIdx(v.index) && v.index < raft.trial_index && v.index > best) { best = v.index; trialOwner = v.version; }
    }
  }
  const txByVersion = new Map();
  if (raft.last_tx) txByVersion.set(raft.last_tx.version, raft.last_tx);
  if (raft.open_tx) txByVersion.set(raft.open_tx.version, raft.open_tx);
  return {
    trialOwner,
    trialIndex: raft.trial_index || 0,
    txByVersion,
    lastTx: raft.last_tx || null,
    approvals: new Set(raft.approvals || []),
    deaths: new Map((raft.deaths || []).map((d) => [d.version, d])),
  };
}

/** Remember what this frame says about each version's stages. */
function observe(raft, facts) {
  for (const v of raft.versions || []) {
    if (!isIdx(v.index)) continue;
    const m = memoOf(v);
    const at = v.state_index;
    const lt = facts.lastTx;
    if (lt && lt.version === v.version && lt.state === "abort" && lt.txid) m.aborts.add(lt.txid);
    if (!isIdx(at)) continue;
    if (v.state === "trial" && !m.obs.trial) m.obs.trial = at;
    if (v.state === "approved" && !m.obs.approved) {
      // An aborted barrier moves the version back to "approved" at the abort index: not its approval.
      const abortedHere = lt && lt.version === v.version && lt.state === "abort" && lt.decision_index === at;
      if (!abortedHere) m.obs.approved = at;
    }
    if (v.state === "committing") m.obs.committing = at;
    if (v.state === "current") m.obs.current = at;
  }
}

/** Parse "Vòng đời vN (trong Raft): đã tải lên #5 → đang thử #6 → …" lines of the scene log. */
function learnFromLog(raft, scene) {
  for (const line of (scene && scene.log) || []) {
    const m = LIFE_RE.exec(String(line.text || ""));
    if (!m) continue;
    const out = { aborts: 0 };
    for (const part of m[2].split(" → ")) {
      const p = /^(.+?) #(\d+)/.exec(part.trim());
      if (!p) continue;
      const st = LOG_STAGE[p[1].trim()];
      if (st === "abort") out.aborts += 1;
      else if (st) out[st] = Number(p[2]);
    }
    const version = Number(m[1]);
    const v = (raft.versions || []).find((x) => x.version === version && x.index === out.uploaded);
    if (!v) continue;  // another fleet's line
    const mm = memoOf(v);
    for (const st of ["trial", "approved", "committing", "current", "dead"]) if (isIdx(out[st])) mm.log[st] = out[st];
    mm.logAborts = out.aborts;
  }
}

/** How far a version got and the Raft index of each stage (null when unknown). */
function stageInfo(v, facts) {
  const m = memo.get(memoKey(v)) || { obs: {}, log: {}, aborts: new Set(), logAborts: 0 };
  const direct = (st) => (v.state === st && isIdx(v.state_index) ? v.state_index : null);
  const lt = facts.lastTx;
  const abortedHere = lt && lt.version === v.version && lt.state === "abort" && lt.decision_index === v.state_index;
  const tx = facts.txByVersion.get(v.version);
  const idx = [
    pick(v.index),
    pick(m.log.trial, facts.trialOwner === v.version ? facts.trialIndex : null, m.obs.trial, direct("trial")),
    pick(abortedHere ? null : direct("approved"), m.log.approved, m.obs.approved),
    pick(tx && tx.start_index, m.log.committing, m.obs.committing, direct("committing")),
    pick(direct("current"), tx && tx.state === "commit" ? tx.decision_index : null, m.log.current, m.obs.current),
  ];
  let reached = STAGES.indexOf(v.state);
  if (v.state === "retired") reached = 4;
  else if (reached < 0) {
    // dead (or unknown): as far as the records show it got
    reached = 0;
    if (idx[1]) reached = 1;
    if (idx[2] || facts.approvals.has(v.version)) reached = 2;
    if (idx[3]) reached = 3;
  }
  return { reached, idx, aborts: Math.max(m.aborts.size, m.logAborts) };
}

/** Mount the releases screen into container; returns { update(frame), unmount() }. */
export function mount(container, ctx = {}) {
  let alive = true;
  let last = null;
  let firstPaint = true;
  let logKey = "";
  let historyKey = null;
  let txKey = "";
  let judgePending = "";
  let arming = "";
  let armTimer = 0;
  let pairsKey = "";
  let asking = false;

  /* ---------------------------------------------------------------- 1. pipeline */
  const historyEl = el("span", { class: "rl-history", "data-tip": "Thứ tự các bản lần lượt lên hiện hành", "data-tip-pos": "bottom-end" });
  const appliedEl = el("span", { class: "num" });
  const pipeHead = el("div", { class: "rl-grid rl-head", "aria-hidden": "true" },
    el("span", null, "Phiên bản"),
    el("div", { class: "rl-stages" }, STAGES.map((s) => el("span", { "data-tip": STAGE_TIP[s] }, STAGE_LABEL[s]))),
    el("span"));
  const pipeRows = el("div", { class: "rl-rows" });
  const pipeEmpty = el("div", { class: "empty", hidden: true },
    el("div", { class: "empty-icon" }, icon("releases", 22)),
    el("div", { class: "empty-title" }, "Chưa có phiên bản"),
    el("div", { class: "empty-sub" }, "Chạy cảnh 1 ở tab Demo để phát hành v1."));
  const pipeCard = el("section", { class: "card rl-pipe", "aria-label": "Vòng đời phiên bản" },
    el("div", { class: "card-title" }, "Vòng đời phiên bản",
      el("div", { class: "card-actions" }, historyEl,
        el("span", { "data-tip": "Chỉ số log Raft mới nhất đã áp dụng", "data-tip-pos": "bottom-end" }, "Raft #", appliedEl))),
    el("div", { class: "card-body" }, pipeHead, pipeRows, pipeEmpty));

  function renderRow(v) {
    const sw = el("span", { class: "swatch rl-sw" });
    const name = el("strong", { class: "rl-name" });
    const state = el("span", { class: "rl-state" });
    const track = el("div", { class: "rl-track rl-stages" });
    const segs = [];
    for (let i = 0; i < 4; i++) {
      const seg = el("span", { class: "rl-seg", style: { left: `${(i + 0.5) * 20}%` }, "aria-hidden": "true" }, el("i"));
      segs.push(seg);
      track.append(seg);
    }
    const stops = STAGES.map(() => {
      const dot = el("span", { class: "rl-dot" });
      const idx = el("span", { class: "rl-idx" });
      const cell = el("div", { class: "rl-st" }, dot, idx);
      track.append(cell);
      return { cell, dot, idx, tip: "" };
    });
    const term = el("div", { class: "rl-term" });
    const row = el("div", { class: ["rl-grid", "rl-row", !firstPaint && "is-new"] },
      el("div", { class: "rl-ver" }, sw, el("div", { class: "rl-ver-text" }, name, state)), track, term);
    row._rl = { name, state, segs, stops, term, reached: -1, ready: false, termKey: "", c: "" };
    return row;
  }

  function terminal(v, facts) {
    const death = facts.deaths.get(v.version);
    if (v.state === "dead" || death) {
      const by = death ? (death.by === "validator" ? "giám khảo" : death.by === "operator" ? "người vận hành" : death.by) : "";
      const tip = death
        ? `Cờ thu hồi ở Raft #${death.index}${by ? ` · ${by}` : ""}${death.reason ? `: ${death.reason}` : ""}`
        : "Phiên bản đã bị loại";
      return {
        key: `dead|${tip}`,
        node: () => el("span", { class: "badge badge--critical", "data-tip": tip, "data-tip-pos": "bottom-end", tabindex: "0" },
          icon("x", 12), "Thu hồi"),
      };
    }
    if (v.state === "retired") {
      const tip = isIdx(v.state_index) ? `Bản sau lên hiện hành ở Raft #${v.state_index}` : "Bản sau đã lên hiện hành";
      return { key: `retired|${tip}`, node: () => el("span", { class: "badge", "data-tip": tip, "data-tip-pos": "bottom-end", tabindex: "0" }, "Đã thay") };
    }
    if (v.state === "current") {
      return { key: "current", node: () => el("span", { class: "badge badge--good" }, icon("check", 12), "Đang phục vụ") };
    }
    return {
      key: "flight",
      node: () => el("span", { class: "badge badge--accent", "data-tip": "Raft chỉ cho một phiên bản đang bay mỗi lúc", "data-tip-pos": "bottom-end", tabindex: "0" },
        el("span", { class: "status-dot is-pulsing", "aria-hidden": "true" }), "Đang phát hành"),
    };
  }

  function updateRow(row, v, facts) {
    const d = row._rl;
    const c = versionColor(v.version);
    if (d.c !== c) { row.style.setProperty("--c", c); d.c = c; }
    setText(d.name, v.label || fmt.ver(v.version));
    setText(d.state, VERSION_STATE_VI[v.state] || v.state || "");
    row.classList.toggle("is-current", v.state === "current");
    row.classList.toggle("is-dead", v.state === "dead");
    row.classList.toggle("is-retired", v.state === "retired");

    const info = stageInfo(v, facts);
    const prev = d.reached;
    const animate = d.ready && info.reached > prev && !prefersReducedMotion();
    const STEP = 260;
    d.segs.forEach((seg, i) => {
      const on = i < info.reached;
      if (seg.classList.contains("is-on") === on) return;
      seg.style.setProperty("--d", animate ? `${Math.max(0, i - prev) * STEP}ms` : "0ms");
      seg.classList.toggle("is-on", on);
    });
    const inFlight = ["uploaded", "trial", "approved", "committing"].includes(v.state);
    d.stops.forEach((stop, i) => {
      const on = i <= info.reached;
      if (stop.dot.classList.contains("is-on") !== on) {
        const delay = animate ? Math.max(0, i - prev - 1) * STEP + Math.round(STEP * 0.8) : 0;
        stop.dot.style.setProperty("--d", `${delay}ms`);
        stop.dot.classList.toggle("is-on", on);
        if (on && animate && typeof stop.dot.animate === "function") {
          stop.dot.animate([{ transform: "scale(1)" }, { transform: "scale(1.45)" }, { transform: "scale(1)" }],
            { duration: 420, delay, easing: "cubic-bezier(0.2, 0.7, 0.2, 1)" });
        }
      }
      const now = i === info.reached && v.state !== "retired" && v.state !== "dead";
      stop.dot.classList.toggle("is-now", now);
      stop.dot.classList.toggle("is-pulse", now && inFlight);
      const n = on ? info.idx[i] : null;
      setText(stop.idx, n ? `#${n}` : "");
      const st = STAGES[i];
      let tip = STAGE_LABEL[st] + (on ? (n ? ` · Raft #${n}` : " · chưa rõ chỉ số Raft") : " · chưa tới");
      if (st === "committing" && info.aborts) tip += ` · ${info.aborts} lần hủy rào`;
      if (stop.tip !== tip) { stop.tip = tip; stop.cell.title = tip; }
    });
    d.reached = info.reached;
    d.ready = true;

    const t = terminal(v, facts);
    if (t.key !== d.termKey) {
      d.termKey = t.key;
      d.term.replaceChildren(t.node());
    }
  }

  function paintPipeline(raft, facts) {
    const versions = (raft.versions || []).slice().sort((a, b) => b.version - a.version);
    syncList(pipeRows, versions, memoKey, renderRow, (row, v) => updateRow(row, v, facts));
    show(pipeEmpty, !versions.length);
    show(pipeHead, versions.length > 0);
    setText(appliedEl, isIdx(raft.applied) ? String(raft.applied) : "—");
    const hist = raft.history || [];
    const hk = hist.join(",");
    if (hk !== historyKey) {
      historyKey = hk;
      const parts = [];
      hist.forEach((v, i) => {
        if (i) parts.push(el("span", { class: "faint", "aria-hidden": "true" }, "→"));
        parts.push(el("span", { class: "rl-history-item" },
          el("span", { class: "swatch", style: { "--c": versionColor(v) } }), versionName(raft, v)));
      });
      historyEl.replaceChildren(...parts);
      show(historyEl, hist.length > 0);
    }
  }

  /* ---------------------------------------------------------------- 2. barrier (2PC) */
  const txId = el("span", { class: "rl-txid" });
  const txVer = el("span");
  const txLive = el("span", { class: "badge badge--warning", hidden: true }, el("span", { class: "status-dot status-dot--warning is-pulsing", "aria-hidden": "true" }), "Đang mở");
  const stPart = el("span");
  const stRaft = el("span");
  const stDecision = el("span", { class: "rl-decision" });
  const kpi = (label, value, tip) => el("div", { class: "kpi", "data-tip": tip },
    el("div", { class: "kpi-label" }, label), el("div", { class: "kpi-value" }, value));
  const txReasonText = el("span");
  const txReasonRow = el("div", { class: "rl-reason", hidden: true }, icon("alert", 14), txReasonText);
  const txPrev = el("div", { class: "rl-prev", hidden: true });
  const txBody = el("div", { hidden: true },
    el("div", { class: "rl-tx-head" }, txId, txVer, el("span", { class: "spacer" }), txLive),
    el("div", { class: "rl-stats" },
      kpi("Số máy", stPart, "Số máy tham gia: rào phải chờ từng máy báo 'sẵn sàng' (máy bị cách ly không tính)"),
      kpi("Raft", stRaft, "Chỉ số log Raft lúc mở rào → lúc ghi quyết định"),
      kpi("Quyết định", stDecision, "Chốt khi mọi máy sẵn sàng; hủy khi hết giờ hoặc có máy đứng yên")),
    txReasonRow,
    txPrev);
  const txEmpty = el("div", { class: "empty" },
    el("div", { class: "empty-icon" }, icon("lock", 22)),
    el("div", { class: "empty-title" }, "Chưa có rào nào"),
    el("div", { class: "empty-sub" }, "Rào mở khi một bản được duyệt."));
  const qList = el("div", { class: "rl-chips" });
  const qNone = el("span", { class: "rl-none" }, "Không máy nào");
  const strikeList = el("div", { class: "rl-chips" });
  const strikeSec = el("div", { class: "rl-sec", hidden: true },
    el("div", { class: "rl-sec-label", "data-tip": "Số lần một máy làm rào bị hủy; đủ ngưỡng thì Raft cách ly máy đó" }, "Lỗi rào"),
    strikeList);
  const txCard = el("section", { class: "card rl-tx", "aria-label": "Rào sẵn sàng 2PC" },
    el("div", { class: "card-title" }, "Rào sẵn sàng (2PC)"),
    el("div", { class: "card-body" },
      txBody, txEmpty,
      el("div", { class: "rl-sec" },
        el("div", { class: "rl-sec-label", "data-tip": "Máy bị cách ly: rào sau không chờ nó; được gỡ khi nó chạy bản chốt sau đó" },
          "Cách ly"),
        el("div", { class: "rl-chips" }, qList, qNone)),
      strikeSec));

  function paintTx(raft) {
    const tx = raft.open_tx || raft.last_tx;
    show(txBody, !!tx);
    show(txEmpty, !tx);
    if (tx) {
      const key = `${tx.txid}|${tx.state}|${tx.version}|${tx.decision_index}|${tx.reason}`;
      if (key !== txKey) {
        const changed = txKey !== "";
        txKey = key;
        setText(txId, tx.txid || "—");
        txId.title = tx.txid || "";
        txVer.replaceChildren(vchip(tx.version, versionName(raft, tx.version)));
        const open = tx.state === "started";
        show(txLive, open);
        setText(stRaft, `#${tx.start_index || "—"} → ${isIdx(tx.decision_index) ? "#" + tx.decision_index : "…"}`);
        const dec = tx.state === "commit" ? ["text-good", "check", "Chốt"]
          : tx.state === "abort" ? ["text-critical", "x", "Hủy"]
            : ["text-warning", "clock", "Đang chờ"];
        stDecision.className = "rl-decision " + dec[0];
        stDecision.replaceChildren(icon(dec[1], 14), dec[2]);
        const reason = txReason(tx.reason);
        show(txReasonRow, !!reason);
        setText(txReasonText, reason);
        if (changed && !prefersReducedMotion()) stDecision.animate?.([{ opacity: 0.2 }, { opacity: 1 }], { duration: 300 });
      }
      countUp(stPart, tx.participants);
    } else {
      txKey = "";
    }
    const prev = raft.open_tx && raft.last_tx ? raft.last_tx : null;
    show(txPrev, !!prev);
    if (prev) {
      const word = prev.state === "commit" ? "chốt" : "hủy";
      const why = txReason(prev.reason);
      setText(txPrev, `Lần trước ${prev.txid}: ${word} ở Raft #${prev.decision_index}${why ? " · " + why.toLowerCase() : ""}`);
    }

    const quarantined = raft.quarantined || [];
    syncList(qList, quarantined, "node",
      (q) => el("span", { class: "chip rl-qchip" }, icon("lock", 12), el("b", null, q.node), el("span", { class: "faint num" })),
      (node, q) => {
        setText(node.lastChild, isIdx(q.index) ? `từ #${q.index}` : "");
        node.title = `${q.node} bị cách ly ở Raft #${q.index}`;
      });
    show(qNone, !quarantined.length);
    const qset = new Set(quarantined.map((q) => q.node));
    const strikes = Object.entries(raft.strikes || {}).filter(([n, k]) => k > 0 && !qset.has(n)).map(([node, k]) => ({ node, k }));
    syncList(strikeList, strikes, "node",
      (s) => el("span", { class: "chip rl-strike" }, el("b", null, s.node), el("span", { class: "num" })),
      (node, s) => setText(node.lastChild, `×${s.k}`));
    show(strikeSec, strikes.length > 0);
  }

  /* ---------------------------------------------------------------- 3. judge */
  const judgeName = el("span", { class: "rl-judge-name" });
  const judgeState = el("span", { class: "card-actions" });
  const seg = el("div", { class: "seg", role: "group", "aria-label": "Loại giám khảo" });
  const vdList = el("ul", { class: "list list--compact rl-vds" });
  const vdNone = el("div", { class: "rl-none" }, "Chưa chấm bản thử nào.");
  const pairsCount = el("span", { class: "faint num" });
  const pairsList = el("ul", { class: "list list--compact" });
  const pairs = el("details", { class: "rl-pairs", hidden: true },
    el("summary", { "data-tip": "Câu hỏi thật của người dùng được sao chép sang bản thử (shadow) chỉ để đếm và kiểm khói; không gửi cho giám khảo" },
      icon("chevronRight", 14), "So sánh câu trả lời", pairsCount),
    pairsList);
  const askInput = el("input", {
    class: "input", type: "text", maxlength: "300", autocomplete: "off",
    placeholder: "Ví dụ: What does Raft guarantee?", "aria-label": "Câu hỏi cho trợ lý",
  });
  const askLabel = el("span", null, "Hỏi");
  const askBtn = el("button", { class: "btn", type: "submit" }, icon("send", 16), askLabel);
  const askForm = el("form", { class: "rl-ask", onsubmit: (e) => { e.preventDefault(); ask(); } }, askInput, askBtn);
  const replies = el("ul", { class: "list rl-replies", "aria-live": "polite" });
  const judgeCard = el("section", { class: "card rl-judge", "aria-label": "Giám khảo" },
    el("div", { class: "card-title" }, "Giám khảo", judgeState),
    el("div", { class: "card-body" },
      el("div", { class: "rl-judge-ctl" }, seg, judgeName),
      el("div", { class: "rl-sec" },
        el("div", { class: "rl-sec-label", "data-tip": "Phán quyết mới nhất cho từng bản thử: kiểm cứng trước, rồi chấm bộ đề cố định" }, "Phán quyết"),
        vdList, vdNone, pairs),
      el("div", { class: "rl-divider" }),
      el("div", { class: "rl-sec" },
        el("div", { class: "rl-sec-label", "data-tip": "Hỏi trợ lý qua gateway cho từng phòng; gateway chỉ trả lời bằng bản đã chốt" },
          "Hỏi thử"),
        askForm, replies)));

  function disarm() {
    clearTimeout(armTimer);
    armTimer = 0;
    arming = "";
  }

  async function pickJudge(kind) {
    const j = (last && last.validator) || {};
    if (judgePending || kind === j.judge_kind) return;
    // Claude costs money per grading: it needs a second click within ARM_MS.
    if (kind === "claude" && arming !== "claude") {
      disarm();
      arming = "claude";
      armTimer = setTimeout(() => { armTimer = 0; arming = ""; if (alive && last) paintJudge(last); }, ARM_MS);
      if (last) paintJudge(last);
      return;
    }
    disarm();
    judgePending = kind;
    if (last) paintJudge(last);
    const res = await api.post("action/judge", { kind });
    judgePending = "";
    if (!alive) return;
    if (res) toast(`Giám khảo: ${JUDGE_LABEL[kind] || kind}`, "good");
    if (last) paintJudge(last);
  }

  function renderKind(kind) {
    const label = el("span");
    const b = el("button", { type: "button", "data-tip": JUDGE_TIP[kind] || kind, "data-tip-pos": "bottom", onclick: () => pickJudge(kind) },
      label, kind === "claude" ? icon("alert", 14) : null);
    if (kind === "claude") b.classList.add("rl-paid");
    b._label = label;
    return b;
  }

  function renderVerdict() {
    const sw = el("span", { class: "swatch" });
    const name = el("span");
    const badgeHost = el("span");
    const score = el("span", { class: "rl-vd-score" });
    const by = el("span", { class: "faint" });
    const bar = el("div", { class: "progress", hidden: true }, el("span"));
    const errText = el("span");
    const err = el("div", { class: "rl-vd-err", hidden: true }, icon("alert", 14), errText);
    const row = el("li", { class: "list-row rl-vd" },
      el("span", { class: "rl-vd-ver" }, sw, name),
      el("div", { class: "rl-vd-main" }, el("div", { class: "rl-vd-line" }, badgeHost, score, by), bar, err));
    row._vd = { sw, name, badgeHost, score, by, bar, err, errText, badgeKey: "" };
    return row;
  }

  function updateVerdict(row, item, raft) {
    const d = row._vd;
    const { v, ev, dec, error } = item;
    d.sw.style.setProperty("--c", versionColor(v));
    setText(d.name, versionName(raft, v));
    let bk;
    let badge;
    if (dec) {
      const pass = dec.verdict === "pass";
      const tip = dec.reason ? String(dec.reason) : "";
      bk = `${dec.verdict}|${tip}`;
      badge = () => el("span", { class: `badge badge--${pass ? "good" : "critical"}`, "data-tip": tip || null, "data-tip-pos": "bottom", tabindex: tip ? "0" : null },
        icon(pass ? "check" : "x", 13), pass ? "Đạt" : "Trượt");
    } else {
      const stage = (ev && ev.stage) || "waiting";
      bk = `stage|${stage}`;
      badge = () => el("span", { class: `badge${stage === "no_verdict" ? " badge--warning" : ""}` },
        icon(stage === "no_verdict" ? "alert" : "clock", 12), EVAL_STAGE[stage] || stage);
    }
    if (bk !== d.badgeKey) {
      d.badgeKey = bk;
      d.badgeHost.replaceChildren(badge());
    }
    if (dec && dec.total) {
      setText(d.score, `${dec.passed}/${dec.total}` + (typeof dec.score === "number" ? ` · ${fmt.pct(dec.score)}` : ""));
    } else if (ev && ev.total) {
      setText(d.score, `đã hỏi ${ev.answered}/${ev.total}`);
    } else setText(d.score, "");
    setText(d.by, dec ? (dec.decided_by === "hard_checks" ? "kiểm cứng" : dec.judge || "") : "");
    const asking = !dec && ev && ev.total > 0 && (ev.stage === "asking" || ev.stage === "judging");
    show(d.bar, !!asking);
    if (asking) {
      d.bar.style.setProperty("--p", String(Math.min(1, ev.answered / ev.total)));
      d.bar.style.setProperty("--c", versionColor(v));
    }
    show(d.err, !!error && !dec);
    if (error && !dec) {
      setText(d.errText, String(error));
      d.err.title = String(error);
    }
  }

  function paintPairs(raft, j) {
    const all = j.pairs || {};
    const versions = Object.keys(all).map(Number).filter((v) => (all[v] || []).length).sort((a, b) => b - a);
    const v = versions[0];
    const list = v ? all[v] : [];
    const key = v ? `${v}|${list.length}` : "";
    if (key === pairsKey) return;
    pairsKey = key;
    show(pairs, !!v);
    if (!v) return;
    const seen = new Set();
    const uniq = [];
    for (const p of list) {
      if (!p || seen.has(p.question)) continue;
      seen.add(p.question);
      uniq.push(p);
      if (uniq.length >= 4) break;
    }
    setText(pairsCount, `· ${uniq.length} câu`);
    pairsList.replaceChildren(...uniq.map((p) => el("li", { class: "list-row rl-pair" },
      el("div", { class: "rl-pair-q" }, p.question),
      el("div", { class: "rl-pair-a" }, vchip(p.current_version, versionName(raft, p.current_version)), el("span", null, p.current_answer)),
      el("div", { class: "rl-pair-a" }, vchip(p.trial_version, versionName(raft, p.trial_version)), el("span", null, p.trial_answer)))));
  }

  function paintJudge(f) {
    const j = f.validator || {};
    const raft = f.raft || {};
    const kinds = Array.isArray(j.kinds) ? j.kinds : [];
    syncList(seg, kinds, (k) => k, renderKind, (b, kind) => {
      const armed = arming === kind;
      setText(b._label, armed ? "Bấm lại để bật · tính phí" : JUDGE_LABEL[kind] || kind);
      b.classList.toggle("is-arming", armed);
      b.setAttribute("aria-pressed", String(kind === j.judge_kind));
      b.disabled = !!judgePending || j.alive === false;
      if (judgePending === kind) b.setAttribute("aria-busy", "true");
      else b.removeAttribute("aria-busy");
    });
    const where = j.remote === true ? "qua mạng" : j.remote === false ? "tại chỗ" : "";
    setText(judgeName, j.judge ? `đang dùng ${j.judge}${where ? " · " + where : ""}` : "");

    const sk = j.alive === false ? "down" : j.blocked ? "blocked" : j.judge_kind === "claude" ? "paid" : "";
    if (judgeState.dataset.k !== sk) {
      judgeState.dataset.k = sk;
      judgeState.replaceChildren(
        sk === "down" ? el("span", { class: "badge badge--critical" }, icon("x", 12), "Không trả lời")
          : sk === "blocked" ? el("span", { class: "badge badge--warning", "data-tip": "Mạng tới giám khảo đang bị chặn (tab Sự cố)", "data-tip-pos": "bottom-end" }, icon("alert", 12), "Mạng bị chặn")
            : sk === "paid" ? el("span", { class: "badge badge--warning", "data-tip": "Mỗi lần chấm một bản thử là một lần gọi API Claude có tính phí", "data-tip-pos": "bottom-end" }, icon("alert", 12), "Tính phí")
              : "");
    }

    const keys = new Set([...Object.keys(j.eval || {}), ...Object.keys(j.decided || {}), ...Object.keys(j.errors || {})]);
    const items = [...keys].map(Number).filter((v) => v > 0).sort((a, b) => b - a).slice(0, 4).map((v) => ({
      v, ev: (j.eval || {})[v], dec: (j.decided || {})[v], error: (j.errors || {})[v],
    }));
    syncList(vdList, items, "v", renderVerdict, (row, item) => updateVerdict(row, item, raft));
    show(vdNone, !items.length);
    paintPairs(raft, j);
  }

  async function ask() {
    const q = askInput.value.trim();
    if (!q) { askInput.focus(); return; }
    if (asking) return;
    asking = true;
    askBtn.disabled = true;
    setText(askLabel, "Đang hỏi…");
    const res = await api.post("ask", { question: q });
    asking = false;
    if (!alive) return;
    askBtn.disabled = false;
    setText(askLabel, "Hỏi");
    if (!res) return;
    const raft = (last && last.raft) || {};
    const list = Array.isArray(res.replies) ? res.replies : [];
    replies.replaceChildren(...list.map((r) => el("li", { class: "list-row rl-reply" },
      el("div", { class: "rl-reply-head" },
        el("strong", null, r.room ? `Phòng ${r.room}` : "—"),
        r.version ? vchip(r.version, versionName(raft, r.version)) : null,
        el("span", { class: "rl-reply-meta" },
          [r.served_by, r.gateway, isIdx(r.raft_index) ? `#${r.raft_index}` : ""].filter(Boolean).join(" · "))),
      r.error
        ? el("div", { class: "rl-reply-err" }, icon("alert", 14), el("span", null, String(r.error)))
        : el("div", { class: "rl-reply-text" }, r.answer ?? ""))));
    if (!list.length) replies.replaceChildren(el("li", { class: "list-row rl-none" }, "Không có câu trả lời."));
  }

  /* ---------------------------------------------------------------- layout */
  container.append(
    el("header", { class: "view-header" }, el("h1", ctx.title || "Phát hành")),
    pipeCard,
    el("div", { class: "rl-lower" }, txCard, judgeCard));

  return {
    update(frame) {
      if (!alive || !frame) return;
      last = frame;
      const raft = frame.raft || {};
      const facts = raftFacts(raft);
      observe(raft, facts);
      const s = frame.scene || {};
      const log = s.log || [];
      const lk = `${s.n}@${s.started}|${log.length}|${log.length ? log[log.length - 1].t : ""}`;
      if (lk !== logKey) {
        logKey = lk;
        learnFromLog(raft, s);
      }
      paintPipeline(raft, facts);
      paintTx(raft);
      paintJudge(frame);
      firstPaint = false;
    },
    unmount() {
      alive = false;
      disarm();
    },
  };
}
