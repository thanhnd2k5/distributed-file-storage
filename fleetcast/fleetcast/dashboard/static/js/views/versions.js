/**
 * "Các phiên bản" (evidence): every version the fleet has seen, newest first.
 *
 *   row       version, kind, notes, outcome (Hiện hành / Đã thu hồi / Đã thay / the stage in flight), the judge's
 *             score and name, when this browser first saw it, and actions:
 *               in flight  "Duyệt tay" (before a verdict) and "Thu hồi" (two-step)
 *               retired    "Quay về" (two-step): publishes that version again (POST /api/action/rollback)
 *   expanded  a click (or Enter) opens the row: its five stages as a compact lane (live/release.js laneOf),
 *             the notes, the judge's reason or the revocation reason, and every check with its mark
 *
 * Everything comes from the live frame; actions only POST and toast, the frame does the rest.
 */
import { el, icon, setText, syncList, injectCSS, versionColor } from "../core.js";
import { releases, act, laneOf, STAGE_WORD, KIND_WORD, IN_FLIGHT } from "./live/release.js";
import { createArming } from "./live/confirm.js";
import { nodeIcon } from "./live/icons.js";

injectCSS("versions", `
.v-versions a.btn { text-decoration: none; }
.v-versions .vs-card { container: vs-table / inline-size; }
.v-versions .vs-wrap { padding-top: 4px; overflow-x: auto; }
.v-versions .vs-table td { vertical-align: middle; }
.v-versions .vs-row { cursor: pointer; }
.v-versions .vs-row.is-open td { background: var(--raised); }
.v-versions .vs-ver { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; white-space: nowrap; }
.v-versions .vs-vdot { width: 10px; height: 10px; border-radius: 50%; flex: none; display: inline-block; background: var(--c, var(--v-none)); }
.v-versions .vs-chev { color: var(--text-3); transition: transform var(--dur) var(--ease); }
.v-versions .vs-row.is-open .vs-chev { transform: rotate(90deg); }
.v-versions .vs-kind { color: var(--text-2); white-space: nowrap; }
.v-versions .vs-notes { max-width: 300px; color: var(--text-2); overflow-wrap: anywhere; }
.v-versions .vs-out { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; font-weight: 500; }
.v-versions .vs-out svg { width: 16px; height: 16px; }
.v-versions .vs-out.is-good { color: var(--good); }
.v-versions .vs-out.is-critical { color: var(--critical-ink); }
.v-versions .vs-out.is-muted { color: var(--text-2); font-weight: 400; }
.v-versions .vs-judge { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.v-versions .vs-judge svg { width: 16px; height: 16px; }
.v-versions .vs-judge.is-good svg { color: var(--good); }
.v-versions .vs-judge.is-critical svg { color: var(--critical-ink); }
.v-versions .vs-judge-by { color: var(--text-3); font-size: var(--fs-sm); }
.v-versions .vs-time { color: var(--text-2); white-space: nowrap; }
.v-versions .vs-acts { display: flex; align-items: center; justify-content: flex-end; gap: 6px; }
.v-versions .vs-detail td { padding: 0 12px 16px; background: var(--raised); cursor: default; }
.v-versions .vs-dgrid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.v-versions .vs-reason { font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); }
.v-versions .vs-reason b { font-weight: 600; color: var(--text); }
.v-versions .vs-checks { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 2px 16px; }
.v-versions .vs-check { display: grid; grid-template-columns: 16px minmax(0, 1fr); gap: 8px; padding: 6px 0; font-size: var(--fs-md); line-height: 20px; border-top: 1px solid var(--grid); }
.v-versions .vs-check svg { width: 16px; height: 16px; margin-top: 2px; }
.v-versions .vs-check.is-pass svg { color: var(--good); }
.v-versions .vs-check.is-fail svg { color: var(--critical-ink); }
.v-versions .vs-check.is-wait svg { color: var(--text-3); }
.v-versions .vs-check-t { color: var(--text); overflow-wrap: anywhere; }
.v-versions .vs-check-w { font-size: var(--fs-sm); line-height: 16px; color: var(--text-2); }
.v-versions .vs-empty td { padding: 28px 12px; text-align: center; color: var(--text-2); }
@container vs-table (max-width: 980px) { .v-versions .vs-col-time { display: none; } }
@container vs-table (max-width: 820px) { .v-versions .vs-col-kind { display: none; } }
@container vs-table (max-width: 640px) { .v-versions .vs-col-notes { display: none; } }
@container vs-table (max-width: 460px) { .v-versions .vs-col-judge { display: none; } }

/* compact lane inside an expanded row */
.v-versions .lane { list-style: none; margin: 0; padding: 4px 0 8px; display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); }
.v-versions .lane-stage { position: relative; display: flex; flex-direction: column; align-items: flex-start; gap: 4px; min-width: 0; padding: 8px 10px; border-radius: var(--r-card); }
.v-versions .lane-stage::after {
  content: ""; position: absolute; top: 23px; left: 48px; right: -4px; height: 2px; border-radius: 1px;
  background: repeating-linear-gradient(90deg, var(--border-strong) 0 5px, transparent 5px 10px);
}
.v-versions .lane-stage:last-child::after { display: none; }
.v-versions .lane-stage.is-done::after { background: var(--text-2); }
.v-versions .lane-stage.is-error::after, .v-versions .lane-stage.to-dead::after { background: var(--critical); }
.v-versions .lane-glyph { position: relative; display: block; width: 32px; height: 32px; }
.v-versions .lane-glyph > svg { display: block; width: 32px; height: 32px; border-radius: 8px; }
.v-versions .lane-stage.is-pending .lane-glyph > svg { filter: grayscale(1); opacity: 0.35; }
.v-versions .lane-stop { display: grid; place-items: center; width: 32px; height: 32px; border-radius: 8px; color: #fff; background: var(--critical); }
.v-versions .lane-stop svg { width: 18px; height: 18px; }
.v-versions .lane-mark { position: absolute; right: -4px; bottom: -4px; display: grid; place-items: center; width: 16px; height: 16px; border-radius: 50%; color: #fff; box-shadow: 0 0 0 2px var(--raised); }
.v-versions .lane-mark svg { width: 10px; height: 10px; stroke-width: 3; }
.v-versions .lane-stage.is-done .lane-mark { background: var(--good); }
.v-versions .lane-stage.is-error .lane-mark { background: var(--critical); }
.v-versions .lane-name { margin-top: 2px; font-size: var(--fs-md); line-height: var(--lh-md); font-weight: 600; color: var(--text-2); overflow-wrap: anywhere; }
.v-versions .lane-stage:is(.is-done, .is-active, .is-error) .lane-name { color: var(--text); }
.v-versions .lane-value { font-size: var(--fs-base); line-height: var(--lh-lg); font-weight: 600; font-variant-numeric: tabular-nums; color: var(--text); }
.v-versions .lane-cap { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); overflow-wrap: anywhere; }
.v-versions .lane-stage.is-active { background: color-mix(in srgb, var(--cat) 8%, var(--panel)); box-shadow: inset 0 3px 0 var(--cat); }
.v-versions .lane-stage.is-error { background: var(--critical-soft); box-shadow: inset 0 3px 0 var(--critical); }
.v-versions .lane-stage.is-error :is(.lane-value, .lane-name, .lane-cap) { color: var(--critical-ink); }
.v-versions .lane-stage.is-final { background: var(--good-soft); box-shadow: inset 0 3px 0 var(--good); }
@container vs-table (max-width: 680px) {
  .v-versions .lane { grid-auto-flow: row; }
  .v-versions .lane-stage { display: grid; grid-template-columns: 32px minmax(0, 1fr) auto; column-gap: 12px; align-items: center; }
  .v-versions .lane-stage::after { top: 44px; bottom: -4px; left: 25px; right: auto; width: 2px; height: auto;
    background: repeating-linear-gradient(180deg, var(--border-strong) 0 5px, transparent 5px 10px); }
  .v-versions .lane-glyph { grid-row: 1 / span 2; }
  .v-versions .lane-name { margin: 0; }
  .v-versions .lane-value { grid-column: 3; grid-row: 1 / span 2; }
  .v-versions .lane-cap { grid-column: 2; }
}
`);

