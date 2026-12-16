/**
 * "Sự cố": the fleet map in select mode (js/topology.js) plus a slim action panel on the right.
 * The panel follows the selection: a machine (tắt / bật lại / làm chậm / kẹt tải), a room
 * (cắt đôi / nối lại / làm hỏng khối), an origin node or gateway (tắt / bật lại), the validator
 * (state only). The "Toàn cụm" group is always shown: kill the Raft leader, block / unblock the
 * judge, roll back, revoke. Every action is POST /api/action/<name>; the result goes to a toast.
 * Live mode disables what the backend only does in sim mode (kill, restart, stall, kill_raft_leader,
 * rollback, revoke); slow, split, heal, corrupt and block_judge also work on a live cluster.
 * Click the selected item again, press Esc or use the × to clear the selection.
 */
import { el, icon, api, toast, setText, syncList, injectCSS, versionColor, getFrame } from "../core.js";

injectCSS("faults", `
.v-faults .fx-body {
  flex: 1 1 auto; display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 16px;
  min-height: 470px;
}
.v-faults .fx-map > .card-body { display: flex; flex-direction: column; padding: 8px; }
.v-faults .map-host > .empty { height: 100%; }
.v-faults .fx-panel > .card-body { display: flex; flex-direction: column; gap: 14px; padding: 16px; }
.v-faults .fx-head { display: flex; align-items: center; gap: 12px; min-width: 0; }
.v-faults .fx-head-icon {
  display: grid; place-items: center; width: 32px; height: 32px; flex: none;
  border-radius: var(--r-ctl); background: var(--raised); border: 1px solid var(--border); color: var(--text-2);
}
.v-faults .fx-head-icon svg { width: 16px; height: 16px; }
.v-faults .fx-head-text { display: flex; flex-direction: column; min-width: 0; flex: 1 1 auto; }
.v-faults .fx-name { font-size: var(--fs-lg); font-weight: 600; line-height: var(--lh-lg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.v-faults .fx-sub { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.v-faults .fx-flags { display: flex; flex-wrap: wrap; gap: 6px; min-height: 0; }
.v-faults .fx-flags .chip { height: 20px; padding: 0 6px; border-radius: var(--r-sm); font-size: var(--fs-sm); }
.v-faults .fx-prog { display: flex; flex-direction: column; gap: 6px; }
.v-faults .fx-prog:empty { display: none; }
.v-faults .fx-prog-row { display: grid; grid-template-columns: 28px minmax(0, 1fr) auto; align-items: center; gap: 8px; font-size: var(--fs-sm); color: var(--text-2); font-variant-numeric: tabular-nums; }
.v-faults .fx-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.v-faults .fx-actions--col { grid-template-columns: minmax(0, 1fr); }
.v-faults .fx-actions .btn { width: 100%; min-width: 0; justify-content: flex-start; }
.v-faults .fx-actions .btn > span { overflow: hidden; text-overflow: ellipsis; }
.v-faults .btn.fx-toggle[aria-pressed="true"] {
  background: var(--warning-soft); border-color: rgba(251, 179, 21, 0.4); color: var(--warning);
}
.v-faults .btn.fx-toggle[aria-pressed="true"]:hover { border-color: rgba(251, 179, 21, 0.65); }
.v-faults .fx-hint { flex: 0 0 auto; min-height: 150px; padding: 20px 8px; }
.v-faults .fx-hint .empty-title { font-size: var(--fs-md); font-weight: 400; color: var(--text-2); }
.v-faults .fx-group-title {
  display: flex; align-items: center; gap: 6px;
  font-size: var(--fs-md); line-height: var(--lh-md); font-weight: 500; color: var(--text-2);
}
.v-faults .fx-cluster { display: flex; flex-direction: column; gap: 8px; margin-top: auto; padding-top: 16px; border-top: 1px solid var(--border); }
.v-faults .fx-live { font-size: var(--fs-sm); color: var(--text-3); display: flex; gap: 6px; align-items: flex-start; }
.v-faults .fx-live svg { width: 14px; height: 14px; margin-top: 1px; }
@media (max-width: 900px) {
  .v-faults .fx-body { grid-template-columns: minmax(0, 1fr); }
  .v-faults .fx-map { min-height: 420px; }
}
`);

