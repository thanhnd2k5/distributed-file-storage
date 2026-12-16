/**
 * Demo data: the scene story (GET /api/story) kept at module level, card states folded beat by beat,
 * and the same card states read from a live frame (before a story exists).
 *
 * Story contract (fleetcast/dashboard/story.py):
 *   { id, n, title, status, now, rev,
 *     topology: { origins[], rooms: [{ id, trial, machines: [{ id, app }] }], gateways[], validator, trial,
 *                 publisher, judge },
 *     initial: { node: state },
 *     beats: [{ k, t0, t1, ph, title, why, step, waves, focus[], changes: { node: patch },
 *               messages: [{ id, from, to[], label, mk, w, v?, n? }] }],
 *     steps: [{ k, t, head, text }], index: { node: [[k, t, text]] } }
 * A patch shallow-merges into the node's state; `_reset: true` replaces it.
 */

/* ------------------------------------------------------------- story store */

export const STORY = { id: null, rev: -1, status: "", data: null, busy: false, lastAt: 0, missing: false, version: 0, onChange: null };

/** Fetch /api/story when the frame says the scene moved on (or every ~0.8 s while it runs). */
export function pullStory(f, force = false) {
  const head = f && f.trace;
  if (!head || typeof head !== "object" || STORY.busy || STORY.missing) return;
  const now = performance.now();
  const running = head.status === "running";
  const stale = head.id !== STORY.id || head.status !== STORY.status;
  if (!force && !stale && !(running && now - STORY.lastAt > 800)) return;
  if (!force && now - STORY.lastAt < 250) return;
  STORY.busy = true;
  STORY.lastAt = now;
  fetch("/api/story", { cache: "no-store" })
    .then((res) => {
      if (res.status === 404) STORY.missing = true;
      return res.ok ? res.json() : null;
    })
    .then((data) => {
      if (!data || typeof data !== "object") return;
      const changed = data.id !== STORY.id || data.rev !== STORY.rev || data.status !== STORY.status;
      STORY.id = data.id;
      STORY.rev = data.rev;
      STORY.status = data.status;
      if (!changed && STORY.data) return;
      STORY.data = data;
      STORY.version += 1;
      if (STORY.onChange) STORY.onChange();
    })
    .catch(() => { /* the next frame retries */ })
    .finally(() => { STORY.busy = false; });
}

/* ------------------------------------------------------------ card states */

export function applyPatch(state, patch) {
  if (!patch) return state;
  if (patch._reset) {
    const out = Object.assign({}, patch);
    delete out._reset;
    return out;
  }
  return Object.assign({}, state, patch);
}

/** states[k] = every node's state after beat k (states[0] = the scene's start). Cached per story. */
export function foldStates(story) {
  const out = [Object.assign({}, story.initial || {})];
  let cur = out[0];
  for (const beat of story.beats || []) {
    const next = Object.assign({}, cur);
    for (const [node, patch] of Object.entries(beat.changes || {})) next[node] = applyPatch(next[node] || {}, patch);
    out.push(next);
    cur = next;
  }
  return out;
}

/** Topology from a live frame (the same shape as the story's). */
export function topologyFromFrame(f) {
  const rooms = new Map();
  for (const p of (f && f.peers) || []) {
    if (!p || !p.id) continue;
    if (!rooms.has(p.group)) rooms.set(p.group, []);
    rooms.get(p.group).push({ id: p.id, app: !!p.app });
  }
  const trial = (f && f.trial_group) || "";
  return {
    origins: ((f && f.origins) || []).map((o) => o.id),
    rooms: [...rooms.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))
      .map(([id, machines]) => ({ id, trial: id === trial, machines })),
    gateways: ((f && f.gateways) || []).map((g) => g.id),
    validator: (f && f.validator && f.validator.id) || "validator",
    trial, publisher: "publisher", judge: "judge",
  };
}

