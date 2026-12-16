/**
 * Customer support chat (served at /chat): what the company's customers see.
 *
 * It talks only to POST /api/chat, like a real client of the gateways:
 *   {question, session, min_index} → {answer, version, served_by, gateway, raft_index, ms, tried}
 *                                  | {error: {code, message}, tried, ms}
 * The browser keeps its own session id and its "cookie" (min_index = the highest Raft index of an
 * answer it has seen) in localStorage and sends it back with every question, so a gateway never
 * shows this conversation an older version than one it has already seen.
 *
 * Demo options under the composer: "Chi tiết kỹ thuật" (a footnote under each answer: version,
 * machine, gateway, time; a divider where the version changes) and "Khách tự hỏi" (a simulated
 * customer asks a suggested question every N seconds so traffic keeps flowing during a release).
 * The counter counts answers and answers older than one already seen (must stay 0).
 */
import { versionColor } from "/static/js/core.js";

const STORE_KEY = "fc-chat";
const PREFS_KEY = "fc-chat-prefs";
const MAX_MSGS = 160;
const TIMEOUT_MS = 75000;

/* Questions the support assistant answers (fleetcast/chatbot.py) when the server names none. */
const FALLBACK_QUESTIONS = [
  "Gói Pro giá bao nhiêu một tháng?",
  "Gói Team có tốc độ bao nhiêu?",
  "Văn phòng 20 người nên dùng gói nào?",
  "Số tổng đài hỗ trợ là gì?",
];

/* Friendly words per gateway error code (the code itself goes to the technical footnote). */
const ERROR_TEXT = {
  ORIGIN_UNREACHABLE: "Hệ thống đang bận, vui lòng thử lại sau giây lát.",
  BEHIND_SESSION: "Hệ thống đang cập nhật, vui lòng thử lại sau giây lát.",
  NO_READY_MACHINE: "Hệ thống đang cập nhật, vui lòng thử lại sau giây lát.",
  NO_VERSION: "Trợ lý chưa sẵn sàng. Vui lòng quay lại sau ít phút.",
  NO_GATEWAY: "Trợ lý tạm thời gián đoạn. Vui lòng thử lại sau ít phút.",
  UNREACHABLE: "Trợ lý tạm thời gián đoạn. Vui lòng thử lại sau giây lát.",
  NETWORK: "Không kết nối được. Kiểm tra mạng rồi thử lại.",
  TIMEOUT: "Trợ lý trả lời quá lâu. Vui lòng thử lại.",
  HTTP: "Trợ lý tạm thời gián đoạn. Vui lòng thử lại sau giây lát.",
};

const $ = (id) => document.getElementById(id);
const ui = {
  conv: $("conv"), msgs: $("msgs"), intro: $("intro"), suggest: $("suggest"),
  form: $("composer"), input: $("input"), send: $("send"), newChat: $("new-chat"),
  tech: $("opt-tech"), auto: $("opt-auto"), every: $("opt-every"), stats: $("stats"),
  presence: $("presence"), presenceText: $("presence-text"),
  brandName: $("brand-name"), brandSub: $("brand-sub"), brandMark: $("brand-mark"),
  introMark: $("intro-mark"), introTitle: $("intro-title"), introSub: $("intro-sub"),
};

/* ------------------------------------------------------------------ helpers */

function h(tag, attrs, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

const uid = () => (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "").slice(0, 16) : Math.random().toString(36).slice(2, 18));
const clock = (t) => new Date(t).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
const secs = (ms) => `${(Math.max(0, ms) / 1000).toFixed(1).replace(".", ",")} s`;
const isNum = (x) => typeof x === "number" && Number.isFinite(x);

function readJSON(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || "null");
    return v && typeof v === "object" ? v : fallback;
  } catch {
    return fallback;
  }
}

function writeJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode or full */ }
}

/* -------------------------------------------------------------------- state */

