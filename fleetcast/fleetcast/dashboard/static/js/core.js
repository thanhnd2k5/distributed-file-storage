/**
 * FleetCast dashboard core: live frame store, HTTP helpers, toasts, formatting,
 * DOM helpers and icons. Plain ES module with no dependencies; every view
 * imports what it needs from here.
 *
 * Frames arrive on WS /ws (about 5 per second). While the socket is down the
 * store polls GET /api/state every second and keeps reconnecting with backoff.
 * Subscribers are called at most once per animation frame with the newest frame.
 */

/* ------------------------------------------------------------------ store */

const WS_PATH = "/ws";
const STATE_PATH = "/api/state";
const POLL_MS = 1000;
const BACKOFF_MIN_MS = 500;
const BACKOFF_MAX_MS = 8000;
const STALE_MS = 4000;

let latest = null;
let flushQueued = false;
const frameSubs = new Set();
const connSubs = new Set();
let connState = "connecting";
let started = false;
let ws = null;
let backoff = BACKOFF_MIN_MS;
let reconnectTimer = 0;
let pollTimer = 0;
let pollBusy = false;
let lastMessageAt = 0;
const reported = new Set();

function report(scope, err) {
  const key = scope + ":" + ((err && err.message) || String(err));
  if (reported.has(key)) return;
  reported.add(key);
  console.error(`[fleetcast] ${scope}:`, err);
}

function setConn(state) {
  if (state === connState) return;
  connState = state;
  for (const fn of [...connSubs]) {
    try { fn(state); } catch (err) { report("connection listener", err); }
  }
}

function publish(frame) {
  if (!frame || typeof frame !== "object") return;
  latest = frame;
  if (flushQueued) return;
  flushQueued = true;
  requestAnimationFrame(flush);
}

function flush() {
  flushQueued = false;
  const frame = latest;
  for (const fn of [...frameSubs]) {
    try { fn(frame); } catch (err) { report("frame subscriber", err); }
  }
}

function wsUrl() {
  return (location.protocol === "https:" ? "wss://" : "ws://") + location.host + WS_PATH;
}

function openSocket() {
  clearTimeout(reconnectTimer);
  reconnectTimer = 0;
  if (ws) return;
  let sock;
  try {
    sock = new WebSocket(wsUrl());
  } catch (err) {
    startPolling();
    scheduleReconnect();
    return;
  }
  ws = sock;
  sock.onopen = () => {
    if (ws !== sock) return;
    backoff = BACKOFF_MIN_MS;
    lastMessageAt = Date.now();
    stopPolling();
    setConn("live");
  };
  sock.onmessage = (event) => {
    if (ws !== sock) return;
    lastMessageAt = Date.now();
    let frame;
    try { frame = JSON.parse(event.data); } catch { return; }
    if (connState !== "live") { stopPolling(); setConn("live"); }
    publish(frame);
  };
  sock.onclose = () => { if (ws === sock) dropSocket(); };
  sock.onerror = () => {};  // a close event always follows
}

function dropSocket() {
  const sock = ws;
  ws = null;
  if (sock) {
    sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
    try { sock.close(); } catch { /* already closed */ }
  }
  if (connState === "live") setConn("connecting");
  startPolling();
  scheduleReconnect();
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = backoff * (0.8 + Math.random() * 0.4);
  backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  reconnectTimer = setTimeout(() => { reconnectTimer = 0; openSocket(); }, delay);
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(poll, POLL_MS);
  poll();
}

function stopPolling() {
  clearInterval(pollTimer);
  pollTimer = 0;
}