const show = (node, on) => { if (node.hidden === on) node.hidden = !on; };
const setDisabled = (b, on) => { if (b.disabled !== on) b.disabled = on; };
/* Hide a row of badges when every badge in it is hidden (no empty gap in the stack). */
const fitRow = (row) => show(row, [...row.children].some((c) => !c.hidden));

/* A button whose label and icon may change (toggles); tipPos "bottom-end" keeps right-column tips on screen. */
function makeButton(label, iconName, opts = {}) {
  const ico = el("span", { style: "display:contents" }, icon(iconName, 16));
  const text = el("span", null, label);
  const node = el("button", {
    class: ["btn", opts.danger && "btn--danger", opts.toggle && "fx-toggle"],
    type: "button",
    "data-tip": opts.tip,
    "data-tip-pos": opts.tipPos,
    "aria-pressed": opts.toggle ? "false" : null,
  }, ico, text);
  const b = { node, ico, text, iconName, label };
  b.set = (nextLabel, nextIcon) => {
    if (nextLabel !== b.label) { b.label = nextLabel; setText(text, nextLabel); }
    if (nextIcon && nextIcon !== b.iconName) { b.iconName = nextIcon; ico.replaceChildren(icon(nextIcon, 16)); }
  };
  b.press = (on) => {
    const v = on ? "true" : "false";
    if (node.getAttribute("aria-pressed") !== v) node.setAttribute("aria-pressed", v);
  };
  return b;
}

function badge(cls, iconName, label) {
  return el("span", { class: "badge " + cls, hidden: true }, icon(iconName, 12), label);
}

function versionChip() {
  const dot = el("span", { class: "chip-dot" });
  const value = el("b");
  const node = el("span", { class: "chip chip--version" }, dot, value);
  return {
    node,
    set(v, label) {
      node.style.setProperty("--c", versionColor(v));
      setText(value, v ? label || "v" + v : "chưa có bản");
    },
  };
}

function versionLabel(f, v) {
  const row = (((f && f.raft) || {}).versions || []).find((x) => x.version === v);
  return (row && row.label) || (v ? "v" + v : "—");
}

