/**
 * The operator's controls on "Hệ thống": one quiet row under the banner.
 *
 *   [Phát hành bản mới ▾]   popover: drop a package .zip (POST /api/upload/package) or pick a file, release
 *                           notes, and "Hoặc dùng bản dựng sẵn" (POST /api/release/demo {variant})
 *   Chạy chậm Tắt|Chậm|Rất chậm  the presenter's pace (frame.pace.levels), POST /api/action/pace {limit_bps}
 *   Dừng sau giám khảo      switch, POST /api/action/hold {on}
 *   Giám khảo               the judges the server offers; Claude (paid) needs a second click
 *   [Sự cố ▾]               popover: isolate a machine / the Raft leader / a gateway (two-step each),
 *                           reconnect, block the judge, "Khôi phục tất cả", and the post-release watch:
 *                           "Báo lỗi bản này" (staff report, POST /api/action/report {note}: an alert at once),
 *                           a damaged system prompt on one app host (POST /api/action/corrupt_prompt {node, on}),
 *                           probing on/off (POST /api/action/monitor {on}) and, in sim, scenes 10 and 11
 *   Thời gian thực|Mô phỏng the diagram follows the fleet, or plays a recorded release step by step (replay.js);
 *                           in "Mô phỏng" a picker chooses the run ("Lần phát v17", newest first)
 *   right end               the release in flight: "Duyệt tay" and "Thu hồi" (two-step)
 *
 *   createToolbar({ split, onPackage, onMode, onRun }) → { root, update(frame), setSim({ mode, runs, version }),
 *                                                         destroy() }
 *     split       js/views/live/split.js instance that shows the upload on the page (begin/sending/result/fail)
 *     onPackage   ({ name, reply } | null) after an upload, so the page can show it again after a tab switch
 *     onMode(m)   "live" | "sim" picked; onRun(v) a recorded run picked
 *
 * Risky actions confirm inline in two steps (confirm.js); Esc cancels an armed action, then closes the menu.
 * Toasts repeat the button's words: "Phát hành bản mới" → "Đã phát hành v4", "Cô lập" → "Đã cô lập A1".
 */
import { el, icon, setText, injectCSS, versionColor, toast, fmt } from "../../core.js";
import {
  releases, inFlight, remember, act, postJSON, paceOf, holdOf, setPace, setHold, uploadPackage, rateWord,
} from "./release.js";
import { createArming } from "./confirm.js";
import { nodeIcon } from "./icons.js";