async function poll() {
  if (pollBusy || connState === "live") return;
  pollBusy = true;
  try {
    const res = await fetch(STATE_PATH, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const frame = await res.json();
    if (connState !== "live") {
      publish(frame);
      setConn("polling");
    }
  } catch {
    if (connState !== "live") setConn("offline");
  } finally {
    pollBusy = false;
  }
}

function checkStale() {
  if (ws && connState === "live" && Date.now() - lastMessageAt > STALE_MS) dropSocket();
}

/** Open the live connection (idempotent; subscribe() calls it for you). */
export function start() {
  if (started) return;
  started = true;
  openSocket();
  setInterval(checkStale, 1000);
  window.addEventListener("online", () => {
    if (ws) return;
    backoff = BACKOFF_MIN_MS;
    openSocket();
  });
}

/** Call fn(frame) for every new frame (at most once per animation frame); returns an unsubscribe function. */
export function subscribe(fn) {
  frameSubs.add(fn);
  start();
  return () => { frameSubs.delete(fn); };
}

/** Latest frame received from the backend, or null before the first one. */
export function getFrame() {
  return latest;
}

/**
 * Connection state for the top-bar dot: "connecting" | "live" (WebSocket) | "polling" (GET /api/state
 * fallback) | "offline". Read connection.state, or connection.subscribe(fn) → unsubscribe (fn runs now and on change).
 */
export const connection = {
  get state() { return connState; },
  subscribe(fn) {
    connSubs.add(fn);
    try { fn(connState); } catch (err) { report("connection listener", err); }
    return () => { connSubs.delete(fn); };
  },
};

/* -------------------------------------------------------------------- api */

function apiUrl(path) {
  return path.startsWith("/") ? path : "/api/" + path;
}

function errorText(data, res) {
  const detail = data && data.detail;
  if (typeof detail === "string" && detail) return detail;
  if (Array.isArray(detail) && detail.length) {
    return detail.map((d) => (d && (d.msg || d.message)) || JSON.stringify(d)).join("; ");
  }
  if (detail && typeof detail === "object") return JSON.stringify(detail);
  return `Lỗi ${res.status}${res.statusText ? " · " + res.statusText : ""}`;
}

async function request(method, path, body) {
  let res;
  try {
    const init = method === "GET"
      ? { cache: "no-store" }
      : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) };
    res = await fetch(apiUrl(path), init);
  } catch {
    toast("Không gửi được tới máy chủ", "critical");
    return null;
  }
  let data = null;
  const text = await res.text().catch(() => "");
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  if (!res.ok) {
    toast(errorText(data, res), "critical");
    return null;
  }
  return data ?? {};
}

/**
 * HTTP helpers. Paths starting with "/" are used as-is, others get "/api/" in front
 * (api.post("action/kill", {node}) === api.post("/api/action/kill", {node})).
 * Both resolve to the parsed JSON reply, or null after showing the server's `detail` in a toast.
 */
export const api = {
  /** GET path → parsed JSON or null. */
  get(path) { return request("GET", path); },
  /** POST JSON body (default {}) → parsed JSON ({} for an empty reply) or null on error. */
  post(path, body = {}) { return request("POST", path, body); },
};

/* ----------------------------------------------------------------- toasts */

const TOAST_KINDS = { info: "info", good: "circleCheck", warning: "alert", serious: "alert", critical: "circleX" };
const TOAST_ALIASES = { ok: "good", success: "good", warn: "warning", error: "critical", bad: "critical" };
const TOAST_MAX = 4;

/**
 * Show a short message bottom-right. kind: "info" | "good" | "warning" | "serious" | "critical"
 * (aliases ok/success/warn/error/bad). Identical visible toasts are merged. Returns a dismiss function.
 * opts.life: how long it stays, in ms (default 4.5 s, 7 s for "critical"); hovering pauses it.
 */
export function toast(msg, kind = "info", opts = {}) {
  kind = TOAST_ALIASES[kind] || (kind in TOAST_KINDS ? kind : "info");
  const text = String(msg ?? "");
  let host = document.getElementById("toasts");
  if (!host) {
    host = el("div", { id: "toasts", class: "toast-host", "aria-live": "polite" });
    document.body.append(host);
  }
  for (const node of host.children) {
    if (node._toast && node._toast.text === text && node._toast.kind === kind && !node.classList.contains("is-leaving")) {
      node._toast.bump();
      return node._toast.dismiss;
    }
  }
  while (host.children.length >= TOAST_MAX) host.firstElementChild.remove();

  const count = el("span", { class: "toast-count num" });
  const close = el("button", { class: "toast-close", type: "button", "aria-label": "Đóng" }, icon("x", 14));
  const node = el("div", { class: `toast toast--${kind}` },
    el("span", { class: "toast-icon", "aria-hidden": "true" }, icon(TOAST_KINDS[kind], 18)),
    el("div", { class: "toast-msg" }, text, count),
    close);
  const life = opts && opts.life > 0 ? opts.life : kind === "critical" ? 7000 : 4500;
  let timer = 0;
  let times = 1;
  const dismiss = () => {
    clearTimeout(timer);
    if (!node.isConnected || node.classList.contains("is-leaving")) return;
    node.classList.add("is-leaving");
    setTimeout(() => node.remove(), prefersReducedMotion() ? 0 : 170);
  };
  const arm = (ms) => { clearTimeout(timer); timer = setTimeout(dismiss, ms); };
  node._toast = {
    text,
    kind,
    dismiss,
    bump() { times += 1; count.textContent = `×${times}`; arm(life); },
  };
  close.addEventListener("click", dismiss);
  node.addEventListener("mouseenter", () => clearTimeout(timer));
  node.addEventListener("mouseleave", () => arm(2500));
  host.append(node);
  arm(life);
  return dismiss;
}

