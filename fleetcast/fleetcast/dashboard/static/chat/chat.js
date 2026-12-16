/**
 * Customer support chat (served at /chat): what the company's customers see.
 *
 * It talks only to POST /api/chat, like a real client of the gateways:
 *   {question, session, min_index} → {answer, version, served_by, gateway, raft_index, ms, tried}
 *                                  | {error: {code, message}, tried, ms}
 * The tab keeps its own session id and its "cookie" (min_index = the highest Raft index of an
 * answer it has seen) in sessionStorage and sends it back with every question, so a gateway never
 * shows this conversation an older version than one it has already seen. Like a support widget,
 * a conversation belongs to one tab (a new tab starts clean) and starts over after IDLE_MS without
 * a question; only the display options outlive it (localStorage).
 *
 * Demo options under the composer: "Chi tiết kỹ thuật" (a footnote under each answer: version,
 * machine, gateway, time; a divider where the version changes) and "Khách tự hỏi" (a simulated
 * customer asks a suggested question every N seconds so traffic keeps flowing during a release).
 * The counter counts answers and answers older than one already seen (must stay 0).
 *
 * "Báo sai" (a quiet text button under each answer) sends POST /api/report {session, question,
 * answer, version, served_by}: one report per answer. A single report pages nobody; the console
 * raises an alert once enough distinct sessions report the same version (report_threshold).
 */
import { versionColor } from "/static/js/core.js";

const STORE_KEY = "fc-chat";
const PREFS_KEY = "fc-chat-prefs";
const MAX_MSGS = 160;
const IDLE_MS = 30 * 60 * 1000;  // a conversation untouched this long starts over
const TIMEOUT_MS = 75000;

/* Questions the support assistant answers (fleetcast/chatbot.py) when the server names none. */
const FALLBACK_QUESTIONS = [
  "Gói Pro giá bao nhiêu một tháng?",
  "Gói Team có tốc độ bao nhiêu?",
  "Văn phòng 20 người nên dùng gói nào?",
  "Số tổng đài hỗ trợ là gì?",
];

/* What the customer reads per gateway error code: what happened and what to do next
   (the code itself goes to the technical footnote). `call` is the hotline sentence, or "". */
const ERROR_TEXT = {
  ORIGIN_UNREACHABLE: () => "Trợ lý tạm mất liên lạc với hệ thống nên chưa trả lời được. Bấm Thử lại sau vài giây.",
  BEHIND_SESSION: () => "Trợ lý đang chuyển sang thông tin mới nhất nên chưa trả lời được. Bấm Thử lại sau vài giây.",
  NO_READY_MACHINE: () => "Trợ lý đang được cập nhật, chưa sẵn sàng trả lời. Bấm Thử lại sau vài giây.",
  APP_TIMEOUT: () => "Trợ lý soạn câu trả lời quá lâu nên đã dừng giữa chừng. Bấm Thử lại để hỏi lại.",
  NO_VERSION: (call) => `Trợ lý chưa mở cửa. Bạn quay lại sau ít phút${call ? `, hoặc ${call}` : ""}.`,
  NO_GATEWAY: (call) => `Trợ lý đang tạm ngưng. Bấm Thử lại sau ít phút${call ? `, hoặc ${call}` : ""}.`,
  UNREACHABLE: (call) => `Không liên lạc được với trợ lý. Bấm Thử lại sau vài giây${call ? `, hoặc ${call}` : ""}.`,
  NETWORK: () => "Không kết nối được với trợ lý. Kiểm tra mạng của bạn rồi bấm Thử lại.",
  TIMEOUT: () => "Đã chờ hơn một phút mà chưa có câu trả lời. Bấm Thử lại.",
  HTTP: (call) => `Trợ lý tạm thời gián đoạn. Bấm Thử lại sau vài giây${call ? `, hoặc ${call}` : ""}.`,
};
let hotline = "";
const errorText = (code) => (ERROR_TEXT[code] || ERROR_TEXT.HTTP)(hotline ? `gọi tổng đài ${hotline}` : "");