/** Card states read from a frame (the same fields as story.snapshot_from_frame, plus kinds). */
export function statesFromFrame(f, topo) {
  const out = {};
  const raft = (f && f.raft) || {};
  const leaders = {};
  for (const r of raft.rooms || []) leaders[r.room] = r.leader;
  const trial = Number(raft.trial) || 0;
  for (const o of (f && f.origins) || []) {
    const alive = !!o.alive;
    out[o.id] = { kind: "origin", role: alive ? o.role : "down", term: o.term || 0, commit: o.commit || 0, off: !alive, entry: "", last: "" };
  }
  for (const p of (f && f.peers) || []) {
    const active = Number(p.active) || 0;
    const dead = (p.dead || []).map(Number);
    let dl = null;
    const prog = p.progress || {};
    for (const key of Object.keys(prog).sort((a, b) => Number(b) - Number(a))) {
      const [have, total] = prog[key] || [0, 0];
      if (Number(key) > active && !dead.includes(Number(key)) && have < total) {
        dl = { v: Number(key), have, total };
        break;
      }
    }
    const loaded = (p.loaded || []).map(Number);
    out[p.id] = {
      kind: "peer", room: p.group, app: !!p.app, v: active, lead: leaders[p.group] === p.id, follows: p.leader || "",
      dl, tpc: null, off: !p.alive, slow: !!p.slow, stall: !!p.stalled, cut: !!p.cut, quar: !!p.quarantined, dead,
      trial: trial && loaded.includes(trial) && trial !== active ? trial : 0, last: "",
    };
  }
  for (const g of (f && f.gateways) || []) {
    out[g.id] = g.alive === false
      ? { kind: "gateway", off: true, v: 0, trial: 0, replies: 0, by: {}, blocked: 0, last: "" }
      : { kind: "gateway", off: false, v: g.current || 0, trial: g.trial || 0, idx: g.current_index || 0, replies: g.delivered || 0, by: {}, blocked: 0, last: "" };
  }
  const val = (f && f.validator) || {};
  if (topo && topo.validator) out[topo.validator] = { kind: "validator", v: 0, stage: "", off: val.alive === false, last: "" };
  out.judge = { kind: "judge", name: val.judge || "", v: 0, stage: "", verdict: "", last: "" };
  out.publisher = { kind: "publisher", v: 0, sent: 0, stage: "", last: "" };
  return out;
}

/* ------------------------------------------------------------ card words */

const V = (v) => (v ? `v${v}` : "—");

/** Is a 2PC barrier open somewhere (so a machine without a vote is "chưa hỏi")? */
export function openBarrier(states) {
  for (const s of Object.values(states || {})) {
    const st = s && s.tpc && s.tpc.st;
    if (st === "asked" || st === "wait" || st === "ready") return s.tpc.tx;
  }
  return "";
}

/**
 * What a card shows, from a node's state. Fields:
 *   name, sub (small words after the name), chip ({ v, text } version chip | null), right (small text, top right),
 *   l2 ({ text, bar?: { p, v } , strong? }), l3 ({ text, tone } | null), flags ([{ text, tone }]), last.
 */