function freshState() {
  return { session: "web-" + uid(), minIndex: 0, maxVersion: 0, lastVersion: 0, msgs: [], stats: { answered: 0, back: 0, busy: 0 } };
}

let state = Object.assign(freshState(), readJSON(STORE_KEY, {}));
if (!Array.isArray(state.msgs)) state.msgs = [];
state.stats = Object.assign({ answered: 0, back: 0, busy: 0 }, state.stats || {});
const prefs = Object.assign({ tech: true, auto: false, every: 5 }, readJSON(PREFS_KEY, {}));

function save() {
  if (state.msgs.length > MAX_MSGS) state.msgs.splice(0, state.msgs.length - MAX_MSGS);
  writeJSON(STORE_KEY, state);
}

let questions = FALLBACK_QUESTIONS.slice();
let busy = false;
let autoTimer = 0;
let lastAuto = "";
let typingRow = null;
let typingTimer = 0;

/* -------------------------------------------------------------------- brand */

function readBrand(src) {
  if (!src) return null;
  if (typeof src === "string") return { name: src };
  if (typeof src !== "object") return null;
  const name = src.name || src.company || src.brand || src.title;
  if (!name && !Array.isArray(src.questions) && !Array.isArray(src.suggestions)) return null;
  const reach = src.hotline ? `Trợ lý trả lời ngay. Tổng đài ${src.hotline}${src.hours ? `, ${src.hours}` : ""}.` : "";
  return {
    name: name ? String(name) : "",
    full: src.full || "",
    short: src.short || src.initials || src.mark || "",
    tagline: src.tagline || src.sub || src.slogan || reach || "",
    greeting: src.greeting || src.welcome || "",
    questions: src.questions || src.suggestions || null,
  };
}

function brandFromFrame(f) {
  if (!f || typeof f !== "object") return null;
  const chat = f.chat && typeof f.chat === "object" ? f.chat : null;
  const b = readBrand(f.chatbot) || readBrand(f.company) || readBrand(f.brand) || (chat && (readBrand(chat.company) || readBrand(chat.brand) || readBrand(chat)));
  if (!b) return null;
  if (!b.questions) b.questions = (chat && (chat.questions || chat.suggestions)) || f.questions || null;
  return b;
}

