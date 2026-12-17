/**
 * "Tải lên": upload your own files, publish them as the next version and watch the validator
 * review it (sim mode only; contract §11 review format, §12 upload API).
 *
 *   1. Chọn file: drop zone + picker. Each file is PUT raw to /api/upload/files/{name} (XHR for the
 *      upload progress), one at a time. The API can only clear everything (DELETE /api/upload), so
 *      staged files offer "Xóa hết"; a queued, uploading or failed local row can be dismissed.
 *   2. Mô tả: release notes (required) and, for an images package, one description per picture
 *      next to a thumbnail (object URLs made per mount, revoked on unmount).
 *   3. Giám khảo + Phát hành: the judge switch (Claude needs a second click) and
 *      POST /api/upload/publish.
 *   Kết quả: the version in frame.upload_staging.last through raft.versions[] (pipeline) and
 *   validator.eval[v] / validator.decided[v] (checklist rows grouped by `by`, diffed as they arrive).
 *
 * Uploads in progress, the draft text and the browser File objects live at module level, so a tab
 * switch keeps them; after a reload the server's staging area is still listed (without thumbnails).
 */
import { el, icon, fmt, api, toast, setText, syncList, injectCSS, versionColor, prefersReducedMotion } from "../core.js";

injectCSS("upload", `
.v-upload .up-grid { display: grid; gap: 16px; align-items: start; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
@media (max-width: 1023px) { .v-upload .up-grid { grid-template-columns: minmax(0, 1fr); } }
.v-upload .up-off { display: flex; align-items: center; gap: 8px; padding: 12px 16px; border-bottom: 1px solid var(--border); font-size: var(--fs-md); color: var(--text-2); }
.v-upload .up-off svg { width: 16px; height: 16px; color: var(--text-3); flex: none; }

/* steps */
.v-upload .up-step { display: grid; grid-template-columns: 20px minmax(0, 1fr); column-gap: 12px; padding: 16px; }
.v-upload .up-step + .up-step { border-top: 1px solid var(--border); }
.v-upload .up-mark {
  display: grid; place-items: center; width: 20px; height: 20px; border-radius: 50%;
  border: 1px solid var(--border-hover); background: var(--panel); color: var(--text-2);
  font-size: var(--fs-sm); line-height: 1; font-weight: 600; font-variant-numeric: tabular-nums;
  transition: background-color var(--dur) var(--ease), border-color var(--dur) var(--ease), color var(--dur) var(--ease);
}
.v-upload .up-mark svg { width: 12px; height: 12px; stroke-width: 2.5; }
.v-upload .up-step.is-active .up-mark { border-color: var(--primary); background: var(--primary); color: var(--on-primary); }
.v-upload .up-step.is-done .up-mark { color: var(--good); }
.v-upload .up-sbody { display: flex; flex-direction: column; min-width: 0; }
.v-upload .up-head { display: flex; align-items: center; gap: 8px; min-height: 20px; margin-bottom: 12px; }
.v-upload .up-title { font-size: var(--fs-base); line-height: var(--lh-md); font-weight: 600; color: var(--text); }
.v-upload .up-head-side { display: flex; align-items: center; gap: 12px; margin-left: auto; font-size: var(--fs-sm); color: var(--text-3); font-variant-numeric: tabular-nums; }
.v-upload .up-head-side .btn { margin: -4px 0; }

/* 1. files */
.v-upload .up-drop {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
  min-height: 112px; padding: 20px; text-align: center; cursor: pointer;
  border: 1px dashed var(--border-strong); border-radius: var(--r-card); background: var(--bg);
  transition: border-color var(--dur-fast) var(--ease), background-color var(--dur-fast) var(--ease);
}
.v-upload .up-drop svg { width: 20px; height: 20px; color: var(--text-3); margin-bottom: 4px; }
.v-upload .up-drop:hover { border-color: var(--border-hover); }
.v-upload .up-drop:focus-visible { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.v-upload .up-drop.is-over { border-color: var(--accent); background: var(--raised); }
.v-upload .up-drop.is-disabled { cursor: not-allowed; opacity: 0.45; }
.v-upload .up-drop-main { font-size: var(--fs-md); line-height: var(--lh-md); font-weight: 500; color: var(--text); }
.v-upload .up-drop-sub { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-3); font-variant-numeric: tabular-nums; }
.v-upload .up-files:not(:empty) { margin-top: 8px; }
.v-upload .up-file {
  display: grid; grid-template-columns: minmax(0, 1fr) auto auto 112px; align-items: center; column-gap: 12px;
  min-height: 36px; padding: 6px 0; font-size: var(--fs-md); line-height: var(--lh-md);
}
.v-upload .up-file + .up-file { box-shadow: inset 0 1px 0 var(--grid); }
.v-upload .up-file.is-new { animation: up-in var(--dur-slow) var(--ease) both; }
.v-upload .up-fname { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
.v-upload .up-fsize { font-size: var(--fs-sm); color: var(--text-3); font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.v-upload .up-fstate { display: flex; align-items: center; justify-content: flex-end; gap: 8px; min-width: 0; font-size: var(--fs-sm); color: var(--text-3); font-variant-numeric: tabular-nums; }
.v-upload .up-fstate .progress { width: 64px; }
.v-upload .up-fstate > svg { width: 16px; height: 16px; }
.v-upload .up-fstate .btn { margin: -4px -6px -4px 0; }
.v-upload .up-ferr { grid-column: 1 / -1; display: flex; align-items: flex-start; gap: 6px; margin-top: 2px; font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--critical-ink); overflow-wrap: anywhere; }
.v-upload .up-ferr svg { width: 14px; height: 14px; flex: none; margin-top: 1px; }
.v-upload .up-kind { margin-top: 12px; font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); }
.v-upload .up-kind > span + span { margin-left: 6px; }
.v-upload .up-kind-name { color: var(--text); font-weight: 600; }
.v-upload .up-kind > .up-kind-sub { display: block; margin: 2px 0 0; font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-3); }

/* 2. notes + descriptions */
.v-upload .up-field { display: flex; width: 100%; }
.v-upload .up-field textarea { width: 100%; min-height: 76px; }
.v-upload .up-imgs { display: flex; flex-direction: column; gap: 8px; margin-top: 16px; }
.v-upload .up-imgs-list { display: flex; flex-direction: column; gap: 8px; }
.v-upload .up-img { display: grid; grid-template-columns: 48px minmax(0, 1fr); align-items: center; column-gap: 12px; }
.v-upload .up-img.is-new { animation: up-in var(--dur-slow) var(--ease) both; }
.v-upload .up-thumb {
  display: grid; place-items: center; width: 48px; height: 48px; overflow: hidden;
  border: 1px solid var(--border); border-radius: var(--r-sm); background: var(--raised); color: var(--text-4);
}
.v-upload .up-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.v-upload .up-thumb svg { width: 16px; height: 16px; }
.v-upload .up-img-body { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.v-upload .up-img-name { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.v-upload .up-img .input { width: 100%; }

/* 3. judge + publish */
.v-upload .up-judge { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.v-upload .up-judge-name { font-size: var(--fs-sm); color: var(--text-3); white-space: nowrap; }
.v-upload .seg > button.up-paid svg { color: var(--warning); }
.v-upload .seg > button.is-arming { background: var(--warning-soft); color: var(--warning); box-shadow: inset 0 0 0 1px rgba(251, 179, 21, 0.45); }
.v-upload .up-notes:not(:empty) { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; }
.v-upload .up-note { display: flex; align-items: flex-start; gap: 8px; font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); }
.v-upload .up-note svg { width: 14px; height: 14px; flex: none; margin-top: 1px; color: var(--text-3); }
.v-upload .up-note.is-warning svg { color: var(--warning); }
.v-upload .up-note.is-critical svg { color: var(--critical-ink); }
.v-upload .up-go { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-top: 16px; }
.v-upload .up-hint { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-3); }

/* result */
.v-upload .up-res .card-actions .chip { height: 24px; padding: 0 8px; }
.v-upload .up-res-empty { min-height: 280px; }
.v-upload .up-pipe { margin: 0 -8px; }
.v-upload .up-pipe .step { padding: 8px 4px; }
.v-upload .up-pipe .step-title { white-space: nowrap; }
.v-upload .up-pipe .step-sub { min-height: 16px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.v-upload .up-pipe .step.is-warn .step-marker { background: var(--panel); border-color: var(--warning); color: var(--warning); }
.v-upload .up-verdict {
  display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; margin-top: 12px; padding-top: 16px;
  border-top: 1px solid var(--border); font-variant-numeric: tabular-nums;
}
.v-upload .up-vicon { display: inline-flex; color: var(--text-3); }
.v-upload .up-vicon svg { width: 20px; height: 20px; }
.v-upload .up-verdict.is-pass .up-vicon { color: var(--good); }
.v-upload .up-verdict.is-fail .up-vicon { color: var(--critical-ink); }
.v-upload .up-verdict.is-warn .up-vicon { color: var(--warning); }
.v-upload .up-vword { font-size: var(--fs-lg); line-height: var(--lh-lg); font-weight: 600; color: var(--text); }
.v-upload .up-vscore { font-size: var(--fs-md); color: var(--text); font-weight: 500; }
.v-upload .up-vthen { font-size: var(--fs-md); color: var(--text-2); }
.v-upload .up-verdict .btn { margin-left: auto; }
.v-upload .up-verdict .btn.is-arming { background: var(--critical-soft); border-color: rgba(220, 60, 61, 0.5); }
.v-upload .up-vdetail { flex-basis: 100%; font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-3); overflow-wrap: anywhere; }
.v-upload .up-vdetail:empty { display: none; }
.v-upload .up-meta:not(:empty) { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; }
.v-upload .up-group { margin-top: 20px; }
.v-upload .up-group-head {
  display: flex; align-items: center; gap: 8px; padding-bottom: 6px; border-bottom: 1px solid var(--border);
  font-size: var(--fs-md); line-height: var(--lh-md); font-weight: 500; color: var(--text-2);
}
.v-upload .up-group-count { margin-left: auto; font-size: var(--fs-sm); font-weight: 400; color: var(--text-3); font-variant-numeric: tabular-nums; }
.v-upload .up-checks:empty::after { content: attr(data-empty); display: block; padding: 8px 0; font-size: var(--fs-sm); color: var(--text-3); }
.v-upload .up-check { display: grid; grid-template-columns: 16px minmax(0, 1fr); column-gap: 10px; padding: 8px 0; }
.v-upload .up-check + .up-check { box-shadow: inset 0 1px 0 var(--grid); }
.v-upload .up-check.is-new { animation: up-in var(--dur-slow) var(--ease) both; }
.v-upload .up-cicon { display: inline-flex; margin-top: 2px; color: var(--text-3); }
.v-upload .up-cicon svg { width: 16px; height: 16px; }
.v-upload .up-check.is-pass .up-cicon { color: var(--good); }
.v-upload .up-check.is-fail .up-cicon { color: var(--critical-ink); }
.v-upload .up-ctitle { font-size: var(--fs-md); line-height: var(--lh-md); font-weight: 500; color: var(--text); overflow-wrap: anywhere; }
.v-upload .up-check.is-none .up-ctitle { color: var(--text-2); }
.v-upload .up-cwhy { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); overflow-wrap: anywhere; }
.v-upload .up-cwhy:empty { display: none; }
@keyframes up-in { from { opacity: 0; } to { opacity: 1; } }
`);