/* ---------------------------------------------------------------- colors */

/** Fixed version palette: index 0 is v1 … index 6 is v7 (v8 reuses v1's colour, and so on). */
export const VERSION_COLORS = Object.freeze(["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef"]);
/** Color for v8 and above ("other"). */
export const VERSION_OTHER = "#9c9c9c";
/** Color for "no version" (0, null, undefined). */
export const VERSION_NONE = "#3d3f45";

/** Hex color of version v (number or "2"); cycles every 7 versions so neighbours differ; none → VERSION_NONE. */
export function versionColor(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1) return VERSION_NONE;
  // Cycle the 7 colours: consecutive versions always differ, so a machine on another version stands out.
  return VERSION_COLORS[(Math.floor(n) - 1) % VERSION_COLORS.length];
}

/**
 * Dark-console token values as hex for canvas/SVG drawing (mirror css/app.css [data-theme="dark"]).
 * Canvas maps sit in .map-frame, which stays dark in both themes, so these remain valid there.
 * Anything drawn on a page surface should read CSS variables instead (getComputedStyle).
 */
export const theme = Object.freeze({
  bg: "#0b0b0d", sidebar: "#0b0b0d", panel: "#111214", raised: "#18191c", raised2: "#1e1f23",
  border: "#232428", borderStrong: "#2e3035", borderHover: "#3d3f45", grid: "#1c1d21",
  text: "#ededef", text2: "#a1a3aa", text3: "#7d8088", text4: "#5f626a", accent: "#338ced",
  good: "#0aac23", warning: "#fbb315", serious: "#f18a59", critical: "#dc3c3d", criticalInk: "#f06a6b",
  font: '"Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif',
  fontMono: '"Cascadia Mono", Consolas, ui-monospace, monospace',
});

/** Vietnamese labels for raft.versions[].state. */
export const VERSION_STATE_VI = Object.freeze({
  uploaded: "đã tải lên", trial: "đang thử", approved: "đã duyệt", committing: "đang chốt",
  current: "hiện hành", retired: "đã thay", dead: "đã thu hồi",
});

/* ------------------------------------------------------------ formatting */

const DASH = "—";
const isNum = (n) => typeof n === "number" && Number.isFinite(n);

