/**
 * The judge's questions as a conversation, and the "Tiếp" bar for a held verdict. Shared by
 * "Quản trị phát hành" (admin.js) and "Hệ thống" (system.js).
 *
 *   createValidation({ compact }) → { root, update(frame), has: bool }
 *       frame.validation = { version, judge, total, items: [{ n, question, answer, expected, host?,
 *         hard: { ok, reason }, judge: { ok, reason } | null, state: asking | answered | judged }],
 *         verdict: null | { verdict, passed, total, reason } }
 *       One exchange per question: the validator asks, the trial machine (A4) answers, then the
 *       expected value, the hard check and the judge's mark with its reason. The judge marks every
 *       answer in one request, so marks that arrive together are revealed one by one (REVEAL_MS apart);
 *       the final verdict line comes after the last mark.
 *
 *   createHoldBar({ onContinue }) → { root, update(frame) }
 *       frame.hold.waiting = { version, verdict, passed, total }: a large "Tiếp" button with the verdict.
 */
import { el, icon, setText, injectCSS, syncList, prefersReducedMotion, versionColor } from "../../core.js";
import { holdOf, heldWords, continueHeld } from "./release.js";

injectCSS("live-validation", `
.vd { display: flex; flex-direction: column; min-height: 0; }
.vd-head { flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 6px 14px; padding: 14px 20px 10px; }
.vd-title { display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-xl); line-height: var(--lh-xl); font-weight: 600; white-space: nowrap; }
.vd-title i { width: 10px; height: 10px; border-radius: 50%; background: var(--c, var(--v-none)); }
.vd-who { display: inline-flex; align-items: center; gap: 6px; font-size: var(--fs-md); color: var(--text-2); white-space: nowrap; }
.vd-who b { color: var(--text); font-weight: 600; }
.vd-count { margin-left: auto; font-size: var(--fs-base); color: var(--text-2); white-space: nowrap; font-variant-numeric: tabular-nums; }
.vd-count b { color: var(--text); font-weight: 600; }
.vd-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; list-style: none; margin: 0; padding: 4px 20px 12px; display: flex; flex-direction: column; gap: 18px; scroll-behavior: smooth; }
.vd-item { display: flex; flex-direction: column; gap: 6px; }
.vd-item.is-new { animation: vd-in 420ms var(--ease) both; }
@keyframes vd-in { from { opacity: 0; transform: translateY(8px); } }
.vd-msg { display: grid; grid-template-columns: 32px minmax(0, 1fr); gap: 10px; align-items: start; }
.vd-av { width: 32px; height: 32px; border-radius: 8px; display: grid; place-items: center; color: var(--on-cat); background: var(--cat); }
.vd-av svg { width: 18px; height: 18px; }
.vd-av--gate { --cat: var(--cat-gate); }
.vd-av--app { --cat: var(--cat-app); }
.vd-bub { min-width: 0; }
.vd-from { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-3); }
.vd-from b { color: var(--text-2); font-weight: 600; }
.vd-text { font-size: 16px; line-height: 24px; color: var(--text); overflow-wrap: anywhere; }
.vd-q .vd-text { font-weight: 600; }
.vd-a .vd-text { padding: 8px 12px; margin-top: 2px; border-radius: 4px 10px 10px 10px; background: var(--raised); }
.vd-typing { display: inline-flex; gap: 4px; padding: 12px 14px; margin-top: 2px; border-radius: 4px 10px 10px 10px; background: var(--raised); }
.vd-typing i { width: 6px; height: 6px; border-radius: 50%; background: var(--text-3); animation: vd-dot 1.1s infinite ease-in-out; }
.vd-typing i:nth-child(2) { animation-delay: 0.15s; }
.vd-typing i:nth-child(3) { animation-delay: 0.3s; }
@keyframes vd-dot { 0%, 70%, 100% { opacity: 0.3; } 35% { opacity: 1; } }
.vd-checks { display: flex; flex-direction: column; gap: 4px; margin-left: 42px; padding: 8px 12px; border-left: 2px solid var(--border); }
.vd-check { display: grid; grid-template-columns: 18px minmax(0, 1fr); gap: 8px; font-size: var(--fs-base); line-height: var(--lh-lg); color: var(--text-2); }
.vd-check svg { width: 18px; height: 18px; margin-top: 2px; }
.vd-check b { color: var(--text); font-weight: 600; }
.vd-check.is-good svg { color: var(--good); }
.vd-check.is-bad svg { color: var(--critical-ink); }
.vd-check.is-wait svg { color: var(--text-3); }
.vd-check.is-exp svg { color: var(--text-3); }
.vd-check.is-in { animation: vd-in 420ms var(--ease) both; }
.vd-verdict {
  flex: none; display: grid; grid-template-columns: 32px minmax(0, 1fr); gap: 4px 12px; align-items: center; margin: 0 20px 16px; padding: 14px 16px;
  border-radius: var(--r-card); background: var(--raised); box-shadow: inset 4px 0 0 var(--text-3);
}
.vd-verdict svg { width: 30px; height: 30px; }
.vd-verdict.is-good { background: var(--good-soft); box-shadow: inset 4px 0 0 var(--good); }
.vd-verdict.is-good svg { color: var(--good); }
.vd-verdict.is-bad { background: var(--critical-soft); box-shadow: inset 4px 0 0 var(--critical); }
.vd-verdict.is-bad svg { color: var(--critical-ink); }
.vd-verdict.is-in { animation: vd-in 520ms var(--ease) both; }
.vd-vt { font-family: var(--font-display); font-size: var(--fs-2xl); line-height: var(--lh-2xl); font-weight: 600; letter-spacing: -0.01em; }
.vd-vr { grid-column: 2; font-size: var(--fs-base); line-height: var(--lh-lg); color: var(--text-2); }
.vd-empty { padding: 4px 20px 18px; font-size: var(--fs-base); line-height: var(--lh-lg); color: var(--text-2); }
.vd--compact .vd-head { padding: 12px 14px 8px; }
.vd--compact .vd-list { padding: 4px 14px 12px; gap: 14px; }
.vd--compact .vd-verdict { margin: 0 14px 12px; }
.vd--compact .vd-title { font-size: var(--fs-base); line-height: var(--lh-lg); }
[data-motion="reduced"] .vd-item.is-new, [data-motion="reduced"] .vd-check.is-in, [data-motion="reduced"] .vd-verdict.is-in { animation: none; }
[data-motion="reduced"] .vd-typing i { animation: none; opacity: 0.7; }
[data-motion="reduced"] .vd-list { scroll-behavior: auto; }

/* held verdict */
.hb {
  display: grid; grid-template-columns: 40px minmax(0, 1fr) auto; gap: 4px 16px; align-items: center; padding: 14px 16px 14px 18px;
  background: var(--panel); border: 1px solid var(--border); border-radius: var(--r-card); box-shadow: inset 5px 0 0 var(--hb-tone, var(--text));
}
.hb.is-good { --hb-tone: var(--good); }
.hb.is-bad { --hb-tone: var(--critical); }
.hb-ic { width: 40px; height: 40px; border-radius: 50%; display: grid; place-items: center; background: color-mix(in srgb, var(--hb-tone) 14%, transparent); color: var(--hb-tone); }
.hb-ic svg { width: 22px; height: 22px; }
.hb-t { font-size: var(--fs-xl); line-height: var(--lh-xl); font-weight: 600; }
.hb-s { grid-column: 2; font-size: var(--fs-base); line-height: var(--lh-lg); color: var(--text-2); }
.hb-go { grid-column: 3; grid-row: 1 / span 2; height: 48px; min-width: 132px; padding: 0 22px; font-size: 18px; font-weight: 600; gap: 10px; }
.hb-go svg { width: 20px; height: 20px; }
.hb.is-in { animation: vd-in 420ms var(--ease) both; }
[data-motion="reduced"] .hb.is-in { animation: none; }
@media (max-width: 640px) {
  .hb { grid-template-columns: 40px minmax(0, 1fr); }
  .hb-go { grid-column: 1 / -1; grid-row: auto; width: 100%; }
}
`);