/* ------------------------------------------------------------------ copy */

const KIND_LABEL = { container: "Container", images: "Ảnh", files: "Tệp", model: "Mô hình" };
const KIND_WHAT = {
  container: "Luật kiểm hash lớp, user, khóa lộ; AI đọc thay đổi cấu hình và các bước build so với bản đang chạy",
  images: "AI nhìn từng ảnh và so với mô tả",
  files: "AI đọc phần văn bản thay đổi so với bản đang chạy",
};
const JUDGE_LABEL = { rules: "Luật (offline)", sim: "Giả lập", claude: "Claude · tính phí" };
const JUDGE_TIP = {
  rules: "Chấm bằng luật cố định, chạy tại chỗ, không cần mạng",
  sim: "Giả lập một giám khảo từ xa qua mạng; không tốn phí",
  claude: "Gọi API Claude để chấm: mỗi lần chấm một bản thử là một lần gọi có tính phí. Bấm hai lần để bật",
};
const IN_FLIGHT = { uploaded: "vừa tải lên", trial: "đang thử", approved: "chờ chốt", committing: "đang chốt" };
const JUDGING = new Set(["reading", "judging", "judged", "decided", "no_verdict"]);
const ARM_MS = 4000;

/* ------------------------------------------------- module state (survives tab switches) */

const store = {
  staged: [],          // [{name, size, kind}] from the server
  kind: null,          // package kind the staged files would become
  last: null,          // the last publish: {version, kind, notes, files, bytes, raft_index, previous, note, judge, warning}
  available: true,     // false in live mode (or a server without the upload API)
  missing: false,      // the server has no upload API at all
  limits: null,        // {file_bytes, total_bytes, files}
  apiAt: -1e9,         // performance.now() of the last API reply (older frames are ignored briefly)
};
const local = new Map();    // name → {name, file, size, state: queued|uploading|error, loaded, error, xhr}
const files = new Map();    // staged name → File (thumbnails)
const draft = { notes: "", desc: {} };
const listeners = new Set();
const trialSeen = new Map();  // "<version>@<create index>" → Raft index of its trial (the frame drops it later)
let pumping = false;
let publishing = false;
let justPublished = { version: 0, at: -1e9 };

