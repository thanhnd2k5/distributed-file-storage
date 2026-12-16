/**
 * "Giám sát sau phát hành": a compact card in the diagram's free slot on "Hệ thống" (system.js), from
 * frame.watch (fleetcast/dashboard/watch.py: built from the monitor's and the console's log events).
 *
 *   head      monitor on/off and its pace (one probe to each app host every N s)
 *   rates     wrong probes by version (the latest few) and by machine (the current version)
 *   reports   customer "Báo sai": distinct sessions in 5 minutes against the threshold
 *   alert     the pending alert (version, wrong/total or reports, one example) with "Duyệt thay trên màn
 *             hình": "Quay lui về vK" or "Cách ly máy X", and "Bỏ qua" (POST /api/action/alert); the same
 *             alert id as the Telegram message, so a press there and a click here make one decision
 *   last      the latest decision (who, where: Telegram or the screen)
 *
 *   createWatchCard() → { root, update(frame) → { show, urgent } }
 *     show    the card has something to say (monitor on, an alert, a fresh decision)
 *     urgent  an alert waits for a person (system.js gives it the slot before other cards)
 *
 * Risky buttons arm first (confirm.js): no browser dialogs.
 */
import { el, icon, setText, injectCSS, versionColor, toast } from "../../core.js";
import { postJSON } from "./release.js";
import { createArming } from "./confirm.js";

injectCSS("live-watch", `
.wc { display: flex; flex-direction: column; gap: 8px; min-height: 0; overflow: hidden; padding: 10px 10px 10px 12px;
  background: var(--panel); border: 1px solid var(--border-strong); border-radius: var(--r-card); box-shadow: inset 3px 0 0 var(--wc-tone, var(--cat-gate)); }
.wc.is-alert { --wc-tone: var(--critical); }
.wc-h { display: flex; align-items: center; gap: 6px; min-height: 24px; }
.wc-t { font-size: var(--fs-md); line-height: var(--lh-md); font-weight: 600; color: var(--text); white-space: nowrap; }
.wc-s { margin-left: auto; font-size: var(--fs-sm); color: var(--text-2); white-space: nowrap; font-variant-numeric: tabular-nums; }
.wc-s i { display: inline-block; width: 7px; height: 7px; margin-right: 5px; border-radius: 50%; background: var(--text-3); vertical-align: 1px; }
.wc-s.is-on i { background: var(--good); }
.wc-rows { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 4px 8px; font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); font-variant-numeric: tabular-nums; }
.wc-k { display: inline-flex; align-items: center; gap: 5px; color: var(--text); white-space: nowrap; }
.wc-k i { width: 7px; height: 7px; border-radius: 50%; background: var(--c, var(--text-3)); }
.wc-bar { position: relative; height: 6px; border-radius: 3px; background: var(--raised-2); overflow: hidden; }
.wc-bar b { position: absolute; inset: 0 auto 0 0; border-radius: 3px; background: var(--critical); }
.wc-bar.is-zero b { background: transparent; }
.wc-n { white-space: nowrap; }
.wc-n.is-bad { color: var(--critical-ink); font-weight: 600; }
.wc-sub { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-3); }
.wc-line { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); overflow-wrap: anywhere; }
.wc-line b { color: var(--text); font-weight: 600; }
.wc-al { display: flex; flex-direction: column; gap: 6px; padding-top: 8px; border-top: 1px solid var(--border); }
.wc-al-t { font-size: var(--fs-md); line-height: var(--lh-md); font-weight: 600; color: var(--critical-ink); }
.wc-ex { font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; overflow-wrap: anywhere; }
.wc-ex b { color: var(--text); font-weight: 600; }
.wc-by { font-size: var(--fs-sm); color: var(--text-3); }
.wc-btns { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.dg-dock .wc-ex { -webkit-line-clamp: 2; }
`);

