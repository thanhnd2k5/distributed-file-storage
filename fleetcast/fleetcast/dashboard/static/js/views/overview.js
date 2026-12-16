/**
 * "Tổng quan": hero card with the animated fleet map (js/topology.js, view mode) and a legend,
 * then 4 KPI tiles: current version, Raft leader · term, origin copies of the newest version,
 * invariants passing. The map is imported dynamically: if it fails, the hero shows an empty
 * state and the KPIs keep working.
 */
import {
  el, icon, versionColor, fmt, countUp, setText, flash, injectCSS, syncList, getFrame, VERSION_STATE_VI,
} from "../core.js";

injectCSS("overview", `
.v-overview { gap: 16px; }
.v-overview .ov-hero > .card-body { display: flex; flex-direction: column; gap: 12px; padding: 8px 8px 12px; }
.v-overview .ov-legend { padding: 0 8px; }
.v-overview .ov-legend-versions { display: contents; }
.v-overview .ov-sim { margin-left: auto; }
.v-overview .legend-item.is-dead > span:last-child { text-decoration: line-through; color: var(--text-3); }
.v-overview .ov-value { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.v-overview .ov-part { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.v-overview .kpi-sub .swatch { width: 8px; height: 8px; border-radius: 2px; }
.v-overview .map-host > .empty { height: 100%; }
.v-overview .ov-crown, .v-overview .ov-star { color: var(--text); }
.v-overview .ov-off { --c: var(--raised); border-radius: 50%; box-shadow: inset 0 0 0 1px var(--border-hover); }
`);

const show = (node, on) => { if (node.hidden === on) node.hidden = !on; };
const dot = () => el("span", { class: "faint", "aria-hidden": "true" }, "·");

function versionName(raft, v) {
  const row = ((raft && raft.versions) || []).find((x) => x.version === v);
  return (row && row.label) || "v" + v;
}

function tile({ label, href, tip }) {
  const value = el("span", { class: "ov-value" });
  const unit = el("span", { class: "kpi-unit" });
  const sub = el("div", { class: "kpi-sub" });
  const root = el("a", { class: "kpi", href, "data-tip": tip },
    el("div", { class: "kpi-label" }, label),
    el("div", { class: "kpi-value" }, value, unit),
    sub);
  return { root, value, unit, sub };
}

/* Legend glyphs mirror js/topology.js: white crown = Raft leader, white star badge = room leader,
   hollow disc = machine off. */
function glyph(name, label, cls) {
  const svg = icon(name, 14);
  svg.classList.add(cls);
  return el("span", { class: "legend-item" }, svg, label);
}