function emit() {
  for (const fn of [...listeners]) {
    try { fn(); } catch (err) { console.error("[fleetcast] upload listener:", err); }
  }
}

function absorb(status) {
  if (!status || typeof status !== "object") return;
  if (Array.isArray(status.staged)) store.staged = status.staged;
  if ("kind" in status) store.kind = status.kind ?? null;
  if ("last" in status) store.last = status.last ?? null;
  if (typeof status.available === "boolean") store.available = status.available;
  if (status.limits) store.limits = status.limits;
  store.apiAt = performance.now();
}

function absorbFrame(f) {
  // the staging area moved to frame.upload_staging (frame.upload is now the package upload's progress)
  const up = f && (f.upload_staging || (f.upload && "staged" in f.upload ? f.upload : null));
  if (!up || performance.now() - store.apiAt < 1500) return;
  store.staged = Array.isArray(up.staged) ? up.staged : [];
  store.kind = up.kind ?? null;
  store.last = up.last ?? null;
}

const mbText = (n) => `${+(n / 1048576).toFixed(1)} MB`;

function detailOf(data, status) {
  const d = data && data.detail;
  if (typeof d === "string" && d) return d;
  if (Array.isArray(d) && d.length) return d.map((x) => (x && (x.msg || x.message)) || JSON.stringify(x)).join("; ");
  return status ? `Lỗi ${status}` : "Không gửi được tới máy chủ";
}

/** Fetch without core.api's toast (GET status, DELETE). → {ok, status, data}. */
async function call(method, path) {
  try {
    const res = await fetch(path, { method, cache: "no-store" });
    const text = await res.text().catch(() => "");
    let data = null;
    try { data = text ? JSON.parse(text) : {}; } catch { data = null; }
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

async function refreshStatus() {
  const r = await call("GET", "/api/upload");
  if (r.ok) {
    store.missing = false;
    absorb(r.data);
  } else if (r.status === 404 || r.status === 405) {
    store.missing = true;
    store.available = false;
  }
  emit();
}

/* ---------------------------------------------------------------- staging */

function precheck(entry) {
  const lim = store.limits || {};
  if (!entry.size) return `${entry.name}: file rỗng`;
  if (lim.file_bytes && entry.size > lim.file_bytes) {
    return `${entry.name}: vượt giới hạn ${mbText(lim.file_bytes)} mỗi file`;
  }
  const others = store.staged.filter((s) => s.name !== entry.name);
  if (lim.total_bytes && others.reduce((a, s) => a + (s.size || 0), 0) + entry.size > lim.total_bytes) {
    return `${entry.name}: vượt giới hạn ${mbText(lim.total_bytes)} mỗi lần tải lên`;
  }
  if (lim.files && others.length >= lim.files) return `tối đa ${lim.files} file mỗi lần tải lên`;
  return "";
}

function putFile(entry) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    entry.xhr = xhr;
    xhr.open("PUT", "/api/upload/files/" + encodeURIComponent(entry.name));
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      entry.loaded = e.loaded;
      emit();
    };
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { data = null; }
      const ok = xhr.status >= 200 && xhr.status < 300;
      resolve({ ok, data, error: ok ? "" : detailOf(data, xhr.status) });
    };
    xhr.onerror = () => resolve({ ok: false, data: null, error: "Không gửi được tới máy chủ" });
    xhr.onabort = () => resolve({ ok: false, aborted: true });
    xhr.send(entry.file);
  });
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    for (;;) {
      const entry = [...local.values()].find((e) => e.state === "queued");
      if (!entry) break;
      const err = precheck(entry);
      if (err) {
        entry.state = "error";
        entry.error = err;
        emit();
        continue;
      }
      entry.state = "uploading";
      entry.loaded = 0;
      emit();
      const res = await putFile(entry);
      entry.xhr = null;
      if (local.get(entry.name) !== entry) continue;  // replaced by a newer pick, or cleared
      if (res.ok) {
        absorb(res.data);
        files.set((res.data && res.data.name) || entry.name, entry.file);
        local.delete(entry.name);
      } else if (res.aborted) {
        local.delete(entry.name);
      } else {
        entry.state = "error";
        entry.error = res.error;
      }
      emit();
    }
  } finally {
    pumping = false;
  }
}

function addFiles(list) {
  for (const file of list) {
    const prev = local.get(file.name);
    if (prev) {
      if (prev.xhr) prev.xhr.abort();
      local.delete(file.name);  // re-append: the newest pick goes last
    }
    local.set(file.name, { name: file.name, file, size: file.size, state: "queued", loaded: 0, error: "", xhr: null });
  }
  emit();
  pump();
}

function dropLocal(name) {
  const e = local.get(name);
  if (!e) return;
  if (e.xhr) e.xhr.abort();
  local.delete(name);
  emit();
}

async function clearAll() {
  for (const e of local.values()) if (e.xhr) e.xhr.abort();
  local.clear();
  files.clear();
  draft.desc = {};
  emit();
  const r = await call("DELETE", "/api/upload");
  if (r.ok) absorb(r.data);
  else toast(detailOf(r.data, r.status), "critical");
  emit();
}

/* ------------------------------------------------------------------ view */

