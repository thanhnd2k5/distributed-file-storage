/**
 * "Gói vừa tải lên" on "Hệ thống" (side panel): what happens to a package after it is dropped.
 *
 *   createSplit({ onClose, onChange, compact }) → { root, begin(file), sending(sent, total), result(reply), fail(message),
 *                                                  update(frame), restore(name, reply), active, collapsed }
 *     compact    smaller type and tiles for a side panel
 *     mini       the smallest form, docked in the diagram: the active step, one strip of tiny chunk squares that
 *                light up as the origins receive them (the tiles themselves fly on the diagram), the Raft line
 *     onChange   called when the panel opens, collapses, expands or closes (the page lays itself out again)
 *
 *   1 Gửi gói lên máy chủ     the browser's upload progress
 *   2 Cắt thành khối          each file as a bar of numbered chunk tiles, cut one after the other; new chunks
 *                             in the version colour, chunks the fleet already holds grey ("đã có, không gửi lại")
 *   3 Gửi khối lên kho gốc    new tiles fly to the origin tile, paced by frame.upload {stage, done, total}
 *   4 Ghi qua Raft            "Đã ghi vào Raft #N" once raft.versions has the version
 *
 * The model comes from the POST /api/upload/package reply, or earlier from frame.release_chunks when its
 * version matches frame.upload.version. Reduced motion: no cutting or flying, tiles change state in place.
 * COLLAPSE_MS after "Đã ghi vào Raft #N" the panel folds to a one-line summary (the diagram gets its room back);
 * "Xem khối" opens it again. restore() shows an earlier package already folded.
 */
import { el, icon, setText, injectCSS, prefersReducedMotion, versionColor, fmt } from "../../core.js";
import { nodeIcon } from "./icons.js";
import { uploadProgress } from "./release.js";