/** Formatting helpers; every one returns "—" for a missing or non-finite value. */
export const fmt = {
  /** Number with fixed decimals; thin-space thousands grouping from 10 000. */
  num(n, digits = 0) {
    if (!isNum(n)) return DASH;
    const s = n.toFixed(digits);
    if (Math.abs(n) < 10000) return s;
    const [int, dec] = s.split(".");
    return int.replace(/\B(?=(\d{3})+(?!\d))/g, " ") + (dec ? "." + dec : "");
  },
  /** Megabytes value → "4.00 MB". */
  mb(mb, digits = 2) {
    return isNum(mb) ? `${fmt.num(mb, digits)} MB` : DASH;
  },
  /** Byte count → "64 KB" / "4.00 MB" / "1.20 GB". */
  bytes(b) {
    if (!isNum(b)) return DASH;
    const a = Math.abs(b);
    if (a < 1024) return `${Math.round(b)} B`;
    if (a < 1048576) return `${fmt.num(b / 1024, a < 10240 ? 1 : 0)} KB`;
    if (a < 1073741824) return `${fmt.num(b / 1048576, 2)} MB`;
    return `${fmt.num(b / 1073741824, 2)} GB`;
  },
  /** Seconds → "12.3 s", "2 ph 05 s", "1 giờ 04 ph". */
  sec(s, digits = 1) {
    if (!isNum(s)) return DASH;
    if (Math.abs(s) < 60) return `${s.toFixed(digits)} s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} ph ${String(Math.floor(s % 60)).padStart(2, "0")} s`;
    return `${Math.floor(m / 60)} giờ ${String(m % 60).padStart(2, "0")} ph`;
  },
  /** Fraction 0..1 → "45%". */
  pct(x, digits = 0) {
    return isNum(x) ? `${(x * 100).toFixed(digits)}%` : DASH;
  },
  /** Frame time t (s) relative to now (default: latest frame.t) → "vừa xong" / "5 s trước" / "3 ph trước". */
  rel(t, now = latest && latest.t) {
    if (!isNum(t) || !isNum(now)) return DASH;
    const d = Math.max(0, now - t);
    if (d < 1) return "vừa xong";
    if (d < 60) return `${Math.floor(d)} s trước`;
    if (d < 3600) return `${Math.floor(d / 60)} ph trước`;
    return `${Math.floor(d / 3600)} giờ trước`;
  },
  /** Version number → "v2" ("—" for 0/null). */
  ver(v) {
    return v ? `v${v}` : DASH;
  },
  /** Ratio → "3.00×". */
  times(x, digits = 2) {
    return isNum(x) ? `${x.toFixed(digits)}×` : DASH;
  },
};

/* ------------------------------------------------------------------- DOM */

const SVG_NS = "http://www.w3.org/2000/svg";

function setAttr(node, key, value, isSvg) {
  if (key.startsWith("aria-") && value !== null && value !== undefined) {
    node.setAttribute(key, String(value));
    return;
  }
  if (value === null || value === undefined || value === false) return;
  if (key === "class" || key === "className") {
    const cls = Array.isArray(value) ? value.filter(Boolean).join(" ") : String(value);
    if (cls) node.setAttribute("class", cls);
  } else if (key === "style") {
    if (typeof value === "string") node.style.cssText = value;
    else {
      for (const [prop, v] of Object.entries(value)) {
        if (v === null || v === undefined) continue;
        if (prop.includes("-")) node.style.setProperty(prop, String(v));
        else node.style[prop] = v;
      }
    }
  } else if (key === "dataset") {
    Object.assign(node.dataset, value);
  } else if (key === "text") {
    node.textContent = String(value);
  } else if (key === "html") {
    node.innerHTML = value;
  } else if (key.startsWith("on") && typeof value === "function") {
    node.addEventListener(key.slice(2).toLowerCase(), value);
  } else if (!isSvg && (key === "value" || key === "checked" || key === "selected")) {
    node[key] = value;
  } else {
    node.setAttribute(key, value === true ? "" : String(value));
  }
}

function appendAll(node, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) continue;
    if (Array.isArray(child)) appendAll(node, child);
    else if (child instanceof Node) node.append(child);
    else node.append(document.createTextNode(String(child)));
  }
}

/**
 * Create an element. attrs (optional; may be skipped): class (string|array), style (string|object,
 * "--c" allowed), dataset, text, html (trusted only), on<event> functions, aria-* (false kept as "false"),
 * any other attribute (true → "", false/null → omitted). children: nodes, strings, arrays, null skipped.
 * Prefix the tag with "svg:" for SVG elements (el("svg:circle", {r: 4})).
 */