const SOURCE = { monitor: "Bộ giám sát", customer: "Khách báo sai", staff: "Nhân viên báo lỗi" };
const VIA = { telegram: "Telegram", dashboard: "màn hình" };
const ACTION = { rollback: "quay lui", quarantine: "cách ly", ignore: "bỏ qua" };
const RECENT_MS = 90000;  // a decision stays on the card this long

export function createWatchCard() {
  let live = null;
  const arming = createArming(() => live && paint(live));
  const title = el("span", { class: "wc-t" }, "Giám sát sau phát hành");
  const state = el("span", { class: "wc-s" });
  const rows = el("div", { class: "wc-rows" });
  const reports = el("div", { class: "wc-sub" });
  const alertBox = el("div", { class: "wc-al", hidden: true });
  const last = el("div", { class: "wc-by", hidden: true });
  const root = el("section", { class: "wc", role: "status", "aria-live": "polite", "aria-label": "Giám sát sau phát hành" },
    el("div", { class: "wc-h" }, title, state), alertBox, rows, reports, last);  // an alert first: its buttons stay in view

  async function decide(alert, action) {
    const body = { alert_id: alert.alert_id, action };
    if (action === "rollback") body.to = alert.target;
    if (action === "quarantine") body.node = alert.machine;
    await arming.run(`${action}:${alert.alert_id}`, async () => {
      const r = await postJSON("/api/action/alert", body);
      if (r.ok) {
        const d = r.data || {};
        toast(action === "rollback" ? `Đã duyệt quay lui về v${d.to || alert.target}`
          : action === "quarantine" ? `Đã cách ly máy ${d.node || alert.machine}` : "Đã bỏ qua cảnh báo", "good");
      } else toast(r.error, "critical");
    });
  }

  function paintRows(w, current) {
    const versions = (w.versions || []).slice(-3);
    const machines = w.machines || [];
    const key = JSON.stringify([versions, machines, current]);
    if (rows._k === key) return;
    rows._k = key;
    const row = (label, dot, wrong, total) => {
      const share = total ? wrong / total : 0;
      return [
        el("span", { class: "wc-k" }, dot ? el("i", { style: { "--c": dot } }) : null, label),
        el("span", { class: ["wc-bar", !wrong && "is-zero"], "aria-hidden": "true" }, el("b", { style: { width: `${Math.round(share * 100)}%` } })),
        el("span", { class: ["wc-n", wrong && share >= 0.3 && "is-bad"] }, `${wrong}/${total} sai`),
      ];
    };
    const kids = [];
    for (const v of versions) kids.push(...row(`v${v.version}`, versionColor(v.version), v.wrong, v.ok + v.wrong));
    for (const m of machines) kids.push(...row(m.machine, null, m.wrong, m.total));
    if (!kids.length) kids.push(el("span", { class: "wc-sub", style: { gridColumn: "1 / -1" } }, "Chưa có câu thăm dò nào."));
    rows.replaceChildren(...kids);
  }

  function paintAlert(alert) {
    const key = alert ? JSON.stringify([alert.alert_id, alert.action || "", arming.key, arming.busy]) : "";
    if (alertBox._k === key) return;
    alertBox._k = key;
    alertBox.hidden = !alert;
    root.classList.toggle("is-alert", !!alert);
    if (!alert) { alertBox.replaceChildren(); return; }
    const head = alert.source === "monitor"
      ? `v${alert.version} sai ${alert.wrong}/${alert.total} câu thăm dò`
      : alert.source === "customer" ? `${alert.reports} khách báo sai v${alert.version}`
        : `Nhân viên báo lỗi v${alert.version}`;
    const ex = (alert.examples || [])[(alert.examples || []).length - 1];
    const exLine = ex ? el("div", { class: "wc-ex" },
      el("b", null, "Hỏi: "), ex.question || "", " ", el("b", null, "Đáp: "), ex.answer || "",
      ex.expected ? [" ", el("b", null, "Đúng: "), ex.expected] : null,
      ex.machine ? ` (${ex.machine})` : null) : alert.note ? el("div", { class: "wc-ex" }, alert.note) : null;
    const where = alert.source === "monitor" && (alert.machines || []).length
      ? el("div", { class: "wc-line" }, "Máy sai: ", el("b", null, alert.machines.join(", ")), ` · phòng ${(alert.rooms || []).join(", ")}`) : null;
    const btns = [];
    const id = alert.alert_id;
    if (alert.suggest === "rollback" && alert.target) {
      btns.push(...arming.confirmable(`rollback:${id}`, `Quay lui về v${alert.target}`, `Xác nhận quay lui về v${alert.target}`,
        () => decide(alert, "rollback"), { icon: "rollback", danger: true, small: true, busyText: "Đang quay lui…" }));
    } else if (alert.suggest === "quarantine" && alert.machine) {
      btns.push(...arming.confirmable(`quarantine:${id}`, `Cách ly máy ${alert.machine}`, `Xác nhận cách ly ${alert.machine}`,
        () => decide(alert, "quarantine"), { icon: "nodeOff", danger: true, small: true, busyText: "Đang cách ly…" }));
    }
    btns.push(el("button", { class: "btn btn--ghost btn--sm", type: "button", disabled: !!arming.busy, onclick: () => decide(alert, "ignore") }, "Bỏ qua"));
    // The buttons right under the heading: the card is short and the details may scroll.
    alertBox.replaceChildren(
      el("div", { class: "wc-al-t" }, `${SOURCE[alert.source] || "Cảnh báo"}: ${head}`),
      el("div", { class: "wc-btns" }, el("span", { class: "wc-sub" }, "Duyệt thay trên màn hình:"), btns),
      el("div", { class: "wc-line" }, alert.suggest === "quarantine"
        ? `Chỉ máy ${alert.machine} sai, các máy khác cùng bản đúng: gợi ý cách ly thay vì quay lui.`
        : alert.target ? `Gợi ý quay lui về v${alert.target}. Đã gửi Telegram cho người trực.` : "Không có bản tốt gần đây để quay về."),
      where, exLine);
  }

  function paint(f) {
    const w = f.watch || {};
    const mon = w.monitor || {};
    const probing = w.probing || {};
    const on = !!(probing.local ? probing.on : mon.on);
    const every = Number(probing.local ? probing.interval : mon.interval) || 0;
    state.classList.toggle("is-on", on);
    const sk = `${on}|${every}`;
    if (state._k !== sk) {
      state._k = sk;
      state.replaceChildren(el("i"), on ? `Đang thăm dò · ${every ? `${every} s/lượt` : ""}` : "Tắt thăm dò");
    }
    const current = Number((f.raft && f.raft.current) || 0) || (f.watch && f.watch.current) || 0;
    paintRows(w, current);
    const rep = w.reports || {};
    setText(reports, `Khách báo sai v${current || "?"}: ${rep.sessions || 0}/${rep.threshold || 3} phiên trong 5 phút`);
    const alert = w.pending || null;
    paintAlert(alert);
    const act = (w.actions || [])[0];
    const fresh = act && act.ok !== false && Date.now() - Number(act.ts || 0) < RECENT_MS;
    last.hidden = !fresh || !!alert;
    if (fresh) {
      const what = act.action === "rollback" ? `Đã quay lui${act.to ? ` về v${act.to}` : ""}${act.version ? ` (v${act.version})` : ""}`
        : act.action === "quarantine" ? `Đã cách ly máy ${act.machine || ""}` : `Đã ${ACTION[act.action] || "xử lý"}`;
      setText(last, `${what}, bởi ${act.name || act.by || "người trực"} qua ${VIA[act.via] || act.via || "?"}.`);
    }
    return { show: on || !!alert || !!fresh, urgent: !!alert };
  }

  return {
    root,
    update(f) {
      live = f;
      if (!f) return { show: false, urgent: false };
      return paint(f);
    },
    destroy() { arming.destroy(); },
  };
}