injectCSS("live-split", `
.sp { position: relative; }
.sp .card-sub { min-width: 0; font-weight: 400; color: var(--text-2); overflow-wrap: anywhere; }
.sp-steps { list-style: none; margin: 0; padding: 4px 20px 0; display: flex; flex-wrap: wrap; gap: 6px 22px; }
.sp-step { display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-3); white-space: nowrap; }
.sp-step b { display: grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; font-size: var(--fs-sm); font-weight: 600; border: 1.5px solid var(--border-strong); color: var(--text-2); font-variant-numeric: tabular-nums; }
.sp-step b svg { width: 13px; height: 13px; stroke-width: 3; }
.sp-step.is-active { color: var(--text); font-weight: 600; }
.sp-step.is-active b { border-color: var(--text); color: var(--text); }
.sp-step.is-done { color: var(--text-2); }
.sp-step.is-done b { border-color: var(--good); background: var(--good); color: #fff; }
.sp-step.is-error { color: var(--critical-ink); font-weight: 600; }
.sp-step.is-error b { border-color: var(--critical); background: var(--critical); color: #fff; }
.sp-fields { display: flex; flex-wrap: wrap; gap: 8px 0; margin: 0; padding: 14px 20px 4px; }
.sp-f { display: flex; flex-direction: column; padding: 0 24px; border-left: 1px solid var(--border); }
.sp-f:first-child { padding-left: 0; border-left: 0; }
.sp-f dt { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); white-space: nowrap; }
.sp-f dd { margin: 0; display: flex; align-items: center; gap: 10px; font-family: var(--font-display); font-size: var(--fs-2xl); line-height: var(--lh-2xl); font-weight: 600; letter-spacing: -0.01em; font-variant-numeric: tabular-nums; white-space: nowrap; }
.sp-f dd i { width: 12px; height: 12px; border-radius: 50%; background: var(--c); }
.sp-body { position: relative; display: grid; grid-template-columns: minmax(0, 1fr) 132px; gap: 18px; padding: 14px 20px 18px; align-items: center; }
.sp-files { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.sp-file { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.sp-fname { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 12px; font-size: var(--fs-base); line-height: var(--lh-lg); }
.sp-fname b { font-weight: 600; overflow-wrap: anywhere; }
.sp-fname span { color: var(--text-2); font-size: var(--fs-md); white-space: nowrap; font-variant-numeric: tabular-nums; }
.sp-strip { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.sp-t {
  position: relative; display: grid; place-items: center; min-width: 34px; height: 30px; padding: 0 6px; border-radius: 5px;
  font-size: 13px; font-weight: 700; font-variant-numeric: tabular-nums; color: #fff; background: var(--c);
}
[data-theme="dark"] .sp-t { color: #10151b; }
.sp-t.is-reused { color: var(--text-2); background: repeating-linear-gradient(135deg, var(--v-none) 0 3px, color-mix(in srgb, var(--v-none) 50%, var(--panel)) 3px 6px); }
.sp-t.is-cut { animation: sp-cut 380ms var(--ease) both; animation-delay: var(--d, 0ms); }
.sp-t.is-sent { background: transparent; color: var(--text-2); box-shadow: inset 0 0 0 2px var(--c); }
.sp-t.is-sent::after { content: ""; position: absolute; right: -4px; top: -4px; width: 12px; height: 12px; border-radius: 50%; background: var(--good); box-shadow: 0 0 0 2px var(--panel); }
@keyframes sp-cut { 0% { opacity: 0; transform: scaleX(0.2); } 70% { opacity: 1; transform: scaleX(1.06); } 100% { transform: none; } }
.sp-reused { font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); padding-left: 4px; }
.sp-fly { position: absolute; z-index: 3; pointer-events: none; margin: 0; }
.sp-origin { display: flex; flex-direction: column; align-items: center; gap: 6px; text-align: center; align-self: stretch; justify-content: flex-start; padding-top: 8px; border-left: 1px dashed var(--border-strong); padding-left: 18px; }
.sp-origin-t { position: relative; width: 56px; height: 56px; }
.sp-origin-t > svg { width: 56px; height: 56px; }
.sp-origin.is-hit .sp-origin-t { animation: sp-hit 320ms var(--ease); }
@keyframes sp-hit { 50% { transform: scale(1.1); } }
.sp-origin-n { font-size: var(--fs-base); line-height: var(--lh-lg); font-weight: 600; }
.sp-origin-s { font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); font-variant-numeric: tabular-nums; }
.sp-send { display: flex; flex-direction: column; gap: 8px; }
.sp-send .progress { height: 8px; border-radius: 4px; }
.sp-send-t { font-size: var(--fs-base); line-height: var(--lh-lg); color: var(--text-2); }
.sp-send-t b { color: var(--text); font-weight: 600; }
.sp-foot { display: flex; align-items: center; gap: 10px; margin: 0 20px 16px; padding: 12px 14px; border-radius: var(--r-card); font-size: var(--fs-base); line-height: var(--lh-lg); }
.sp-foot svg { width: 22px; height: 22px; }
.sp-foot b { font-size: var(--fs-xl); line-height: var(--lh-xl); font-weight: 600; }
.sp-foot.is-good { background: var(--good-soft); }
.sp-foot.is-good svg { color: var(--good); }
.sp-foot.is-bad { background: var(--critical-soft); color: var(--critical-ink); }
.sp-foot.is-wait { background: var(--raised); color: var(--text-2); }
.sp-foot.is-in { animation: sp-in 420ms var(--ease) both; }
@keyframes sp-in { from { opacity: 0; transform: translateY(6px); } }
[data-motion="reduced"] .sp-t.is-cut, [data-motion="reduced"] .sp-origin.is-hit .sp-origin-t, [data-motion="reduced"] .sp-foot.is-in { animation: none; }
.sp-head-btns { display: flex; align-items: center; gap: 2px; }
.sp-sum { display: none; align-items: center; gap: 8px; padding: 8px 16px 12px; font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); }
.sp-sum svg { width: 16px; height: 16px; flex: none; color: var(--good); }
.sp-sum b { color: var(--text); font-weight: 600; }
.sp.is-collapsed .sp-sum { display: flex; }
.sp.is-collapsed :is(.sp-steps, .sp-fields, .sp-body, .sp-foot) { display: none; }
/* side panel */
.sp--compact { container-type: inline-size; }
.sp--compact .card-title { padding: 10px 8px 0 14px; font-size: var(--fs-md); }
.sp--compact .sp-steps { padding: 6px 14px 0; gap: 4px 14px; }
.sp--compact .sp-step { font-size: var(--fs-sm); line-height: var(--lh-sm); gap: 6px; }
.sp--compact .sp-step b { width: 18px; height: 18px; font-size: 11px; }
.sp--compact .sp-step b svg { width: 11px; height: 11px; }
.sp--compact .sp-fields { padding: 10px 14px 0; }
.sp--compact .sp-f { padding: 0 12px; }
.sp--compact .sp-f dd { font-size: var(--fs-xl); line-height: var(--lh-xl); gap: 6px; }
.sp--compact .sp-f dd i { width: 10px; height: 10px; }
.sp--compact .sp-body { grid-template-columns: minmax(0, 1fr) 76px; gap: 12px; padding: 10px 14px 12px; }
.sp--compact .sp-files { gap: 8px; }
.sp--compact .sp-file { gap: 4px; }
.sp--compact .sp-fname { font-size: var(--fs-md); line-height: var(--lh-md); gap: 0 10px; }
.sp--compact .sp-fname span { font-size: var(--fs-sm); }
.sp--compact .sp-strip { gap: 3px; }
.sp--compact .sp-t { min-width: 26px; height: 22px; padding: 0 3px; border-radius: 4px; font-size: 11px; }
.sp--compact .sp-reused { font-size: var(--fs-sm); line-height: var(--lh-sm); }
.sp--compact .sp-origin { padding-left: 12px; padding-top: 4px; gap: 4px; }
.sp--compact .sp-origin-t, .sp--compact .sp-origin-t > svg { width: 40px; height: 40px; }
.sp--compact .sp-origin-n { font-size: var(--fs-md); line-height: var(--lh-md); }
.sp--compact .sp-origin-s { font-size: var(--fs-sm); line-height: var(--lh-sm); }
.sp--compact .sp-send-t { font-size: var(--fs-md); line-height: var(--lh-md); }
.sp--compact .sp-foot { margin: 0 14px 12px; padding: 8px 10px; font-size: var(--fs-md); line-height: var(--lh-md); }
.sp--compact .sp-foot svg { width: 18px; height: 18px; }
.sp--compact .sp-foot b { font-size: var(--fs-base); line-height: var(--lh-lg); }
.sp--compact .sp-sum { padding: 6px 14px 10px; }
/* docked in the diagram */
.sp--mini { gap: 0; }
.sp--mini .card-title { padding: 8px 6px 0 12px; font-size: var(--fs-md); line-height: var(--lh-md); }
.sp--mini .sp-steps { padding: 4px 12px 0; }
.sp--mini .sp-step:not(.is-active):not(.is-error) { display: none; }
.sp--mini .sp-step { font-size: var(--fs-sm); line-height: var(--lh-sm); }
.sp--mini .sp-step b { width: 18px; height: 18px; font-size: 11px; }
.sp--mini :is(.sp-fields, .sp-fname, .sp-reused, .sp-origin) { display: none; }
.sp--mini .sp-body { display: block; padding: 6px 12px 8px; }
.sp--mini .sp-files { flex-direction: row; flex-wrap: wrap; gap: 2px; }
.sp--mini :is(.sp-file, .sp-strip) { display: contents; }
.sp--mini .sp-t { min-width: 0; width: 8px; height: 8px; padding: 0; border-radius: 2px; font-size: 0; opacity: 0.35; transition: opacity 200ms var(--ease); }
.sp--mini .sp-t.is-reused { opacity: 1; }
.sp--mini .sp-t.is-sent { opacity: 1; background: var(--c); box-shadow: none; }
.sp--mini .sp-t.is-sent::after { display: none; }
.sp--mini .sp-send-t { font-size: var(--fs-sm); line-height: var(--lh-sm); }
.sp--mini .sp-foot { margin: 0 12px 10px; padding: 6px 8px; gap: 8px; font-size: var(--fs-sm); line-height: var(--lh-sm); }
.sp--mini .sp-foot svg { width: 16px; height: 16px; flex: none; }
.sp--mini .sp-foot b { font-size: var(--fs-md); line-height: var(--lh-md); }
.sp--mini .sp-head-btns .btn:not(:last-child) { display: none; }
@container (max-width: 300px) {
  .sp--compact .sp-body { grid-template-columns: minmax(0, 1fr); }
  .sp--compact .sp-origin { flex-direction: row; border-left: 0; border-top: 1px dashed var(--border-strong); padding: 8px 0 0; text-align: left; }
}
@container (max-width: 560px) {
  .sp:not(.sp--compact) .sp-body { grid-template-columns: minmax(0, 1fr); }
  .sp-origin { flex-direction: row; border-left: 0; border-top: 1px dashed var(--border-strong); padding: 12px 0 0; justify-content: flex-start; text-align: left; }
  .sp-f { padding: 0 14px; }
  .sp-f dd { font-size: var(--fs-xl); line-height: var(--lh-xl); }
}
`);