const $ = (id) => document.getElementById(id);
const ui = {
  conv: $("conv"), msgs: $("msgs"), intro: $("intro"), suggest: $("suggest"),
  form: $("composer"), input: $("input"), send: $("send"), newChat: $("new-chat"),
  tech: $("opt-tech"), auto: $("opt-auto"), every: $("opt-every"), stats: $("stats"),
  presence: $("presence"), presenceText: $("presence-text"),
  brandName: $("brand-name"), brandSub: $("brand-sub"),
  introTitle: $("intro-title"), introSub: $("intro-sub"),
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

function readJSON(key, fallback, store) {
  try {
    const v = JSON.parse((store === "tab" ? sessionStorage : localStorage).getItem(key) || "null");
    return v && typeof v === "object" ? v : fallback;
  } catch {
    return fallback;
  }
}

function writeJSON(key, value, store) {
  try { (store === "tab" ? sessionStorage : localStorage).setItem(key, JSON.stringify(value)); } catch { /* private mode or full */ }
}

/* -------------------------------------------------------------------- state */

function freshState() {
  return { session: "web-" + uid(), minIndex: 0, maxVersion: 0, lastVersion: 0, msgs: [], stats: { answered: 0, back: 0, busy: 0 } };
}

try { localStorage.removeItem(STORE_KEY); } catch { /* the old place of the conversation (before per-tab) */ }
const kept = readJSON(STORE_KEY, {}, "tab");
let state = Object.assign(freshState(), Date.now() - (Number(kept.at) || 0) < IDLE_MS ? kept : {});
if (!Array.isArray(state.msgs)) state.msgs = [];
state.stats = Object.assign({ answered: 0, back: 0, busy: 0 }, state.stats || {});
const prefs = Object.assign({ tech: true, auto: false, every: 5 }, readJSON(PREFS_KEY, {}));

function save() {
  if (state.msgs.length > MAX_MSGS) state.msgs.splice(0, state.msgs.length - MAX_MSGS);
  state.at = Date.now();
  writeJSON(STORE_KEY, state, "tab");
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
  const reach = src.hotline ? `Trợ lý trả lời ngay, còn tổng đài ${src.hotline} mở ${src.hours || "mọi lúc"}.` : "";
  return {
    name: name ? String(name) : "",
    full: src.full || "",
    hotline: src.hotline ? String(src.hotline) : "",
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
  const frame = await getJSON("/api/state");
  // A Raft log never goes backwards: if this browser's session saw a higher index than the
  // fleet has applied, the cluster was rebuilt from empty data. The old session cookie would
  // make every gateway answer BEHIND_SESSION, so start a new conversation instead.
  const applied = Number(frame && frame.raft && frame.raft.applied);
  if (Number.isFinite(applied) && applied > 0 && (state.minIndex || 0) > applied) {
    state = freshState();
    save();
    renderAll();
  }
  let brand = brandFromFrame(frame);
  if (!brand) brand = brandFromFrame({ chat: await getJSON("/api/chat/info") });
  if (!brand) return;
  applyBrand(brand);
}

function applyBrand(b) {
  if (b.hotline) {
    hotline = b.hotline;
    const num = document.getElementById("hotline-num");
    if (num) { num.textContent = String(b.hotline); num.parentElement.hidden = false; }
  }
  if (b.name) {
    ui.brandName.textContent = b.name;
    document.title = `Hỗ trợ khách hàng ${b.name}`;
    if (b.full) ui.brandName.title = String(b.full);
    ui.brandSub.textContent = "Hỗ trợ khách hàng";
    ui.introTitle.textContent = `Chào bạn, ${b.name} có thể giúp gì?`;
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

const SVG_NS = "http://www.w3.org/2000/svg";
const GLYPHS = {
  check: '<circle cx="12" cy="12" r="8.5"/><path d="m8.5 12.3 2.4 2.4 4.6-4.9"/>',
  alert: '<path d="M10.3 4.2 2.8 17.5a2 2 0 0 0 1.7 3h15a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4M12 17h.01"/>',
  back: '<path d="M4 12a8 8 0 1 0 2.34-5.66L4 8.5"/><path d="M4 4v4.5h4.5"/>',
  retry: '<path d="M20 12a8 8 0 1 1-2.34-5.66L20 8.5"/><path d="M20 4v4.5h-4.5"/>',
};
function glyph(name) {
  const s = document.createElementNS(SVG_NS, "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("fill", "none");
  s.setAttribute("stroke", "currentColor");
  s.setAttribute("stroke-width", "2");
  s.setAttribute("stroke-linecap", "round");
  s.setAttribute("stroke-linejoin", "round");
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = GLYPHS[name] || "";
  return s;
}

/** One labelled field of the technical footnote: small label, value in bold. */
const field = (label, value, cls = "") => h("span", { class: `tf${cls ? " " + cls : ""}` }, label ? h("span", null, label) : null, h("b", null, value));

/** The footnote under an answer (shown with "Chi tiết kỹ thuật"): where it came from. */
function techLine(m) {
  if (m.who === "me") return null;
  if (m.error) {
    const tried = (m.tried || []).map((x) => x.gateway).filter(Boolean);
    return h("div", { class: "stub", title: (m.tried || []).map((x) => `${x.gateway}: ${x.code}${x.message ? ", " + x.message : ""}`).join("\n") || null },
      field("Lỗi", m.code || "?", "tf--bad"),
      tried.length ? field("Đã thử", tried.join(", ")) : null,
      isNum(m.ms) ? field("Thời gian", secs(m.ms)) : null);
  }
  const fail = (m.tried || []).filter((x) => x && x.gateway);
  return h("div", { class: "stub", title: fail.length ? fail.map((x) => `${x.gateway}: ${x.code}`).join("\n") : null },
    h("span", { class: "tf tf--ver" }, h("span", null, "Phiên bản"), h("span", { class: "vdot", style: `background:${versionColor(m.version)}` }), h("b", null, `v${m.version}`)),
    field("Máy", m.served_by || "?"),
    field("Cổng", m.gateway || "?"),
    fail.length ? field("Bỏ qua", fail.map((x) => `${x.gateway} ${x.code === "ORIGIN_UNREACHABLE" ? "bận" : x.code === "APP_TIMEOUT" ? "quá chậm" : "lỗi"}`).join(", "), "tf--warn") : null,
    field("Thời gian", secs(m.ms)),
    m.raft_index ? field("Raft", `#${m.raft_index}`) : null,
    m.back ? h("span", { class: "flag" }, glyph("back"), "Cũ hơn bản đã thấy") : null);
}

function renderMsg(m, isNew) {
  if (m.who === "div") {
    return h("li", { class: `divider${isNew ? " is-new" : ""}`, role: "separator", style: `--vc:${versionColor(m.version)}` },
      h("span", { class: "divider-in" },
        h("span", { class: "vdot", style: `background:${versionColor(m.version)}` }),
        m.first ? h("span", null, "Trả lời bằng phiên bản ", h("b", null, `v${m.version}`))
          : h("span", null, "Từ đây trả lời bằng phiên bản ", h("b", null, `v${m.version}`))));
  }
  const me = m.who === "me";
  const canReport = !me && !m.error && m.version;
  const meta = h("div", { class: "msg-meta" },
    me && m.auto ? h("span", { class: "auto-tag" }, "Khách tự hỏi") : null,
    h("time", { datetime: new Date(m.t).toISOString() }, clock(m.t)),
    m.error && !m.retried ? h("button", { class: "retry", type: "button", onclick: () => retry(m) }, glyph("retry"), "Thử lại") : null,
    canReport && m.reported ? h("span", { class: "report is-done" }, "Đã báo sai, cảm ơn bạn") : null,
    canReport && !m.reported ? h("button", {
      class: "report", type: "button", title: "Báo câu trả lời này sai cho Mây Ngàn", onclick: () => report(m),
    }, "Báo sai") : null);
  const body = m.error
    ? h("div", { class: "bubble" }, h("span", { class: "err-text" }, glyph("alert"), h("span", null, m.text)))
    : h("div", { class: "bubble" }, m.text);
  const col = h("div", { class: "msg-col" }, me ? body : h("div", { class: "card" }, body, techLine(m)), meta);
  return h("li", { class: `msg ${me ? "msg--me" : "msg--bot"}${m.error ? " is-error" : ""}${isNew ? " is-new" : ""}` }, col);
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
    h("span", { class: "stat" }, h("b", null, String(s.answered || 0)), "câu trả lời"),
    h("span", { class: `stat ${back ? "is-bad" : "is-ok"}` }, glyph(back ? "alert" : "check"), h("b", null, String(back)), "câu lùi phiên bản"),
    s.busy ? h("span", { class: "stat is-warn" }, glyph("alert"), h("b", null, String(s.busy)), "lần hệ thống bận") : null].filter(Boolean));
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
  const wait = h("span", { class: "wait-note" });
  typingRow = h("li", { class: "msg msg--bot is-new", "aria-label": "Trợ lý đang trả lời" },
    h("div", { class: "msg-col" },
      h("div", { class: "card" }, h("div", { class: "bubble" }, h("span", { class: "typing", "aria-hidden": "true" }, h("i"), h("i"), h("i")))),
      h("div", { class: "msg-meta" }, wait)));
  ui.msgs.append(typingRow);
  typingTimer = setInterval(() => {
    const ms = performance.now() - started;
    wait.textContent = ms > 1500 ? `Đang soạn câu trả lời, ${Math.floor(ms / 1000)} giây` : "";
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
    if (code === "ORIGIN_UNREACHABLE" || code === "BEHIND_SESSION" || code === "NO_READY_MACHINE" || code === "APP_TIMEOUT") state.stats.busy = (state.stats.busy || 0) + 1;
    append({
      id: uid(), who: "bot", error: true, code, text: errorText(code), t: now, ms: r && r.ms,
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

const reporting = new Set();  // answer ids whose report is on its way (not saved)
async function report(m) {
  if (m.reported || reporting.has(m.id)) return;
  reporting.add(m.id);
  try {
    const res = await fetch("/api/report", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: state.session, question: m.q || "", answer: m.text, version: m.version, served_by: m.served_by || "" }),
    });
    if (res.ok) {
      m.reported = true;
      save();
      replace(m);
    }
  } catch { /* offline: the button stays, the customer can press it again */ }
  reporting.delete(m.id);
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
