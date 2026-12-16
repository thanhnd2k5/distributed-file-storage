/**
 * "Gói vừa tải lên" on "Quản trị phát hành": what happens to a package after it is dropped.
 *
 *   createSplit({ onClose }) → { root, begin(file), sending(sent, total), result(reply), fail(message), update(frame), active }
 *
 *   1 Gửi gói lên máy chủ     the browser's upload progress
 *   2 Cắt thành khối          each file as a bar of numbered chunk tiles, cut one after the other; new chunks
 *                             in the version colour, chunks the fleet already holds grey ("đã có, không gửi lại")
 *   3 Gửi khối lên kho gốc    new tiles fly to the origin tile, paced by frame.upload {stage, done, total}
 *   4 Ghi qua Raft            "Đã ghi vào Raft #N" once raft.versions has the version
 *
 * The model comes from the POST /api/upload/package reply, or earlier from frame.release_chunks when its
 * version matches frame.upload.version. Reduced motion: no cutting or flying, tiles change state in place.
 */
import { el, icon, setText, injectCSS, prefersReducedMotion, versionColor, fmt } from "../../core.js";
import { nodeIcon } from "./icons.js";
import { uploadProgress } from "./release.js";

injectCSS("live-split", `
.sp { position: relative; }
.sp .card-sub { min-width: 0; font-weight: 400; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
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
@container (max-width: 560px) {
  .sp-body { grid-template-columns: minmax(0, 1fr); }
  .sp-origin { flex-direction: row; border-left: 0; border-top: 1px dashed var(--border-strong); padding: 12px 0 0; justify-content: flex-start; text-align: left; }
  .sp-f { padding: 0 14px; }
  .sp-f dd { font-size: var(--fs-xl); line-height: var(--lh-xl); }
}
`);

const STEPS = ["Gửi gói lên máy chủ", "Cắt thành khối", "Gửi khối lên kho gốc", "Ghi qua Raft"];
const CUT_MS = 70;
const FLY_GAP_MS = 240;
const FLY_MS = 760;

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
  const api = { root: null, begin, sending, result, fail, update, restore, get active() { return phase !== "idle"; } };

  const name = el("span", { class: "card-sub" });
  const close = el("button", { class: "btn btn--ghost btn--sm btn--icon", type: "button", "aria-label": "Đóng khung gói vừa tải lên", onclick: () => { reset(); if (opts.onClose) opts.onClose(); } }, icon("x", 14));
  const steps = el("ol", { class: "sp-steps", "aria-label": "Các bước của gói" });
  const fields = el("dl", { class: "sp-fields" });
  const files = el("div", { class: "sp-files" });
  const originN = el("span", { class: "sp-origin-s" });
  const origin = el("div", { class: "sp-origin" },
    el("span", { class: "sp-origin-t", "aria-hidden": "true" }, nodeIcon("origin", 56)),
    el("span", null, el("div", { class: "sp-origin-n" }, "Kho gốc"), originN));
  const body = el("div", { class: "sp-body" }, files, origin);
  const foot = el("div", { class: "sp-foot", hidden: true, role: "status" });
  const root = el("section", { class: "card sp", hidden: true, "aria-label": "Gói vừa tải lên", "aria-live": "polite" },
    el("div", { class: "card-title" }, "Gói vừa tải lên", name, el("div", { class: "card-actions" }, close)),
    steps, fields, body, foot);
  api.root = root;

  function reset() {
    clearTimeout(flyTimer);
    flyTimer = 0;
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
    root.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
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
  }

  function fail(message) {
    phase = "error";
    errorText = message || "Không tải được gói.";
    root.hidden = false;
    body.hidden = true;  // nothing was cut or sent
    fields.replaceChildren();
    paintSteps();
    showFoot("bad", el("span", null, el("b", null, "Không tải được gói"), el("br"), errorText), "circleX");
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
      flyTimer = setTimeout(() => { flyTimer = 0; pump(); }, prefersReducedMotion() ? 0 : FLY_GAP_MS);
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
    if (prefersReducedMotion() || typeof t.node.animate !== "function") { arrive(); return; }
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
      if (at === 4) showFoot("good", el("span", null, el("b", null, `Đã ghi vào Raft #${idx}`), el("br"), `v${model.version} có trong kho gốc; tiếp theo phòng thử nạp bản này.`), "circleCheck");
      else if (at === 3) showFoot("wait", el("span", null, "Kho gốc đã giữ đủ khối mới. Đang ghi bản kê khối qua Raft."), "clock");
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