export function el(tag, attrs, ...children) {
  if (attrs !== null && attrs !== undefined && (typeof attrs !== "object" || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  const isSvg = tag.startsWith("svg:");
  const node = isSvg ? document.createElementNS(SVG_NS, tag.slice(4)) : document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) setAttr(node, k, v, isSvg);
  appendAll(node, children);
  return node;
}

/** Set node.textContent only when it differs (avoids needless layout work on every frame). */
export function setText(node, text) {
  const s = String(text ?? "");
  if (node.textContent !== s) node.textContent = s;
}

const listState = new WeakMap();

/**
 * Keyed list diff. Makes parent's children match items in order, reusing nodes by key:
 * key is a property name or fn(item, i) → string; render(item, i) → Node creates a new row once;
 * update(node, item, i) (optional) runs for every item on every call, including just-rendered ones.
 * parent must hold only this list. Returns the row nodes in order.
 */
export function syncList(parent, items, key, render, update) {
  const keyOf = typeof key === "function" ? key : (item) => item[key];
  let old = listState.get(parent);
  if (!old) {
    old = new Map();
    listState.set(parent, old);
  }
  const next = new Map();
  const nodes = [];
  let cursor = parent.firstChild;
  (items || []).forEach((item, i) => {
    const k = String(keyOf(item, i));
    if (next.has(k)) return;  // duplicate key: keep the first
    let node = old.get(k);
    if (node) old.delete(k);
    else node = render(item, i);
    if (update) update(node, item, i);
    next.set(k, node);
    nodes.push(node);
    if (node === cursor) cursor = cursor.nextSibling;
    else parent.insertBefore(node, cursor);
  });
  for (const node of old.values()) node.remove();
  listState.set(parent, next);
  return nodes;
}

/** Inject a view's own CSS once: injectCSS("releases", ".v-releases .x {…}"). */
export function injectCSS(id, cssText) {
  const domId = "fc-css-" + id;
  if (document.getElementById(domId)) return;
  const style = document.createElement("style");
  style.id = domId;
  style.textContent = cssText;
  document.head.append(style);
}

/* ---------------------------------------------------------------- motion */

const reducedQuery = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;

/** True when the user asked for reduced motion (skip particles/ripples; make state changes instant). */
export function prefersReducedMotion() {
  const choice = typeof document !== "undefined" ? document.documentElement.dataset.motion : "";
  if (choice === "full") return false; // the top-bar "Hiệu ứng" toggle overrides the OS setting
  if (choice === "reduced") return true;
  return !!(reducedQuery && reducedQuery.matches);
}

const tweens = new WeakMap();

/**
 * Count node's number up/down to value (ease-out, default 300 ms; instant with reduced motion).
 * opts.format(v) → text (default whole number); a non-number value shows "—". The first call animates from 0.
 */
export function countUp(node, value, opts = {}) {
  const format = opts.format || ((v) => fmt.num(v, 0));
  const duration = opts.duration ?? 300;
  const prev = tweens.get(node);
  if (!isNum(value)) {
    if (prev) cancelAnimationFrame(prev.raf);
    tweens.set(node, { to: value, shown: NaN, raf: 0 });
    setText(node, DASH);
    return;
  }
  if (prev && prev.to === value) return;
  if (prev) cancelAnimationFrame(prev.raf);
  const from = prev && isNum(prev.shown) ? prev.shown : (opts.from ?? 0);
  const state = { to: value, shown: from, raf: 0 };
  tweens.set(node, state);
  if (prefersReducedMotion() || duration <= 0 || from === value) {
    state.shown = value;
    setText(node, format(value));
    return;
  }
  const t0 = performance.now();
  const step = (now) => {
    const k = Math.min(1, (now - t0) / duration);
    state.shown = k >= 1 ? value : from + (value - from) * (1 - Math.pow(1 - k, 3));
    setText(node, format(state.shown));
    if (k < 1) state.raf = requestAnimationFrame(step);
    else state.raf = 0;
  };
  state.raf = requestAnimationFrame(step);
}

/** One-shot neutral ring on node to mark a changed value (no-op with reduced motion); colour from --flash-ring. */
export function flash(node) {
  if (prefersReducedMotion() || !node || typeof node.animate !== "function") return;
  const ring = getComputedStyle(node).getPropertyValue("--flash-ring").trim() || "rgba(127, 127, 127, 0.5)";
  node.animate(
    [{ boxShadow: `0 0 0 2px ${ring}` }, { boxShadow: "0 0 0 2px transparent" }],
    { duration: 700, easing: "cubic-bezier(0.2, 0, 0, 1)" },
  );
}

/** Current dashboard theme: "light" (blueprint, default) or "dark". Listen for window "fc-theme" to follow changes. */
export function themeName() {
  return typeof document !== "undefined" && document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

/* ----------------------------------------------------------------- icons */

const ICON_PATHS = {
  // navigation
  overview: '<rect x="3.5" y="3.5" width="7" height="8" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="5" rx="1.5"/><rect x="13.5" y="11.5" width="7" height="9" rx="1.5"/><rect x="3.5" y="14.5" width="7" height="6" rx="1.5"/>',
  demo: '<circle cx="12" cy="12" r="8.5"/><path d="M10.2 8.6v6.8l5.4-3.4z"/>',
  releases: '<path d="M12 3 20 7.5v9L12 21l-8-4.5v-9z"/><path d="m4 7.5 8 4.5 8-4.5"/><path d="M12 12v9"/>',
  invariants: '<path d="M12 3 19 6v5.2c0 4.3-2.9 8.1-7 9.8-4.1-1.7-7-5.5-7-9.8V6z"/><path d="m9 12 2.2 2.2L15.5 10"/>',
  faults: '<path d="M13 2.5 4.5 13.5H11l-1 8 8.5-11H12z"/>',
  bandwidth: '<path d="M3 12h3.5l2.5-6.5 4.5 13 2.8-6.5H21"/>',
  logs: '<path d="M9 6.5h11M9 12h11M9 17.5h11"/><path d="M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01" stroke-width="2.6"/>',
  broadcast: '<circle cx="12" cy="12" r="1.8"/><path d="M8.6 8.6a4.8 4.8 0 0 0 0 6.8M15.4 8.6a4.8 4.8 0 0 1 0 6.8M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8"/>',
  // fleet glyphs
  crown: '<path d="M4 17.5 3 7.5l5 4 4-6.5 4 6.5 5-4-1 10z"/><path d="M5 20.5h14"/>',
  star: '<path d="m12 3.8 2.5 5.1 5.6.8-4 4 .9 5.6-5-2.7-5 2.7.9-5.6-4-4 5.6-.8z"/>',
  nodeOff: '<circle cx="12" cy="12" r="7.5" stroke-dasharray="3 2.6"/>',
  server: '<rect x="3.5" y="4" width="17" height="7" rx="2"/><rect x="3.5" y="13" width="17" height="7" rx="2"/><path d="M7.5 7.5h.01M7.5 16.5h.01" stroke-width="2.6"/>',
  machine: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8.5 20h7M12 16v4"/>',
  room: '<path d="M3.5 10.5 12 4l8.5 6.5V20H3.5z"/><path d="M9.5 20v-5.5h5V20"/>',
  gateway: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5c2.3 2.3 3.5 5.2 3.5 8.5s-1.2 6.2-3.5 8.5c-2.3-2.3-3.5-5.2-3.5-8.5S9.7 5.8 12 3.5z"/>',
  judge: '<path d="M12 4v16M8 20h8M5 7h14"/><path d="m5 7-2.5 6a2.5 2.5 0 0 0 5 0z"/><path d="m19 7-2.5 6a2.5 2.5 0 0 0 5 0z"/>',
  layers: '<path d="M12 3.5 21 8l-9 4.5L3 8z"/><path d="m3 12.5 9 4.5 9-4.5"/><path d="m3 16.5 9 4.5 9-4.5"/>',
  user: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>',
  database: '<ellipse cx="12" cy="6" rx="7.5" ry="2.8"/><path d="M4.5 6v12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8V6"/><path d="M4.5 12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8"/>',
  barrier: '<path d="M4 7.5h16v5H4z"/><path d="M7 7.5l3 5M12 7.5l3 5M17 7.5l2 3.3"/><path d="M6 12.5V20M18 12.5V20"/>',
  app: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 9h17"/><path d="M7 6.8h.01M9.5 6.8h.01" stroke-width="2.4"/>',
  // status
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  alert: '<path d="M10.3 4.2 2.8 17.5a2 2 0 0 0 1.7 3h15a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/>',
  circleCheck: '<circle cx="12" cy="12" r="8.5"/><path d="m8.5 12.3 2.4 2.4 4.6-4.9"/>',
  circleX: '<circle cx="12" cy="12" r="8.5"/><path d="m9.2 9.2 5.6 5.6M14.8 9.2l-5.6 5.6"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  flask: '<path d="M9.5 3.5h5M10.5 3.5V9L5 18.5a1.5 1.5 0 0 0 1.3 2h11.4a1.5 1.5 0 0 0 1.3-2L13.5 9V3.5"/><path d="M7.5 14.5h9"/>',
  cone: '<path d="M9.5 4h5l4 15.5h-13z"/><path d="M3.5 20.5h17M8.2 9.5h7.6M7 14.5h10"/>',
  bug: '<rect x="7.5" y="8" width="9" height="12" rx="4.5"/><path d="M12 8v12M9.5 5.5 10.8 8M14.5 5.5 13.2 8M3.5 13h4M16.5 13h4M4.5 8.5l3 2M19.5 8.5l-3 2M4.5 18.5l3-2M19.5 18.5l-3-2"/>',
  // actions
  play: '<path d="M7.5 4.8v14.4L19 12z"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.34-5.66L20 8.5"/><path d="M20 4v4.5h-4.5"/>',
  rollback: '<path d="M4 12a8 8 0 1 0 2.34-5.66L4 8.5"/><path d="M4 4v4.5h4.5"/>',
  power: '<path d="M12 3.5v8"/><path d="M7 6.6a7.5 7.5 0 1 0 10 0"/>',
  slow: '<path d="M6.5 3.5h11M6.5 20.5h11"/><path d="M7.5 3.5v2.2c0 2.3 4.5 4.3 4.5 6.3s-4.5 4-4.5 6.3v2.2M16.5 3.5v2.2c0 2.3-4.5 4.3-4.5 6.3s4.5 4 4.5 6.3v2.2"/>',
  pause: '<rect x="6.5" y="5" width="3.5" height="14" rx="1"/><rect x="14" y="5" width="3.5" height="14" rx="1"/>',
  scissors: '<circle cx="6" cy="6.5" r="2.5"/><circle cx="6" cy="17.5" r="2.5"/><path d="M8.2 7.8 20 18M8.2 16.2 20 6"/>',
  link: '<path d="M10 13.5a4 4 0 0 0 5.7.4l3-3a4 4 0 0 0-5.7-5.7l-1.2 1.2"/><path d="M14 10.5a4 4 0 0 0-5.7-.4l-3 3a4 4 0 0 0 5.7 5.7l1.2-1.2"/>',
  flag: '<path d="M5.5 21V4"/><path d="M5.5 4.5h12l-2.5 4 2.5 4h-12"/>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3"/>',
  unlock: '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 6.8-1.2"/>',
  camera: '<path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2L9 4.5h6L16.5 7h2A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z"/><circle cx="12" cy="12.5" r="3.5"/>',
  message: '<path d="M20 15a2 2 0 0 1-2 2H8l-4 3.5V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z"/>',
  send: '<path d="M20.5 3.5 10 14"/><path d="m20.5 3.5-6.5 17-4-6.5-6.5-4z"/>',
  upload: '<path d="M12 15V4.5M7.5 9 12 4.5 16.5 9"/><path d="M4.5 14.5v4a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-4"/>',
  download: '<path d="M12 4.5V15M7.5 10.5 12 15l4.5-4.5"/><path d="M4.5 14.5v4a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-4"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.4-4.4"/>',
  filter: '<path d="M4 5h16l-6.2 7.4V18l-3.6 2v-7.6z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  chevronRight: '<path d="m9.5 6 6 6-6 6"/>',
  chevronDown: '<path d="m6 9.5 6 6 6-6"/>',
};

const svgOpen = '<svg class="icon" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" ' +
  'stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">';

/**
 * Inline SVG strings (24×24 viewBox, 20 px, 1.75 px stroke, currentColor) keyed by name:
 * overview demo releases invariants faults bandwidth logs broadcast crown star nodeOff server machine room
 * gateway judge layers user database barrier app check x alert info circleCheck circleX clock flask cone bug play stop refresh rollback
 * power slow pause scissors link flag lock unlock camera message send upload download search filter plus minus
 * arrowRight chevronRight chevronDown.
 */
export const icons = Object.freeze(Object.fromEntries(
  Object.entries(ICON_PATHS).map(([name, paths]) => [name, svgOpen + paths + "</svg>"]),
));

const iconCache = new Map();

/** SVG element for icons[name] (size px, default 20); unknown names give an empty 20 px box. */
export function icon(name, size = 20) {
  let proto = iconCache.get(name);
  if (!proto) {
    const tpl = document.createElement("template");
    tpl.innerHTML = icons[name] || svgOpen + "</svg>";
    proto = tpl.content.firstElementChild;
    iconCache.set(name, proto);
  }
  const node = proto.cloneNode(true);
  if (size !== 20) {
    node.setAttribute("width", String(size));
    node.setAttribute("height", String(size));
  }
  return node;
}