const STEPS = ["Gửi gói lên máy chủ", "Cắt thành khối", "Gửi khối lên kho gốc", "Ghi qua Raft"];
const CUT_MS = 70;
const FLY_GAP_MS = 240;
const FLY_MS = 760;
const COLLAPSE_MS = 2500;

/** { version, files: [{ path, bytes, chunks: [{ index, bytes, reused }] }] } from the reply or frame.release_chunks. */
function modelFromReply(d) {
  if (!d || !Array.isArray(d.files)) return null;
  return {
    version: Number(d.version) || 0,
    files: d.files.map((f) => ({ path: String(f.path || ""), bytes: Number(f.bytes) || 0, source: f.source || "", chunks: (f.chunks || []).map((c) => ({ index: c.index, bytes: Number(c.bytes) || 0, reused: !!c.reused })) })),
    newBytes: Number(d.new_bytes),
  };
}
function modelFromRC(rc) {
  if (!rc || !Array.isArray(rc.files)) return null;
  const chunks = rc.chunks || [];
  return {
    version: Number(rc.version) || 0,
    files: rc.files.map((f) => ({
      path: String(f.path || ""), bytes: Number(f.bytes) || 0,
      chunks: chunks.filter((c) => c.file === f.path || (c.index >= f.first && c.index < f.first + f.count && !c.file)).sort((a, b) => a.index - b.index)
        .map((c) => ({ index: c.index, bytes: Number(c.bytes) || 0, reused: !!c.reused })),
    })),
  };
}