async function getJSON(path) {
  try {
    const res = await fetch(path, { cache: "no-store" });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function loadBrand() {
  let brand = brandFromFrame(await getJSON("/api/state"));
  if (!brand) brand = brandFromFrame({ chat: await getJSON("/api/chat/info") });
  if (!brand) return;
  applyBrand(brand);
}

function applyBrand(b) {
  if (b.name) {
    ui.brandName.textContent = b.name;
    document.title = `${b.name} · Hỗ trợ khách hàng`;
    if (b.full) ui.brandName.title = String(b.full);
    const letter = String(b.short || b.name).trim().replace(/^[^\p{L}\p{N}]+/u, "").slice(0, b.short ? 2 : 1).toUpperCase() || "H";
    ui.brandMark.textContent = letter;
    ui.introMark.textContent = letter;
    ui.brandSub.textContent = "Hỗ trợ khách hàng";
    if (!busy) renderAll();
  }
  if (b.tagline) ui.introSub.textContent = String(b.tagline);
  if (b.greeting) ui.introTitle.textContent = String(b.greeting);
  const qs = Array.isArray(b.questions)
    ? b.questions.map((q) => (typeof q === "string" ? q : q && (q.q || q.question || q.text))).filter((q) => typeof q === "string" && q.trim())
    : [];
  if (qs.length) {
    questions = qs.slice(0, 8);
    renderSuggest();
  }
}

/* ---------------------------------------------------------------- rendering */

const rows = new Map();  // msg id → <li>

function techLine(m) {
  if (m.who === "me") return null;
  if (m.error) {
    const tried = (m.tried || []).map((x) => x.gateway).filter(Boolean);
    return h("span", { class: "tech", title: (m.tried || []).map((x) => `${x.gateway}: ${x.code}${x.message ? " · " + x.message : ""}`).join("\n") || null },
      h("span", { class: "is-bad" }, "Lỗi"), h("code", null, m.code || "?"),
      tried.length ? `· đã thử ${tried.join(", ")}` : null,
      isNum(m.ms) ? `· ${secs(m.ms)}` : null);
  }
  const fail = (m.tried || []).filter((x) => x && x.gateway);
  const via = fail.length ? ` (${fail.map((x) => `${x.gateway} ${x.code === "ORIGIN_UNREACHABLE" ? "bận" : "lỗi"}`).join(", ")})` : "";
  return h("span", { class: "tech", title: `Raft #${m.raft_index} · máy ${m.served_by} · cổng ${m.gateway}${fail.length ? "\n" + fail.map((x) => `${x.gateway}: ${x.code}`).join("\n") : ""}` },
    h("span", { class: "tech-dot", style: `background:${versionColor(m.version)}` }),
    h("span", null, h("b", null, `Phiên bản v${m.version}`), ` · trả lời bởi ${m.served_by || "?"} qua ${m.gateway || "?"}${via} · ${secs(m.ms)} · Raft #${m.raft_index}`),
    m.back ? h("span", { class: "is-bad" }, "· cũ hơn bản đã thấy") : null);
}

function renderMsg(m, isNew) {
  if (m.who === "div") {
    return h("li", { class: "divider", role: "separator" },
      h("span", { class: "tech-dot", style: `background:${versionColor(m.version)}` }),
      m.first ? h("span", null, "Trả lời bằng phiên bản ", h("b", null, `v${m.version}`))
        : h("span", null, "Từ đây trả lời bằng phiên bản ", h("b", null, `v${m.version}`)));
  }
  const me = m.who === "me";
  const meta = h("div", { class: "msg-meta" },
    me && m.auto ? h("span", { class: "auto-tag" }, "khách tự hỏi ·") : null,
    h("time", { datetime: new Date(m.t).toISOString() }, clock(m.t)),
    techLine(m),
    m.error && !m.retried ? h("button", { class: "retry", type: "button", onclick: () => retry(m) }, "Thử lại") : null);
  const col = h("div", { class: "msg-col" }, h("div", { class: "bubble" }, m.text), meta);
  return h("li", { class: `msg ${me ? "msg--me" : "msg--bot"}${m.error ? " is-error" : ""}${isNew ? " is-new" : ""}` },
    me ? null : h("span", { class: "mark mark--sm msg-av", "aria-hidden": "true" }, ui.brandMark.textContent),
    col);
}

function nearBottom() {
  const c = ui.conv;
  return c.scrollHeight - c.scrollTop - c.clientHeight < 120;
}

function scrollDown(force) {
  if (force || nearBottom()) requestAnimationFrame(() => { ui.conv.scrollTop = ui.conv.scrollHeight; });
}

function append(m) {
  const stick = nearBottom();
  state.msgs.push(m);
  save();
  const li = renderMsg(m, true);
  rows.set(m.id, li);
  ui.msgs.insertBefore(li, typingRow && typingRow.parentNode === ui.msgs ? typingRow : null);
  paintChrome();
  scrollDown(stick || m.who === "me");
}

function replace(m) {
  const old = rows.get(m.id);
  if (!old) return;
  const li = renderMsg(m, false);
  rows.set(m.id, li);
  old.replaceWith(li);
}

function renderAll() {
  rows.clear();
  ui.msgs.replaceChildren(...state.msgs.map((m) => {
    const li = renderMsg(m, false);
    rows.set(m.id, li);
    return li;
  }));
  paintChrome();
  scrollDown(true);
}

function renderSuggest() {
  ui.suggest.replaceChildren(...questions.map((q) => h("button", {
    class: "chip", type: "button", title: q, disabled: busy || null,
    onclick: () => ask(q),
  }, q)));
}

function paintChrome() {
  const has = state.msgs.length > 0;
  ui.intro.classList.toggle("is-compact", has);
  ui.suggest.classList.toggle("is-after", has);
  for (const b of ui.suggest.querySelectorAll("button")) b.disabled = busy;
  ui.send.disabled = busy || !ui.input.value.trim();
  const s = state.stats;
  const back = s.back || 0;
  ui.stats.replaceChildren(...[
    h("span", null, h("b", null, String(s.answered || 0)), " câu"),
    h("span", { "aria-hidden": "true" }, "·"),
    h("span", { class: `stats-dot${back ? " is-bad" : ""}`, "aria-hidden": "true" }),
    h("span", { class: back ? "bad" : "ok" }, `${back} câu lùi phiên bản`),
    s.busy ? h("span", { "aria-hidden": "true" }, "·") : null,
    s.busy ? h("span", null, `${s.busy} lần hệ thống bận`) : null].filter(Boolean));
}

function setPresence(kind) {
  ui.presence.classList.toggle("is-busy", kind === "busy");
  ui.presence.classList.toggle("is-off", kind === "off");
  ui.presenceText.textContent = kind === "busy" ? "Đang bận" : kind === "off" ? "Ngoại tuyến" : "Trực tuyến";
}

function showTyping(on) {
  clearInterval(typingTimer);
  typingTimer = 0;
  if (typingRow) {
    typingRow.remove();
    typingRow = null;
  }
  if (!on) return;
  const started = performance.now();
  const wait = h("span", { class: "tech wait-note" });
  typingRow = h("li", { class: "msg msg--bot is-new", "aria-label": "Trợ lý đang trả lời" },
    h("span", { class: "mark mark--sm msg-av", "aria-hidden": "true" }, ui.brandMark.textContent),
    h("div", { class: "msg-col" },
      h("div", { class: "bubble" }, h("span", { class: "typing", "aria-hidden": "true" }, h("i"), h("i"), h("i"))),
      h("div", { class: "msg-meta" }, wait)));
  ui.msgs.append(typingRow);
  typingTimer = setInterval(() => {
    const ms = performance.now() - started;
    wait.textContent = ms > 1500 ? `đang chờ trả lời · ${Math.floor(ms / 1000)} s` : "";
  }, 500);
  scrollDown(true);
}

/* ----------------------------------------------------------------- talking */

async function post(question) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  const t0 = performance.now();
  try {
    const res = await fetch("/api/chat", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: ctl.signal,
      body: JSON.stringify({ question, session: state.session, min_index: state.minIndex || 0 }),
    });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    const ms = performance.now() - t0;
    if (!res.ok) {
      const detail = data && typeof data.detail === "string" ? data.detail : `HTTP ${res.status}`;
      const code = /no fleet|not connected/i.test(detail) ? "NO_VERSION" : /no gateway/i.test(detail) ? "NO_GATEWAY" : "HTTP";
      return { error: { code, message: detail }, tried: [], ms };
    }
    return Object.assign({}, data, { ms });
  } catch (err) {
    const ms = performance.now() - t0;
    return { error: { code: err && err.name === "AbortError" ? "TIMEOUT" : "NETWORK", message: "" }, tried: [], ms };
  } finally {
    clearTimeout(timer);
  }
}