/** Mount the upload screen into container; returns { update(frame), unmount() }. */
export function mount(container, ctx = {}) {
  let alive = true;
  let last = null;           // newest frame
  let painted = false;
  let raf = 0;
  let judgePending = "";
  let arming = "";
  let armTimer = 0;
  let revokeArmed = 0;
  let revokeTimer = 0;
  let revoking = false;
  let notesKey = "";
  let resPainted = false;
  let resKey = "";
  let metaKey = "";
  let verdictKey = "";
  const thumbs = new Map();  // name → {file, url}
  const reduced = () => prefersReducedMotion();
  const show = (node, on) => { if (node.hidden === on) node.hidden = !on; };

  /* --------------------------------------------------------- 0. unavailable note */
  const offText = el("span");
  const offNote = el("div", { class: "up-off", hidden: true }, icon("info", 16), offText);

  /* --------------------------------------------------------- 1. files */
  const picker = el("input", { type: "file", multiple: true, hidden: true, tabindex: "-1", "aria-hidden": "true" });
  const limitsText = el("span", { class: "up-drop-sub" });
  const drop = el("div", { class: "up-drop", role: "button", tabindex: "0", "aria-label": "Chọn file để tải lên" },
    icon("upload", 20),
    el("span", { class: "up-drop-main" }, "Kéo file vào đây hoặc bấm để chọn"),
    limitsText);
  const fileRows = el("div", { class: "up-files", role: "list" });
  const totalText = el("span", { class: "num" });
  const clearBtn = el("button", { class: "btn btn--sm btn--danger", type: "button", onclick: () => clearAll() }, "Xóa hết");
  const kindName = el("span", { class: "up-kind-name" });
  const kindWhat = el("span");
  const kindSub = el("span", { class: "up-kind-sub" });
  const kindLine = el("div", { class: "up-kind", hidden: true },
    el("span", { class: "faint" }, "Loại gói"), kindName, el("span", { class: "faint", "aria-hidden": "true" }, "·"), kindWhat, kindSub);

  /* --------------------------------------------------------- 2. notes */
  const notesBox = el("textarea", {
    class: "input", rows: "3", maxlength: "2000", placeholder: "Bản này thay đổi gì?",
    oninput: () => { draft.notes = notesBox.value; schedule(); },
  });
  notesBox.value = draft.notes;
  const imgList = el("div", { class: "up-imgs-list" });
  const imgSec = el("div", { class: "up-imgs", hidden: true },
    el("span", { class: "field-label", "data-tip": "Giám khảo so từng ảnh với mô tả của nó" }, "Mô tả ảnh"), imgList);

  /* --------------------------------------------------------- 3. judge + publish */
  const seg = el("div", { class: "seg", role: "group", "aria-label": "Loại giám khảo" });
  const judgeName = el("span", { class: "up-judge-name" });
  const judgeNotes = el("div", { class: "up-notes" });
  const goLabel = el("span", null, "Phát hành");
  const goBtn = el("button", { class: "btn btn--primary", type: "button", onclick: () => publish() }, icon("send", 16), goLabel);
  const goHint = el("span", { class: "up-hint", "aria-live": "polite" });

  function step(n, title, side, ...body) {
    const mark = el("span", { class: "up-mark", "aria-hidden": "true" }, String(n));
    const node = el("section", { class: "up-step", "aria-label": title },
      mark,
      el("div", { class: "up-sbody" },
        el("div", { class: "up-head" }, el("span", { class: "up-title" }, title), side ? el("div", { class: "up-head-side" }, side) : null),
        ...body));
    node._mark = mark;
    node._n = n;
    node._state = "";
    return node;
  }
  const step1 = step(1, "Chọn file", [totalText, clearBtn], drop, picker, fileRows, kindLine);
  const step2 = step(2, "Mô tả", null,
    el("label", { class: "field up-field" }, el("span", { class: "field-label" }, "Ghi chú phát hành"), notesBox),
    imgSec);
  const step3 = step(3, "Giám khảo", null,
    el("div", { class: "up-judge" }, seg, judgeName),
    judgeNotes,
    el("div", { class: "up-go" }, goBtn, goHint));
  const formCard = el("div", { class: "card up-form" }, offNote, step1, step2, step3);

  /* --------------------------------------------------------- result */
  const resActions = el("div", { class: "card-actions" });
  const resEmpty = el("div", { class: "empty up-res-empty" },
    el("div", { class: "empty-icon" }, icon("judge", 20)),
    el("div", { class: "empty-title" }, "Chưa có bản tải lên"),
    el("div", { class: "empty-sub" }, "Phát hành một bản để xem giám khảo chấm."));
  const pipe = el("ol", { class: "stepper stepper--horizontal up-pipe", "aria-label": "Tiến trình" });
  const vIcon = el("span", { class: "up-vicon", "aria-hidden": "true" });
  const vWord = el("span", { class: "up-vword" });
  const vScore = el("span", { class: "up-vscore" });
  const vThen = el("span", { class: "up-vthen" });
  const revokeLabel = el("span");
  const revokeBtn = el("button", { class: "btn btn--sm btn--danger", type: "button", hidden: true, onclick: () => revoke() }, revokeLabel);
  const vDetail = el("span", { class: "up-vdetail" });
  const verdict = el("div", { class: "up-verdict", "aria-live": "polite" }, vIcon, vWord, vScore, vThen, revokeBtn, vDetail);
  const meta = el("div", { class: "up-meta" });
  const hardName = el("span", null, "Kiểm cứng (luật)");
  const hardCount = el("span", { class: "up-group-count" });
  const hardList = el("div", { class: "up-checks", role: "list", "data-empty": "Chưa có kết quả" });
  const judgeTitle = el("span");
  const judgeCount = el("span", { class: "up-group-count" });
  const judgeList = el("div", { class: "up-checks", role: "list", "data-empty": "Chưa có kết quả" });
  const resBody = el("div", { hidden: true },
    pipe, verdict, meta,
    el("div", { class: "up-group" }, el("div", { class: "up-group-head" }, hardName, hardCount), hardList),
    el("div", { class: "up-group" }, el("div", { class: "up-group-head" }, judgeTitle, judgeCount), judgeList));
  const resCard = el("section", { class: "card up-res", "aria-label": "Kết quả chấm" },
    el("div", { class: "card-title" }, "Kết quả", resActions),
    el("div", { class: "card-body" }, resEmpty, resBody));

  container.append(
    el("header", { class: "view-header" }, el("h1", ctx.title || "Tải lên")),
    el("div", { class: "up-grid" }, formCard, resCard));

  /* --------------------------------------------------------- input wiring */
  const canUpload = () => store.available && !store.missing && (!last || last.mode !== "live");
  const pick = () => { if (canUpload()) picker.click(); };
  drop.addEventListener("click", pick);
  drop.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); }
  });
  picker.addEventListener("change", () => {
    const list = [...(picker.files || [])];
    picker.value = "";
    if (list.length) addFiles(list);
  });
  const hasFiles = (e) => !!(e.dataTransfer && [...(e.dataTransfer.types || [])].includes("Files"));
  const onOver = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();  // also keeps the browser from opening a file dropped beside the zone
    e.dataTransfer.dropEffect = canUpload() ? "copy" : "none";
    drop.classList.toggle("is-over", canUpload());
  };
  const onLeave = (e) => {
    if (e.relatedTarget && container.contains(e.relatedTarget)) return;
    drop.classList.remove("is-over");
  };
  const onDrop = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    drop.classList.remove("is-over");
    if (!canUpload()) return;
    const out = [];
    let dirs = 0;
    const items = e.dataTransfer.items ? [...e.dataTransfer.items] : [];
    if (items.length) {
      for (const it of items) {
        if (it.kind !== "file") continue;
        const entry = typeof it.webkitGetAsEntry === "function" ? it.webkitGetAsEntry() : null;
        if (entry && entry.isDirectory) { dirs += 1; continue; }
        const f = it.getAsFile();
        if (f) out.push(f);
      }
    } else {
      out.push(...(e.dataTransfer.files || []));
    }
    if (dirs) toast(`Bỏ qua ${dirs} thư mục: chọn từng file`, "warning");
    if (out.length) addFiles(out);
  };
  container.addEventListener("dragover", onOver);
  container.addEventListener("dragleave", onLeave);
  container.addEventListener("drop", onDrop);

  function schedule() {
    if (raf || !alive) return;
    raf = requestAnimationFrame(() => { raf = 0; if (alive) paintForm(); });
  }
  listeners.add(schedule);

  /* --------------------------------------------------------- 1. file rows */
  function rowsModel() {
    const rows = store.staged.map((s) => ({ name: s.name, size: s.size, kind: s.kind, up: local.get(s.name) || null }));
    const have = new Set(rows.map((r) => r.name));
    for (const e of local.values()) if (!have.has(e.name)) rows.push({ name: e.name, size: e.size, kind: null, up: e });
    return rows;
  }

  function renderFile() {
    const name = el("span", { class: "up-fname" });
    const size = el("span", { class: "up-fsize" });
    const kind = el("span", { class: "badge" });
    const state = el("span", { class: "up-fstate" });
    const err = el("div", { class: "up-ferr", hidden: true }, icon("alert", 14), el("span"));
    const row = el("div", { class: ["up-file", painted && !reduced() && "is-new"], role: "listitem" }, name, size, kind, state, err);
    row._f = { name, size, kind, state, err, errText: err.lastChild, key: "", bar: null, pct: null };
    return row;
  }

  function updateFile(row, r) {
    const d = row._f;
    setText(d.name, r.name);
    d.name.title = r.name;
    setText(d.size, fmt.bytes(r.size));
    const kind = r.up ? null : r.kind;
    setText(d.kind, kind ? KIND_LABEL[kind] || kind : "");
    d.kind.style.visibility = kind ? "" : "hidden";
    const st = r.up ? r.up.state : "staged";
    if (d.key !== st) {
      d.key = st;
      const dismiss = () => el("button", {
        class: "btn btn--ghost btn--sm btn--icon", type: "button", "aria-label": st === "uploading" ? "Hủy tải lên" : "Bỏ file này",
        "data-tip": st === "uploading" ? "Hủy" : "Bỏ", "data-tip-pos": "bottom-end", onclick: () => dropLocal(r.name),
      }, icon("x", 14));
      d.bar = null;
      d.pct = null;
      if (st === "uploading") {
        d.bar = el("div", { class: "progress", role: "progressbar", "aria-label": "Tiến độ tải lên" }, el("span"));
        d.pct = el("span", { class: "num" });
        d.state.replaceChildren(d.pct, d.bar, dismiss());
      } else if (st === "queued") {
        d.state.replaceChildren(el("span", null, "Chờ"), dismiss());
      } else if (st === "error") {
        d.state.replaceChildren(dismiss());  // the message line below carries the status
      } else {
        d.state.replaceChildren(el("span", { title: "Đã tải lên", role: "img", "aria-label": "Đã tải lên", style: "display:inline-flex" }, icon("check", 16)));
      }
    }
    if (d.bar) {
      const p = r.up.size ? Math.min(1, r.up.loaded / r.up.size) : 0;
      d.bar.style.setProperty("--p", String(p));
      d.bar.setAttribute("aria-valuenow", String(Math.round(p * 100)));
      setText(d.pct, fmt.pct(p));
    }
    const msg = r.up && r.up.state === "error" ? r.up.error : "";
    show(d.err, !!msg);
    setText(d.errText, msg);
  }

  /* --------------------------------------------------------- 2. image rows */
  function thumbUrl(name, size) {
    const file = files.get(name);
    if (!file || file.size !== size) return "";
    const t = thumbs.get(name);
    if (t && t.file === file) return t.url;
    if (t) URL.revokeObjectURL(t.url);
    const url = URL.createObjectURL(file);
    thumbs.set(name, { file, url });
    return url;
  }

  function renderImg(s) {
    const thumb = el("div", { class: "up-thumb" });
    const name = el("span", { class: "up-img-name" });
    const input = el("input", {
      class: "input", type: "text", maxlength: "500", autocomplete: "off",
      placeholder: "Ảnh có gì, ví dụ: 2 hình sao màu đỏ", "aria-label": `Mô tả ${s.name}`,
      oninput: () => { draft.desc[s.name] = input.value; schedule(); },
    });
    input.value = draft.desc[s.name] || "";
    const row = el("div", { class: ["up-img", painted && !reduced() && "is-new"] }, thumb, el("div", { class: "up-img-body" }, name, input));
    row._i = { thumb, name, input, url: null };
    return row;
  }

  function updateImg(row, s, disabled) {
    const d = row._i;
    setText(d.name, s.name);
    d.name.title = s.name;
    const url = thumbUrl(s.name, s.size);
    if (d.url !== url) {
      d.url = url;
      d.thumb.replaceChildren(url ? el("img", { src: url, alt: "", loading: "lazy", decoding: "async" }) : icon("camera", 16));
    }
    if (document.activeElement !== d.input && d.input.value !== (draft.desc[s.name] || "")) d.input.value = draft.desc[s.name] || "";
    d.input.disabled = disabled;
  }

  /* --------------------------------------------------------- step state + publish gate */
  function blocker(f) {
    const busy = [...local.values()].some((e) => e.state === "queued" || e.state === "uploading");
    if (busy) return "Đang tải file lên…";
    if (!store.staged.length) return "Chưa có file";
    if (!draft.notes.trim()) return "Cần ghi chú phát hành";
    if (store.kind === "images") {
      const miss = store.staged.filter((s) => !String(draft.desc[s.name] || "").trim()).length;
      if (miss) return `Thiếu mô tả cho ${miss} ảnh`;
    }
    const scene = (f && f.scene) || {};
    if (scene.status === "running") return `Cảnh ${scene.n || ""} đang chạy: chờ cảnh xong`;
    const raft = (f && f.raft) || {};
    const fly = (raft.versions || []).find((v) => IN_FLIGHT[v.state]);
    if (fly) return `${fly.label || fmt.ver(fly.version)} ${IN_FLIGHT[fly.state]}: chờ xong hoặc thu hồi`;
    if (f && f.raft && !raft.leader) return "Chưa có leader Raft";
    return "";
  }

  function setStep(node, state) {
    if (node._state === state) return;
    node._state = state;
    node.classList.toggle("is-done", state === "done");
    node.classList.toggle("is-active", state === "active");
    node._mark.replaceChildren(state === "done" ? icon("check", 12) : String(node._n));
  }

  function nextVersion(f) {
    const vs = ((f && f.raft && f.raft.versions) || []).map((v) => v.version);
    return (vs.length ? Math.max(...vs) : 0) + 1;
  }

  function sameKindCurrent(f, kind) {
    const raft = (f && f.raft) || {};
    if (!raft.current) return null;
    const row = (raft.versions || []).find((v) => v.version === raft.current);
    return row && row.kind === kind ? row : null;
  }

  function paintForm() {
    const f = last;
    const avail = canUpload();
    const live = !!(f && f.mode === "live");
    show(offNote, !avail);
    setText(offText, live || !store.missing ? "Tải lên chỉ có ở chế độ mô phỏng." : "Máy chủ này chưa có API tải lên.");

    // 1. files
    const lim = store.limits;
    setText(limitsText, lim
      ? `Tối đa ${mbText(lim.file_bytes)} mỗi file · ${mbText(lim.total_bytes)} mỗi lần · ${lim.files} file`
      : "");
    drop.classList.toggle("is-disabled", !avail);
    drop.setAttribute("aria-disabled", String(!avail));
    drop.tabIndex = avail ? 0 : -1;
    const rows = rowsModel();
    syncList(fileRows, rows, "name", renderFile, updateFile);
    const total = store.staged.reduce((a, s) => a + (s.size || 0), 0);
    setText(totalText, store.staged.length ? `${store.staged.length} file · ${fmt.bytes(total)}` : "");
    show(clearBtn, rows.length > 0);
    clearBtn.disabled = !avail || publishing;

    const kind = store.staged.length ? store.kind : null;
    show(kindLine, !!kind);
    if (kind) {
      setText(kindName, KIND_LABEL[kind] || kind);
      setText(kindWhat, KIND_WHAT[kind] || "");
      const cur = sameKindCurrent(f, kind);
      const raft = (f && f.raft) || {};
      setText(kindSub, cur
        ? `So với ${cur.label || fmt.ver(cur.version)} đang chạy.`
        : raft.current ? "Đội máy đang chạy loại khác: không có bản cũ để so, mọi thứ là mới." : "Chưa có bản nào đang chạy: mọi thứ là mới.");
    }

    // 2. notes + descriptions
    notesBox.disabled = !avail;
    if (document.activeElement !== notesBox && notesBox.value !== draft.notes) notesBox.value = draft.notes;
    const imgs = kind === "images" ? store.staged : [];
    show(imgSec, imgs.length > 0);
    syncList(imgList, imgs, "name", renderImg, (row, s) => updateImg(row, s, !avail));
    for (const [name, t] of thumbs) {
      if (!files.has(name)) { URL.revokeObjectURL(t.url); thumbs.delete(name); }
    }

    // steps
    const busy = [...local.values()].some((e) => e.state === "queued" || e.state === "uploading");
    const done1 = store.staged.length > 0 && !busy;
    const done2 = !!draft.notes.trim() && !(kind === "images" && store.staged.some((s) => !String(draft.desc[s.name] || "").trim()));
    setStep(step1, done1 ? "done" : "active");
    setStep(step2, done2 ? "done" : done1 ? "active" : "");
    setStep(step3, done1 && done2 ? "active" : "");

    // publish
    const why = avail ? blocker(f) : "";
    setText(goLabel, publishing ? "Đang phát hành…" : `Phát hành ${fmt.ver(nextVersion(f))}`);
    goBtn.disabled = !avail || publishing || !!why;
    if (publishing) goBtn.setAttribute("aria-busy", "true");
    else goBtn.removeAttribute("aria-busy");
    setText(goHint, publishing ? "" : why);

    if (f) paintJudge(f);
    painted = true;
  }

  /* --------------------------------------------------------- 3. judge */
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
    if (kind === "claude") b.classList.add("up-paid");
    b._label = label;
    return b;
  }

  function paintJudge(f) {
    const j = f.validator || {};
    const avail = canUpload();
    const kinds = Array.isArray(j.kinds) ? j.kinds : [];
    syncList(seg, kinds, (k) => k, renderKind, (b, kind) => {
      const armed = arming === kind;
      setText(b._label, armed ? "Bấm lại để bật · tính phí" : JUDGE_LABEL[kind] || kind);
      b.classList.toggle("is-arming", armed);
      b.setAttribute("aria-pressed", String(kind === j.judge_kind));
      b.disabled = !avail || !!judgePending || j.alive === false;
      if (judgePending === kind) b.setAttribute("aria-busy", "true");
      else b.removeAttribute("aria-busy");
    });
    const where = j.remote === true ? "qua mạng" : j.remote === false ? "tại chỗ" : "";
    setText(judgeName, j.judge ? `đang dùng ${j.judge}${where ? " · " + where : ""}` : "");

    const kind = store.staged.length ? store.kind : null;
    const notes = [];
    if (j.alive === false) notes.push(["critical", "circleX", "Giám khảo không trả lời: bản mới sẽ chờ ở phòng thử."]);
    else if (j.blocked) notes.push(["warning", "alert", "Mạng tới giám khảo đang bị chặn (tab Sự cố): chưa có phán quyết."]);
    if (j.judge_kind === "claude") notes.push(["warning", "alert", "Mỗi lần chấm là một lần gọi API Claude có tính phí."]);
    if (kind === "images" && j.judge_kind === "sim") {
      notes.push(["warning", "alert", "Giám khảo giả lập chỉ đọc được hình vẽ demo; ảnh thật cần giám khảo Claude, nếu không bản này không có phán quyết và ở lại phòng thử."]);
    } else if (kind === "images" && j.judge_kind === "rules") {
      notes.push(["info", "info", "Luật không nhìn được ảnh: mô tả được cho đạt, chỉ kiểm cứng có tác dụng."]);
    }
    const key = notes.map((n) => n.join("|")).join("\n");
    if (key !== notesKey) {
      notesKey = key;
      judgeNotes.replaceChildren(...notes.map(([tone, ic, text]) =>
        el("div", { class: ["up-note", tone !== "info" && "is-" + tone] }, icon(ic, 14), el("span", null, text))));
    }
  }

  /* --------------------------------------------------------- publish */
  async function publish() {
    if (publishing || !canUpload() || blocker(last)) return;
    const body = { notes: draft.notes.trim() };
    if (store.kind === "images") {
      body.descriptions = Object.fromEntries(store.staged.map((s) => [s.name, String(draft.desc[s.name] || "").trim()]));
    }
    publishing = true;
    emit();
    const res = await api.post("upload/publish", body);
    publishing = false;
    if (res && res.version) {
      const { ok, ...rec } = res;
      store.last = rec;
      store.staged = [];
      store.kind = null;
      store.apiAt = performance.now();
      justPublished = { version: rec.version, at: performance.now() };
      files.clear();
      draft.notes = "";
      draft.desc = {};
      notesBox.value = "";
      toast(`Đã nhận ${fmt.ver(rec.version)}. Đang thử, có kết quả sẽ báo.`, "good");
      if (alive) {
        if (last) paintResult(last);
        resCard.scrollIntoView({ block: "nearest", behavior: reduced() ? "auto" : "smooth" });
      }
    }
    emit();
  }

  /* --------------------------------------------------------- result */
  function disarmRevoke() {
    clearTimeout(revokeTimer);
    revokeTimer = 0;
    revokeArmed = 0;
  }

  async function revoke() {
    const v = store.last && store.last.version;
    if (!v || revoking) return;
    if (revokeArmed !== v) {
      disarmRevoke();
      revokeArmed = v;
      revokeTimer = setTimeout(() => { revokeTimer = 0; revokeArmed = 0; if (alive && last) paintResult(last); }, ARM_MS);
      if (last) paintResult(last);
      return;
    }
    disarmRevoke();
    revoking = true;
    if (last) paintResult(last);
    const res = await api.post("action/revoke", { version: v, reason: "người dùng (tab Tải lên)" });
    revoking = false;
    if (!alive) return;
    if (res) toast(`Đã ghi cờ thu hồi ${fmt.ver(v)}`, "warning");
    if (last) paintResult(last);
  }

  /** The uploaded version in this fleet: {v, row|null, pending} or null (none / another fleet's). */
  function target(f) {
    const rec = store.last;
    if (!rec || !rec.version) return null;
    const raft = f.raft || {};
    const row = (raft.versions || []).find((x) => x.version === rec.version) || null;
    if (!row) {
      const fresh = justPublished.version === rec.version && performance.now() - justPublished.at < 15000;
      return fresh ? { v: rec.version, row: null } : null;
    }
    // A fleet reset reuses version numbers: the create index tells them apart.
    if (rec.raft_index > 0 && row.index > 0 && rec.raft_index !== row.index) return null;
    return { v: rec.version, row };
  }

  function pipeModel(v, row, ev, dec, death, raft) {
    const st = row ? row.state : "";
    const judged = !!dec || !!(ev && JUDGING.has(ev.stage));
    const noVerdict = !dec && !!ev && ev.stage === "no_verdict";
    const dead = st === "dead" || !!death;
    const idx = (n) => (n > 0 ? `Raft #${n}` : "");
    const tk = row ? `${v}@${row.index}` : "";
    if (tk && raft.trial === v && raft.trial_index > 0) {
      if (trialSeen.size > 32) trialSeen.delete(trialSeen.keys().next().value);
      trialSeen.set(tk, raft.trial_index);
    }
    const steps = [
      { id: "up", title: "Tải lên", sub: row ? idx(row.index) : "đang ghi" },
      { id: "trial", title: "Thử", sub: idx(trialSeen.get(tk) || 0) },
      { id: "judge", title: "Chấm", sub: "" },
    ];
    const judge = steps[2];
    if (dec) judge.sub = `${dec.passed}/${dec.total}`;
    else if (noVerdict) judge.sub = "không có phán quyết";
    else if (ev && ev.stage === "reading") judge.sub = "đọc gói";
    else if (ev && ev.total) judge.sub = `${ev.answered}/${ev.total}`;
    let at;
    if (!row) at = 0;
    else if (dead) at = 3;
    else if (st === "uploaded") at = 1;
    else if (st === "trial") at = judged ? 2 : 1;
    else if (st === "approved" || st === "committing") at = 3;
    else at = 5;
    if (dead) {
      const by = death ? (death.by === "validator" ? " · giám khảo" : death.by === "operator" ? " · người vận hành" : "") : "";
      steps.push({ id: "dead", title: "Thu hồi", sub: death ? idx(death.index) + by : "" });
      steps[0].state = "done";
      steps[1].state = judged || !!ev ? "done" : "";  // revoked before the trial room loaded it: not reached
      judge.state = dec ? (dec.verdict === "pass" ? "done" : "error") : "";
      steps[3].state = "error";
      return steps;
    }
    const tx = raft.open_tx && raft.open_tx.version === v ? raft.open_tx
      : raft.last_tx && raft.last_tx.version === v ? raft.last_tx : null;
    let tpcSub = "";
    if (tx && tx.state === "started") tpcSub = `chờ ${tx.participants} máy`;
    else if (tx && tx.state === "commit") tpcSub = idx(tx.decision_index);
    else if (tx && tx.state === "abort") tpcSub = "hủy rào, thử lại";
    steps.push({ id: "tpc", title: "Chốt 2PC", sub: tpcSub });
    steps.push({ id: "current", title: "Hiện hành", sub: st === "current" ? idx(row.state_index) : st === "retired" ? "đã thay" : "" });
    steps.forEach((s, i) => { s.state = i < at ? "done" : i === at ? "active" : ""; });
    if (noVerdict && at === 2) judge.state = "warn";
    return steps;
  }

  function renderPipeStep(s) {
    const marker = el("span", { class: "step-marker", "aria-hidden": "true" });
    const title = el("span", { class: "step-title" });
    const sub = el("span", { class: "step-sub" });
    const node = el("li", { class: "step" }, marker, el("div", { class: "step-body" }, title, sub));
    node._p = { marker, title, sub, key: "" };
    return node;
  }

  function updatePipeStep(node, s, i) {
    const d = node._p;
    setText(d.title, s.title);
    setText(d.sub, s.sub);
    const key = `${s.state}|${i}`;
    if (d.key === key) return;
    d.key = key;
    node.classList.toggle("is-done", s.state === "done");
    node.classList.toggle("is-active", s.state === "active" || s.state === "warn");
    node.classList.toggle("is-warn", s.state === "warn");
    node.classList.toggle("is-error", s.state === "error");
    const ic = s.state === "done" ? "check" : s.state === "error" ? "x" : s.state === "warn" ? "alert" : "";
    d.marker.replaceChildren(ic ? icon(ic, 12) : String(i + 1));
    const word = { done: "xong", active: "đang làm", warn: "kẹt", error: "lỗi" }[s.state] || "chưa tới";
    node.setAttribute("aria-label", `${s.title}: ${word}${s.sub ? " · " + s.sub : ""}`);
  }

  const CHECK_WORD = { pass: "Đạt", fail: "Trượt", wait: "Đang chờ", none: "Chưa chấm" };
  function renderCheck() {
    const ic = el("span", { class: "up-cicon", role: "img" });
    const title = el("div", { class: "up-ctitle" });
    const why = el("div", { class: "up-cwhy" });
    const row = el("div", { class: ["up-check", resPainted && !reduced() && "is-new"], role: "listitem" },
      ic, el("div", null, title, why));
    row._c = { ic, title, why, st: "" };
    return row;
  }

  function updateCheck(row, c, decided) {
    const d = row._c;
    const st = c.pass === true ? "pass" : c.pass === false ? "fail" : decided ? "none" : "wait";
    setText(d.title, c.title || c.id);
    setText(d.why, c.why || "");
    if (d.st === st) return;
    const changed = d.st !== "";
    d.st = st;
    row.classList.toggle("is-pass", st === "pass");
    row.classList.toggle("is-fail", st === "fail");
    row.classList.toggle("is-none", st === "none" || st === "wait");
    d.ic.replaceChildren(icon(st === "pass" ? "circleCheck" : st === "fail" ? "circleX" : st === "wait" ? "clock" : "minus", 16));
    d.ic.setAttribute("aria-label", CHECK_WORD[st]);
    d.ic.title = CHECK_WORD[st];
    if (changed && !reduced() && typeof d.ic.animate === "function") {
      d.ic.animate([{ opacity: 0.2, transform: "scale(0.8)" }, { opacity: 1, transform: "scale(1)" }], { duration: 240, easing: "cubic-bezier(0.2, 0, 0, 1)" });
    }
  }

  function countText(list) {
    const graded = list.filter((c) => c.pass !== null && c.pass !== undefined);
    if (!list.length) return "";
    const ok = graded.filter((c) => c.pass).length;
    return graded.length ? `${ok}/${graded.length} đạt` + (graded.length < list.length ? ` · ${list.length - graded.length} chưa chấm` : "")
      : `${list.length} mục`;
  }

  function paintResult(f) {
    const t = target(f);
    show(resEmpty, !t);
    show(resBody, !!t);
    const rec = store.last || {};
    const ak = t ? `${t.v}|${rec.kind}|${(rec.files || []).length}|${rec.bytes}` : "";
    if (ak !== resKey) {
      resKey = ak;
      resPainted = false;  // a different version: its first rows appear without the fade
      resActions.replaceChildren(...(t ? [
        el("span", { class: "chip chip--version", style: { "--c": versionColor(t.v) } },
          el("span", { class: "chip-dot", "aria-hidden": "true" }), el("b", null, fmt.ver(t.v))),
        el("span", { class: "num" }, [KIND_LABEL[rec.kind] || rec.kind, `${(rec.files || []).length} file`, fmt.bytes(rec.bytes)].filter(Boolean).join(" · ")),
      ] : []));
    }
    if (!t) { disarmRevoke(); return; }
    const raft = f.raft || {};
    const j = f.validator || {};
    const v = t.v;
    const ev = (j.eval || {})[v] || null;
    const dec = (j.decided || {})[v] || null;
    const err = (j.errors || {})[v] || "";
    const death = (raft.deaths || []).find((d) => d.version === v) || null;
    const row = t.row;
    const st = row ? row.state : "";

    syncList(pipe, pipeModel(v, row, ev, dec, death, raft), "id", renderPipeStep, updatePipeStep);

    // verdict line
    let tone = "";
    let ic = "clock";
    let word = "";
    let score = "";
    let then = "";
    let detail = "";
    if (dec) {
      const pass = dec.verdict === "pass";
      tone = pass ? "pass" : "fail";
      ic = pass ? "circleCheck" : "circleX";
      word = pass ? "Đạt" : "Trượt";
      score = `${dec.passed}/${dec.total} mục · ${fmt.pct(dec.score)}`;
      then = pass ? (st === "current" || st === "retired" ? "Đã lên cả đội" : "→ lên cả đội")
        : (st === "dead" || death ? "Đã thu hồi" : "→ thu hồi");
      if (dec.decided_by === "hard_checks") detail = "Kiểm cứng trượt nên giám khảo không được hỏi.";
    } else if (st === "dead" || death) {
      tone = "fail";
      ic = "circleX";
      word = "Đã thu hồi";
      detail = death && death.reason ? String(death.reason) : "";
    } else if ((ev && ev.stage === "no_verdict") || err) {
      tone = "warn";
      ic = "alert";
      word = "Chưa có phán quyết";
      then = "bản ở lại phòng thử";
      detail = err ? String(err) : "";
    } else if (ev && (ev.stage === "judged" || ev.stage === "decided")) {
      word = "Đã chấm";
      score = ev.total ? `${ev.answered}/${ev.total} mục` : "";
      then = "đang ghi phán quyết vào Raft";
    } else {
      const judging = ev && JUDGING.has(ev.stage);
      word = !row ? "Đang ghi vào Raft" : judging ? "Đang chấm" : "Chờ giám khảo";
      score = ev && ev.total ? `${ev.answered}/${ev.total} mục` : "";
    }
    const stuck = !!row && (st === "uploaded" || st === "trial") && !dec && tone === "warn";
    const vk = [tone, ic, word, score, then, detail].join("|");
    if (vk !== verdictKey) {
      verdictKey = vk;
      verdict.classList.toggle("is-pass", tone === "pass");
      verdict.classList.toggle("is-fail", tone === "fail");
      verdict.classList.toggle("is-warn", tone === "warn");
      vIcon.replaceChildren(icon(ic, 20));
      setText(vWord, word);
      setText(vScore, score);
      setText(vThen, then);
      setText(vDetail, detail);
      vDetail.title = detail;
    }
    show(revokeBtn, stuck);
    if (!stuck && revokeArmed) disarmRevoke();
    revokeBtn.disabled = revoking;
    revokeBtn.classList.toggle("is-arming", revokeArmed === v);
    setText(revokeLabel, revoking ? "Đang thu hồi…" : revokeArmed === v ? "Bấm lại để thu hồi" : `Thu hồi ${fmt.ver(v)}`);

    // publish note + warning
    const mk = `${rec.note || ""}|${rec.warning || ""}`;
    if (mk !== metaKey) {
      metaKey = mk;
      const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
      meta.replaceChildren(
        rec.warning ? el("div", { class: "up-note is-warning" }, icon("alert", 14), el("span", null, cap(rec.warning))) : "",
        rec.note ? el("div", { class: "up-note" }, icon("info", 14), el("span", null, cap(rec.note))) : "");
    }

    // checklist
    const checks = (dec && Array.isArray(dec.checks) && dec.checks.length ? dec.checks : ev && ev.checks) || [];
    const hard = checks.filter((c) => c.by === "hard_checks");
    const judged = checks.filter((c) => c.by !== "hard_checks");
    const decided = !!dec;
    syncList(hardList, hard, (c) => "h:" + c.id, renderCheck, (r, c) => updateCheck(r, c, decided));
    syncList(judgeList, judged, (c) => "j:" + c.id, renderCheck, (r, c) => updateCheck(r, c, decided));
    setText(hardCount, countText(hard));
    setText(judgeCount, countText(judged));
    // Decided by the judge: its name. Still in flight: whoever is active now grades it. Otherwise
    // (revoked before a verdict): the judge that was active when it was published.
    const inFlight = !row || !!IN_FLIGHT[st];
    const jname = dec && dec.decided_by === "judge" && dec.judge ? dec.judge
      : inFlight ? j.judge || rec.judge || "" : rec.judge || j.judge || "";
    setText(judgeTitle, jname ? `Giám khảo (${jname})` : "Giám khảo");
    const waitText = !row ? "Chưa có kết quả" : ev && ev.stage === "reading" ? "Đang đọc gói…" : "Chưa có kết quả";
    if (hardList.dataset.empty !== waitText) { hardList.dataset.empty = waitText; judgeList.dataset.empty = waitText; }
    resPainted = true;
  }

  /* --------------------------------------------------------- start */
  refreshStatus();
  paintForm();

  return {
    update(frame) {
      if (!alive || !frame) return;
      last = frame;
      absorbFrame(frame);
      paintForm();
      paintResult(frame);
    },
    unmount() {
      alive = false;
      listeners.delete(schedule);
      cancelAnimationFrame(raf);
      disarm();
      disarmRevoke();
      container.removeEventListener("dragover", onOver);
      container.removeEventListener("dragleave", onLeave);
      container.removeEventListener("drop", onDrop);
      for (const t of thumbs.values()) URL.revokeObjectURL(t.url);
      thumbs.clear();
    },
  };
}
