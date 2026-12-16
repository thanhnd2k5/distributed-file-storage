/**
 * FleetCast dashboard shell: hash router + top bar.
 *
 * Routes are "#/<route>[?query]". Each view lives in js/views/<route>.js and exports
 *   mount(container, ctx) → { update(frame), unmount() }
 * container is the view's <section class="view v-<route>"> (empty); ctx is
 *   { route, title, params: URLSearchParams (from "?…" in the hash), navigate(route), getFrame }.
 * The router calls update(frame) once right after mount (when a frame exists) and then on every
 * new frame, only for the mounted view. A view that is missing or fails to load shows
 * "Đang xây dựng" instead of breaking the app.
 */
import { start, subscribe, getFrame, connection, versionColor, setText, el, icon, flash, toast } from "./core.js";

const ROUTES = new Map([
  ["admin", "Quản trị phát hành"],
  ["system", "Hệ thống"],
  ["overview", "Tổng quan"],
  ["demo", "Demo"],
  ["releases", "Phát hành"],
  ["upload", "Tải lên"],
  ["invariants", "Bất biến"],
  ["faults", "Sự cố"],
  ["bandwidth", "Băng thông"],
  ["logs", "Nhật ký"],
]);
const DEFAULT_ROUTE = "overview";

const $ = (id) => document.getElementById(id);
const viewHost = $("view");
const navItems = [...document.querySelectorAll(".nav-item[data-route]")];

/* ----------------------------------------------------------------- router */

let current = null;  // { key, route, view }
let navToken = 0;
let lastViewError = "";

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, "");
  const q = raw.indexOf("?");
  const path = q < 0 ? raw : raw.slice(0, q);
  const query = q < 0 ? "" : raw.slice(q + 1);
  const route = path.split("/")[0];
  return { route, query, key: route + (query ? "?" + query : "") };
}