async function ask(text, auto = false, mine = null) {
  const q = String(text || "").trim();
  if (!q || busy) return false;
  busy = true;
  clearTimeout(autoTimer);
  autoTimer = 0;
  if (!mine) append({ id: uid(), who: "me", text: q, t: Date.now(), auto });
  paintChrome();
  showTyping(true);
  const r = await post(q);
  showTyping(false);
  const now = Date.now();
  if (r && typeof r.answer === "string" && !r.error) {
    const version = Number(r.version) || 0;
    const idx = Number(r.raft_index) || 0;
    const back = (state.minIndex && idx < state.minIndex) || (state.maxVersion && version && version < state.maxVersion);
    if (back) state.stats.back = (state.stats.back || 0) + 1;
    else {
      state.minIndex = Math.max(state.minIndex || 0, idx);
      state.maxVersion = Math.max(state.maxVersion || 0, version);
    }
    if (version && version !== state.lastVersion) {
      append({ id: uid(), who: "div", version, first: !state.lastVersion, t: now });
      state.lastVersion = version;
    }
    state.stats.answered = (state.stats.answered || 0) + 1;
    append({
      id: uid(), who: "bot", text: r.answer, t: now, version, raft_index: idx, served_by: r.served_by,
      gateway: r.gateway, ms: r.ms, tried: Array.isArray(r.tried) ? r.tried : [], back: !!back, q,
    });
    setPresence("on");
  } else {
    const err = (r && r.error) || { code: "HTTP" };
    const code = String(err.code || "HTTP");
    if (code === "ORIGIN_UNREACHABLE" || code === "BEHIND_SESSION" || code === "NO_READY_MACHINE") state.stats.busy = (state.stats.busy || 0) + 1;
    append({
      id: uid(), who: "bot", error: true, code, text: ERROR_TEXT[code] || ERROR_TEXT.HTTP, t: now, ms: r && r.ms,
      tried: (r && Array.isArray(r.tried) ? r.tried : []), q,
    });
    setPresence(code === "NETWORK" ? "off" : "busy");
  }
  busy = false;
  save();
  paintChrome();
  scheduleAuto();
  return true;
}