/** Mount the overview into container; returns { update(frame), unmount() }. */
export function mount(container, ctx = {}) {
  let alive = true;
  let topo = null;
  let topoErrorLogged = false;
  let last = null;
  let legendKey = null;
  let invKey = "";
  const seen = { version: undefined, leader: undefined };

  /* ---- hero: map + legend */
  const mapHost = el("div", { class: "map-host" });
  const mapFrame = el("div", { class: "map-frame" }, mapHost);
  const legendVersions = el("span", { class: "ov-legend-versions" });
  const legendSep = el("span", { class: "legend-sep", "aria-hidden": "true", hidden: true });
  const simNote = el("span", { class: "sim-note ov-sim", hidden: true }, icon("flask", 12), "Dữ liệu mô phỏng");
  const legend = el("div", { class: "legend ov-legend" },
    legendVersions, legendSep,
    glyph("crown", "leader Raft", "ov-crown"), glyph("star", "trưởng phòng", "ov-star"),
    el("span", { class: "legend-item" }, el("span", { class: "swatch ov-off", "aria-hidden": "true" }), "máy tắt"),
    simNote);
  const hero = el("section", { class: "card card--hero ov-hero", "aria-label": "Bản đồ đội máy" },
    el("div", { class: "card-body" }, mapFrame, legend));

  /* ---- KPI 1: current version */
  const kVer = tile({
    label: "Bản hiện hành", href: "#/releases",
    tip: "Bản người dùng đang nhận, đã chốt qua Raft",
  });
  const verIdx = el("span", { class: "num" });
  const verIdxPart = el("span", { class: "ov-part" }, el("span", null, "Raft #", verIdx));
  const verNone = el("span", { class: "ov-part" }, "chưa chốt");
  const verTrialSw = el("span", { class: "swatch" });
  const verTrialText = el("span");
  const verTrialDot = dot();
  const verTrial = el("span", { class: "ov-part" }, verTrialSw, verTrialText);
  kVer.sub.append(verIdxPart, verNone, verTrialDot, verTrial);

  /* ---- KPI 2: Raft leader · term */
  const kLead = tile({
    label: "Leader Raft", href: "#/faults",
    tip: "Nút kho gốc đang dẫn Raft; nhiệm kỳ tăng mỗi lần bầu lại",
  });
  const termNum = el("span", { class: "num" });
  const termPart = el("span", { class: "ov-part" }, el("span", null, "nhiệm kỳ ", termNum));
  const electing = el("span", { class: "badge badge--warning" }, icon("alert", 12), "Đang bầu");
  const nodesText = el("span", { class: "num" });
  kLead.sub.append(termPart, electing, dot(), nodesText);

  /* ---- KPI 3: origin copies of the newest version */
  const kCopies = tile({
    label: "Bản gửi từ kho gốc", href: "#/bandwidth",
    tip: "Kho gốc đã gửi phần mới của bản này bao nhiêu lần. Lý tưởng: 1 bản mỗi phòng, phần còn lại các máy tự chia nhau",
  });
  const cpSw = el("span", { class: "swatch" });
  const cpVer = el("span");
  const cpDetail = el("span");
  const cpPart = el("span", { class: "ov-part" }, cpSw, cpVer, dot(), cpDetail);
  const cpNone = el("span", { class: "ov-part" }, "chưa phát hành");
  kCopies.sub.append(cpPart, cpNone);

  /* ---- KPI 4: invariants passing */
  const kInv = tile({
    label: "Bất biến đạt", href: "#/invariants",
    tip: "8 bất biến I1–I8 được kiểm trực tiếp trên sự kiện của cả đội máy",
  });
  const invBadge = el("span", { class: "badge" });
  kInv.sub.append(invBadge);

  const kpis = el("div", { class: "grid grid-4 ov-kpis" }, kVer.root, kLead.root, kCopies.root, kInv.root);

  container.append(
    el("header", { class: "view-header" }, el("h1", ctx.title || "Tổng quan")),
    hero,
    kpis,
  );

  /* ---- map (optional module) */
  function mapUnavailable(err) {
    console.warn("[fleetcast] overview: map unavailable:", err && err.message ? err.message : err);
    if (topo) {
      try { topo.destroy(); } catch { /* ignore */ }
      topo = null;
    }
    mapHost.replaceChildren(el("div", { class: "empty" },
      el("div", { class: "empty-icon" }, icon("broadcast", 22)),
      el("div", { class: "empty-title" }, "Bản đồ chưa sẵn sàng"),
      el("div", { class: "empty-sub" }, "Số liệu bên dưới vẫn cập nhật.")));
  }

  import("../topology.js").then((mod) => {
    if (!alive) return;
    try {
      if (typeof mod.createTopology !== "function") throw new Error("topology.js has no createTopology export");
      topo = mod.createTopology(mapHost, { mode: "view" });
      const frame = last || getFrame();
      if (frame) topo.update(frame);
    } catch (err) {
      mapUnavailable(err);
    }
  }, (err) => {
    if (alive) mapUnavailable(err);
  });

  /* ---- per-frame rendering */
  function renderVersion(raft) {
    const cur = raft.current || 0;
    if (seen.version !== cur) {
      kVer.root.classList.toggle("kpi--colored", !!cur);
      kVer.root.style.setProperty("--c", versionColor(cur));
      setText(kVer.value, cur ? versionName(raft, cur) : "—");
      if (seen.version !== undefined) flash(kVer.root);
      seen.version = cur;
    }
    show(verIdxPart, !!cur);
    show(verNone, !cur);
    if (cur) countUp(verIdx, raft.current_index);
    const trial = raft.trial || 0;
    show(verTrial, !!trial);
    show(verTrialDot, !!trial);
    if (trial) {
      verTrialSw.style.setProperty("--c", versionColor(trial));
      setText(verTrialText, "thử " + versionName(raft, trial));
    }
  }

  function renderLeader(f, raft) {
    const leader = raft.leader || "";
    if (seen.leader !== leader) {
      setText(kLead.value, leader || "—");
      if (seen.leader !== undefined) flash(kLead.root);
      seen.leader = leader;
    }
    show(termPart, !!leader);
    show(electing, !leader);
    if (leader) countUp(termNum, raft.term);
    const origins = f.origins || [];
    setText(nodesText, `${origins.filter((o) => o.alive).length}/${origins.length} nút sống`);
  }

  function renderCopies(f, raft) {
    const copies = (f.bandwidth && f.bandwidth.copies) || [];
    let newest = null;
    for (const c of copies) if (!newest || c.version > newest.version) newest = c;
    show(cpPart, !!newest);
    show(cpNone, !newest);
    if (!newest) {
      countUp(kCopies.value, null);
      setText(kCopies.unit, "");
      return;
    }
    countUp(kCopies.value, newest.copies, { format: (v) => v.toFixed(2) });
    setText(kCopies.unit, "bản");
    const rooms = (f.scale && f.scale.rooms) || (raft.rooms || []).length || 0;
    const perRoom = rooms > 0 && Math.abs(newest.copies - rooms) <= 0.1 * rooms;
    cpSw.style.setProperty("--c", versionColor(newest.version));
    setText(cpVer, newest.label || "v" + newest.version);
    setText(cpDetail, perRoom ? "≈ 1 bản mỗi phòng" : `${fmt.bytes(newest.new_bytes)} mới`);
  }

  function renderInvariants(f) {
    const items = (f.invariants && f.invariants.items) || [];
    const pass = items.filter((it) => it.state === "pass").length;
    const failing = items.filter((it) => it.state === "fail").map((it) => it.id);
    const waiting = items.length - pass - failing.length;
    countUp(kInv.value, pass);
    setText(kInv.unit, `/${items.length || 8}`);
    const tone = failing.length ? "critical" : items.length && !waiting ? "good" : "idle";
    kInv.value.classList.toggle("text-critical", tone === "critical");
    const key = `${tone}|${failing.join(",")}|${waiting}`;
    if (key === invKey) return;
    invKey = key;
    if (tone === "critical") {
      invBadge.className = "badge badge--critical";
      invBadge.replaceChildren(icon("x", 12), "Vi phạm " + failing.join(", "));
    } else if (tone === "good") {
      invBadge.className = "badge badge--good";
      invBadge.replaceChildren(icon("check", 12), "Tất cả đạt");
    } else {
      invBadge.className = "badge";
      invBadge.replaceChildren(items.length ? `${waiting} chờ dữ liệu` : "Chưa kiểm");
    }
  }

  function renderLegend(f, raft) {
    const versions = (raft.versions || []).slice().sort((a, b) => a.version - b.version);
    const key = versions.map((v) => `${v.version}:${v.state}:${v.label}`).join("|");
    if (key !== legendKey) {
      legendKey = key;
      syncList(legendVersions, versions, "version",
        () => el("span", { class: "legend-item" }, el("span", { class: "swatch" }), el("span")),
        (node, v) => {
          node.firstChild.style.setProperty("--c", versionColor(v.version));
          setText(node.lastChild, v.label || "v" + v.version);
          node.title = `${v.label || "v" + v.version}: ${VERSION_STATE_VI[v.state] || v.state}`;
          node.classList.toggle("is-dead", v.state === "dead");
        });
      show(legendSep, versions.length > 0);
    }
    show(simNote, f.mode === "sim");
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
            console.error("[fleetcast] overview: map update failed:", err);
          }
        }
      }
      const raft = frame.raft || {};
      renderVersion(raft);
      renderLeader(frame, raft);
      renderCopies(frame, raft);
      renderInvariants(frame);
      renderLegend(frame, raft);
    },
    unmount() {
      alive = false;
      if (topo) {
        try { topo.destroy(); } catch (err) { console.error("[fleetcast] overview: map destroy failed:", err); }
        topo = null;
      }
    },
  };
}
