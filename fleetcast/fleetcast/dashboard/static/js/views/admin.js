/**
 * "Quản trị phát hành": the operator's release console.
 *
 *   top       Bản hiện hành (version, Raft index, how much of the fleet runs it) · Đang phát hành (the one
 *             release in flight: five-step stepper, verdict, approve / revoke)
 *   publish   "Phát hành bản mới": a prepared demo release (POST /api/release/demo {variant}) or your own
 *             files (the "Tải lên" view, js/views/upload.js, mounted inside)
 *   table     every version: notes, stage, judge result (expand a row for every check and the judge's why),
 *             first-seen time; row actions approve / revoke / roll back (inline two-click confirm)
 *   faults    "Sự cố": isolate a machine, the Raft leader or a gateway, heal all, switch the judge, block it
 *
 * Everything on screen comes from the live frame; actions only POST and toast, the frame does the rest.
 */
import { el, icon, setText, syncList, injectCSS, versionColor, toast } from "../core.js";
import { releases, inFlight, current, fleetOn, remember, act, postJSON, STAGE_WORD, KIND_WORD, IN_FLIGHT } from "./live/release.js";

injectCSS("admin", `
.v-admin { container-type: inline-size; }
.v-admin a.btn { text-decoration: none; }
.v-admin .ad-tablewrap { container-type: inline-size; }
.v-admin .view-header .ad-sub { font-size: var(--fs-md); color: var(--text-3); }
.v-admin .ad-top { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: 16px; }
.v-admin .ad-main { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 16px; align-items: start; }
@container (max-width: 1180px) { .v-admin .ad-main { grid-template-columns: minmax(0, 1fr); } }
@container (max-width: 860px) { .v-admin .ad-top { grid-template-columns: minmax(0, 1fr); } }

/* current */
.v-admin .ad-cur { display: flex; flex-direction: column; gap: 4px; }
.v-admin .ad-cur-v { display: flex; align-items: center; gap: 10px; font-family: var(--font-display); font-size: var(--fs-2xl); line-height: 32px; font-weight: 600; letter-spacing: -0.02em; }
.v-admin .ad-cur-v i, .v-admin .ad-vdot { width: 10px; height: 10px; border-radius: 50%; background: var(--c, var(--v-none)); flex: none; }
.v-admin .ad-vdot { width: 8px; height: 8px; display: inline-block; }
.v-admin .ad-cur-sub { font-size: var(--fs-md); color: var(--text-2); }
.v-admin .ad-cur-notes { font-size: var(--fs-md); color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-admin .ad-facts { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 8px; padding-top: 10px; border-top: 1px solid var(--border); font-size: var(--fs-sm); color: var(--text-3); }
.v-admin .ad-facts b { font-weight: 500; color: var(--text); font-variant-numeric: tabular-nums; }

/* in flight */
.v-admin .ad-fl-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 10px; min-height: 28px; }
.v-admin .ad-fl-v { display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-lg); line-height: 24px; font-weight: 600; }
.v-admin .ad-fl-notes { min-width: 0; flex: 1 1 160px; font-size: var(--fs-md); color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-admin .ad-fl-actions { display: flex; gap: 8px; margin-left: auto; }
.v-admin .ad-fl .stepper { margin: 8px -8px 0; }
.v-admin .ad-fl .step { padding: 8px 4px; }
.v-admin .ad-fl .step-title { font-size: var(--fs-sm); }
.v-admin .ad-verdict { display: flex; align-items: baseline; gap: 8px; margin-top: 4px; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--r-ctl); font-size: var(--fs-md); color: var(--text-2); }
.v-admin .ad-verdict b { font-weight: 600; }
.v-admin .ad-verdict .is-good { color: var(--good); }
.v-admin .ad-verdict .is-critical { color: var(--critical-ink); }
.v-admin .ad-verdict span:last-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.v-admin .ad-idle { display: flex; flex-direction: column; gap: 4px; padding: 6px 0 2px; }
.v-admin .ad-idle-t { font-size: var(--fs-base); font-weight: 500; color: var(--text-2); }
.v-admin .ad-idle-s { font-size: var(--fs-md); color: var(--text-3); }

/* publish */
.v-admin .ad-pub-body { display: flex; flex-direction: column; gap: 14px; }
.v-admin .ad-variants { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
@container (max-width: 760px) { .v-admin .ad-variants { grid-template-columns: minmax(0, 1fr); } }
.v-admin .ad-var {
  display: flex; flex-direction: column; gap: 4px; padding: 12px 14px; text-align: left; cursor: pointer;
  background: var(--bg); border: 1px solid var(--border-strong); border-radius: var(--r-card); color: var(--text);
  transition: border-color var(--dur-fast) var(--ease), background-color var(--dur-fast) var(--ease);
}
.v-admin .ad-var:hover { border-color: var(--border-hover); }
.v-admin .ad-var[aria-checked="true"] { border-color: var(--text); background: var(--raised); }
.v-admin .ad-var:focus-visible { outline: 2px solid var(--accent-ring); outline-offset: 1px; }
.v-admin .ad-var-t { display: flex; align-items: center; gap: 8px; font-size: var(--fs-base); font-weight: 600; }
.v-admin .ad-var-s { font-size: var(--fs-md); color: var(--text-2); }
.v-admin .ad-var-e { display: inline-flex; align-items: center; gap: 6px; margin-top: 2px; font-size: var(--fs-sm); color: var(--text-3); }
.v-admin .ad-pub-row { display: flex; align-items: flex-end; flex-wrap: wrap; gap: 10px; }
.v-admin .ad-pub-row .field { flex: 1 1 260px; }
.v-admin .ad-pub-hint { font-size: var(--fs-sm); color: var(--text-3); }
.v-admin .ad-upload { padding: 0; gap: 0; min-height: 0; max-width: none; margin: 0; }
.v-admin .ad-upload > .view-header, .v-admin .ad-upload .up-res { display: none; }
.v-admin .ad-upload .up-grid { grid-template-columns: minmax(0, 1fr); }
.v-admin .ad-upload .up-form { border: 0; background: transparent; }
.v-admin .ad-upload .up-step { padding-left: 0; padding-right: 0; }

/* table */
.v-admin .ad-table { table-layout: auto; }
.v-admin .ad-table td { vertical-align: middle; }
.v-admin .ad-row { cursor: pointer; }
.v-admin .ad-row.is-open td { background: var(--raised); }
.v-admin .ad-ver { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; white-space: nowrap; }
.v-admin .ad-ver .ad-chev { color: var(--text-3); transition: transform var(--dur) var(--ease); }
.v-admin .ad-row.is-open .ad-chev { transform: rotate(90deg); }
.v-admin .ad-kind { font-size: var(--fs-sm); color: var(--text-3); font-weight: 400; }
.v-admin .ad-notes { max-width: 280px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-admin .ad-stage { display: inline-flex; align-items: center; gap: 10px; white-space: nowrap; }
.v-admin .ad-pips { display: inline-flex; align-items: center; }
.v-admin .ad-pips i { width: 7px; height: 7px; border-radius: 50%; background: var(--raised-2); box-shadow: inset 0 0 0 1px var(--border-hover); }
.v-admin .ad-pips i + i { margin-left: 8px; position: relative; }
.v-admin .ad-pips i + i::before { content: ""; position: absolute; right: 7px; top: 3px; width: 8px; height: 1px; background: var(--border-strong); }
.v-admin .ad-pips i.is-done { background: var(--text-2); box-shadow: none; }
.v-admin .ad-pips i.is-active { background: var(--text); box-shadow: 0 0 0 2px var(--raised-2); }
.v-admin .ad-pips i.is-error { background: var(--critical); box-shadow: none; }
.v-admin .ad-stage-w { font-size: var(--fs-md); color: var(--text-2); }
.v-admin .ad-stage-w.is-good { color: var(--text); }
.v-admin .ad-stage-w.is-critical { color: var(--critical-ink); }
.v-admin .ad-judge { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.v-admin .ad-judge small { font-size: var(--fs-sm); color: var(--text-3); }
.v-admin .ad-time { color: var(--text-3); white-space: nowrap; }
.v-admin .ad-acts { display: flex; justify-content: flex-end; gap: 6px; white-space: nowrap; }
.v-admin .btn.is-arming { background: var(--critical-soft); border-color: rgba(220, 60, 61, 0.5); color: var(--critical-ink); }
.v-admin .ad-detail td { padding: 0 12px 14px; background: var(--raised); cursor: default; }
.v-admin .ad-detail .stepper { margin: 0 -8px 8px; }
.v-admin .ad-detail .step { padding: 8px 4px; }
.v-admin .ad-dgrid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
.v-admin .ad-reason { font-size: var(--fs-md); color: var(--text-2); }
.v-admin .ad-reason b { font-weight: 500; color: var(--text); }
.v-admin .ad-checks { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 2px 16px; }
.v-admin .ad-check { display: grid; grid-template-columns: 16px minmax(0, 1fr); gap: 8px; padding: 5px 0; font-size: var(--fs-md); line-height: 20px; border-top: 1px solid var(--grid); }
.v-admin .ad-check svg { width: 16px; height: 16px; margin-top: 2px; }
.v-admin .ad-check.is-pass svg { color: var(--good); }
.v-admin .ad-check.is-fail svg { color: var(--critical-ink); }
.v-admin .ad-check.is-wait svg { color: var(--text-3); }
.v-admin .ad-check-t { color: var(--text); overflow-wrap: anywhere; }
.v-admin .ad-check-w { font-size: var(--fs-sm); line-height: 16px; color: var(--text-3); }
.v-admin .ad-empty-row td { padding: 28px 12px; text-align: center; color: var(--text-3); }
@container (max-width: 1000px) {
  .v-admin .ad-col-time { display: none; }
}
@container (max-width: 860px) {
  .v-admin .ad-col-notes { display: none; }
}
@container (max-width: 560px) {
  .v-admin .ad-col-judge { display: none; }
  .v-admin .ad-pips { display: none; }
}

/* faults */
.v-admin .ad-fault-state { display: flex; align-items: center; gap: 8px; padding-bottom: 12px; font-size: var(--fs-md); color: var(--text-2); border-bottom: 1px solid var(--border); }
.v-admin .ad-fault-state b { font-weight: 500; color: var(--text); }
.v-admin .ad-frow { display: flex; flex-direction: column; gap: 8px; padding: 12px 0; border-bottom: 1px solid var(--border); }
.v-admin .ad-frow:last-child { border-bottom: 0; padding-bottom: 0; }
.v-admin .ad-frow-h { display: flex; align-items: center; gap: 8px; font-size: var(--fs-md); font-weight: 500; color: var(--text); }
.v-admin .ad-frow-h span { margin-left: auto; font-weight: 400; font-size: var(--fs-sm); color: var(--text-3); }
.v-admin .ad-frow-c { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.v-admin .ad-frow-c .select { flex: 1 1 120px; height: 28px; font-size: var(--fs-sm); }
.v-admin .ad-cuts { display: flex; flex-wrap: wrap; gap: 6px; }
.v-admin .ad-cut { display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 4px 0 8px; border: 1px solid var(--border-strong); border-radius: var(--r-ctl); font-size: var(--fs-sm); color: var(--text); background: var(--bg); }
.v-admin .ad-cut button { display: grid; place-items: center; width: 18px; height: 18px; padding: 0; border: 0; border-radius: var(--r-sm); background: transparent; color: var(--text-3); cursor: pointer; }
.v-admin .ad-cut button:hover { background: var(--raised-2); color: var(--text); }
.v-admin .ad-cut svg { width: 12px; height: 12px; }
`);

