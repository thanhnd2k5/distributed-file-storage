/**
 * Release lifecycle read from a live frame, shared by "Hệ thống" (system.js with its toolbar,
 * live/toolbar.js) and "Các phiên bản" (versions.js).
 *
 *   releases(f)        → every version (newest first) with its stage, five-step stepper, verdict and notes
 *   inFlight(list)     → the one release still on its way (Raft allows one at a time) or null
 *   current(list)      → the current release or null
 *   fleetOn(f, v)      → { machines, alive, gateways } running / serving v
 *   remember(v, info)  → keep notes/kind/variant of a release this browser published
 *   act(name, body)    → POST /api/action/{name} with friendly errors → { ok, data, error }
 *
 * Stages: uploaded → trial → judging → approved → barrier → current (→ retired), or revoked.
 */
import { toast } from "../../core.js";

export const STAGE_WORD = {
  uploaded: "Đã tải lên", trial: "Đang thử", judging: "Đang chấm", approved: "Đã duyệt",
  barrier: "Đang chốt", current: "Hiện hành", retired: "Đã thay", revoked: "Đã thu hồi",
};
export const IN_FLIGHT = new Set(["uploaded", "trial", "judging", "approved", "barrier"]);
export const KIND_WORD = { model: "Mô hình", container: "Container", images: "Ảnh", files: "Tệp", data: "Dữ liệu" };
const JUDGING = new Set(["reading", "asking", "judging", "judged", "decided", "no_verdict"]);

/* ------------------------------------------------------------ notes memory */

const NOTES_KEY = "fc-release-notes";
const SEEN_KEY = "fc-release-seen";
const notes = load(NOTES_KEY);
const seen = load(SEEN_KEY);