export function cardView(id, s, ctx) {
  s = s || {};
  const kind = s.kind || ctx.kindOf(id);
  const flags = [];
  if (s.off) flags.push({ text: "tắt", tone: "critical" });
  switch (kind) {
    case "origin": {
      const role = s.off ? "" : s.role === "leader" ? "leader" : s.role === "candidate" ? "ứng cử" : "follower";
      return {
        name: id, sub: role, subStrong: s.role === "leader" && !s.off, chip: null, right: "",
        l2: { text: s.entry && s.entry.length > String(s.commit).length + 1 ? s.entry : `commit ${s.commit ? "#" + s.commit : "—"}`, strong: true },
        l3: { text: s.term ? `nhiệm kỳ ${s.term} · commit #${s.commit || 0}` : "", tone: "", muted: true }, flags, last: s.last || "",
      };
    }
    case "gateway": {
      const by = Object.entries(s.by || {}).filter(([, n]) => n > 0).sort((a, b) => Number(a[0]) - Number(b[0]))
        .map(([v, n]) => `v${v} ${n}`).join(" · ");
      if (s.blocked) flags.push({ text: `chặn lẫn ${s.blocked}`, tone: "warning" });
      return {
        name: id, sub: "", chip: s.off || !s.v ? null : { v: s.v, text: `v${s.v}` }, right: "",
        l2: { text: s.v ? `phục vụ v${s.v} · ${s.replies || 0} câu` : `chưa phục vụ · ${s.replies || 0} câu` },
        l3: s.trial ? { text: `sao chép sang thử v${s.trial}`, tone: "" } : by ? { text: by, tone: "", muted: true } : null,
        flags, last: s.last || "",
      };
    }
    case "validator":
      return {
        name: "Validator", sub: "", chip: s.v ? { v: s.v, text: `v${s.v}` } : null, right: "",
        l2: { text: s.stage || "chờ bản để thử" }, l3: null, flags, last: s.last || "",
      };
    case "judge": {
      const verdict = String(s.verdict || "");
      const tone = verdict.startsWith("ĐẠT") ? "good" : verdict.startsWith("TRƯỢT") ? "critical" : "";
      return {
        name: "Giám khảo", sub: s.name || "", chip: s.v ? { v: s.v, text: `v${s.v}` } : null, right: "",
        l2: { text: s.stage || "chờ validator" }, l3: verdict ? { text: verdict, tone } : null, flags, last: s.last || "",
      };
    }
    case "publisher":
      return {
        name: "Người phát hành", sub: "", chip: s.v ? { v: s.v, text: `v${s.v}` } : null, right: "",
        l2: { text: s.sent ? `đã gửi ${s.sent} bản khối` : "chưa gửi gì" }, l3: s.stage ? { text: s.stage, tone: "" } : null,
        flags, last: s.last || "",
      };
    default: {
      const tags = [];
      if (s.lead) tags.push("★ trưởng phòng");
      if (s.app) tags.push("ứng dụng");
      if (s.cut) flags.push({ text: "bị cắt mạng", tone: "critical" });
      if (s.stall) flags.push({ text: "kẹt tải", tone: "serious" });
      if (s.slow) flags.push({ text: "chậm", tone: "warning" });
      if (s.quar) flags.push({ text: "cách ly", tone: "serious" });
      for (const v of s.dead || []) flags.push({ text: `đã xoá v${v}`, tone: "" });
      let l2;
      if (s.dl && s.dl.total) {
        const full = s.dl.have >= s.dl.total;
        l2 = { text: full ? `đủ v${s.dl.v}, chờ chốt` : `v${s.dl.v} · khối ${s.dl.have}/${s.dl.total}`, bar: { p: s.dl.have / s.dl.total, v: s.dl.v } };
      } else if (s.trial) l2 = { text: `chạy ${V(s.v)} · thử v${s.trial}` };
      else l2 = { text: s.v ? `chạy v${s.v}` : "chưa chạy bản nào", muted: !s.v };
      let l3 = null;
      const t = s.tpc;
      if (t && t.st) {
        if (t.st === "asked") l3 = { text: "rào: được hỏi", tone: "neutral" };
        else if (t.st === "ready") l3 = { text: "rào: SẴN SÀNG", tone: "good" };
        else if (t.st === "wait") l3 = { text: "rào: CHƯA SẴN SÀNG", tone: "warning" };
        else if (t.st === "done") l3 = { text: `rào: đã chốt ${V(t.v)}`, tone: "", muted: true };
        else if (t.st === "abort") l3 = { text: "rào: đã hủy", tone: "critical" };
      } else if (ctx.openTx && !s.off) l3 = { text: "rào: chưa hỏi", tone: "", muted: true };
      return {
        name: id, sub: tags.join(" · "), chip: s.off || !s.v ? null : { v: s.v, text: `v${s.v}` }, right: "",
        l2, l3, flags, last: s.last || "",
      };
    }
  }
}

/** A node's kind from the topology (used when a state has none yet). */
export function kindResolver(topo) {
  const origins = new Set(topo.origins || []);
  const gws = new Set(topo.gateways || []);
  return (id) => {
    if (origins.has(id)) return "origin";
    if (gws.has(id)) return "gateway";
    if (id === topo.validator) return "validator";
    if (id === "judge") return "judge";
    if (id === "publisher") return "publisher";
    return "peer";
  };
}

/** One-line description of a node for the drawer head. */
export function kindWord(kind, s, topo) {
  switch (kind) {
    case "origin": return "Nút kho gốc (Raft)";
    case "gateway": return "Gateway: nhận câu hỏi của người dùng";
    case "validator": return "Validator: hỏi bộ đề, gửi giám khảo, ký phán quyết";
    case "judge": return "Giám khảo";
    case "publisher": return "Người phát hành (operator)";
    default: {
      const room = s && s.room ? `Phòng ${s.room}${topo && topo.trial === s.room ? " (phòng thử)" : ""}` : "Máy";
      return `${room}${s && s.app ? " · máy ứng dụng" : ""}`;
    }
  }
}