/* ------------------------------------------------------------------ copy */

const VARIANTS = [
  { id: "good", title: "Cập nhật trợ lý", sub: "Bản tốt, trả lời đầy đủ hơn", expect: "Dự kiến đạt", tone: "good" },
  { id: "price", title: "Đổi bảng giá", sub: "Giá mới cho các gói dịch vụ", expect: "Dự kiến đạt", tone: "good" },
  { id: "bad", title: "Bản lỗi", sub: "Mô hình hỏng, phải dừng ở phòng thử", expect: "Dự kiến trượt", tone: "critical" },
];
const JUDGE_NAME = { rules: "Luật", sim: "Giả lập", claude: "Claude" };
const ARM_MS = 6000;

/* Survives tab switches. */
const memory = { open: "", pubOpen: false, pubTab: "demo", variant: "good", notes: "", lastFlight: null, toasted: {} };

/* ------------------------------------------------------------------ view */

export function mount(container, ctx = {}) {
  let alive = true;
  let live = null;
  let list = [];
  let busy = "";          // the action running now
  let armed = { key: "", timer: 0 };
  let upload = null;      // mounted upload view (Tải file lên)
  const show = (node, on) => { if (node.hidden === on) node.hidden = !on; };

  /* ---- arm-to-confirm: the first click arms the button for 4 s, the second runs it */
  function arm(key, run) {
    if (armed.key === key) {
      disarm();
      run();
      return;
    }
    clearTimeout(armed.timer);
    armed = { key, timer: setTimeout(() => { armed = { key: "", timer: 0 }; paint(); }, ARM_MS) };
    paint();
  }
  function disarm() {
    clearTimeout(armed.timer);
    armed = { key: "", timer: 0 };
  }
  async function run(key, fn) {
    if (busy) return;
    busy = key;
    paint();
    try { await fn(); } finally { busy = ""; paint(); }
  }

  /* ---- header */
  const pubBtn = el("button", { class: "btn btn--primary", type: "button", onclick: () => setPub(!memory.pubOpen) }, icon("plus", 16), "Phát hành bản mới");
  const modeText = el("span", { class: "ad-sub" });
  container.append(el("header", { class: "view-header" },
    el("h1", ctx.title || "Quản trị phát hành"), modeText,
    el("div", { class: "view-actions" },
      el("a", { class: "btn btn--ghost", href: "/chat", target: "_blank", rel: "noopener" }, icon("message", 16), "Trang khách hàng"),
      pubBtn)));

  /* ---- current */
  const curV = el("div", { class: "ad-cur-v num" }, el("i"), el("span"));
  const curSub = el("div", { class: "ad-cur-sub" });
  const curNotes = el("div", { class: "ad-cur-notes" });
  const curFacts = el("div", { class: "ad-facts" });
  const curCard = el("section", { class: "card", "aria-label": "Bản hiện hành" },
    el("div", { class: "card-title" }, "Bản hiện hành"),
    el("div", { class: "card-body ad-cur" }, curV, curSub, curNotes, curFacts));

  /* ---- in flight */
  const flBody = el("div", { class: "card-body ad-fl" });
  const flCard = el("section", { class: "card", "aria-label": "Đang phát hành" },
    el("div", { class: "card-title" }, "Đang phát hành"), flBody);

  /* ---- publish */
  const varBtns = VARIANTS.map((v) => {
    const b = el("button", {
      class: "ad-var", type: "button", role: "radio", "aria-checked": "false",
      onclick: () => { memory.variant = v.id; paintPublish(); },
    },
    el("span", { class: "ad-var-t" }, v.title),
    el("span", { class: "ad-var-s" }, v.sub),
    el("span", { class: "ad-var-e" }, el("span", { class: `status-dot status-dot--${v.tone}`, "aria-hidden": "true" }), v.expect));
    b._id = v.id;
    return b;
  });
  const notesInput = el("input", {
    class: "input", type: "text", maxlength: "200", placeholder: "Không bắt buộc",
    oninput: () => { memory.notes = notesInput.value; },
  });
  notesInput.value = memory.notes;
  const goText = el("span", null, "Phát hành");
  const goBtn = el("button", { class: "btn btn--primary", type: "button", onclick: () => publishDemo() }, icon("send", 16), goText);
  const goHint = el("span", { class: "ad-pub-hint" });
  const demoPane = el("div", { class: "ad-pub-body" },
    el("div", { class: "ad-variants", role: "radiogroup", "aria-label": "Bản dựng sẵn" }, varBtns),
    el("div", { class: "ad-pub-row" },
      el("label", { class: "field" }, el("span", { class: "field-label" }, "Ghi chú phát hành"), notesInput),
      goBtn),
    goHint);
  const uploadPane = el("div", { class: "view v-upload ad-upload" });
  const tabDemo = el("button", { type: "button", onclick: () => setTab("demo") }, "Bản dựng sẵn");
  const tabUp = el("button", { type: "button", onclick: () => setTab("upload") }, "Tải file lên");
  const pubCard = el("section", { class: "card", "aria-label": "Phát hành bản mới", hidden: true },
    el("div", { class: "card-title" }, "Phát hành bản mới",
      el("div", { class: "card-actions" },
        el("div", { class: "seg", role: "group", "aria-label": "Cách phát hành" }, tabDemo, tabUp),
        el("button", { class: "btn btn--ghost btn--sm btn--icon", type: "button", "aria-label": "Đóng", onclick: () => setPub(false) }, icon("x", 14)))),
    el("div", { class: "card-body" }, demoPane, uploadPane));

  /* ---- releases table */
  const tbody = el("tbody");
  const countText = el("span", { class: "num" });
  const tableCard = el("section", { class: "card card--flush", "aria-label": "Các phiên bản" },
    el("div", { class: "card-title" }, "Các phiên bản", el("div", { class: "card-actions" }, countText)),
    el("div", { class: "card-body ad-tablewrap", style: "padding-top: 8px; overflow-x: auto" },
      el("table", { class: "table ad-table" },
        el("thead", null, el("tr", null,
          el("th", null, "Phiên bản"),
          el("th", { class: "ad-col-notes" }, "Ghi chú"),
          el("th", null, "Trạng thái"),
          el("th", { class: "ad-col-judge" }, "Giám khảo"),
          el("th", { class: "ad-col-time" }, "Thời điểm"),
          el("th", null, el("span", { class: "sr-only" }, "Thao tác")))),
        tbody)));

  /* ---- faults */
  const fState = el("div", { class: "ad-fault-state" });
  const nodeSel = el("select", { class: "select", "aria-label": "Máy" });
  const nodeBtn = el("button", { class: "btn btn--sm", type: "button" });
  const cuts = el("div", { class: "ad-cuts" });
  const leaderBtn = el("button", { class: "btn btn--sm", type: "button" });
  const leaderSub = el("span");
  const gwSel = el("select", { class: "select", "aria-label": "Cổng" });
  const gwBtn = el("button", { class: "btn btn--sm", type: "button" });
  const judgeSeg = el("div", { class: "seg", role: "group", "aria-label": "Giám khảo" });
  const judgeSub = el("span");
  const blockBtn = el("button", { class: "btn btn--sm", type: "button" });
  const healBtn = el("button", { class: "btn btn--sm", type: "button", onclick: () => run("heal", () => act("heal", {}, "Đã khôi phục mạng", "khôi phục")) }, icon("refresh", 14), "Khôi phục tất cả");
  const frow = (title, side, ...kids) => el("div", { class: "ad-frow" }, el("div", { class: "ad-frow-h" }, title, side || null), ...kids);
  const faultCard = el("section", { class: "card", "aria-label": "Sự cố" },
    el("div", { class: "card-title" }, "Sự cố"),
    el("div", { class: "card-body" },
      fState,
      frow("Cô lập máy", null, el("div", { class: "ad-frow-c" }, nodeSel, nodeBtn), cuts),
      frow("Cô lập leader Raft", leaderSub, el("div", { class: "ad-frow-c" }, leaderBtn)),
      frow("Cô lập cổng", null, el("div", { class: "ad-frow-c" }, gwSel, gwBtn)),
      frow("Giám khảo", judgeSub, el("div", { class: "ad-frow-c" }, judgeSeg, blockBtn)),
      el("div", { class: "ad-frow" }, el("div", { class: "ad-frow-c" }, healBtn))));
  nodeBtn.addEventListener("click", () => {
    const n = nodeSel.value;
    if (n) arm(`iso:${n}`, () => isolate(n, true));
  });
  gwBtn.addEventListener("click", () => {
    const n = gwSel.value;
    if (n) arm(`iso:${n}`, () => isolate(n, true));
  });
  leaderBtn.addEventListener("click", () => arm("iso-leader", () => run("iso-leader", () =>
    act("isolate_raft_leader", {}, (d) => `Đã cô lập leader Raft${d.node ? " " + d.node : ""}`, "cô lập leader Raft"))));
  blockBtn.addEventListener("click", () => {
    const blocked = !!(live && live.validator && live.validator.blocked);
    run("block", () => act("block_judge", { blocked: !blocked }, blocked ? "Đã bỏ chặn giám khảo" : "Đã chặn giám khảo", "chặn giám khảo"));
  });

  container.append(
    el("div", { class: "ad-top" }, curCard, flCard),
    pubCard,
    el("div", { class: "ad-main" }, tableCard, faultCard));

  /* ---- actions */
  function isolate(node, on) {
    return run(`iso:${node}`, () => act("isolate", { node, on }, on ? `Đã cô lập ${node}` : `Đã nối lại ${node}`, "cô lập máy"));
  }

  async function publishDemo() {
    if (busy) return;
    const variant = memory.variant;
    const body = { variant };
    if (memory.notes.trim()) body.notes = memory.notes.trim();
    busy = "publish";
    paint();
    const r = await postJSON("/api/release/demo", body);
    busy = "";
    if (r.ok) {
      const d = r.data || {};
      const v = Number(d.version) || 0;
      const meta = VARIANTS.find((x) => x.id === variant);
      remember(v, { notes: d.notes || body.notes || (meta ? meta.title : ""), kind: d.kind || "", variant }, Number(d.raft_index) || 0);
      memory.notes = "";
      notesInput.value = "";
      toast(v ? `Đã phát hành v${v}, đang vào phòng thử` : "Đã phát hành", "good");
      setPub(false);
    } else if (r.status === 404 || r.status === 405) {
      toast("Máy chủ chưa có bản dựng sẵn (POST /api/release/demo). Dùng Tải file lên.", "warning");
    } else {
      toast(r.error, "critical");
    }
    paint();
  }

  function rowAct(r, kind) {
    const v = r.v;
    if (kind === "approve") return run(`approve:${v}`, () => act("approve", { version: v }, `Đã duyệt v${v}`, "duyệt tay"));
    if (kind === "revoke") return arm(`revoke:${v}`, () => run(`revoke:${v}`, () => act("revoke", { version: v, reason: "người vận hành (Quản trị phát hành)" }, `Đã thu hồi v${v}`, "thu hồi")));
    if (kind === "rollback") return arm(`rollback:${v}`, () => run(`rollback:${v}`, () => act("rollback", { to: v }, (d) => `Đang quay về v${v}${d.version ? ` (bản mới v${d.version})` : ""}`, "quay về")));
    return null;
  }

  /* ---- publish panel */
  function setPub(on) {
    memory.pubOpen = !!on;
    if (!on) unmountUpload();
    paintPublish();
  }
  function setTab(t) {
    memory.pubTab = t === "upload" ? "upload" : "demo";
    paintPublish();
  }
  function unmountUpload() {
    if (!upload) return;
    try { upload.view.unmount(); } catch (err) { console.error("[fleetcast] upload unmount:", err); }
    upload = null;
    uploadPane.replaceChildren();
  }
  async function mountUpload() {
    if (upload) return;
    upload = { view: { update() {}, unmount() {} }, loading: true };
    const token = upload;
    try {
      const mod = await import("./upload.js");
      if (upload !== token || !alive) return;
      token.view = mod.mount(uploadPane, { title: "Tải lên", params: new URLSearchParams(), navigate: ctx.navigate, getFrame: ctx.getFrame }) || token.view;
      token.loading = false;
      if (live) token.view.update(live);
    } catch (err) {
      console.error("[fleetcast] upload view:", err);
      uploadPane.replaceChildren(el("div", { class: "ad-pub-hint" }, "Không mở được phần tải file."));
    }
  }

  function paintPublish() {
    show(pubCard, memory.pubOpen);
    pubBtn.setAttribute("aria-expanded", String(memory.pubOpen));
    tabDemo.setAttribute("aria-pressed", String(memory.pubTab === "demo"));
    tabUp.setAttribute("aria-pressed", String(memory.pubTab === "upload"));
    show(demoPane, memory.pubTab === "demo");
    show(uploadPane, memory.pubTab === "upload");
    if (memory.pubOpen && memory.pubTab === "upload") mountUpload();
    else unmountUpload();
    for (const b of varBtns) b.setAttribute("aria-checked", String(b._id === memory.variant));
    const fl = inFlight(list);
    const next = Math.max(0, ...list.map((r) => r.v)) + 1;
    goBtn.disabled = !!fl || busy === "publish" || !live;
    setText(goText, busy === "publish" ? "Đang phát hành…" : `Phát hành v${next}`);
    setText(goHint, fl ? `${fl.label} đang phát hành: mỗi lúc chỉ một bản.` : "Bản mới vào phòng thử trước, giám khảo chấm đạt mới lên cả hệ thống.");
  }

  /* ---- painting */
  let raf = 0;
  function paint() {
    if (raf || !alive) return;
    raf = requestAnimationFrame(() => { raf = 0; if (alive && live) paintNow(); });
  }

  function paintCurrent(f) {
    const cur = current(list);
    const v = cur ? cur.v : 0;
    curV.style.setProperty("--c", versionColor(v));
    setText(curV.lastChild, cur ? cur.label : "Chưa có");
    const raft = f.raft || {};
    setText(curSub, cur ? [KIND_WORD[cur.kind] || cur.kind, `chốt ở Raft #${raft.current_index || cur.stateIndex}`].filter(Boolean).join(" · ") : "Chưa có bản nào được chốt");
    setText(curNotes, cur && cur.notes ? cur.notes : "");
    show(curNotes, !!(cur && cur.notes));
    const fo = v ? fleetOn(f, v) : Object.assign(fleetOn(f, -1), { machines: 0, gateways: 0 });
    const key = `${v}|${fo.machines}|${fo.alive}|${fo.gateways}|${raft.leader}|${raft.term}`;
    if (curFacts._k !== key) {
      curFacts._k = key;
      curFacts.replaceChildren(
        el("span", null, el("b", null, `${fo.machines}/${fo.total}`), " máy chạy"),
        el("span", null, el("b", null, `${fo.gateways}/${fo.gatewaysTotal}`), " cổng phục vụ"),
        el("span", null, "leader ", el("b", null, raft.leader || "—"), raft.term ? ` · nhiệm kỳ ${raft.term}` : ""));
    }
  }

  function stepper(steps, cls = "") {
    return el("ol", { class: `stepper stepper--horizontal ${cls}`, "aria-label": "Tiến trình" }, steps.map((s, i) => {
      const ic = s.state === "done" ? "check" : s.state === "error" ? "x" : "";
      return el("li", { class: ["step", s.state === "done" && "is-done", s.state === "active" && "is-active", s.state === "error" && "is-error"] },
        el("span", { class: "step-marker", "aria-hidden": "true" }, ic ? icon(ic, 12) : String(i + 1)),
        el("div", { class: "step-body" }, el("span", { class: "step-title" }, s.title), el("span", { class: "step-sub num" }, s.sub || "")));
    }));
  }

  function verdictLine(r) {
    const d = r.decided;
    if (d) {
      const pass = d.verdict === "pass";
      return el("div", { class: "ad-verdict" },
        el("b", { class: pass ? "is-good" : "is-critical" }, `${pass ? "ĐẠT" : "TRƯỢT"} ${d.passed}/${d.total}`),
        el("span", null, `${d.judge ? d.judge + ": " : ""}${d.reason || ""}`));
    }
    if (r.manual) return el("div", { class: "ad-verdict" }, el("b", null, "Duyệt tay"), el("span", null, "người vận hành duyệt, không chờ giám khảo"));
    if (r.error && r.eval && r.eval.stage === "no_verdict") return el("div", { class: "ad-verdict" }, el("b", { class: "is-critical" }, "Chưa có phán quyết"), el("span", null, r.error));
    return null;
  }

  function flightActions(r) {
    const out = [];
    const canApprove = !r.decided && !r.manual && ["uploaded", "trial", "judging"].includes(r.stage);
    if (canApprove) {
      out.push(el("button", { class: "btn btn--sm", type: "button", disabled: !!busy, onclick: () => rowAct(r, "approve") }, "Duyệt tay"));
    }
    if (IN_FLIGHT.has(r.stage)) {
      const k = `revoke:${r.v}`;
      out.push(el("button", { class: ["btn btn--sm btn--danger", armed.key === k && "is-arming"], type: "button", disabled: busy === k, onclick: () => rowAct(r, "revoke") },
        armed.key === k ? `Bấm lại để thu hồi ${r.label}` : "Thu hồi"));
    }
    return out;
  }

  function paintFlight(f) {
    const r = inFlight(list);
    if (r) memory.lastFlight = r.v;
    const last = !r && memory.lastFlight ? list.find((x) => x.v === memory.lastFlight) : null;
    const key = r ? JSON.stringify([r.v, r.stage, r.steps, r.decided && r.decided.reason, r.notes, r.error, armed.key, busy]) : `idle|${last ? last.v + last.stage : ""}|${list.length}`;
    if (flBody._k === key) return;
    flBody._k = key;
    if (!r) {
      const lastWord = last ? (last.stage === "revoked"
        ? `${last.label} bị thu hồi${last.decided ? `, giám khảo chấm TRƯỢT ${last.decided.passed}/${last.decided.total}` : ""}. Khách hàng không nhận bản này.`
        : last.stage === "current" ? `${last.label} đã lên cả hệ thống.` : "") : "";
      flBody.replaceChildren(el("div", { class: "ad-idle" },
        el("div", { class: "ad-idle-t" }, "Không có bản nào đang phát hành"),
        el("div", { class: "ad-idle-s" }, lastWord || "Bấm Phát hành bản mới để bắt đầu.")));
      return;
    }
    flBody.replaceChildren(
      el("div", { class: "ad-fl-head" },
        el("span", { class: "ad-fl-v" }, el("i", { class: "ad-vdot", style: { "--c": versionColor(r.v) } }), r.label),
        el("span", { class: "badge" }, STAGE_WORD[r.stage]),
        el("span", { class: "ad-fl-notes", title: r.notes }, r.notes || ""),
        el("div", { class: "ad-fl-actions" }, flightActions(r))),
      stepper(r.steps),
      verdictLine(r));
  }

  function judgeCell(r) {
    const d = r.decided;
    if (d) {
      const pass = d.verdict === "pass";
      return el("span", { class: "ad-judge" }, el("span", { class: `status-dot status-dot--${pass ? "good" : "critical"}`, "aria-hidden": "true" }),
        `${pass ? "Đạt" : "Trượt"} ${d.passed}/${d.total}`, d.judge ? el("small", null, d.judge) : null);
    }
    if (r.manual) return el("span", { class: "ad-judge" }, "Duyệt tay");
    if (r.stage === "judging") return el("span", { class: "ad-judge" }, el("span", { class: "status-dot is-pulsing", "aria-hidden": "true" }), r.eval && r.eval.total ? `Đang chấm ${r.eval.answered}/${r.eval.total}` : "Đang chấm");
    return el("span", { class: "faint" }, "—");
  }

  function renderRow(r) {
    const tr = el("tr", { class: "ad-row", tabindex: "0" });
    tr.addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      memory.open = memory.open === tr._key ? "" : tr._key;
      paintTable();
    });
    tr.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target === tr) { memory.open = memory.open === tr._key ? "" : tr._key; paintTable(); }
    });
    return tr;
  }

  function updateRow(tr, item) {
    if (item.detail) return;
    const r = item.r;
    tr._key = item.key;
    const open = memory.open === item.key;
    const k = JSON.stringify([r.v, r.stage, r.steps.map((s) => s.state), r.decided && [r.decided.verdict, r.decided.passed], r.eval && r.eval.answered, r.notes, r.kind, open, armed.key, busy, Math.floor((Date.now() - r.at) / 30000)]);
    if (tr._k === k) return;
    tr._k = k;
    tr.classList.toggle("is-open", open);
    tr.setAttribute("aria-expanded", String(open));
    const tone = r.stage === "current" ? "good" : r.stage === "revoked" ? "critical" : "";
    const acts = [];
    if (IN_FLIGHT.has(r.stage)) acts.push(...flightActions(r));
    else if (r.stage === "retired") {
      const key = `rollback:${r.v}`;
      acts.push(el("button", { class: ["btn btn--sm", armed.key === key && "is-arming"], type: "button", disabled: busy === key, onclick: () => rowAct(r, "rollback") },
        icon("rollback", 14), armed.key === key ? `Bấm lại để quay về ${r.label}` : "Quay về"));
    }
    tr.replaceChildren(
      el("td", null, el("span", { class: "ad-ver" }, el("span", { class: "ad-chev" }, icon("chevronRight", 14)),
        el("i", { class: "ad-vdot", style: { "--c": versionColor(r.v) } }), r.label,
        r.kind ? el("span", { class: "ad-kind" }, KIND_WORD[r.kind] || r.kind) : null)),
      el("td", { class: "ad-col-notes" }, el("div", { class: "ad-notes", title: r.notes || "" }, r.notes || el("span", { class: "faint" }, "—"))),
      el("td", null, el("span", { class: "ad-stage", title: r.steps.map((s) => `${s.title}${s.sub ? " · " + s.sub : ""}`).join("\n") },
        el("span", { class: "ad-pips", "aria-hidden": "true" }, r.steps.map((s) => el("i", { class: s.state ? `is-${s.state}` : "" }))),
        el("span", { class: ["ad-stage-w", tone && `is-${tone}`] }, STAGE_WORD[r.stage]))),
      el("td", { class: "ad-col-judge" }, judgeCell(r)),
      el("td", { class: "ad-col-time num" }, el("span", { class: "ad-time", title: new Date(r.at).toLocaleString("vi-VN") }, ago(r.at))),
      el("td", null, el("div", { class: "ad-acts" }, acts)));
  }

  function renderDetail() {
    return el("tr", { class: "ad-detail" }, el("td", { colspan: "6" }));
  }

  function updateDetail(tr, item) {
    if (!item.detail) return;
    const r = item.r;
    const k = JSON.stringify([r.steps, r.checks, r.reason, r.error, r.notes, r.death]);
    if (tr._k === k) return;
    tr._k = k;
    const rank = (c) => (c.pass === false ? 0 : c.by === "hard_checks" ? 1 : c.pass === true ? 2 : 3);
    const failed = (r.decided && Array.isArray(r.decided.failed) ? r.decided.failed : [])
      .filter((x) => x && !(r.checks || []).some((c) => c.id === x.id && c.pass === false))
      .map((x) => ({ id: x.id, title: x.title || x.id, pass: false, why: x.why || "", by: "hard_checks" }));
    const checks = [...failed, ...(r.checks || [])].map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map((x) => x.c);
    const reason = r.stage === "revoked" && r.death
      ? el("div", { class: "ad-reason" }, el("b", null, "Lý do thu hồi: "), r.death.reason || (r.decided ? r.decided.reason : "") || "—")
      : r.decided ? el("div", { class: "ad-reason" }, el("b", null, `Giám khảo${r.decided.judge ? " " + r.decided.judge : ""}: `), r.decided.reason || "")
        : r.error ? el("div", { class: "ad-reason" }, el("b", null, "Lỗi chấm: "), r.error) : null;
    tr.firstChild.replaceChildren(el("div", { class: "ad-dgrid" },
      stepper(r.steps),
      r.notes ? el("div", { class: "ad-reason" }, el("b", null, "Ghi chú: "), r.notes) : null,
      reason,
      checks.length ? el("div", { class: "ad-checks", role: "list" }, checks.map((c) => {
        const st = c.pass === true ? "pass" : c.pass === false ? "fail" : "wait";
        const ic = st === "pass" ? "circleCheck" : st === "fail" ? "circleX" : r.decided ? "minus" : "clock";
        return el("div", { class: `ad-check is-${st}`, role: "listitem" },
          el("span", { role: "img", "aria-label": st === "pass" ? "Đạt" : st === "fail" ? "Trượt" : "Chưa chấm" }, icon(ic, 16)),
          el("div", null, el("div", { class: "ad-check-t" }, c.title || c.id), c.why ? el("div", { class: "ad-check-w" }, c.why) : null));
      })) : el("div", { class: "ad-reason faint" }, r.stage === "judging" || r.stage === "trial" ? "Chưa có kết quả chấm." : "Không có mục chấm cho bản này.")));
  }

  function paintTable() {
    const items = [];
    for (const r of list) {
      const key = `${r.v}@${r.index}`;
      items.push({ key, r });
      if (memory.open === key) items.push({ key: key + ":d", r, detail: true });
    }
    if (!items.length) {
      if (!tbody._empty) {
        syncList(tbody, [], "key", renderRow);
        tbody._empty = el("tr", { class: "ad-empty-row" }, el("td", { colspan: "6" }, "Chưa có phiên bản nào"));
        tbody.append(tbody._empty);
      }
    } else {
      if (tbody._empty) { tbody._empty.remove(); tbody._empty = null; }
      syncList(tbody, items, "key", (it) => (it.detail ? renderDetail() : renderRow(it.r)), (tr, it) => (it.detail ? updateDetail(tr, it) : updateRow(tr, it)));
    }
    setText(countText, list.length ? `${list.length} bản` : "");
  }

  function paintFaults(f) {
    const peers = (f.peers || []);
    const gws = (f.gateways || []);
    const origins = (f.origins || []);
    const isCut = (x) => !!(x && (x.cut || x.isolated));
    // frame.isolated is the operator's own list; per-node "cut" flags also mark nodes that merely lost a peer
    const cutIds = (Array.isArray(f.isolated) ? f.isolated.map(String) : [
      ...origins.filter(isCut).map((x) => x.id),
      ...peers.filter(isCut).map((x) => x.id),
      ...gws.filter(isCut).map((x) => x.id),
    ]).filter((x, i, a) => a.indexOf(x) === i);
    const val = f.validator || {};
    const raft = f.raft || {};
    const stateKey = JSON.stringify([cutIds, val.blocked, val.judge, val.judge_kind, raft.leader, armed.key, busy, peers.map((p) => p.id).join(","), gws.map((g) => g.id).join(",")]);
    if (faultCard._k === stateKey) return;
    faultCard._k = stateKey;
    const problems = [];
    if (cutIds.length) problems.push(el("span", null, "Đang cô lập ", el("b", null, cutIds.join(", "))));
    if (val.blocked) problems.push(el("span", null, el("b", null, "Giám khảo bị chặn")));
    if (!raft.leader) problems.push(el("span", null, el("b", null, "Chưa có leader Raft")));
    fState.replaceChildren(
      el("span", { class: `status-dot status-dot--${problems.length ? "warning" : "good"}`, "aria-hidden": "true" }),
      problems.length ? el("span", null, ...problems.flatMap((p, i) => (i ? [" · ", p] : [p]))) : el("span", null, "Bình thường"));

    const fill = (sel, ids) => {
      const want = ids.join(",");
      if (sel._ids !== want) {
        const keep = sel.value;
        sel._ids = want;
        sel.replaceChildren(...ids.map((id) => el("option", { value: id }, id)));
        if (ids.includes(keep)) sel.value = keep;
      }
    };
    fill(nodeSel, peers.map((p) => p.id));
    fill(gwSel, gws.map((g) => g.id));
    const nk = `iso:${nodeSel.value}`;
    nodeBtn.classList.toggle("is-arming", armed.key === nk);
    nodeBtn.disabled = !nodeSel.value || busy === nk;
    nodeBtn.replaceChildren(icon("scissors", 14), armed.key === nk ? `Bấm lại để cô lập ${nodeSel.value}` : "Cô lập");
    const gk = `iso:${gwSel.value}`;
    gwBtn.classList.toggle("is-arming", armed.key === gk);
    gwBtn.disabled = !gwSel.value || busy === gk;
    gwBtn.replaceChildren(icon("scissors", 14), armed.key === gk ? `Bấm lại để cô lập ${gwSel.value}` : "Cô lập");
    cuts.replaceChildren(...cutIds.map((id) => el("span", { class: "ad-cut" }, id,
      el("button", { type: "button", "aria-label": `Nối lại ${id}`, title: `Nối lại ${id}`, onclick: () => isolate(id, false) }, icon("x", 12)))));
    show(cuts, cutIds.length > 0);

    setText(leaderSub, raft.leader ? `${raft.leader} · nhiệm kỳ ${raft.term}` : "đang bầu");
    leaderBtn.disabled = !raft.leader || busy === "iso-leader";
    leaderBtn.classList.toggle("is-arming", armed.key === "iso-leader");
    leaderBtn.replaceChildren(icon("scissors", 14), armed.key === "iso-leader" ? `Bấm lại để cô lập ${raft.leader}` : raft.leader ? `Cô lập ${raft.leader}` : "Không có leader");

    const kinds = (Array.isArray(val.kinds) && val.kinds.length ? val.kinds : Array.isArray(val.judges) ? val.judges : ["rules", "sim"]).filter((k) => k in JUDGE_NAME || k);
    const activeKind = val.judge_kind || "";
    judgeSeg.replaceChildren(...kinds.map((k) => {
      const ak = `judge:${k}`;
      const isClaude = k === "claude";
      return el("button", {
        type: "button", "aria-pressed": String(activeKind === k), disabled: busy === ak || null,
        title: isClaude ? "Gọi API Claude: mỗi lần chấm có tính phí" : "",
        onclick: () => {
          if (activeKind === k) return;
          const go = () => run(ak, () => act("judge", { kind: k }, `Giám khảo: ${JUDGE_NAME[k] || k}`, "đổi giám khảo"));
          if (isClaude) arm(ak, go);
          else go();
        },
      }, armed.key === ak ? "Bấm lại: tính phí" : JUDGE_NAME[k] || k);
    }));
    setText(judgeSub, val.judge ? val.judge : "");
    blockBtn.disabled = busy === "block";
    blockBtn.replaceChildren(icon(val.blocked ? "unlock" : "lock", 14), val.blocked ? "Bỏ chặn" : "Chặn");
    healBtn.disabled = busy === "heal";
  }

  function notify(f) {
    // a toast when the release in flight lands or is stopped (once per version)
    for (const r of list) {
      const key = `${r.v}@${r.index}`;
      const was = memory.toasted[key];
      if (was === undefined) { memory.toasted[key] = r.stage; continue; }
      if (was === r.stage) continue;
      memory.toasted[key] = r.stage;
      if (r.stage === "current" && IN_FLIGHT.has(was)) toast(`${r.label} đã lên cả hệ thống`, "good");
      else if (r.stage === "revoked" && IN_FLIGHT.has(was)) toast(`${r.label} bị chặn ở phòng thử, khách hàng không nhận bản này`, "warning");
    }
  }

  function paintNow() {
    const f = live;
    list = releases(f);
    notify(f);
    setText(modeText, f.mode === "live" ? "Cụm thật" : "Mô phỏng");
    paintCurrent(f);
    paintFlight(f);
    paintPublish();
    paintTable();
    paintFaults(f);
  }

  nodeSel.addEventListener("change", () => { faultCard._k = ""; paint(); });
  gwSel.addEventListener("change", () => { faultCard._k = ""; paint(); });
  paintPublish();

  return {
    update(frame) {
      if (!alive || !frame) return;
      live = frame;
      if (upload && upload.view && !upload.loading) {
        try { upload.view.update(frame); } catch (err) { console.error("[fleetcast] upload update:", err); }
      }
      paint();
    },
    unmount() {
      alive = false;
      disarm();
      if (raf) cancelAnimationFrame(raf);
      unmountUpload();
    },
  };
}

function ago(ms) {
  const d = Math.max(0, (Date.now() - ms) / 1000);
  if (d < 60) return "vừa xong";
  if (d < 3600) return `${Math.floor(d / 60)} ph trước`;
  if (d < 86400) return `${Math.floor(d / 3600)} giờ trước`;
  return new Date(ms).toLocaleDateString("vi-VN");
}