export function createSplit(opts = {}) {
  let phase = "idle";        // idle | sending | split | error
  let fileName = "";
  let fileSize = 0;
  let model = null;
  let tiles = [];            // new tiles in send order: { node, index }
  let sent = 0;              // tiles that reached the origin
  let launched = 0;
  let flyTimer = 0;
  let cutDone = 0;           // performance.now() when cutting ends
  let live = null;
  let replied = false;
  let errorText = "";
  let footShown = "";
  let still = false;         // restored after a tab switch: no cutting or flying
  let collapsed = false;
  let autoFolded = false;    // folded once by itself; after "Xem khối" it stays open
  let foldTimer = 0;
  const changed = () => { if (opts.onChange) opts.onChange(); };
  const api = {
    root: null, begin, sending, result, fail, update, restore,
    get active() { return phase !== "idle"; },
    get collapsed() { return collapsed; },
  };

  const name = el("span", { class: "card-sub" });
  const close = el("button", { class: "btn btn--ghost btn--sm btn--icon", type: "button", "aria-label": "Đóng khung gói vừa tải lên", onclick: () => { reset(); if (opts.onClose) opts.onClose(); changed(); } }, icon("x", 14));
  const foldText = el("span", null, "Thu gọn");
  const fold = el("button", { class: "btn btn--ghost btn--sm", type: "button", hidden: true, "aria-expanded": "true", onclick: () => setCollapsed(!collapsed) }, foldText);
  const sum = el("div", { class: "sp-sum" });
  const steps = el("ol", { class: "sp-steps", "aria-label": "Các bước của gói" });
  const fields = el("dl", { class: "sp-fields" });
  const files = el("div", { class: "sp-files" });
  const originN = el("span", { class: "sp-origin-s" });
  const origin = el("div", { class: "sp-origin" },
    el("span", { class: "sp-origin-t", "aria-hidden": "true" }, nodeIcon("origin", 56)),
    el("span", null, el("div", { class: "sp-origin-n" }, "Kho gốc"), originN));
  const body = el("div", { class: "sp-body" }, files, origin);
  const foot = el("div", { class: "sp-foot", hidden: true, role: "status" });
  const root = el("section", { class: ["card", "sp", (opts.compact || opts.mini) && "sp--compact", opts.mini && "sp--mini"], hidden: true, "aria-label": "Gói vừa tải lên", "aria-live": "polite" },
    el("div", { class: "card-title" }, "Gói vừa tải lên", name, el("div", { class: "card-actions sp-head-btns" }, fold, close)),
    sum, steps, fields, body, foot);

  function setCollapsed(on) {
    clearTimeout(foldTimer);
    foldTimer = 0;
    if (collapsed === !!on) return;
    collapsed = !!on;
    root.classList.toggle("is-collapsed", collapsed);
    setText(foldText, collapsed ? "Xem khối" : "Thu gọn");
    fold.setAttribute("aria-expanded", String(!collapsed));
    changed();
  }
  api.root = root;

  function reset() {
    clearTimeout(flyTimer);
    flyTimer = 0;
    clearTimeout(foldTimer);
    foldTimer = 0;
    collapsed = false;
    autoFolded = false;
    root.classList.remove("is-collapsed");
    fold.hidden = true;
    setText(foldText, "Thu gọn");
    fold.setAttribute("aria-expanded", "true");
    phase = "idle";
    model = null;
    tiles = [];
    sent = launched = 0;
    replied = false;
    footShown = "";
    root.hidden = true;
    body.hidden = false;
    for (const n of body.querySelectorAll(".sp-fly")) n.remove();
  }

  function begin(file) {
    reset();
    phase = "sending";
    fileName = file.name;
    fileSize = file.size;
    root.hidden = false;
    setText(name, fileName);
    fields.replaceChildren();
    foot.hidden = true;
    files.replaceChildren(el("div", { class: "sp-send" },
      el("div", { class: "sp-send-t" }, "Đang gửi ", el("b", null, fileName), ` (${fmt.bytes(fileSize)}) lên máy chủ`),
      el("span", { class: "progress", style: { "--p": 0, "--c": "var(--cat-people)" }, role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": "0" }, el("span"))));
    setText(originN, "chờ khối");
    paintSteps();
    changed();
  }

  function sending(done, total) {
    if (phase !== "sending") return;
    const bar = files.querySelector(".progress");
    if (!bar) return;
    const p = total ? done / total : 0;
    bar.style.setProperty("--p", p.toFixed(3));
    bar.setAttribute("aria-valuenow", String(Math.round(p * 100)));
  }

  function result(reply) {
    replied = true;
    const m = modelFromReply(reply);
    if (!m) { fail("Máy chủ không trả về danh sách khối."); return; }
    if (!model || model.version !== m.version) build(m);
    else model = Object.assign(m, { built: true });
    pump();
  }

  /** Show a package uploaded earlier (after coming back to this screen) as it ended, without animation. */
  function restore(file, reply) {
    reset();
    fileName = file;
    setText(name, fileName);
    root.hidden = false;
    replied = true;
    still = true;
    const m = modelFromReply(reply);
    if (!m) { reset(); return; }
    build(m);
    for (const t of tiles) t.node.classList.add("is-sent");
    sent = launched = tiles.length;
    still = false;
    paintOrigin();
    paintSteps();
    autoFolded = true;
    setCollapsed(true);
    changed();
  }

  function fail(message) {
    phase = "error";
    errorText = message || "Không tải được gói.";
    root.hidden = false;
    body.hidden = true;  // nothing was cut or sent
    fields.replaceChildren();
    paintSteps();
    showFoot("bad", el("span", null, el("b", null, "Không tải được gói"), el("br"), errorText), "circleX");
    changed();
  }

  function build(m) {
    phase = "split";
    model = m;
    model.built = true;
    const v = m.version;
    const c = versionColor(v);
    root.style.setProperty("--c", c);
    tiles = [];
    sent = launched = 0;
    const reduce = still || prefersReducedMotion();
    let k = 0;
    files.replaceChildren(...m.files.map((f) => {
      const reused = f.chunks.filter((x) => x.reused).length;
      const strip = el("div", { class: "sp-strip", role: "list", "aria-label": `Các khối của ${f.path}` }, f.chunks.map((x) => {
        const node = el("span", {
          class: ["sp-t", x.reused && "is-reused", !reduce && "is-cut"], role: "listitem",
          style: { "--d": `${k++ * CUT_MS}ms` },
          title: `Khối ${x.index}: ${fmt.bytes(x.bytes)}${x.reused ? ", đã có, không gửi lại" : ""}`,
        }, String(x.index));
        if (!x.reused) tiles.push({ node, index: x.index });
        return node;
      }), reused ? el("span", { class: "sp-reused" }, f.source === "current" ? "không có trong gói, lấy từ bản hiện hành; đã có, không gửi lại"
        : reused === f.chunks.length ? "đã có, không gửi lại" : `${reused} khối đã có, không gửi lại`) : null);
      return el("div", { class: "sp-file" },
        el("div", { class: "sp-fname" }, el("b", null, f.path), el("span", null, fmt.bytes(f.bytes)), el("span", null, `${f.chunks.length} khối`)),
        strip);
    }));
    cutDone = performance.now() + (reduce ? 0 : k * CUT_MS + 380);
    const all = m.files.flatMap((f) => f.chunks);
    const fresh = all.filter((x) => !x.reused);
    const bytes = Number.isFinite(m.newBytes) ? m.newBytes : fresh.reduce((a, x) => a + x.bytes, 0);
    const items = [
      ["Phiên bản", el("i", { style: { "--c": c } }), `v${v}`],
      ["Khối mới", null, String(fresh.length)],
      ["Dung lượng gửi", null, fmt.bytes(bytes)],
      ["Đã có, không gửi lại", null, String(all.length - fresh.length)],
    ];
    fields.replaceChildren(...items.map(([t, dot, val]) => el("div", { class: "sp-f" }, el("dt", null, t), el("dd", { class: "num" }, dot, val))));
    paintOrigin();
    paintSteps();
  }

  /** How many new tiles the origins hold now, by the frame (all of them once written). */
  function target() {
    if (!model) return 0;
    const n = tiles.length;
    const f = live;
    if (f && indexOf(f, model.version)) return n;
    const up = f ? uploadProgress(f) : null;
    if (up && Number(up.version) === model.version) {
      if (up.stage === "written") return n;
      if (up.stage === "to_origin") return up.total ? Math.min(n, Math.round((up.done / up.total) * n)) : 0;
      return 0;
    }
    return replied ? n : 0;
  }

  function pump() {
    if (phase !== "split" || flyTimer) return;
    const wait = cutDone - performance.now();
    if (wait > 0) { flyTimer = setTimeout(() => { flyTimer = 0; pump(); }, wait); return; }
    if (launched < target()) {
      fly(tiles[launched++]);
      flyTimer = setTimeout(() => { flyTimer = 0; pump(); }, prefersReducedMotion() ? 0 : opts.mini ? 60 : FLY_GAP_MS);
    }
    paintSteps();
  }

  function fly(t) {
    if (!t) return;
    const arrive = () => {
      t.node.classList.add("is-sent");
      sent += 1;
      paintOrigin();
      origin.classList.remove("is-hit");
      void origin.offsetWidth;
      origin.classList.add("is-hit");
      paintSteps();
    };
    if (opts.mini || prefersReducedMotion() || typeof t.node.animate !== "function") { arrive(); return; }
    const box = body.getBoundingClientRect();
    const a = t.node.getBoundingClientRect();
    const b = origin.querySelector(".sp-origin-t").getBoundingClientRect();
    const clone = t.node.cloneNode(true);
    clone.classList.remove("is-cut");
    clone.classList.add("sp-fly");
    clone.style.left = `${a.left - box.left}px`;
    clone.style.top = `${a.top - box.top}px`;
    clone.style.width = `${a.width}px`;
    body.append(clone);
    const dx = b.left + b.width / 2 - (a.left + a.width / 2);
    const dy = b.top + b.height / 2 - (a.top + a.height / 2);
    t.node.style.opacity = "0.35";
    const anim = clone.animate([
      { transform: "translate(0, 0) scale(1)", opacity: 1 },
      { transform: `translate(${dx * 0.5}px, ${dy * 0.5 - 40}px) scale(1.1)`, opacity: 1, offset: 0.45 },
      { transform: `translate(${dx}px, ${dy}px) scale(0.5)`, opacity: 0.2 },
    ], { duration: FLY_MS, easing: "cubic-bezier(0.45, 0, 0.25, 1)" });
    anim.onfinish = () => { clone.remove(); t.node.style.opacity = ""; arrive(); };
    anim.oncancel = anim.onfinish;
  }

  function paintOrigin() {
    if (!model) return;
    setText(originN, `đã nhận ${sent}/${tiles.length} khối mới`);
  }

  function indexOf(f, v) {
    const row = ((f.raft && f.raft.versions) || []).find((x) => Number(x.version) === v);
    return row ? row.index || 0 : 0;
  }

  function paintSteps() {
    const f = live;
    const idx = model && f ? indexOf(f, model.version) : 0;
    const allSent = model && sent >= tiles.length;
    let at;
    if (phase === "sending") at = 0;
    else if (phase === "error") at = -1;
    else if (!model) at = 1;
    else if (performance.now() < cutDone) at = 1;
    else if (!allSent) at = 2;
    else at = idx ? 4 : 3;
    const key = `${at}|${phase}`;
    if (steps._k !== key) {
      steps._k = key;
      steps.replaceChildren(...STEPS.map((word, i) => {
        const st = phase === "error" ? (i === 0 ? "error" : "") : i < at ? "done" : i === at ? "active" : "";
        return el("li", { class: ["sp-step", st && `is-${st}`], "aria-current": st === "active" ? "step" : null },
          el("b", { "aria-hidden": "true" }, st === "done" ? icon("check", 13) : st === "error" ? icon("x", 13) : String(i + 1)), word);
      }));
    }
    if (phase === "split" && model) {
      if (at === 4) {
        showFoot("good", el("span", null, el("b", null, `Đã ghi vào Raft #${idx}`), el("br"), opts.mini ? `v${model.version} có trong kho gốc` : `v${model.version} có trong kho gốc; tiếp theo phòng thử nạp bản này.`), "circleCheck");
        const sk = `${model.version}|${idx}|${tiles.length}`;
        if (sum._k !== sk) {
          sum._k = sk;
          const fresh = model.files.flatMap((x) => x.chunks).filter((x) => !x.reused);
          const bytes = Number.isFinite(model.newBytes) ? model.newBytes : fresh.reduce((a, x) => a + x.bytes, 0);
          sum.replaceChildren(icon("circleCheck", 16), el("span", null, el("b", null, `v${model.version} đã ghi vào Raft #${idx}`), `: ${fresh.length} khối mới, ${fmt.bytes(bytes)}`));
        }
        fold.hidden = false;
        if (!autoFolded && !foldTimer && !collapsed) {
          foldTimer = setTimeout(() => { foldTimer = 0; autoFolded = true; setCollapsed(true); }, COLLAPSE_MS);
        }
      }
      else if (at === 3) showFoot("wait", el("span", null, opts.mini ? "Đang ghi bản kê khối qua Raft" : "Kho gốc đã giữ đủ khối mới. Đang ghi bản kê khối qua Raft."), "clock");
      else foot.hidden = true;
    }
  }

  function showFoot(tone, content, ic) {
    const k = `${tone}|${content.textContent}`;
    if (footShown === k) return;
    const first = !footShown || !footShown.startsWith(tone);
    footShown = k;
    foot.className = `sp-foot is-${tone}${first ? " is-in" : ""}`;
    foot.replaceChildren(icon(ic, 22), content);
    foot.hidden = false;
  }

  function update(f) {
    live = f;
    if (phase === "sending" && !model) {
      const up = uploadProgress(f);
      const rc = f.release_chunks;
      if (up && rc && Number(rc.version) === Number(up.version) && up.stage !== "received") {
        const m = modelFromRC(rc);
        if (m && m.files.length && !indexOf(f, m.version)) build(m);
      }
    }
    if (phase === "split") pump();
  }

  return api;
}