function retry(m) {
  if (busy) return;
  m.retried = true;
  replace(m);
  save();
  ask(m.q, false, true);
}

/* --------------------------------------------------------------- auto-ask */

function scheduleAuto() {
  clearTimeout(autoTimer);
  autoTimer = 0;
  if (!prefs.auto || busy) return;
  autoTimer = setTimeout(() => {
    autoTimer = 0;
    if (!prefs.auto || busy) return;
    const pool = questions.length > 1 ? questions.filter((q) => q !== lastAuto) : questions;
    const q = pool[Math.floor(Math.random() * pool.length)];
    lastAuto = q;
    ask(q, true);
  }, Math.max(1, Number(prefs.every) || 5) * 1000);
}

/* ------------------------------------------------------------------- wiring */

function savePrefs() { writeJSON(PREFS_KEY, prefs); }

function applyPrefs() {
  document.body.classList.toggle("show-tech", !!prefs.tech);
  ui.tech.checked = !!prefs.tech;
  ui.auto.checked = !!prefs.auto;
  ui.every.value = String(prefs.every);
  if (ui.every.value !== String(prefs.every)) ui.every.value = "5";
  ui.every.disabled = !prefs.auto;
}

ui.tech.addEventListener("change", () => { prefs.tech = ui.tech.checked; savePrefs(); applyPrefs(); });
ui.auto.addEventListener("change", () => {
  prefs.auto = ui.auto.checked;
  savePrefs();
  applyPrefs();
  scheduleAuto();
});
ui.every.addEventListener("change", () => { prefs.every = Number(ui.every.value) || 5; savePrefs(); scheduleAuto(); });

function fit() {
  ui.input.style.height = "auto";
  ui.input.style.height = Math.min(140, ui.input.scrollHeight) + "px";
}

ui.input.addEventListener("input", () => { fit(); paintChrome(); });
ui.input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    ui.form.requestSubmit();
  }
});
ui.form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const q = ui.input.value.trim();
  if (!q || busy) return;
  ui.input.value = "";
  fit();
  await ask(q);
  ui.input.focus();
});
ui.newChat.addEventListener("click", () => {
  if (busy) return;
  state = freshState();
  save();
  renderAll();
  setPresence("on");
  ui.input.focus();
  scheduleAuto();
});

applyPrefs();
renderSuggest();
renderAll();
loadBrand();
scheduleAuto();