injectCSS("live-toolbar", `
.tl { position: relative; z-index: 12; flex: none; display: flex; align-items: center; flex-wrap: wrap; row-gap: 8px; min-height: 32px; }
.tl-g { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px; padding: 0 12px; min-height: 32px; border-left: 1px solid var(--border); }
.tl-g:first-child { padding-left: 0; border-left: 0; }
/* The slot keeps one size whether a release is in flight or not: the toolbar never gains or loses a row,
   so the diagram below is never laid out again (and its moving chunks never cut) when a release starts. */
.tl-g--flight { margin-left: auto; gap: 6px; padding-right: 0; border-left: 0; min-width: 240px; justify-content: flex-end; }
.tl-fl--idle { color: var(--text-3); }
.tl-anchor { position: relative; display: inline-flex; }
.tl-trig .tl-caret { width: 14px; height: 14px; margin: 0 -2px 0 0; transition: transform var(--dur) var(--ease); }
.tl-trig[aria-expanded="true"] .tl-caret { transform: rotate(180deg); }
.tl-pub { font-weight: 600; }
.tl-count {
  display: inline-grid; place-items: center; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px;
  font-size: 11px; font-weight: 700; line-height: 1; font-variant-numeric: tabular-nums; color: #fff; background: var(--critical);
}
.tl-count[hidden] { display: none; }
.tl-sw { display: inline-flex; align-items: center; gap: 8px; min-height: 32px; font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text); white-space: nowrap; cursor: pointer; }
.tl-sw.is-off { cursor: not-allowed; color: var(--text-3); }
.tl .switch {
  position: relative; flex: none; width: 32px; height: 18px; padding: 0; border: 0; border-radius: 9px; cursor: pointer;
  background: var(--raised-2); box-shadow: inset 0 0 0 1px var(--border-strong); transition: background-color var(--dur) var(--ease);
}
.tl .switch::after {
  content: ""; position: absolute; left: 2px; top: 2px; width: 14px; height: 14px; border-radius: 50%;
  background: var(--panel); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.3); transition: transform var(--dur) var(--ease);
}
.tl .switch[aria-checked="true"] { background: var(--primary); box-shadow: none; }
.tl .switch[aria-checked="true"]::after { transform: translateX(14px); background: var(--on-primary); }
.tl .switch[disabled] { opacity: 0.45; cursor: not-allowed; }
.tl-label { font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); white-space: nowrap; }
.tl-judge, .tl-pace, .tl-mode { display: inline-flex; align-items: center; gap: 8px; }
.tl .tl-run { height: 28px; min-width: 128px; font-size: var(--fs-md); }
.tl .tl-run[hidden] { display: none; }
.tl-pace { gap: 6px; }
.tl .tl-pace .seg > button { padding: 0 7px; }
.tl .seg > button { height: 26px; font-size: var(--fs-md); }
.tl .seg > button.is-arming, .tl .seg > button.is-arming:hover { background: var(--critical); color: #fff; box-shadow: none; }
.tl .seg > button[aria-disabled="true"] { opacity: 0.45; cursor: not-allowed; }
.tl-fl { display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); white-space: nowrap; }
.tl-fl b { display: inline-flex; align-items: center; gap: 6px; color: var(--text); font-weight: 600; }
.tl-fl i { width: 8px; height: 8px; border-radius: 50%; background: var(--c); }

/* popovers */
.tl-pop {
  position: absolute; top: calc(100% + 6px); left: 0; z-index: 40; width: 400px; max-width: calc(100vw - 24px);
  max-height: min(540px, calc(100dvh - 150px)); overflow-y: auto; overscroll-behavior: contain;
  display: flex; flex-direction: column; gap: 12px; padding: 14px;
  background: var(--panel); border: 1px solid var(--border-strong); border-radius: var(--r-card); box-shadow: var(--shadow-overlay);
  animation: tl-in var(--dur) var(--ease) both;
}
.tl-pop[hidden] { display: none; }
@keyframes tl-in { from { opacity: 0; transform: translateY(-4px); } }
[data-motion="reduced"] .tl-pop { animation: none; }
.tl-pop-h { display: flex; align-items: center; gap: 8px; font-size: var(--fs-base); line-height: var(--lh-lg); font-weight: 600; color: var(--text); }
.tl-pop-h .btn { margin-left: auto; }
.tl-drop {
  display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 16px 14px 14px; text-align: center;
  border: 2px dashed var(--border-strong); border-radius: var(--r-card); background: var(--raised); cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease), background-color var(--dur-fast) var(--ease);
}
.tl-drop:hover { border-color: var(--border-hover); }
.tl-drop.is-over { border-color: var(--cat-people); background: color-mix(in srgb, var(--cat-people) 8%, var(--panel)); }
.tl-drop.is-off { cursor: not-allowed; opacity: 0.6; }
.tl-drop-t { font-size: var(--fs-base); line-height: var(--lh-lg); font-weight: 600; color: var(--text); }
.tl-drop-s { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); max-width: 36ch; }
.tl-drop .btn { margin-top: 4px; }
.tl-pop .field { display: flex; }
.tl-hint { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); }
.tl-hint.is-busy { color: var(--warning); font-weight: 600; }
.tl-more { border-top: 1px solid var(--grid); padding-top: 10px; }
.tl-more > summary { display: flex; align-items: center; gap: 6px; cursor: pointer; list-style: none; font-size: var(--fs-md); line-height: var(--lh-md); font-weight: 600; color: var(--text-2); }
.tl-more > summary::-webkit-details-marker { display: none; }
.tl-more > summary svg { width: 14px; height: 14px; transition: transform var(--dur) var(--ease); }
.tl-more[open] > summary svg { transform: rotate(90deg); }
.tl-more-b { display: flex; flex-direction: column; gap: 8px; padding-top: 10px; }
.tl-opt {
  display: grid; grid-template-columns: 16px minmax(0, 1fr) auto; column-gap: 10px; align-items: center;
  padding: 8px 10px; text-align: left; cursor: pointer; color: var(--text);
  background: var(--panel); border: 1px solid var(--border); border-radius: var(--r-ctl);
}
.tl-opt:hover { border-color: var(--border-hover); }
.tl-opt[aria-checked="true"] { border-color: var(--text); box-shadow: inset 0 0 0 1px var(--text); }
.tl-opt-r { width: 16px; height: 16px; border-radius: 50%; border: 2px solid var(--border-strong); background: var(--panel); }
.tl-opt[aria-checked="true"] .tl-opt-r { border-color: var(--text); background: var(--text); box-shadow: inset 0 0 0 3px var(--panel); }
.tl-opt-t { display: flex; flex-direction: column; min-width: 0; font-size: var(--fs-md); line-height: var(--lh-md); font-weight: 600; }
.tl-opt-t span { font-size: var(--fs-sm); line-height: var(--lh-sm); font-weight: 400; color: var(--text-2); }
.tl-opt-x { display: inline-flex; align-items: center; gap: 4px; font-size: var(--fs-sm); font-weight: 600; white-space: nowrap; }
.tl-opt-x svg { width: 14px; height: 14px; }
.tl-opt-x.is-good { color: var(--good); }
.tl-opt-x.is-critical { color: var(--critical-ink); }
.tl-go { width: 100%; }

/* incidents */
.tl-pop--faults { width: 380px; gap: 0; padding: 4px 14px 14px; }
.tl-fs { display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 0; border-bottom: 1px solid var(--grid); }
.tl-row { display: flex; flex-direction: column; gap: 8px; padding: 12px 0; border-bottom: 1px solid var(--grid); }
.tl-row-h { display: flex; align-items: center; gap: 10px; min-width: 0; }
.tl-row-h > svg { width: 24px; height: 24px; flex: none; border-radius: 6px; }
.tl-row-t { font-size: var(--fs-md); line-height: var(--lh-md); font-weight: 600; color: var(--text); white-space: nowrap; }
.tl-row-side { margin-left: auto; min-width: 0; font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); text-align: right; }
.tl-row-side b { color: var(--text); font-weight: 600; }
.tl-row-c { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.tl-row-c .select, .tl-row-c .input { flex: 1 1 110px; min-width: 0; }
.tl-cuts { display: flex; flex-wrap: wrap; gap: 6px; }
.tl-cuts:empty { display: none; }
.tl-cut { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 4px 0 10px; border: 1px solid var(--warning); border-radius: var(--r-ctl); font-size: var(--fs-md); font-weight: 600; color: var(--text); background: var(--warning-soft); }
.tl-cut button { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 6px; border: 0; border-radius: var(--r-sm); background: transparent; color: var(--text-2); font-size: var(--fs-sm); font-weight: 500; cursor: pointer; }
.tl-cut button:hover { background: var(--panel); color: var(--text); }
.tl-cut svg { width: 12px; height: 12px; }
.tl-heal { width: 100%; margin-top: 12px; }

@media (max-width: 900px) {
  .tl-g { padding: 0 12px; gap: 8px 12px; }
}
@media (max-width: 760px) {
  .tl-g { border-left: 0; padding: 0; margin-right: 16px; }
  .tl-g--flight { margin-left: 0; }
}
`);