function navigate(route) {
  location.hash = "#/" + String(route).replace(/^#?\/?/, "");
}

function markNav(route) {
  for (const a of navItems) {
    const on = a.dataset.route === route;
    a.classList.toggle("active", on);
    if (on) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
}

async function route() {
  let { route: name, query, key } = parseHash();
  if (!ROUTES.has(name)) {
    name = DEFAULT_ROUTE;
    query = "";
    key = DEFAULT_ROUTE;
    history.replaceState(null, "", "#/" + DEFAULT_ROUTE);
  }
  if (current && current.key === key) return;
  const token = ++navToken;
  markNav(name);
  let mod = null;
  try {
    mod = await import(`./views/${name}.js`);
  } catch (err) {
    console.warn(`[fleetcast] view "${name}" is not available yet:`, err && err.message ? err.message : err);
  }
  if (token !== navToken) return;  // the user moved on while it loaded
  show(name, key, query, mod);
}

function show(name, key, query, mod) {
  if (current) {
    try { current.view.unmount?.(); } catch (err) { console.error(`[fleetcast] unmount "${current.route}" failed:`, err); }
    current = null;
  }
  const title = ROUTES.get(name);
  const node = el("section", { class: ["view", "view-enter", "v-" + name], "aria-label": title });
  viewHost.replaceChildren(node);
  viewHost.scrollTop = 0;
  const ctx = { route: name, title, params: new URLSearchParams(query), navigate, getFrame };

  let view = null;
  if (mod && typeof mod.mount === "function") {
    try {
      view = mod.mount(node, ctx) || {};
    } catch (err) {
      console.error(`[fleetcast] mount "${name}" failed:`, err);
      node.replaceChildren();
      view = placeholder(node, title, true);
    }
  } else {
    view = placeholder(node, title, false);
  }
  current = { key, route: name, view };
  lastViewError = "";
  const frame = getFrame();
  if (frame) deliver(frame);
}

function placeholder(node, title, failed) {
  node.append(
    el("header", { class: "view-header" }, el("h1", title)),
    el("div", { class: "card card--hero" },
      el("div", { class: "empty" },
        el("div", { class: "empty-icon" }, icon(failed ? "alert" : "cone", 22)),
        el("div", { class: "empty-title" }, failed ? "Màn hình gặp lỗi" : "Đang xây dựng"),
        el("div", { class: "empty-sub" }, failed ? "Tải lại trang để thử lại." : "Màn hình này sắp có."))));
  return { update() {}, unmount() {} };
}

function deliver(frame) {
  if (!current || typeof current.view.update !== "function") return;
  try {
    current.view.update(frame);
  } catch (err) {
    const k = current.route + ":" + (err && err.message);
    if (k !== lastViewError) {
      lastViewError = k;
      console.error(`[fleetcast] view "${current.route}" update failed:`, err);
    }
  }
}

/* ---------------------------------------------------------------- top bar */

const tb = {
  mode: $("tb-mode"),
  scene: $("tb-scene"),
  sceneText: $("tb-scene").querySelector(".chip-text"),
  version: $("tb-version"),
  versionValue: $("tb-version").querySelector("b"),
  leader: $("tb-leader"),
  leaderText: $("tb-leader").querySelector(".chip-text"),
  conn: $("tb-conn"),
  connDot: $("tb-conn").querySelector(".status-dot"),
  connLabel: $("tb-conn").querySelector(".conn-label"),
  foot: $("sb-foot"),
  invNav: navItems.find((a) => a.dataset.route === "invariants"),
};
const seen = { version: undefined, leader: undefined };

function setData(node, name, value) {
  if (node.dataset[name] !== value) node.dataset[name] = value;
}

function versionLabel(raft, v) {
  if (!v) return "—";
  const row = (raft.versions || []).find((x) => x.version === v);
  return (row && row.label) || "v" + v;
}

function updateTopbar(f) {
  const raft = f.raft || {};
  const scale = f.scale || {};

  // mode badge
  const live = f.mode === "live";
  setText(tb.mode, live ? "Thật" : "Mô phỏng");
  tb.mode.classList.toggle("badge--accent", live);
  setData(tb.mode, "tip", live
    ? "Cụm thật: số liệu đọc từ các máy"
    : `Dữ liệu mô phỏng · ${scale.machines ?? "?"} máy · ${scale.rooms ?? "?"} phòng · khối ${scale.chunk_kb ?? "?"} KB`);

  // current version
  const cur = raft.current || 0;
  if (seen.version !== cur) {
    tb.version.style.setProperty("--c", versionColor(cur));
    setText(tb.versionValue, versionLabel(raft, cur));
    if (seen.version !== undefined) flash(tb.version);
    seen.version = cur;
  }
  setData(tb.version, "tip", cur
    ? `Bản hiện hành ${versionLabel(raft, cur)} · chốt ở Raft #${raft.current_index}`
    : "Chưa có bản hiện hành");

  // Raft leader
  const leaderKey = raft.leader ? `${raft.leader}|${raft.term}` : "";
  if (seen.leader !== leaderKey) {
    setText(tb.leaderText, raft.leader ? `${raft.leader} · nhiệm kỳ ${raft.term}` : "Chưa có leader");
    tb.leader.classList.toggle("text-warning", !raft.leader);
    setData(tb.leader, "tip", raft.leader
      ? `Leader Raft của kho gốc, nhiệm kỳ ${raft.term}`
      : "Kho gốc đang bầu leader Raft");
    if (seen.leader !== undefined) flash(tb.leader);
    seen.leader = leaderKey;
  }

  // running scene
  const scene = f.scene || {};
  const running = scene.status === "running" && !!scene.n;
  if (tb.scene.hidden !== !running) tb.scene.hidden = !running;
  if (running) {
    setText(tb.sceneText, `Cảnh ${scene.n} · ${scene.title || ""}`);
    setData(tb.scene, "tip", scene.say || "Đang chạy");
  }

  // invariant alert dot on the "Bất biến" tab
  const failing = ((f.invariants && f.invariants.items) || []).filter((it) => it.state === "fail").map((it) => it.id);
  let dot = tb.invNav.querySelector(".nav-dot");
  if (failing.length && !dot) {
    dot = el("span", { class: "nav-dot", role: "img" });
    tb.invNav.append(dot);
  } else if (!failing.length && dot) {
    dot.remove();
    dot = null;
  }
  if (dot) {
    const label = "Vi phạm: " + failing.join(", ");
    if (dot.getAttribute("aria-label") !== label) {
      dot.setAttribute("aria-label", label);
      dot.title = label;
    }
  }

  // sidebar footer: scale
  setText(tb.foot, scale.machines ? `${scale.machines} máy · ${scale.rooms} phòng · khối ${scale.chunk_kb} KB` : "");
}

const CONN = {
  connecting: { tone: "warning", label: "Đang kết nối", tip: "Đang mở kết nối trực tiếp" },
  live: { tone: "good", label: "Trực tiếp", tip: "Nhận dữ liệu trực tiếp, 5 lần mỗi giây" },
  polling: { tone: "warning", label: "Dự phòng", tip: "Mất kết nối trực tiếp; đang hỏi máy chủ mỗi giây" },
  offline: { tone: "critical", label: "Mất kết nối", tip: "Không liên lạc được máy chủ; đang thử lại" },
};

function updateConnection(state) {
  const c = CONN[state] || CONN.connecting;
  tb.connDot.className = `status-dot status-dot--${c.tone}${state === "live" ? "" : " is-pulsing"}`;
  setText(tb.connLabel, c.label);
  setData(tb.conn, "tip", c.tip);
  document.body.dataset.conn = state;
}

/* ------------------------------------------------------------------ start */

function onFrame(frame) {
  updateTopbar(frame);
  deliver(frame);
}

connection.subscribe(updateConnection);
subscribe(onFrame);
start();
window.addEventListener("hashchange", route);
route();


/* "Hiệu ứng" toggle: full motion by default; the map re-reads <html data-motion> on every update. */
{
  const button = document.getElementById("tb-motion");
  const show = () => button && button.setAttribute("aria-pressed",
    String(document.documentElement.dataset.motion !== "reduced"));
  if (button) {
    button.addEventListener("click", () => {
      const next = document.documentElement.dataset.motion === "reduced" ? "full" : "reduced";
      document.documentElement.dataset.motion = next;
      try { localStorage.setItem("fc-motion", next); } catch { /* private mode */ }
      show();
      toast(next === "full" ? "Đã bật hiệu ứng" : "Đã tắt hiệu ứng", "info");
    });
    show();
  }
}