const KIND_CAT = { operator: "people", customer: "people", origin: "storage", app: "app", judge: "gate", validator: "gate", machine: "compute", gateway: "network" };

/* Survives tab switches. */
const memory = { open: "" };

export function mount(container, ctx = {}) {
  let alive = true;
  let live = null;
  let list = [];
  let raf = 0;
  const arming = createArming(() => repaint());

  container.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && arming.key) { arming.disarm(true); repaint(); }
  });

  const countText = el("span", { class: "num" });
  const tbody = el("tbody");
  container.append(
    el("header", { class: "view-header" }, el("h1", ctx.title || "Các phiên bản"),
      el("div", { class: "view-actions" }, countText)),
    el("section", { class: "card card--flush vs-card", "aria-label": "Các phiên bản" },
      el("div", { class: "card-body vs-wrap" },
        el("table", { class: "table vs-table" },
          el("thead", null, el("tr", null,
            el("th", null, "Phiên bản"),
            el("th", { class: "vs-col-kind" }, "Loại"),
            el("th", { class: "vs-col-notes" }, "Ghi chú"),
            el("th", null, "Kết quả"),
            el("th", { class: "vs-col-judge" }, "Giám khảo"),
            el("th", { class: "vs-col-time" }, "Thời điểm"),
            el("th", null, el("span", { class: "sr-only" }, "Thao tác")))),
          tbody))));

  /* ---- actions */
  function approve(r) {
    return arming.run(`approve:${r.v}`, () => act("approve", { version: r.v }, `Đã duyệt tay ${r.label}`, "duyệt tay"));
  }
  function revoke(r) {
    return arming.run(`revoke:${r.v}`, () => act("revoke", { version: r.v, reason: "người vận hành (Các phiên bản)" }, `Đã thu hồi ${r.label}`, "thu hồi"));
  }
  function rollback(r) {
    return arming.run(`rollback:${r.v}`, () => act("rollback", { to: r.v }, (d) => `Đã quay về ${r.label}${d.version ? `, phát hành lại thành v${d.version}` : ""}`, "quay về"));
  }

  /* ---- cells */
  function outcomeCell(r) {
    if (r.stage === "current") return el("span", { class: "vs-out is-good" }, icon("circleCheck", 16), "Hiện hành");
    if (r.stage === "revoked") return el("span", { class: "vs-out is-critical" }, icon("circleX", 16), "Đã thu hồi");
    if (r.stage === "retired") return el("span", { class: "vs-out is-muted" }, "Đã thay");
    return el("span", { class: "vs-out" }, el("span", { class: "status-dot is-pulsing", style: { "--dot": "var(--accent)" }, "aria-hidden": "true" }), STAGE_WORD[r.stage]);
  }

  function judgeCell(r) {
    const d = r.decided;
    if (d) {
      const pass = d.verdict === "pass";
      return el("span", { class: ["vs-judge", pass ? "is-good" : "is-critical"] }, icon(pass ? "circleCheck" : "circleX", 16),
        `${pass ? "Đạt" : "Trượt"} ${d.passed}/${d.total}`, d.judge ? el("span", { class: "vs-judge-by" }, d.judge) : null);
    }
    if (r.manual) return el("span", { class: "vs-judge" }, "Duyệt tay");
    if (r.stage === "judging") return el("span", { class: "vs-judge" }, r.eval && r.eval.total ? `Đang chấm ${r.eval.answered}/${r.eval.total}` : "Đang chấm");
    return el("span", { class: "faint" }, "—");
  }

  function rowActions(r) {
    if (IN_FLIGHT.has(r.stage)) {
      const out = [];
      if (!r.decided && !r.manual && ["uploaded", "trial", "judging"].includes(r.stage)) {
        out.push(el("button", { class: "btn btn--sm", type: "button", disabled: !!arming.busy || null, onclick: () => approve(r) }, "Duyệt tay"));
      }
      out.push(...arming.confirmable(`revoke:${r.v}`, "Thu hồi", `Xác nhận thu hồi ${r.label}`, () => revoke(r), { danger: true, small: true }));
      return out;
    }
    if (r.stage === "retired") return arming.confirmable(`rollback:${r.v}`, "Quay về", `Xác nhận quay về ${r.label}`, () => rollback(r), { icon: "rollback", small: true });
    return [];
  }

  function laneNodes(r, f) {
    const stages = laneOf(r, f);
    return stages.map((s, i) => {
      const next = stages[i + 1];
      const mark = s.state === "done" ? icon("check", 10) : s.state === "error" && s.id !== "dead" ? icon("x", 10) : null;
      const final = s.id === "cur" && r && r.stage === "current";
      const stateWord = s.state === "done" ? "xong" : s.state === "active" ? "đang làm" : s.state === "error" ? "dừng" : "chưa tới";
      return el("li", {
        class: ["lane-stage", `cat--${KIND_CAT[s.kind] || "storage"}`, s.state ? `is-${s.state}` : "is-pending", final && "is-final", next && next.id === "dead" && "to-dead"],
        "aria-current": s.state === "active" ? "step" : null,
      },
      el("span", { class: "lane-glyph", "aria-hidden": "true" },
        s.id === "dead" ? el("span", { class: "lane-stop" }, icon("circleX", 18)) : nodeIcon(s.kind, 32),
        mark ? el("span", { class: "lane-mark" }, mark) : null),
      el("span", { class: "lane-name" }, s.name, el("span", { class: "sr-only" }, `: ${stateWord}`)),
      s.value && s.state !== "done" ? el("span", { class: "lane-value" }, s.value) : null,
      s.caption ? el("span", { class: "lane-cap" }, s.caption) : null);
    });
  }

  function renderRow() {
    const tr = el("tr", { class: "vs-row", tabindex: "0" });
    const toggle = () => { memory.open = memory.open === tr._key ? "" : tr._key; paintTable(); };
    tr.addEventListener("click", (e) => { if (!e.target.closest("button")) toggle(); });
    tr.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && e.target === tr) { e.preventDefault(); toggle(); }
    });
    return tr;
  }

  function updateRow(tr, item) {
    const r = item.r;
    tr._key = item.key;
    const open = memory.open === item.key;
    const k = JSON.stringify([r.v, r.stage, r.decided && [r.decided.verdict, r.decided.passed, r.decided.judge], r.eval && r.eval.answered, r.notes, r.kind, open, arming.key, arming.busy, r.publishedAt, r.index]);
    if (tr._k === k) return;
    tr._k = k;
    tr.classList.toggle("is-open", open);
    tr.setAttribute("aria-expanded", String(open));
    tr.replaceChildren(
      el("td", null, el("span", { class: "vs-ver" }, el("span", { class: "vs-chev", "aria-hidden": "true" }, icon("chevronRight", 14)),
        el("i", { class: "vs-vdot", style: { "--c": versionColor(r.v) } }), r.label)),
      el("td", { class: "vs-col-kind" }, el("span", { class: "vs-kind" }, r.kind ? KIND_WORD[r.kind] || r.kind : "—")),
      el("td", { class: "vs-col-notes" }, el("div", { class: "vs-notes" }, r.notes || el("span", { class: "faint" }, "—"))),
      el("td", null, outcomeCell(r)),
      el("td", { class: "vs-col-judge" }, judgeCell(r)),
      el("td", { class: "vs-col-time num" }, r.publishedAt
        ? el("span", { class: "vs-time", title: `Ghi vào Raft lúc ${new Date(r.publishedAt).toLocaleString("vi-VN")} (${ago(r.publishedAt)})` }, clock(r.publishedAt))
        : el("span", { class: "vs-time faint", title: "Bản này có từ trước khi bảng điều khiển khởi động, nên không biết giờ phát hành" }, r.index ? `Raft #${r.index}` : "—")),
      el("td", null, el("div", { class: "vs-acts" }, rowActions(r))));
  }

  function updateDetail(tr, item, f) {
    const r = item.r;
    const k = JSON.stringify([r.steps, r.checks, r.reason, r.error, r.notes, r.death, r.stage, r.ready]);
    if (tr._k === k) return;
    tr._k = k;
    const rank = (c) => (c.pass === false ? 0 : c.by === "hard_checks" ? 1 : c.pass === true ? 2 : 3);
    const failed = (r.decided && Array.isArray(r.decided.failed) ? r.decided.failed : [])
      .filter((x) => x && !(r.checks || []).some((c) => c.id === x.id && c.pass === false))
      .map((x) => ({ id: x.id, title: x.title || x.id, pass: false, why: x.why || "", by: "hard_checks" }));
    const checks = [...failed, ...(r.checks || [])].map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map((x) => x.c);
    const reason = r.stage === "revoked" && r.death
      ? el("div", { class: "vs-reason" }, el("b", null, "Lý do thu hồi: "), r.death.reason || (r.decided ? r.decided.reason : "") || "—")
      : r.decided ? el("div", { class: "vs-reason" }, el("b", null, `Giám khảo${r.decided.judge ? " " + r.decided.judge : ""}: `), r.decided.reason || "")
        : r.error ? el("div", { class: "vs-reason" }, el("b", null, "Lỗi chấm: "), r.error) : null;
    tr.firstChild.replaceChildren(el("div", { class: "vs-dgrid" },
      el("ol", { class: "lane", "aria-label": `Các bước của ${r.label}` }, laneNodes(r, f)),
      r.notes ? el("div", { class: "vs-reason" }, el("b", null, "Ghi chú: "), r.notes) : null,
      reason,
      checks.length ? el("div", { class: "vs-checks", role: "list" }, checks.map((c) => {
        const st = c.pass === true ? "pass" : c.pass === false ? "fail" : "wait";
        const ic = st === "pass" ? "circleCheck" : st === "fail" ? "circleX" : r.decided ? "minus" : "clock";
        return el("div", { class: `vs-check is-${st}`, role: "listitem" },
          el("span", { role: "img", "aria-label": st === "pass" ? "Đạt" : st === "fail" ? "Trượt" : "Chưa chấm" }, icon(ic, 16)),
          el("div", null, el("div", { class: "vs-check-t" }, c.title || c.id), c.why ? el("div", { class: "vs-check-w" }, c.why) : null));
      })) : el("div", { class: "vs-reason" }, r.stage === "judging" || r.stage === "trial" ? "Chưa có kết quả chấm." : "Không có mục chấm cho bản này.")));
  }

  function paintTable(f = live) {
    if (!f) return;
    const items = [];
    for (const r of list) {
      const key = `${r.v}@${r.index}`;
      items.push({ key, r });
      if (memory.open === key) items.push({ key: key + ":d", r, detail: true });
    }
    if (!items.length) {
      if (!tbody._empty) {
        syncList(tbody, [], "key", renderRow);
        tbody._empty = el("tr", { class: "vs-empty" }, el("td", { colspan: "7" }, "Chưa có phiên bản nào. Phát hành bản đầu tiên ở màn hình Hệ thống; nó sẽ hiện ở đây."));
        tbody.append(tbody._empty);
      }
    } else {
      if (tbody._empty) { tbody._empty.remove(); tbody._empty = null; }
      syncList(tbody, items, "key",
        (it) => (it.detail ? el("tr", { class: "vs-detail" }, el("td", { colspan: "7" })) : renderRow()),
        (tr, it) => (it.detail ? updateDetail(tr, it, f) : updateRow(tr, it)));
    }
    setText(countText, list.length ? `${list.length} bản` : "");
  }

  function repaint() {
    if (raf || !alive) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (!alive || !live) return;
      list = releases(live);
      paintTable(live);
      arming.focus(container);
    });
  }

  return {
    update(frame) {
      if (!alive || !frame) return;
      live = frame;
      repaint();
    },
    unmount() {
      alive = false;
      arming.destroy();
      if (raf) cancelAnimationFrame(raf);
    },
  };
}

/** "07:34:20" today, "07:34 16/12" on another day: the wall-clock time a release entered Raft. */
function clock(ms) {
  const d = new Date(ms);
  const t = d.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? t
    : `${t.slice(0, 5)} ${d.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit" })}`;
}

function ago(ms) {
  const d = Math.max(0, (Date.now() - ms) / 1000);
  if (d < 60) return "vừa xong";
  if (d < 3600) return `${Math.floor(d / 60)} ph trước`;
  if (d < 86400) return `${Math.floor(d / 3600)} giờ trước`;
  return new Date(ms).toLocaleDateString("vi-VN");
}