/** Mount the faults view into container; returns { update(frame), unmount() }. */
export function mount(container, ctx = {}) {
  let alive = true;
  let topo = null;
  let topoErrorLogged = false;
  let last = null;
  let sel = null;  // { type: "peer" | "room" | "origin" | "gateway" | "validator", id }
  const busy = new Set();  // buttons with a request in flight

  /* ---- map */
  const mapHost = el("div", { class: "map-host" });
  const mapCard = el("section", { class: "card fx-map", "aria-label": "Bản đồ đội máy, bấm để chọn" },
    el("div", { class: "card-body" }, el("div", { class: "map-frame" }, mapHost)));

  /* ---- panel: selection head */
  const headIcon = el("span", { class: "fx-head-icon", "aria-hidden": "true" });
  const headName = el("div", { class: "fx-name" });
  const headSub = el("div", { class: "fx-sub" });
  const clearBtn = el("button", {
    class: "btn btn--ghost btn--sm btn--icon", type: "button", "aria-label": "Bỏ chọn",
    "data-tip": "Bỏ chọn (Esc)", "data-tip-pos": "bottom-end", onclick: () => select(null),
  }, icon("x", 14));
  const head = el("div", { class: "fx-head" }, headIcon, el("div", { class: "fx-head-text" }, headName, headSub), clearBtn);
  let headIconName = "";

  /* ---- peer section */
  const pVer = versionChip();
  const pFlags = {
    off: badge("badge--critical", "nodeOff", "Đã tắt"),
    slow: badge("badge--warning", "slow", "Chậm"),
    stalled: badge("badge--warning", "pause", "Kẹt tải"),
    cut: badge("badge--serious", "scissors", "Bị cắt mạng"),
    quarantined: badge("badge--critical", "lock", "Cách ly"),
  };
  const pProg = el("div", { class: "fx-prog" });
  const pKill = makeButton("Tắt", "power", { danger: true, tip: "Tắt máy, giữ nguyên ổ đĩa" });
  const pRestart = makeButton("Bật lại", "refresh", { tip: "Bật lại máy với ổ đĩa cũ", tipPos: "bottom-end" });
  const pSlow = makeButton("Làm chậm", "slow", { toggle: true, tip: "Giới hạn tốc độ và thêm độ trễ (giả lập trong code)" });
  const pStall = makeButton("Kẹt tải", "pause", {
    toggle: true, tipPos: "bottom-end", tip: "Máy vẫn sống, vẫn gửi nhịp tim nhưng không tải được khối nào",
  });
  const pRow = el("div", { class: "fx-flags" }, pVer.node, ...Object.values(pFlags));
  const peerSec = el("div", { class: "stack", hidden: true },
    pRow,
    pProg,
    el("div", { class: "fx-actions" }, pKill.node, pRestart.node, pSlow.node, pStall.node));

  /* ---- room section */
  const rFlags = {
    cut: badge("badge--serious", "scissors", "Đang cắt đôi"),
    trial: badge("badge--accent", "flask", "Phòng thử"),
  };
  const rSplit = makeButton("Cắt đôi phòng", "scissors", {
    danger: true, tip: "Nửa đầu phòng không nói chuyện được với nửa sau (bảng chặn trong code)",
  });
  const rHeal = makeButton("Nối lại mạng", "link", { tip: "Gỡ mọi chặn mạng trong đội máy" });
  const rCorrupt = makeButton("Làm hỏng khối", "bug", {
    danger: true, tip: "Khối kế tiếp trưởng phòng gửi đi sẽ hỏng; máy nhận phải băm lại và loại bỏ",
  });
  const rRow = el("div", { class: "fx-flags" }, ...Object.values(rFlags));
  const roomSec = el("div", { class: "stack", hidden: true },
    rRow,
    el("div", { class: "fx-actions fx-actions--col" }, rSplit.node, rHeal.node, rCorrupt.node));

  /* ---- origin / gateway section (same controls) */
  const nVer = versionChip();
  const nFlags = {
    off: badge("badge--critical", "nodeOff", "Đã tắt"),
    leader: badge("badge--accent", "crown", "Leader Raft"),
  };
  const nKill = makeButton("Tắt", "power", { danger: true, tip: "Tắt nút này" });
  const nRestart = makeButton("Bật lại", "refresh", { tip: "Bật lại nút này", tipPos: "bottom-end" });
  const nRow = el("div", { class: "fx-flags" }, nVer.node, ...Object.values(nFlags));
  const nodeSec = el("div", { class: "stack", hidden: true },
    nRow,
    el("div", { class: "fx-actions" }, nKill.node, nRestart.node));

  /* ---- validator section (state only; its network toggle lives in "Toàn cụm") */
  const vFlags = {
    off: badge("badge--critical", "nodeOff", "Đã tắt"),
    on: badge("badge--good", "check", "Đang chạy"),
    blocked: badge("badge--warning", "lock", "Bị chặn mạng"),
  };
  const valSec = el("div", { class: "stack", hidden: true },
    el("div", { class: "fx-flags" }, ...Object.values(vFlags)));

  /* ---- nothing selected */
  const hint = el("div", { class: "empty fx-hint" },
    el("div", { class: "empty-icon" }, icon("machine", 20)),
    el("div", { class: "empty-title" }, "Chọn một máy hoặc phòng trên bản đồ"));

  /* ---- cluster-wide group */
  const cKillLeader = makeButton("Giết leader Raft", "crown", {
    danger: true, tip: "Tắt nút kho gốc đang dẫn Raft; hai nút còn lại bầu leader mới",
  });
  const cJudge = makeButton("Chặn mạng giám khảo", "lock", {
    toggle: true, tip: "Giám khảo không gọi được mô hình chấm; bản thử phải chờ, không được tự duyệt",
  });
  const cRollback = makeButton("Quay lại bản trước", "rollback", {
    tip: "Phát hành bản mới mang tệp của bản trước, ký bằng khóa operator",
  });
  const cRevoke = makeButton("Thu hồi bản đang thử", "flag", {
    danger: true, tip: "Ghi cờ thu hồi vào Raft; mọi máy bỏ bản này",
  });
  const liveNote = el("div", { class: "fx-live", hidden: true }, icon("info", 14),
    el("span", null, "Cụm thật: tắt/bật bằng docker compose, lệnh quản trị qua CLI."));
  const cluster = el("div", { class: "fx-cluster" },
    el("div", { class: "fx-group-title" }, "Toàn cụm"),
    el("div", { class: "fx-actions fx-actions--col" }, cKillLeader.node, cJudge.node, cRollback.node, cRevoke.node),
    liveNote);

  const panel = el("aside", { class: "card fx-panel", "aria-label": "Thao tác" },
    el("div", { class: "card-body" }, head, peerSec, roomSec, nodeSec, valSec, hint, cluster));

  container.append(
    el("header", { class: "view-header" }, el("h1", ctx.title || "Sự cố")),
    el("div", { class: "fx-body" }, mapCard, panel));

  /* ---- actions */
  async function run(b, name, body, done, kind = "info") {
    if (busy.has(b)) return;
    busy.add(b);
    setDisabled(b.node, true);
    try {
      const res = await api.post("action/" + name, body);
      if (res && alive) toast(done(res), typeof kind === "function" ? kind(res) : kind);
    } finally {
      busy.delete(b);
      if (alive) render();
    }
  }

  pKill.node.addEventListener("click", () => {
    const id = sel && sel.id;
    if (id) run(pKill, "kill", { node: id }, () => `Đã tắt ${id}`, "warning");
  });
  pRestart.node.addEventListener("click", () => {
    const id = sel && sel.id;
    if (id) run(pRestart, "restart", { node: id }, () => `Đã bật lại ${id}`, "good");
  });
  pSlow.node.addEventListener("click", () => {
    const p = selectedPeer();
    if (!p) return;
    const on = !p.slow;
    run(pSlow, "slow", { node: p.id, on }, () => (on ? `${p.id} bị làm chậm` : `${p.id} hết chậm`), on ? "warning" : "good");
  });
  pStall.node.addEventListener("click", () => {
    const p = selectedPeer();
    if (!p) return;
    const on = !p.stalled;
    run(pStall, "stall", { node: p.id, on }, () => (on ? `${p.id} bị kẹt tải` : `${p.id} hết kẹt tải`), on ? "warning" : "good");
  });
  rSplit.node.addEventListener("click", () => {
    const room = sel && sel.id;
    if (!room) return;
    run(rSplit, "split", { room }, (d) => {
      const side = Array.isArray(d.side) ? d.side.join(", ") : "";
      const others = Array.isArray(d.others) ? d.others.join(", ") : "";
      return side || others ? `Cắt đôi phòng ${d.room || room}: ${side} | ${others}` : `Đã cắt đôi phòng ${room}`;
    }, "warning");
  });
  rHeal.node.addEventListener("click", () => run(rHeal, "heal", {}, () => "Đã nối lại mạng", "good"));
  rCorrupt.node.addEventListener("click", () => {
    const room = sel && sel.id;
    if (!room) return;
    run(rCorrupt, "corrupt", { room }, (d) => `Khối kế tiếp từ ${d.node || "trưởng phòng " + room} sẽ bị hỏng`, "warning");
  });
  nKill.node.addEventListener("click", () => {
    const id = sel && sel.id;
    if (id) run(nKill, "kill", { node: id }, () => `Đã tắt ${id}`, "warning");
  });
  nRestart.node.addEventListener("click", () => {
    const id = sel && sel.id;
    if (id) run(nRestart, "restart", { node: id }, () => `Đã bật lại ${id}`, "good");
  });
  cKillLeader.node.addEventListener("click", () =>
    run(cKillLeader, "kill_raft_leader", {}, (d) => `Đã tắt leader Raft ${d.node || ""}`.trim(), "warning"));
  cJudge.node.addEventListener("click", () => {
    const blocked = !!(last && last.validator && last.validator.blocked);
    run(cJudge, "block_judge", { blocked: !blocked },
      (d) => ((d.blocked ?? !blocked) ? "Đã chặn mạng giám khảo" : "Đã mở mạng giám khảo"),
      (d) => ((d.blocked ?? !blocked) ? "warning" : "good"));
  });
  cRollback.node.addEventListener("click", () =>
    run(cRollback, "rollback", {},
      (d) => `Quay lại tệp của v${d.to}: phát hành v${d.version} (Raft #${d.raft_index})`, "good"));
  cRevoke.node.addEventListener("click", () =>
    run(cRevoke, "revoke", {}, (d) => `Đã ghi cờ thu hồi v${d.version}`, "warning"));

  /* ---- selection */
  function select(next) {
    sel = next && next.id ? { type: next.type, id: String(next.id) } : null;
    if (topo) {
      try { topo.setSelected(sel ? sel.id : null); } catch { /* map optional */ }
    }
    render();
  }

  function onKey(e) {
    if (e.key === "Escape" && sel && !e.defaultPrevented) select(null);
  }
  document.addEventListener("keydown", onKey);

  function selectedPeer() {
    if (!sel || sel.type !== "peer" || !last) return null;
    return (last.peers || []).find((p) => p.id === sel.id) || null;
  }

  /* ---- map (optional module) */
  function mapUnavailable(err) {
    console.warn("[fleetcast] faults: map unavailable:", err && err.message ? err.message : err);
    if (topo) {
      try { topo.destroy(); } catch { /* ignore */ }
      topo = null;
    }
    mapHost.replaceChildren(el("div", { class: "empty" },
      el("div", { class: "empty-icon" }, icon("broadcast", 22)),
      el("div", { class: "empty-title" }, "Bản đồ chưa sẵn sàng"),
      el("div", { class: "empty-sub" }, "Tải lại trang để thử lại.")));
  }

  import("../topology.js").then((mod) => {
    if (!alive) return;
    try {
      if (typeof mod.createTopology !== "function") throw new Error("topology.js has no createTopology export");
      topo = mod.createTopology(mapHost, { mode: "select" });
      topo.onSelect((hit) => {
        if (!hit || !hit.id) return;
        if (sel && sel.type === hit.type && sel.id === String(hit.id)) select(null);
        else select(hit);
      });
      const frame = last || getFrame();
      if (frame) topo.update(frame);
      if (sel) topo.setSelected(sel.id);
    } catch (err) {
      mapUnavailable(err);
    }
  }, (err) => {
    if (alive) mapUnavailable(err);
  });

  /* ---- rendering */
  function setHead(iconName, name, sub) {
    if (iconName !== headIconName) {
      headIconName = iconName;
      headIcon.replaceChildren(icon(iconName, 20));
    }
    setText(headName, name);
    setText(headSub, sub);
  }

  function renderPeer(f, p, live) {
    const leader = p.leader === p.id;
    setHead("machine", p.id, `Phòng ${p.group || "?"}${leader ? " · trưởng phòng" : ""}`);
    pVer.set(p.active, versionLabel(f, p.active));
    show(pVer.node, !!p.alive);
    show(pFlags.off, !p.alive);
    show(pFlags.slow, !!p.slow);
    show(pFlags.stalled, !!p.stalled);
    show(pFlags.cut, !!p.cut);
    show(pFlags.quarantined, !!p.quarantined);
    fitRow(pRow);

    const inflight = Object.entries(p.progress || {})
      .map(([v, hv]) => ({ v: Number(v), have: Number(hv && hv[0]) || 0, total: Number(hv && hv[1]) || 0 }))
      .filter((x) => x.total > 0 && x.have < x.total)
      .sort((a, b) => a.v - b.v);
    syncList(pProg, p.alive ? inflight : [], (x) => String(x.v),
      () => {
        const bar = el("div", { class: "progress" }, el("span"));
        return el("div", { class: "fx-prog-row" }, el("span", { class: "num" }), bar, el("span", { class: "num" }));
      },
      (row, x) => {
        const [lab, bar, cnt] = row.children;
        setText(lab, versionLabel(f, x.v));
        bar.style.setProperty("--c", versionColor(x.v));
        bar.style.setProperty("--p", String(x.have / x.total));
        setText(cnt, `${x.have}/${x.total}`);
      });

    setDisabled(pKill.node, live || !p.alive || busy.has(pKill));
    setDisabled(pRestart.node, live || !!p.alive || busy.has(pRestart));
    pSlow.press(!!p.slow);
    pSlow.set(p.slow ? "Bỏ chậm" : "Làm chậm");
    setDisabled(pSlow.node, !p.alive || busy.has(pSlow));
    pStall.press(!!p.stalled);
    pStall.set(p.stalled ? "Gỡ kẹt" : "Kẹt tải");
    setDisabled(pStall.node, live || !p.alive || busy.has(pStall));
  }

  function renderRoom(f, room) {
    const peers = (f.peers || []).filter((p) => p.group === room);
    const rr = (((f.raft || {}).rooms) || []).find((r) => r.room === room);
    const leader = (rr && rr.leader) || (peers.find((p) => p.leader) || {}).leader || "";
    const up = peers.filter((p) => p.alive).length;
    setHead("room", `Phòng ${room}`, `${leader ? "trưởng phòng " + leader + " · " : ""}${up}/${peers.length} máy sống`);
    const cut = peers.some((p) => p.cut);
    show(rFlags.cut, cut);
    show(rFlags.trial, String(f.trial_group || "") === room);
    fitRow(rRow);
    setDisabled(rSplit.node, !peers.length || busy.has(rSplit));
    setDisabled(rHeal.node, busy.has(rHeal));
    setDisabled(rCorrupt.node, !leader || busy.has(rCorrupt));
  }

  function renderOrigin(f, o, live) {
    const isLeader = !!o.alive && (o.leader || o.role === "leader");
    const role = !o.alive ? "đã tắt" : isLeader ? "leader" : o.role || "follower";
    setHead("server", o.id, `Kho gốc · ${role}${o.alive && o.term ? " · nhiệm kỳ " + o.term : ""}`);
    show(nVer.node, false);
    show(nFlags.off, !o.alive);
    show(nFlags.leader, isLeader);
    fitRow(nRow);
    setDisabled(nKill.node, live || !o.alive || busy.has(nKill));
    setDisabled(nRestart.node, live || !!o.alive || busy.has(nRestart));
  }

  function renderGateway(f, g, live) {
    setHead("gateway", g.id, "Cổng trả lời người dùng");
    nVer.set(g.current, versionLabel(f, g.current));
    show(nVer.node, !!g.alive);
    show(nFlags.off, g.alive === false);
    show(nFlags.leader, false);
    fitRow(nRow);
    setDisabled(nKill.node, live || !g.alive || busy.has(nKill));
    setDisabled(nRestart.node, live || g.alive !== false || busy.has(nRestart));
  }

  function renderValidator(f) {
    const v = f.validator || {};
    const kind = v.judge_kind === "rules" ? "luật (offline)" : v.judge_kind === "sim" ? "giả lập"
      : v.judge_kind === "claude" ? "Claude" : v.judge_kind || "—";
    setHead("judge", "Giám khảo", `chấm bằng ${kind}`);
    show(vFlags.off, v.alive === false);
    show(vFlags.on, v.alive !== false);
    show(vFlags.blocked, !!v.blocked);
  }

  function renderCluster(f, live) {
    const raft = f.raft || {};
    setDisabled(cKillLeader.node, live || !raft.leader || busy.has(cKillLeader));
    cKillLeader.node.dataset.tip = raft.leader
      ? `Tắt ${raft.leader}, nút đang dẫn Raft; hai nút còn lại bầu leader mới`
      : "Kho gốc đang bầu leader";

    const blocked = !!(f.validator && f.validator.blocked);
    cJudge.press(blocked);
    cJudge.set(blocked ? "Mở mạng giám khảo" : "Chặn mạng giám khảo", blocked ? "unlock" : "lock");
    setDisabled(cJudge.node, busy.has(cJudge));

    const deaths = new Set((raft.deaths || []).map((d) => (d && typeof d === "object" ? d.version : d)));
    const history = Array.isArray(raft.history) ? raft.history : [];
    const earlier = history.filter((v) => v !== raft.current && !deaths.has(v));
    const target = earlier.length ? earlier[earlier.length - 1] : 0;
    cRollback.set(target ? `Quay lại ${versionLabel(f, target)}` : "Quay lại bản trước");
    setDisabled(cRollback.node, live || !target || !raft.leader || busy.has(cRollback));

    const inFlight = (raft.versions || [])
      .filter((v) => ["uploaded", "trial", "approved", "committing"].includes(v.state))
      .map((v) => v.version)
      .sort((a, b) => a - b)[0] || 0;
    cRevoke.set(inFlight ? `Thu hồi ${versionLabel(f, inFlight)}` : "Thu hồi bản đang thử");
    setDisabled(cRevoke.node, live || !inFlight || !raft.leader || busy.has(cRevoke));
    show(liveNote, live);
  }

  function render() {
    const f = last;
    if (!f) return;
    const live = f.mode === "live";
    let item = null;
    if (sel) {
      if (sel.type === "peer") item = (f.peers || []).find((p) => p.id === sel.id);
      else if (sel.type === "origin") item = (f.origins || []).find((o) => o.id === sel.id);
      else if (sel.type === "gateway") item = (f.gateways || []).find((g) => g.id === sel.id);
      else if (sel.type === "room") item = (f.peers || []).some((p) => p.group === sel.id) ? { id: sel.id } : null;
      else if (sel.type === "validator") item = f.validator || null;
    }
    const type = item ? sel.type : null;
    show(head, !!type);
    show(hint, !type);
    show(peerSec, type === "peer");
    show(roomSec, type === "room");
    show(nodeSec, type === "origin" || type === "gateway");
    show(valSec, type === "validator");
    if (type === "peer") renderPeer(f, item, live);
    else if (type === "room") renderRoom(f, sel.id);
    else if (type === "origin") renderOrigin(f, item, live);
    else if (type === "gateway") renderGateway(f, item, live);
    else if (type === "validator") renderValidator(f);
    renderCluster(f, live);
  }

  return {
    update(frame) {
      if (!alive || !frame) return;
      last = frame;
      if (topo) {
        try {
          topo.update(frame);
        } catch (err) {
          if (!topoErrorLogged) {
            topoErrorLogged = true;
            console.error("[fleetcast] faults: map update failed:", err);
          }
        }
      }
      render();
    },
    unmount() {
      alive = false;
      document.removeEventListener("keydown", onKey);
      busy.clear();
      if (topo) {
        try { topo.destroy(); } catch (err) { console.error("[fleetcast] faults: map destroy failed:", err); }
        topo = null;
      }
    },
  };
}