const JUDGE_NAME = { claude: "Claude", rules: "Luật chấm", sim: "Giám khảo giả lập" };
const REVEAL_MS = 900;

/** The machine that answers in the trial room: the app host of the trial group. */
function answererOf(f) {
  const room = (f && f.trial_group) || "A";
  const p = ((f && f.peers) || []).find((x) => x.group === room && x.app);
  return p ? p.id : `máy phòng ${room}`;
}

export function createValidation(opts = {}) {
  const compact = !!opts.compact;
  const title = el("span", { class: "vd-title" }, el("i"), el("span"));
  const who = el("span", { class: "vd-who" });
  const count = el("span", { class: "vd-count" });
  const list = el("ol", { class: "vd-list", "aria-live": "polite" });
  const verdict = el("div", { class: "vd-verdict", hidden: true, role: "status" });
  const empty = el("div", { class: "vd-empty" }, "Chưa có bản nào đang kiểm định. Khi một bản vào phòng thử, câu hỏi và câu trả lời hiện ở đây.");
  const root = el("div", { class: ["vd", compact && "vd--compact"] },
    el("div", { class: "vd-head" }, title, who, count), list, verdict, empty);

  let shownVersion = 0;
  let firstPaint = true;
  const revealAt = new Map();   // "<v>:<n>" → time the judge's mark may show
  let lastReveal = 0;
  let timer = 0;
  let last = null;
  const api = { root, has: false, update };

  function judgeShown(v, it) {
    if (!it.judge) return false;
    const k = `${v}:${it.n}`;
    if (!revealAt.has(k)) {
      const now = performance.now();
      const total = (last && last.validation && last.validation.total) || 6;
      const gap = Math.min(REVEAL_MS, 6000 / Math.max(1, total));  // the whole set within about 6 s
      const at = firstPaint || prefersReducedMotion() ? now : Math.max(now, lastReveal + gap);
      lastReveal = at;
      revealAt.set(k, at);
    }
    return performance.now() >= revealAt.get(k);
  }

  function update(f) {
    last = f;
    const val = f && f.validation;
    api.has = !!(val && (val.items || []).length);
    clearTimeout(timer);
    timer = 0;
    if (!val) {
      list.hidden = true; verdict.hidden = true; empty.hidden = false;
      setText(title.lastChild, "Kiểm định");
      title.style.removeProperty("--c");
      setText(who, ""); setText(count, "");
      firstPaint = false;
      return;
    }
    const v = Number(val.version) || 0;
    if (v !== shownVersion) {
      shownVersion = v;
      list.replaceChildren();
      syncList(list, [], "k", () => el("li"));
    }
    empty.hidden = (val.items || []).length > 0;
    if (!empty.hidden) setText(empty, "Validator đang chuẩn bị bộ câu hỏi.");
    list.hidden = false;
    setText(title.lastChild, `Kiểm định v${v}`);
    title.style.setProperty("--c", versionColor(v));
    const answerer = answererOf(f);
    const judgeName = JUDGE_NAME[val.judge] || val.judge || "Giám khảo";
    const whoKey = `${answerer}|${judgeName}`;
    if (who._k !== whoKey) {
      who._k = whoKey;
      who.replaceChildren(el("span", null, el("b", null, answerer), " trả lời, chấm bởi ", el("b", null, judgeName)));
    }

    const items = (val.items || []).slice().sort((a, b) => a.n - b.n);
    let pending = false;
    const rows = items.map((it) => {
      const shown = judgeShown(v, it);
      if (it.judge && !shown) pending = true;
      return { it, shown, k: `${v}:${it.n}` };
    });
    const answered = items.filter((it) => it.state !== "asking").length;
    count.replaceChildren(el("b", null, String(answered)), `/${val.total || items.length} câu đã trả lời`);

    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    let grew = false;
    syncList(list, rows, "k", (row) => {
      grew = true;
      return el("li", { class: ["vd-item", !firstPaint && "is-new"] });
    }, (li, row) => paintItem(li, row, row.it.host || answerer, judgeName));

    // final verdict, after the last mark is revealed
    const vd = val.verdict;
    const showVerdict = !!vd && !pending;
    if (showVerdict) {
      const pass = vd.verdict === "pass";
      const key = JSON.stringify(vd);
      if (verdict._k !== key) {
        verdict._k = key;
        verdict.className = `vd-verdict ${pass ? "is-good" : "is-bad"}${firstPaint ? "" : " is-in"}`;
        verdict.replaceChildren(icon(pass ? "circleCheck" : "circleX", 30),
          el("span", { class: "vd-vt" }, `${pass ? "Đạt" : "Trượt"} ${vd.passed}/${vd.total}`),
          el("span", { class: "vd-vr" }, vd.reason || (pass ? "Bản này được phép lên cả đội máy." : "Bản này bị dừng ở phòng thử.")));
        grew = true;
      }
    } else verdict._k = "";
    verdict.hidden = !showVerdict;

    if (grew && (nearBottom || firstPaint)) list.scrollTop = list.scrollHeight;
    firstPaint = false;
    if (pending) timer = setTimeout(() => { if (last) update(last); }, 250);
  }

  function paintItem(li, row, answerer, judgeName) {
    const it = row.it;
    const key = JSON.stringify([it.state, it.answer, it.expected, it.hard, row.shown && it.judge, answerer, judgeName]);
    if (li._k === key) return;
    const was = li._k ? JSON.parse(li._k) : null;
    li._k = key;
    const fresh = (on) => (was && on ? "is-in" : "");
    const kids = [
      el("div", { class: "vd-msg vd-q" },
        el("span", { class: "vd-av vd-av--gate", "aria-hidden": "true" }, icon("judge", 18)),
        el("div", { class: "vd-bub" }, el("div", { class: "vd-from" }, el("b", null, `Câu ${it.n}`), ", validator hỏi"), el("div", { class: "vd-text" }, it.question || ""))),
    ];
    const asking = it.state === "asking" || (it.answer === null || it.answer === undefined) && it.state !== "judged";
    kids.push(el("div", { class: "vd-msg vd-a" },
      el("span", { class: "vd-av vd-av--app", "aria-hidden": "true" }, icon("app", 18)),
      el("div", { class: "vd-bub" }, el("div", { class: "vd-from" }, el("b", null, answerer), asking ? " đang trả lời" : " trả lời"),
        asking ? el("div", { class: "vd-typing", role: "img", "aria-label": "Đang trả lời" }, el("i"), el("i"), el("i"))
          : el("div", { class: "vd-text" }, String(it.answer ?? "")))));
    if (!asking) {
      const checks = [];
      if (it.expected !== null && it.expected !== undefined && it.expected !== "") {
        checks.push(el("div", { class: "vd-check is-exp" }, icon("flag", 18), el("span", null, "Mong đợi ", el("b", null, String(it.expected)))));
      }
      if (it.hard) {
        const ok = !!it.hard.ok;
        checks.push(el("div", { class: ["vd-check", ok ? "is-good" : "is-bad", fresh(!(was && was[3]))] }, icon(ok ? "circleCheck" : "circleX", 18),
          el("span", null, el("b", null, ok ? "Kiểm tra cứng đạt" : "Kiểm tra cứng trượt"), it.hard.reason ? `: ${it.hard.reason}` : "")));
      }
      if (it.judge && row.shown) {
        const ok = !!it.judge.ok;
        checks.push(el("div", { class: ["vd-check", ok ? "is-good" : "is-bad", fresh(!(was && was[4]))] }, icon(ok ? "circleCheck" : "circleX", 18),
          el("span", null, el("b", null, `${judgeName} chấm ${ok ? "đạt" : "trượt"}`), it.judge.reason ? `: ${it.judge.reason}` : "")));
      } else if (it.hard && !it.hard.ok) {
        checks.push(el("div", { class: "vd-check is-wait" }, icon("minus", 18), el("span", null, `Không gửi cho ${judgeName}: đã trượt kiểm tra cứng`)));
      } else {
        checks.push(el("div", { class: "vd-check is-wait" }, icon("clock", 18), el("span", null, `${judgeName} đang chấm`)));
      }
      kids.push(el("div", { class: "vd-checks" }, checks));
    }
    li.replaceChildren(...kids);
  }

  return api;
}