function load(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function store(key, obj) {
  const keys = Object.keys(obj);
  if (keys.length > 80) for (const k of keys.slice(0, keys.length - 80)) delete obj[k];
  try { localStorage.setItem(key, JSON.stringify(obj)); } catch { /* private mode */ }
}

/** Remember what this browser knows about a release it published ({notes, kind, variant}). */
export function remember(v, info, index = 0) {
  if (!v) return;
  const k = index ? `${v}@${index}` : `${v}@?`;
  notes[k] = Object.assign({}, notes[k] || {}, info);
  store(NOTES_KEY, notes);
}

function notesFor(f, v, index) {
  const list = Array.isArray(f.releases) ? f.releases : [];
  const fromFrame = list.find((r) => r && Number(r.version) === v);
  const staging = f.upload_staging || (f.upload && "last" in f.upload ? f.upload : null);
  const up = staging && staging.last;
  const fromUpload = up && up.version === v && (!up.raft_index || !index || up.raft_index === index) ? up : null;
  const mine = notes[`${v}@${index}`] || notes[`${v}@?`] || null;
  if (mine && !notes[`${v}@${index}`] && index) {  // pin a fresh publish to its Raft index
    notes[`${v}@${index}`] = mine;
    delete notes[`${v}@?`];
    store(NOTES_KEY, notes);
  }
  const src = fromFrame || fromUpload || mine || {};
  return { notes: String(src.notes || src.note || ""), variant: src.variant || "", source: src };
}

/** Wall-clock ms when this browser first saw version v (created at Raft index). */
function seenAt(v, index) {
  const k = `${v}@${index}`;
  if (!seen[k]) {
    seen[k] = Date.now();
    store(SEEN_KEY, seen);
  }
  return seen[k];
}

/* -------------------------------------------------------------- lifecycle */

function txOf(raft, v) {
  if (raft.open_tx && raft.open_tx.version === v) return raft.open_tx;
  if (raft.last_tx && raft.last_tx.version === v) return raft.last_tx;
  return null;
}

/** Five steps for one release: [{id, title, sub, state: done|active|error|""}]. */
function stepsOf(r, f) {
  const raft = f.raft || {};
  const idx = (n) => (n > 0 ? `#${n}` : "");
  const s = [
    { id: "up", title: "Tải lên", sub: idx(r.index) },
    { id: "trial", title: "Phòng thử", sub: r.trialIndex ? `phòng ${f.trial_group || "A"} · ${idx(r.trialIndex)}` : `phòng ${f.trial_group || "A"}` },
    { id: "judge", title: "Giám khảo", sub: "" },
    { id: "tpc", title: "Rào sẵn sàng", sub: "" },
    { id: "cur", title: "Hiện hành", sub: "" },
  ];
  const dec = r.decided;
  if (dec) s[2].sub = `${dec.verdict === "pass" ? "Đạt" : "Trượt"} ${dec.passed}/${dec.total}`;
  else if (r.manual) s[2].sub = "duyệt tay";
  else if (r.eval && r.eval.stage === "no_verdict") s[2].sub = "chưa có phán quyết";
  else if (r.eval && r.eval.total) s[2].sub = `${r.eval.answered}/${r.eval.total} câu`;
  const tx = r.tx;
  if (tx && tx.state === "started") s[3].sub = `${r.ready}/${tx.participants} đủ khối`;
  else if (tx && tx.state === "commit") s[3].sub = `${tx.participants}/${tx.participants} sẵn sàng`;
  else if (tx && tx.state === "abort") s[3].sub = "huỷ, mở lại";
  if (r.stage === "current") s[4].sub = idx(r.stateIndex);
  else if (r.stage === "retired") s[4].sub = "đã thay";

  if (r.stage === "revoked") {
    const reached = r.decided || r.eval ? 3 : r.trialIndex ? 2 : 1;
    const out = s.slice(0, Math.max(reached, 1));
    out.forEach((x) => { x.state = "done"; });
    if (dec && dec.verdict !== "pass" && out[2]) out[2].state = "error";
    const by = r.death ? (r.death.by === "validator" ? "giám khảo" : r.death.by === "operator" ? "người vận hành" : r.death.by || "") : "";
    out.push({ id: "dead", title: "Thu hồi", sub: [r.death && idx(r.death.index), by].filter(Boolean).join(" · "), state: "error" });
    return out;
  }
  const at = { uploaded: 1, trial: 1, judging: 2, approved: 3, barrier: 3, current: 5, retired: 5 }[r.stage] ?? 0;
  s.forEach((x, i) => { x.state = i < at ? "done" : i === at ? "active" : ""; });
  if (r.stage === "uploaded") s[1].sub = "chờ nạp";
  return s;
}

const trialSeen = new Map();  // "<v>@<create index>" → Raft index of its trial (the frame forgets it later)

function trialIndexOf(raft, v, index, stage) {
  const k = `${v}@${index}`;
  if (raft.trial === v && raft.trial_index > 0) {
    if (trialSeen.size > 64) trialSeen.delete(trialSeen.keys().next().value);
    trialSeen.set(k, raft.trial_index);
  }
  if (trialSeen.has(k)) return trialSeen.get(k);
  // the newest release: the last trial index belongs to it when it came after its upload
  const newest = Math.max(0, ...(raft.versions || []).map((x) => Number(x.version) || 0));
  return v === newest && stage !== "uploaded" && raft.trial_index > index ? raft.trial_index : 0;
}

/** Every version of the fleet, newest first, with what the screens show about it. */
export function releases(f) {
  if (!f) return [];
  const raft = f.raft || {};
  const val = f.validator || {};
  const peers = f.peers || [];
  const out = [];
  for (const row of raft.versions || []) {
    const v = Number(row.version);
    if (!v) continue;
    const death = (raft.deaths || []).find((d) => Number(d.version) === v) || null;
    const ev = (val.eval || {})[v] || null;
    const dec = (val.decided || {})[v] || null;
    const tx = txOf(raft, v);
    const manual = (raft.approvals || []).includes(v) && !dec;
    let stage;
    if (row.state === "dead" || death) stage = "revoked";
    else if (row.state === "current") stage = "current";
    else if (row.state === "retired") stage = "retired";
    else if (row.state === "committing" || (tx && tx.state === "started")) stage = "barrier";
    else if (row.state === "approved") stage = "approved";
    else if (row.state === "trial") stage = ev && JUDGING.has(ev.stage) ? "judging" : "trial";
    else stage = "uploaded";
    const ready = peers.filter((p) => p.alive && (p.progress || {})[v] && p.progress[v][0] >= p.progress[v][1] && p.progress[v][1] > 0).length;
    const info = notesFor(f, v, row.index || 0);
    const r = {
      v, label: row.label || `v${v}`, kind: row.kind || "", state: row.state, stage,
      index: row.index || 0, stateIndex: row.state_index || 0,
      trialIndex: trialIndexOf(raft, v, row.index || 0, stage),
      eval: ev, decided: dec, death, tx, manual, ready,
      notes: info.notes, variant: info.variant, at: seenAt(v, row.index || 0),
      publishedAt: Number(row.published_at) || 0,  // when the dashboard saw it in Raft; 0: before it started
      judge: dec ? dec.judge || "" : "",
      checks: (dec && Array.isArray(dec.checks) && dec.checks.length ? dec.checks : ev && Array.isArray(ev.checks) ? ev.checks : []) || [],
      reason: dec ? String(dec.reason || "") : death ? String(death.reason || "") : "",
      error: String(((val.errors || {})[v]) || ""),
    };
    r.steps = stepsOf(r, f);
    out.push(r);
  }
  out.sort((a, b) => b.v - a.v || b.index - a.index);
  return out;
}

export const inFlight = (list) => list.find((r) => IN_FLIGHT.has(r.stage)) || null;
export const current = (list) => list.find((r) => r.stage === "current") || null;

/** How much of the fleet runs / serves version v. */
export function fleetOn(f, v) {
  const peers = (f && f.peers) || [];
  const alive = peers.filter((p) => p.alive);
  return {
    machines: alive.filter((p) => Number(p.active) === v).length,
    alive: alive.length,
    total: peers.length,
    gateways: ((f && f.gateways) || []).filter((g) => g.alive !== false && Number(g.current) === v).length,
    gatewaysTotal: ((f && f.gateways) || []).length,
  };
}

/**
 * The release lane: one stage per step of release r, each tagged with the component kind that does
 * the work (same kinds as the system diagram), for the lane in an expanded row of "Các phiên bản".
 *   [{ id, kind, name, state: "done"|"active"|"error"|"", value, caption, p }]
 *   kind      operator | app (the trial room runs the assistant) | judge | machine | origin (icons.js kinds)
 *   value     the figure worth reading from the back row ("3/6", "9/12"), or ""
 *   caption   one short line under it
 *   p         0..1 progress of an active stage, or null
 * Revoked releases end with a "Thu hồi" stage (kind "judge" or "operator") in place of the rest.
 * With r = null it returns the five stages, all pending (an empty lane).
 */
export function laneOf(r, f) {
  const room = (f && f.trial_group) || "A";
  const peers = (f && f.peers) || [];
  const base = [
    { id: "up", kind: "operator", name: "Tải lên" },
    { id: "trial", kind: "app", name: `Thử ở phòng ${room}` },
    { id: "judge", kind: "judge", name: "Giám khảo" },
    { id: "tpc", kind: "machine", name: "Rào sẵn sàng" },
    { id: "cur", kind: "origin", name: "Hiện hành" },
  ];
  const blank = { up: "người vận hành gửi bản", trial: "máy phòng thử nạp bản", judge: "chấm câu trả lời", tpc: "mọi máy đủ khối", cur: "chốt qua Raft" };
  if (!r) return base.map((s) => Object.assign(s, { state: "", value: "", caption: blank[s.id], p: null }));

  const v = r.v;
  const complete = (p) => p.alive && (p.progress || {})[v] && p.progress[v][1] > 0 && p.progress[v][0] >= p.progress[v][1];
  const inRoom = peers.filter((p) => p.group === room);
  const roomLoaded = inRoom.filter(complete).length;
  const byId = Object.fromEntries((r.steps || []).map((s) => [s.id, s]));
  const dec = r.decided;
  const ev = r.eval;
  const tx = r.tx;
  const total = peers.length;

  const out = [];
  for (const s of base) {
    const step = byId[s.id];
    if (!step) continue;  // revoked: the stages it never reached
    const st = Object.assign({}, s, { state: step.state || "", value: "", caption: blank[s.id], p: null });
    if (s.id === "up") {
      st.caption = r.index ? `Raft #${r.index}` : "đã gửi";
      if (st.state === "active") st.caption = "đang gửi lên kho gốc";
    } else if (s.id === "trial") {
      if (st.state === "active") {
        st.value = inRoom.length ? `${roomLoaded}/${inRoom.length}` : "";
        st.caption = r.stage === "uploaded" ? "chờ phòng thử nạp" : "máy phòng thử đã nạp";
        st.p = inRoom.length ? roomLoaded / inRoom.length : null;
      } else if (st.state === "done") {
        st.caption = inRoom.length ? `${inRoom.length} máy phòng ${room} đã chạy thử` : "đã chạy thử";
      }
    } else if (s.id === "judge") {
      if (dec) {
        const pass = dec.verdict === "pass";
        st.value = `${dec.passed}/${dec.total}`;
        st.caption = pass ? `Đạt${dec.judge ? `, ${dec.judge}` : ""}` : `Trượt${dec.judge ? `, ${dec.judge}` : ""}`;
        st.verdict = pass ? "pass" : "fail";
        if (st.state === "done" && pass) st.value = "";
        if (st.state === "done" && pass) st.caption = `Đạt ${dec.passed}/${dec.total}`;
      } else if (r.manual) {
        st.caption = "duyệt tay, bỏ qua chấm";
      } else if (ev && ev.stage === "no_verdict") {
        st.caption = "chưa có phán quyết";
      } else if (st.state === "active") {
        st.value = ev && ev.total ? `${ev.answered}/${ev.total}` : "";
        st.caption = ev && ev.total ? "câu đã chấm" : "chờ câu trả lời";
        st.p = ev && ev.total ? ev.answered / ev.total : null;
      }
    } else if (s.id === "tpc") {
      const n = tx && tx.participants ? tx.participants : total;
      if (st.state === "active") {
        const ready = tx && tx.state === "commit" ? n : r.ready;
        st.value = n ? `${ready}/${n}` : "";
        st.caption = tx && tx.state === "abort" ? "huỷ, đang mở lại" : "máy đủ khối, sẵn sàng";
        st.p = n ? ready / n : null;
      } else if (st.state === "done") {
        st.caption = n ? `${n}/${n} máy sẵn sàng` : "đã qua rào";
      }
    } else if (s.id === "cur") {
      if (r.stage === "current") {
        const on = fleetOn(f, v);
        st.value = `${on.machines}/${on.total}`;
        st.caption = "máy đang chạy";
        st.p = on.total ? on.machines / on.total : null;
      } else if (r.stage === "retired") {
        st.caption = "đã thay bằng bản mới";
      }
    }
    out.push(st);
  }
  const dead = byId.dead;
  if (dead) {
    const by = r.death && r.death.by === "operator" ? "operator" : "judge";
    out.push({
      id: "dead", kind: by, name: "Thu hồi", state: "error", value: "", p: null,
      caption: by === "operator" ? "người vận hành thu hồi" : "khách hàng không nhận bản này",
    });
  }
  return out;
}

/** "v3 tải lên #29 → thử ở phòng A → Đạt 6/6 → rào 12/12 → chốt #31" as parts [{text, tone, done}]. */
export function storyLine(r, f) {
  if (!r) return [];
  const parts = [{ text: `tải lên #${r.index}`, done: true }];
  const trialDone = r.stage !== "uploaded";
  parts.push({ text: `thử ở phòng ${(f && f.trial_group) || "A"}`, done: trialDone, active: r.stage === "trial" || r.stage === "uploaded" });
  if (r.decided) parts.push({ text: `${r.decided.verdict === "pass" ? "Đạt" : "Trượt"} ${r.decided.passed}/${r.decided.total}`, done: true, tone: r.decided.verdict === "pass" ? "good" : "critical" });
  else if (r.manual) parts.push({ text: "duyệt tay", done: true });
  else parts.push({ text: r.eval && r.eval.total ? `chấm ${r.eval.answered}/${r.eval.total}` : "chấm", active: r.stage === "judging" });
  if (r.stage === "revoked") {
    parts.push({ text: `thu hồi${r.death && r.death.index ? ` #${r.death.index}` : ""}`, done: true, tone: "critical" });
    return parts;
  }
  const tx = r.tx;
  if (tx && tx.state === "commit") parts.push({ text: `rào ${tx.participants}/${tx.participants}`, done: true });
  else if (tx && tx.state === "started") parts.push({ text: `rào ${r.ready}/${tx.participants}`, active: true });
  else parts.push({ text: "rào", active: r.stage === "approved" });
  if (r.stage === "current" || r.stage === "retired") parts.push({ text: `chốt #${tx && tx.decision_index ? tx.decision_index : r.stateIndex}`, done: true, tone: "good" });
  else parts.push({ text: "chốt" });
  return parts;
}

/* ---------------------------------------------------------------- actions */

function detailOf(data, status) {
  const d = data && data.detail;
  if (typeof d === "string" && d) return d;
  if (Array.isArray(d) && d.length) return d.map((x) => (x && (x.msg || x.message)) || JSON.stringify(x)).join("; ");
  return status ? `Lỗi ${status}` : "Không gửi được tới máy chủ";
}

/** POST a JSON body; → { ok, status, data, error } (no toast). */
export async function postJSON(path, body = {}) {
  try {
    const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const text = await res.text().catch(() => "");
    let data = null;
    try { data = text ? JSON.parse(text) : {}; } catch { data = null; }
    return { ok: res.ok, status: res.status, data, error: res.ok ? "" : detailOf(data, res.status) };
  } catch {
    return { ok: false, status: 0, data: null, error: "Không gửi được tới máy chủ" };
  }
}

/**
 * Run an operator action and toast the outcome. A route or action the server does not have yet gives
 * "Máy chủ chưa hỗ trợ …" instead of a raw 404.
 */
export async function act(name, body, okText, what) {
  const path = name.startsWith("/") ? name : `/api/action/${name}`;
  const r = await postJSON(path, body);
  if (r.ok) {
    if (okText) toast(typeof okText === "function" ? okText(r.data || {}) : okText, "good");
  } else if (r.status === 404 && (/unknown action|not found/i.test(r.error) || !r.data || r.data.detail === "Not Found")) {
    toast(`Máy chủ chưa hỗ trợ ${what || name}`, "warning");
  } else {
    toast(r.error, "critical");
  }
  return r;
}

/* ------------------------------------------------- package upload and pacing */

/**
 * 1 MiB/s: the unit of rateWord ("1 MB/s"); slowBps is the single slow rate of the earlier pace switch (the
 * toolbar now offers the levels of paceOf).
 */
export const SLOW_BPS = 1048576;
export const slowBps = (f) => (f && f.mode === "live" ? 2 * SLOW_BPS : SLOW_BPS);

/** "32 KB/s", "1 MB/s", "2,5 MB/s". */
export function rateWord(bps) {
  if (!(bps > 0)) return "";
  if (bps < SLOW_BPS) return `${Math.round(bps / 1024)} KB/s`;
  const mb = Math.round((bps / SLOW_BPS) * 10) / 10;
  return `${String(mb).replace(".", ",")} MB/s`;
}

/**
 * The presenter's pace levels "Tắt / Chậm / Rất chậm" (frame.pace.levels; without them: 2 MiB/s and 512 KiB/s
 * on the real fleet, 16 KiB/s and 4 KiB/s on the simulator). hop_s: about how long one chunk takes a hop.
 */
function paceLevels(f, p) {
  const given = Array.isArray(p.levels) ? p.levels.filter((x) => x && x.key) : [];
  const chunk = Number(p.chunk_bytes) || 0;
  const hop = (bps) => (chunk && bps ? chunk / bps : 0);
  const fallback = f && f.mode === "live"
    ? [{ key: "slow", label: "Chậm", limit_bps: 2 * SLOW_BPS }, { key: "slower", label: "Rất chậm", limit_bps: SLOW_BPS / 2 }]
    : [{ key: "slow", label: "Chậm", limit_bps: 16384 }, { key: "slower", label: "Rất chậm", limit_bps: 4096 }];
  const list = (given.length ? given : [{ key: "off", label: "Tắt", limit_bps: null }, ...fallback]).map((x) => {
    const bps = Number(x.limit_bps) > 0 ? Number(x.limit_bps) : 0;
    return { key: String(x.key), label: x.label || (bps ? rateWord(bps) : "Tắt"), bps, hop: Number(x.hop_s) > 0 ? Number(x.hop_s) : hop(bps) };
  });
  if (!list.some((x) => !x.bps)) list.unshift({ key: "off", label: "Tắt", bps: 0, hop: 0 });
  return list;
}

/** frame.pace / frame.hold with safe defaults. pace.level: "off" | "slow" | "slower" | "custom" (another rate). */
export function paceOf(f) {
  const p = (f && f.pace) || {};
  const limit = Number(p.limit_bps) > 0 ? Number(p.limit_bps) : 0;
  const levels = paceLevels(f, p);
  const match = levels.find((x) => x.bps === limit);
  const level = typeof p.level === "string" && p.level ? p.level : match ? match.key : limit ? "custom" : "off";
  return { limit, level, levels, known: !!(f && "pace" in f) };
}
export function holdOf(f) {
  const h = (f && f.hold) || {};
  const w = h.waiting && typeof h.waiting === "object" ? h.waiting : null;
  return { on: !!h.on, waiting: w, known: !!(f && "hold" in f) };
}

/** The package upload's progress into the origins (contract shape), or null. */
export function uploadProgress(f) {
  const u = f && f.upload;
  return u && typeof u === "object" && "stage" in u ? u : null;
}

/** POST /api/action/pace {limit_bps}. */
export function setPace(limit) {
  return act("pace", { limit_bps: limit || null }, limit ? `Đã bật chạy chậm, ${rateWord(limit)} mỗi máy` : "Đã tắt chạy chậm", "chạy chậm");
}
/** POST /api/action/hold {on}. */
export function setHold(on) {
  return act("hold", { on: !!on }, on ? "Đã bật dừng sau giám khảo" : "Đã tắt dừng sau giám khảo", "dừng sau giám khảo");
}
/** POST /api/action/continue: release a held verdict. */
export function continueHeld(w) {
  const v = w && w.version ? `v${w.version}` : "bản đang dừng";
  return act("continue", {}, `Đã cho ${v} đi tiếp`, "đi tiếp");
}

/** The one sentence for a held verdict: { title, pass, sub }. */
export function heldWords(w) {
  if (!w) return null;
  const pass = w.verdict === "pass";
  const score = Number.isFinite(Number(w.total)) && Number(w.total) > 0 ? ` ${w.passed}/${w.total}` : "";
  return {
    pass,
    title: `Giám khảo chấm v${w.version} ${pass ? "đạt" : "trượt"}${score}`,
    sub: pass ? "Hệ thống đang dừng để trình bày. Bấm Tiếp để chia khối cho cả đội máy."
      : "Hệ thống đang dừng để trình bày. Bấm Tiếp để thu hồi bản này.",
  };
}

/**
 * POST /api/upload/package (multipart: file, notes) with upload progress.
 * onProgress(sent, total) while the browser sends; resolves { ok, status, data, error }.
 */
export function uploadPackage(file, notes, onProgress) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/upload/package");
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded, e.total); };
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { data = null; }
      const ok = xhr.status >= 200 && xhr.status < 300 && !(data && data.ok === false);
      let error = "";
      if (!ok) {
        const e = data && data.error;
        error = (e && (e.message || e.code)) || detailOf(data, xhr.status);
        if (xhr.status === 404 || xhr.status === 405) error = "Máy chủ chưa hỗ trợ tải gói .zip (POST /api/upload/package).";
      }
      resolve({ ok, status: xhr.status, data, error });
    };
    xhr.onerror = () => resolve({ ok: false, status: 0, data: null, error: "Không gửi được tới máy chủ" });
    const form = new FormData();
    form.append("file", file, file.name);
    if (notes) form.append("notes", notes);
    xhr.send(form);
  });
}