const OPTIONS = [
  { id: "good", title: "Cập nhật trợ lý", sub: "Bản tốt, trả lời đầy đủ hơn", expect: "Dự kiến đạt", tone: "good" },
  { id: "price", title: "Đổi bảng giá", sub: "Giá mới cho các gói dịch vụ", expect: "Dự kiến đạt", tone: "good" },
  { id: "bad", title: "Bản lỗi", sub: "Mô hình hỏng, phải dừng ở phòng thử", expect: "Dự kiến trượt", tone: "critical" },
  { id: "leaky", title: "Bản lọt lưới", sub: "Thêm gói Max; sai giá khi khách hỏi so sánh, đổi gói", expect: "Đạt, rồi bị giám sát bắt", tone: "critical" },
];
const JUDGE_NAME = { rules: "Luật", sim: "Giả lập", claude: "Claude" };
const JUDGE_TIP = {
  rules: "Chấm bằng luật cố định, không gọi API",
  sim: "Giám khảo giả lập của bản mô phỏng",
  claude: "Gọi API Claude: mỗi lần chấm có tính phí",
};

/* Survives tab switches. */
const memory = { option: "good", notes: "", more: false };

let seq = 0;

export function createToolbar(opts = {}) {
  const split = opts.split || null;
  const id = `tl${++seq}`;
  let alive = true;
  let live = null;
  let list = [];
  let menu = "";          // "" | "publish" | "faults"
  let uploading = false;
  let raf = 0;
  const arming = createArming(() => repaint());
  const show = (node, on) => { if (node.hidden === on) node.hidden = !on; };

  /* ---------------------------------------------------------- publish */
  const pubBtn = el("button", {
    class: "btn btn--primary tl-trig tl-pub", type: "button", "aria-expanded": "false", "aria-controls": `${id}-pub`, "aria-haspopup": "dialog",
    onclick: () => toggle("publish"),
  }, icon("upload", 16), "Phát hành bản mới", icon("chevronDown", 14));
  pubBtn.lastChild.classList.add("tl-caret");

  const fileInput = el("input", {
    type: "file", accept: ".zip,application/zip", hidden: true,
    onchange: () => { const f = fileInput.files && fileInput.files[0]; fileInput.value = ""; if (f) sendPackage(f); },
  });
  const pickBtn = el("button", { class: "btn btn--primary", type: "button", onclick: (e) => { e.stopPropagation(); pick(); } }, icon("upload", 16), "Chọn tệp .zip");
  const dropT = el("div", { class: "tl-drop-t" }, "Kéo thả gói phiên bản mới (.zip)");
  const drop = el("div", {
    class: "tl-drop", role: "group", "aria-label": "Thả gói .zip vào đây",
    onclick: () => pick(),
    ondragover: (e) => { e.preventDefault(); if (!dropOff()) drop.classList.add("is-over"); },
    ondragleave: () => drop.classList.remove("is-over"),
    ondrop: (e) => {
      e.preventDefault();
      drop.classList.remove("is-over");
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) sendPackage(f);
    },
  }, dropT,
  el("div", { class: "tl-drop-s" }, "Gói có thể gồm model/weights.bin, data/prices.json, model/prompt.txt, eval/cases.json; tệp không có lấy từ bản hiện hành."),
  pickBtn, fileInput);
  const notesInput = el("input", {
    class: "input", type: "text", maxlength: "200", placeholder: "Không bắt buộc", id: `${id}-notes`,
    oninput: () => { memory.notes = notesInput.value; },
  });
  notesInput.value = memory.notes;
  const hint = el("div", { class: "tl-hint" });
  const optBtns = OPTIONS.map((o) => {
    const b = el("button", {
      class: "tl-opt", type: "button", role: "radio", "aria-checked": "false",
      onclick: () => setOption(o.id),
      onkeydown: (e) => {
        const d = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
        if (!d) return;
        e.preventDefault();
        const i = (OPTIONS.findIndex((x) => x.id === memory.option) + d + OPTIONS.length) % OPTIONS.length;
        setOption(OPTIONS[i].id);
        optBtns[i].focus();
      },
    },
    el("span", { class: "tl-opt-r", "aria-hidden": "true" }),
    el("span", { class: "tl-opt-t" }, o.title, el("span", null, o.sub)),
    el("span", { class: `tl-opt-x is-${o.tone}` }, icon(o.tone === "good" ? "circleCheck" : "circleX", 14), o.expect));
    b._id = o.id;
    return b;
  });
  const goText = el("span", null, "Phát hành bản dựng sẵn");
  const goBtn = el("button", { class: "btn tl-go", type: "button", onclick: () => publishDemo() }, icon("send", 16), goText);
  const more = el("details", { class: "tl-more", ontoggle: () => { memory.more = more.open; } },
    el("summary", null, icon("chevronRight", 14), "Hoặc dùng bản dựng sẵn"),
    el("div", { class: "tl-more-b" }, el("div", { role: "radiogroup", "aria-label": "Bản dựng sẵn", style: "display: contents" }, optBtns), goBtn));
  more.open = memory.more;
  const pubPop = el("div", { class: "tl-pop", id: `${id}-pub`, role: "dialog", "aria-label": "Phát hành bản mới", hidden: true },
    drop,
    el("label", { class: "field", for: `${id}-notes` }, el("span", { class: "field-label" }, "Ghi chú phát hành"), notesInput),
    hint, more);

  /* ---------------------------------------------------- presenting */
  const swHold = el("button", { class: "switch", type: "button", role: "switch", "aria-checked": "false", "aria-labelledby": `${id}-hold` });
  const setLevel = (lv) => {
    if (!live || arming.busy || !paceOf(live).known) return;
    if (paceOf(live).level === lv.key) return;
    arming.run("pace", () => setPace(lv.bps || null));
  };
  const flipHold = () => {
    if (!live || arming.busy || swHold.disabled) return;
    arming.run("hold", () => setHold(!holdOf(live).on));
  };
  swHold.addEventListener("click", (e) => { e.stopPropagation(); flipHold(); });
  // the pace: how fast every machine may send, so a presenter can follow each chunk (Tắt / Chậm / Rất chậm)
  const paceSeg = el("div", { class: "seg", role: "group", "aria-labelledby": `${id}-pace` });
  const paceRow = el("span", { class: "tl-pace" }, el("span", { class: "tl-label", id: `${id}-pace` }, "Chạy chậm"), paceSeg);
  const holdRow = el("span", { class: "tl-sw", "data-tip-pos": "bottom", onclick: flipHold }, swHold, el("span", { id: `${id}-hold` }, "Dừng sau giám khảo"));

  /* --------------------------------------------------------- judge */
  const judgeSeg = el("div", { class: "seg", role: "group", "aria-labelledby": `${id}-judge` });
  const judgeCancel = el("span", { style: "display: contents" });
  const judgeBox = el("span", { class: "tl-judge" }, el("span", { class: "tl-label", id: `${id}-judge` }, "Giám khảo"), judgeSeg, judgeCancel);

  /* ------------------------------------------------------ incidents */
  const faultCount = el("span", { class: "tl-count", hidden: true });
  const faultBtn = el("button", {
    class: "btn tl-trig", type: "button", "aria-expanded": "false", "aria-controls": `${id}-faults`, "aria-haspopup": "dialog",
    onclick: () => toggle("faults"),
  }, icon("alert", 16), "Sự cố", faultCount, icon("chevronDown", 14));
  faultBtn.lastChild.classList.add("tl-caret");
  const fState = el("div", { class: "tl-fs", role: "status" });
  const nodeSel = el("select", { class: "select", "aria-label": "Máy cần cô lập" });
  const nodeBtns = el("span", { class: "tl-row-c" });
  const cuts = el("div", { class: "tl-cuts" });
  const leaderSide = el("span", { class: "tl-row-side" });
  const leaderBtns = el("span", { class: "tl-row-c" });
  const gwSel = el("select", { class: "select", "aria-label": "Cổng cần cô lập" });
  const gwBtns = el("span", { class: "tl-row-c" });
  const judgeSide = el("span", { class: "tl-row-side" });
  const blockBtns = el("span", { class: "tl-row-c" });
  const healBtn = el("button", {
    class: "btn tl-heal", type: "button",
    onclick: () => arming.run("heal", () => act("heal", {}, "Đã khôi phục tất cả", "khôi phục")),
  }, icon("refresh", 16), "Khôi phục tất cả");
  const row = (kind, title, side, ...kids) => el("div", { class: "tl-row" },
    el("div", { class: "tl-row-h" }, nodeIcon(kind, 24), el("span", { class: "tl-row-t" }, title), side || null), ...kids);
  const faultPop = el("div", { class: "tl-pop tl-pop--faults", id: `${id}-faults`, role: "dialog", "aria-label": "Sự cố", hidden: true },
    fState,
    row("machine", "Cô lập máy", null, el("div", { class: "tl-row-c" }, nodeSel, nodeBtns), cuts),
    row("origin", "Cô lập leader Raft", leaderSide, leaderBtns),
    row("gateway", "Cô lập cổng", null, el("div", { class: "tl-row-c" }, gwSel, gwBtns)),
    row("judge", "Giám khảo", judgeSide, blockBtns),
    healBtn);
  /* the post-release watch: a staff report, one machine's damaged prompt, probing, scenes 10-11 (sim) */
  const noteInput = el("input", { class: "input", type: "text", maxlength: "200", placeholder: "Ghi chú, ví dụ: báo sai giá khi đổi gói", "aria-label": "Ghi chú báo lỗi" });
  const reportBtns = el("span", { class: "tl-row-c" });
  const reportSide = el("span", { class: "tl-row-side" });
  const appSel = el("select", { class: "select", "aria-label": "Máy chạy trợ lý" });
  const promptBtns = el("span", { class: "tl-row-c" });
  const watchSide = el("span", { class: "tl-row-side" });
  const watchBtns = el("span", { class: "tl-row-c" });
  faultPop.insertBefore(row("operator", "Báo lỗi bản này", reportSide, el("div", { class: "tl-row-c" }, noteInput), reportBtns), healBtn);
  faultPop.insertBefore(row("app", "Hỏng lời nhắc một máy", null, el("div", { class: "tl-row-c" }, appSel, promptBtns)), healBtn);
  faultPop.insertBefore(row("validator", "Giám sát sau phát hành", watchSide, watchBtns), healBtn);
  appSel.addEventListener("change", () => { arming.disarm(); faultPop._k = ""; repaint(); });
  nodeSel.addEventListener("change", () => { arming.disarm(); faultPop._k = ""; repaint(); });
  gwSel.addEventListener("change", () => { arming.disarm(); faultPop._k = ""; repaint(); });

  /* ------------------------------------------- live or a recorded run */
  let simMode = "live";
  const modeBtns = [["live", "Thời gian thực", "Sơ đồ theo đúng đội máy lúc này"], ["sim", "Mô phỏng", "Xem lại một lần phát từng bước"]].map(([key, label, tip]) =>
    el("button", { type: "button", "aria-pressed": String(key === simMode), "data-tip": tip, "data-tip-pos": "bottom", onclick: () => { if (opts.onMode) opts.onMode(key); } }, label));
  modeBtns.forEach((b, i) => { b._key = i ? "sim" : "live"; });
  const modeSeg = el("div", { class: "seg", role: "group", "aria-labelledby": `${id}-mode` }, modeBtns);
  const runSel = el("select", { class: "select tl-run", "aria-label": "Lần phát để xem lại", hidden: true,
    onchange: () => { if (opts.onRun) opts.onRun(Number(runSel.value) || 0); } });
  // the run picker sits in the replay's own header (runPicker), so the toolbar stays on one row
  const modeBox = el("span", { class: "tl-mode" }, el("span", { class: "sr-only", id: `${id}-mode` }, "Cách xem sơ đồ"), modeSeg);

  /** The page's mode and the recorded runs ([{ version }], newest first) with the one shown. */
  function setSim(o = {}) {
    simMode = o.mode === "sim" ? "sim" : "live";
    for (const b of modeBtns) b.setAttribute("aria-pressed", String(b._key === simMode));
    const runs = o.runs || [];
    const k = JSON.stringify([simMode, runs.map((r) => r.version), o.version]);
    if (runSel._k === k) return;
    runSel._k = k;
    runSel.hidden = simMode !== "sim";
    runSel.replaceChildren(...(runs.length ? runs.map((r) => el("option", { value: String(r.version) }, `Lần phát v${r.version}`))
      : [el("option", { value: "0" }, "Chưa có lần phát")]));
    runSel.disabled = !runs.length;
    if (o.version) runSel.value = String(o.version);
  }

  /* ------------------------------------------------- release in flight */
  const flight = el("div", { class: "tl-g tl-g--flight", "aria-label": "Bản đang phát hành" });

  const root = el("div", { class: "tl", role: "toolbar", "aria-label": "Điều khiển" },
    el("div", { class: "tl-g" }, el("span", { class: "tl-anchor" }, pubBtn, pubPop)),
    el("div", { class: "tl-g" }, paceRow, holdRow),
    el("div", { class: "tl-g" }, judgeBox),
    el("div", { class: "tl-g" }, el("span", { class: "tl-anchor" }, faultBtn, faultPop)),
    el("div", { class: "tl-g" }, modeBox),
    flight);

  /* ------------------------------------------------------- menus */
  function toggle(which) {
    setMenu(menu === which ? "" : which);
  }
  function setMenu(which, refocus) {
    const was = menu;
    if (was && was !== which) arming.disarm();
    menu = which;
    pubBtn.setAttribute("aria-expanded", String(menu === "publish"));
    faultBtn.setAttribute("aria-expanded", String(menu === "faults"));
    show(pubPop, menu === "publish");
    show(faultPop, menu === "faults");
    if (menu) {
      faultPop._k = "";
      repaint();
      // keyboard users land inside the menu; a pointer click keeps focus where it was
      if (menu !== was && document.activeElement && root.contains(document.activeElement) && document.activeElement.matches(":focus-visible")) {
        requestAnimationFrame(() => (menu === "publish" ? pickBtn : nodeSel).focus());
      }
    }
    if (refocus && was && !menu) (was === "publish" ? pubBtn : faultBtn).focus();
  }
  const onDocDown = (e) => {
    if (!menu) return;
    const anchor = (menu === "publish" ? pubPop : faultPop).parentNode;
    if (!anchor.contains(e.target)) setMenu("");
  };
  const onKey = (e) => {
    if (e.key !== "Escape") return;
    if (arming.key) { arming.disarm(true); repaint(); e.stopPropagation(); return; }
    if (menu) { setMenu("", true); e.stopPropagation(); }
  };
  document.addEventListener("pointerdown", onDocDown, true);
  root.addEventListener("keydown", onKey);

  /* ------------------------------------------------------ actions */
  function isolate(node, on) {
    return arming.run(`iso:${node}`, () => act("isolate", { node, on }, on ? `Đã cô lập ${node}` : `Đã nối lại ${node}`, "cô lập máy"));
  }
  function approve(r) {
    return arming.run(`approve:${r.v}`, () => act("approve", { version: r.v }, `Đã duyệt tay ${r.label}`, "duyệt tay"));
  }
  function revoke(r) {
    return arming.run(`revoke:${r.v}`, () => act("revoke", { version: r.v, reason: "người vận hành (Hệ thống)" }, `Đã thu hồi ${r.label}`, "thu hồi"));
  }

  function setOption(o) {
    memory.option = OPTIONS.some((x) => x.id === o) ? o : "good";
    paintPublish();
  }
  const dropOff = () => uploading || !live || !!inFlight(list);
  function pick() {
    if (dropOff()) return;
    fileInput.click();
  }

  async function publishDemo() {
    if (arming.busy || uploading || !live) return;
    const variant = memory.option;
    const body = { variant };
    if (memory.notes.trim()) body.notes = memory.notes.trim();
    await arming.run("publish", async () => {
      const r = await postJSON("/api/release/demo", body);
      if (r.ok) {
        const d = r.data || {};
        const v = Number(d.version) || 0;
        const meta = OPTIONS.find((x) => x.id === variant);
        remember(v, { notes: d.notes || body.notes || (meta ? meta.title : ""), kind: d.kind || "", variant }, Number(d.raft_index) || 0);
        memory.notes = "";
        notesInput.value = "";
        toast(`Đã nhận ${v ? `v${v}` : "bản mới"}. Đang thử ở phòng ${(live && live.trial_group) || "A"}, có kết quả sẽ báo.`, "good");
        if (alive) setMenu("");
      } else if (r.status === 404 || r.status === 405) {
        toast("Máy chủ chưa có bản dựng sẵn (POST /api/release/demo). Hãy tải gói .zip.", "warning");
      } else {
        toast(r.error, "critical");
      }
    });
  }

  async function sendPackage(file) {
    if (uploading) return;
    if (!live) { toast("Chưa kết nối tới máy chủ", "warning"); return; }
    const fl = inFlight(list);
    if (fl) { toast(`${fl.label} đang phát hành. Mỗi lúc chỉ một bản, chờ bản này xong rồi tải gói mới.`, "warning"); return; }
    if (!/\.zip$/i.test(file.name)) { toast(`${file.name} không phải tệp .zip`, "warning"); return; }
    uploading = true;
    const notes = memory.notes.trim();
    setMenu("");  // the page itself shows the package being cut and sent
    if (opts.onPackage) opts.onPackage(null);
    if (split) split.begin(file);
    paintPublish();
    const r = await uploadPackage(file, notes, (done, total) => { if (split) split.sending(done, total); });
    uploading = false;
    if (r.ok) {
      const d = r.data || {};
      const v = Number(d.version) || 0;
      remember(v, { notes: notes || d.notes || `Gói ${file.name}`, kind: d.kind || "", variant: "package" }, Number(d.raft_index) || 0);
      memory.notes = "";
      notesInput.value = "";
      if (opts.onPackage) opts.onPackage({ name: file.name, reply: d });
      if (split) { split.result(d); if (live) split.update(live); }
      const extra = Number.isFinite(Number(d.new_chunks)) ? ` (${d.new_chunks} khối mới, ${fmt.bytes(Number(d.new_bytes))})` : "";
      const room = (live && live.trial_group) || "A";
      toast(`Đã nhận ${v ? `v${v}` : "gói"}${extra}. Đang thử ở phòng ${room}, có kết quả sẽ báo.`, "good");
    } else {
      if (split) split.fail(r.error);
      toast(r.error, "critical");
    }
    repaint();
  }

  /* ------------------------------------------------------ painting */
  function repaint() {
    if (raf || !alive) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (!alive || !live) return;
      paintNow();
      arming.focus(root);
    });
  }

  function paintPublish() {
    for (const b of optBtns) {
      const on = b._id === memory.option;
      b.setAttribute("aria-checked", String(on));
      b.tabIndex = on ? 0 : -1;
    }
    const fl = inFlight(list);
    const next = Math.max(0, ...list.map((r) => r.v)) + 1;
    goBtn.disabled = !!fl || arming.busy === "publish" || uploading || !live;
    setText(goText, arming.busy === "publish" ? "Đang phát hành…" : `Phát hành bản dựng sẵn v${next}`);
    const off = dropOff();
    drop.classList.toggle("is-off", off);
    drop.setAttribute("aria-disabled", String(off));
    pickBtn.disabled = off;
    setText(dropT, uploading ? "Đang gửi gói lên máy chủ…" : "Kéo thả gói phiên bản mới (.zip)");
    hint.classList.toggle("is-busy", !!fl);
    setText(hint, fl ? `${fl.label} đang phát hành. Mỗi lúc chỉ một bản, chờ bản này xong.`
      : "Bản mới chạy thử ở phòng thử trước. Giám khảo chấm đạt thì mới lên cả đội máy.");
  }

  /** "mỗi máy gửi tối đa 16 KB/s, mỗi khối ~4 s một chặng". */
  function paceTip(lv) {
    if (!lv.bps) return "Các máy gửi khối hết tốc độ";
    const s = lv.hop >= 10 ? Math.round(lv.hop) : Math.round(lv.hop * 10) / 10;
    return `Mỗi máy gửi tối đa ${rateWord(lv.bps)}${lv.hop ? `, mỗi khối ~${String(s).replace(".", ",")} s một chặng` : ""}`;
  }

  function paintPace(f) {
    const pace = paceOf(f);
    const key = JSON.stringify([pace.known, pace.level, pace.limit, pace.levels, arming.busy]);
    if (paceSeg._k === key) return;
    paceSeg._k = key;
    const busy = arming.busy === "pace";
    const btns = pace.levels.map((lv) => el("button", {
      type: "button", "aria-pressed": String(pace.level === lv.key), "data-tip": paceTip(lv), "data-tip-pos": "bottom",
      "aria-disabled": !pace.known || busy ? "true" : null,
      onclick: () => setLevel(lv),
    }, lv.label));
    if (pace.level === "custom") {
      btns.push(el("button", { type: "button", "aria-pressed": "true", "aria-disabled": "true", "data-tip": `Mức đang đặt: mỗi máy gửi tối đa ${rateWord(pace.limit)}`, "data-tip-pos": "bottom" }, rateWord(pace.limit)));
    }
    paceSeg.replaceChildren(...btns);
    paceRow.classList.toggle("is-off", !pace.known);
    if (!pace.known) paceRow.dataset.tip = "Máy chủ chưa hỗ trợ";
    else delete paceRow.dataset.tip;
  }

  function paintSwitches(f) {
    const hold = holdOf(f);
    paintPace(f);
    swHold.setAttribute("aria-checked", String(hold.on));
    swHold.disabled = !hold.known || arming.busy === "hold";
    holdRow.classList.toggle("is-off", !hold.known);
    holdRow.dataset.tip = !hold.known ? "Máy chủ chưa hỗ trợ" : hold.on
      ? "Bật: chấm xong, hệ thống chờ bạn bấm Tiếp"
      : "Tắt: chấm xong là đi tiếp ngay";
  }

  function paintJudge(f) {
    const val = f.validator || {};
    const offered = (Array.isArray(val.kinds) && val.kinds.length ? val.kinds : Array.isArray(val.judges) ? val.judges : ["rules", "sim"]).filter(Boolean);
    const kinds = [...offered.filter((k) => k !== "claude"), "claude"];
    const active = val.judge_kind || "";
    const armedClaude = arming.key === "judge:claude";
    const key = JSON.stringify([kinds, offered, active, arming.key === "judge:claude", arming.busy]);
    if (judgeSeg._k === key) return;
    judgeSeg._k = key;
    judgeSeg.replaceChildren(...kinds.map((k) => {
      const ak = `judge:${k}`;
      const isClaude = k === "claude";
      const unavailable = !offered.includes(k);
      const word = JUDGE_NAME[k] || k;
      return el("button", {
        type: "button", "aria-pressed": String(active === k), "aria-disabled": unavailable || arming.busy === ak ? "true" : null,
        "data-focus": (armedClaude && isClaude ? "go:" : "arm:") + ak,
        title: unavailable ? "Máy chủ chưa có khoá API Claude; khởi động bảng điều khiển với ANTHROPIC_API_KEY_FILE để dùng" : JUDGE_TIP[k] || "",
        class: isClaude && armedClaude ? "is-arming" : null,
        onclick: () => {
          if (active === k || unavailable || arming.busy) return;
          const go = () => arming.run(ak, () => act("judge", { kind: k }, `Đã chuyển giám khảo sang ${word}`, "đổi giám khảo"));
          if (isClaude && !armedClaude) arming.arm(ak);
          else { arming.disarm(); go(); }
        },
      }, isClaude && armedClaude ? "Xác nhận Claude (tính phí)" : word);
    }));
    judgeCancel.replaceChildren(...(armedClaude ? [el("button", {
      class: "btn btn--ghost btn--sm", type: "button", onclick: () => { arming.disarm(); judgeSeg._k = ""; repaint(); },
    }, "Huỷ")] : []));
  }

  function cutIdsOf(f) {
    const isCut = (x) => !!(x && (x.cut || x.isolated));
    return (Array.isArray(f.isolated) ? f.isolated.map(String) : [
      ...(f.origins || []).filter(isCut).map((x) => x.id),
      ...(f.peers || []).filter(isCut).map((x) => x.id),
      ...(f.gateways || []).filter(isCut).map((x) => x.id),
    ]).filter((x, i, a) => x && a.indexOf(x) === i);
  }

  function fill(sel, ids) {
    const want = ids.join(",");
    if (sel._ids === want) return;
    const keep = sel.value;
    sel._ids = want;
    sel.replaceChildren(...ids.map((x) => el("option", { value: x }, x)));
    if (ids.includes(keep)) sel.value = keep;
  }

  function paintFaults(f) {
    const peers = f.peers || [];
    const gws = f.gateways || [];
    const cutIds = cutIdsOf(f);
    const val = f.validator || {};
    const raft = f.raft || {};
    const problems = cutIds.length + (val.blocked ? 1 : 0) + (raft.leader ? 0 : 1);
    setText(faultCount, String(problems));
    show(faultCount, problems > 0);
    faultBtn.setAttribute("aria-label", problems ? `Sự cố, ${problems} đang xảy ra` : "Sự cố");
    if (menu !== "faults") return;
    const w = f.watch || {};
    const k = JSON.stringify([cutIds, val.blocked, val.judge, raft.leader, raft.term, raft.current, arming.key, arming.busy, nodeSel.value, gwSel.value, appSel.value,
      peers.map((p) => p.id).join(","), gws.map((g) => g.id).join(","), w.probing, w.monitor, w.app_hosts, w.damaged, (f.scene || {}).status]);
    if (faultPop._k === k) return;
    faultPop._k = k;

    const badges = [];
    for (const x of cutIds) badges.push(el("span", { class: "badge badge--warning" }, icon("scissors", 12), `Đang cô lập ${x}`));
    if (val.blocked) badges.push(el("span", { class: "badge badge--warning" }, icon("lock", 12), "Giám khảo bị chặn"));
    if (!raft.leader) badges.push(el("span", { class: "badge badge--critical" }, icon("alert", 12), "Chưa có leader Raft"));
    fState.replaceChildren(...(badges.length ? badges : [el("span", { class: "badge badge--good" }, icon("circleCheck", 12), "Bình thường")]));

    fill(nodeSel, peers.map((p) => p.id));
    fill(gwSel, gws.map((g) => g.id));
    const n = nodeSel.value;
    nodeBtns.replaceChildren(...arming.confirmable(`iso:${n}`, "Cô lập", `Xác nhận cô lập ${n}`, () => isolate(n, true), { icon: "scissors", disabled: !n || cutIds.includes(n) }));
    const g = gwSel.value;
    gwBtns.replaceChildren(...arming.confirmable(`iso:${g}`, "Cô lập", `Xác nhận cô lập ${g}`, () => isolate(g, true), { icon: "scissors", disabled: !g || cutIds.includes(g) }));
    cuts.replaceChildren(...cutIds.map((x) => el("span", { class: "tl-cut" }, x,
      el("button", { type: "button", disabled: arming.busy === `iso:${x}` || null, onclick: () => isolate(x, false) }, icon("link", 12), "Nối lại"))));

    leaderSide.replaceChildren(...(raft.leader ? [el("b", null, raft.leader), `, nhiệm kỳ ${raft.term}`] : ["đang bầu"]));
    leaderBtns.replaceChildren(...arming.confirmable("iso-leader", raft.leader ? `Cô lập ${raft.leader}` : "Không có leader", `Xác nhận cô lập ${raft.leader || "leader"}`,
      () => arming.run("iso-leader", () => act("isolate_raft_leader", {}, (d) => `Đã cô lập ${d.node || raft.leader || "leader Raft"}`, "cô lập leader Raft")),
      { icon: "scissors", disabled: !raft.leader }));

    judgeSide.replaceChildren(...(val.judge ? [el("b", null, val.judge)] : []));
    blockBtns.replaceChildren(el("button", {
      class: "btn", type: "button", disabled: arming.busy === "block" || null,
      onclick: () => {
        const blocked = !!val.blocked;
        arming.run("block", () => act("block_judge", { blocked: !blocked }, blocked ? "Đã bỏ chặn giám khảo" : "Đã chặn giám khảo", "chặn giám khảo"));
      },
    }, icon(val.blocked ? "unlock" : "lock", 16), val.blocked ? "Bỏ chặn giám khảo" : "Chặn giám khảo"));
    healBtn.disabled = arming.busy === "heal";
    paintWatch(f);
  }

  function paintWatch(f) {
    const raft = f.raft || {};
    const cur = Number(raft.current || 0);
    const w = f.watch || {};
    const probing = w.probing || {};
    const mon = w.monitor || {};
    const on = !!(probing.local ? probing.on : mon.on);
    const hosts = Array.isArray(w.app_hosts) ? w.app_hosts : (f.peers || []).filter((p) => p.app).map((p) => p.id);
    const damaged = new Set(Array.isArray(w.damaged) ? w.damaged : []);
    const sceneRunning = (f.scene || {}).status === "running";
    setText(reportSide, cur ? `bản hiện hành v${cur}` : "chưa có bản hiện hành");
    reportBtns.replaceChildren(el("button", {
      class: "btn", type: "button", disabled: !cur || arming.busy === "report" || null,
      onclick: () => arming.run("report", async () => {
        const r = await act("report", { version: cur, note: noteInput.value.trim() }, (d) => `Đã báo lỗi v${d.version || cur}: cảnh báo đã gửi người trực`, "báo lỗi");
        if (r.ok) noteInput.value = "";
      }),
    }, icon("flag", 16), "Báo lỗi bản này"));
    fill(appSel, hosts);
    const a = appSel.value;
    const broken = damaged.has(a);
    promptBtns.replaceChildren(...(broken
      ? [el("button", { class: "btn", type: "button", disabled: arming.busy === `prompt:${a}` || null,
        onclick: () => arming.run(`prompt:${a}`, () => act("corrupt_prompt", { node: a, on: false }, `Đã sửa lời nhắc của ${a}`, "sửa lời nhắc")) }, icon("refresh", 16), "Sửa lại")]
      : arming.confirmable(`prompt:${a}`, "Làm hỏng", `Xác nhận làm hỏng ${a}`,
        () => arming.run(`prompt:${a}`, () => act("corrupt_prompt", { node: a, on: true }, `Đã làm hỏng lời nhắc trên ${a}`, "làm hỏng lời nhắc")),
        { icon: "bug", disabled: !a })));
    setText(watchSide, on ? `đang thăm dò${(probing.interval || mon.interval) ? `, ${probing.interval || mon.interval} s/lượt` : ""}` : "đang tắt");
    const kids = [el("button", {
      class: "btn", type: "button", disabled: arming.busy === "monitor" || null,
      onclick: () => arming.run("monitor", () => act("monitor", { on: !on }, on ? "Đã tắt thăm dò" : "Đã bật thăm dò", "bật tắt thăm dò")),
    }, icon(on ? "pause" : "play", 16), on ? "Tắt thăm dò" : "Bật thăm dò")];
    if (f.mode === "sim") {
      for (const [n, title] of Object.entries(f.more_scenes || {})) {
        kids.push(el("button", {
          class: "btn", type: "button", title, disabled: sceneRunning || arming.busy === `scene:${n}` || null,
          onclick: () => arming.run(`scene:${n}`, () => act(`/api/scene/${n}`, {}, `Đang chạy cảnh ${n}`, `cảnh ${n}`)),
        }, icon("play", 16), `Cảnh ${n}`));
      }
    }
    watchBtns.replaceChildren(...kids);
  }

  function paintFlight(f) {
    const r = inFlight(list);
    const k = r ? JSON.stringify([r.v, r.index, r.stage, !!r.decided, r.manual, arming.key, arming.busy]) : "";
    if (flight._k === k) return;
    flight._k = k;
    if (!r) { flight.replaceChildren(el("span", { class: "tl-fl tl-fl--idle" }, "Không có bản đang phát hành")); return; }
    const kids = [el("span", { class: "tl-fl", title: `${r.label} đang phát hành` }, el("b", { style: { "--c": versionColor(r.v) } }, el("i", { "aria-hidden": "true" }), r.label))];
    // while "Thu hồi" waits for its confirmation it is the only action here (the row keeps its width)
    if (!r.decided && !r.manual && ["uploaded", "trial", "judging"].includes(r.stage) && arming.key !== `revoke:${r.v}`) {
      kids.push(el("button", { class: "btn btn--sm", type: "button", disabled: !!arming.busy || null, onclick: () => approve(r) }, icon("check", 14), "Duyệt tay"));
    }
    kids.push(...arming.confirmable(`revoke:${r.v}`, "Thu hồi", `Xác nhận thu hồi ${r.label}`, () => revoke(r), { icon: "x", danger: true, small: true }));
    flight.replaceChildren(...kids);
  }

  function paintNow() {
    const f = live;
    list = releases(f);
    paintPublish();
    paintSwitches(f);
    paintJudge(f);
    paintFaults(f);
    paintFlight(f);
  }

  paintPublish();

  return {
    root,
    setSim,
    runPicker: runSel,
    update(frame) {
      if (!alive || !frame) return;
      live = frame;
      repaint();
    },
    destroy() {
      alive = false;
      arming.destroy();
      if (raf) cancelAnimationFrame(raf);
      document.removeEventListener("pointerdown", onDocDown, true);
    },
  };
}