/* ------------------------------------------------------------- held verdict */

export function createHoldBar(opts = {}) {
  let busy = false;
  const ic = el("span", { class: "hb-ic", "aria-hidden": "true" });
  const t = el("div", { class: "hb-t" });
  const s = el("div", { class: "hb-s" });
  const goText = el("span", null, "Tiếp");
  const go = el("button", {
    class: "btn btn--primary hb-go", type: "button",
    onclick: async () => {
      if (busy) return;
      busy = true;
      go.disabled = true;
      setText(goText, "Đang gửi…");
      try { await continueHeld(root._w); } finally {
        busy = false;
        go.disabled = false;
        setText(goText, "Tiếp");
        if (opts.onContinue) opts.onContinue();
      }
    },
  }, icon("play", 20), goText);
  const root = el("section", { class: "hb", hidden: true, role: "region", "aria-label": "Đang dừng sau giám khảo" }, ic, t, s, go);

  function update(f) {
    const h = holdOf(f);
    const w = h.waiting;
    const on = !!w;
    if (!on) {
      if (!root.hidden) root.hidden = true;
      root._k = "";
      root._w = null;
      return;
    }
    root._w = w;
    const words = heldWords(w);
    const key = JSON.stringify(w);
    if (root._k === key) return;
    const first = !root._k;
    root._k = key;
    root.hidden = false;
    root.className = `hb ${words.pass ? "is-good" : "is-bad"}${first ? " is-in" : ""}`;
    ic.replaceChildren(icon(words.pass ? "circleCheck" : "circleX", 22));
    setText(t, words.title);
    setText(s, words.sub);
    go.setAttribute("aria-label", `Tiếp: ${words.pass ? "chia khối" : "thu hồi"} v${w.version}`);
  }

  return { root, update };
}
