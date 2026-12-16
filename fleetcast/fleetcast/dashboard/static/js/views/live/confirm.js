/**
 * Two-step inline confirmation for risky operator actions, shared by "Hệ thống" (toolbar.js) and
 * "Các phiên bản" (versions.js). No browser dialogs: the first click arms the action (the button turns
 * red, "Xác nhận …" with "Huỷ" next to it), the second runs it; Esc or ARM_MS without a click cancels.
 *
 *   createArming(repaint) → {
 *     key, busy,                       the armed action and the action running now ("" when none)
 *     arm(key), disarm(refocus),       arm one action / cancel it (refocus: back to its first button)
 *     run(key, fn),                    run an async action once (ignored while another runs)
 *     confirmable(key, label, confirmText, onRun, { icon, danger, disabled, busyText, small }) → [buttons]
 *     focus(root),                     after a repaint: focus the control the last arm/disarm asked for
 *   }
 */
import { el, icon } from "../../core.js";

export const ARM_MS = 6000;

export function createArming(repaint) {
  let armed = { key: "", timer: 0 };
  let busy = "";
  let focusKey = "";

  const api = {
    get key() { return armed.key; },
    get busy() { return busy; },
    arm(key) {
      clearTimeout(armed.timer);
      armed = { key, timer: setTimeout(() => { armed = { key: "", timer: 0 }; repaint(); }, ARM_MS) };
      focusKey = "go:" + key;
      repaint();
    },
    disarm(refocus) {
      const was = armed.key;
      clearTimeout(armed.timer);
      armed = { key: "", timer: 0 };
      if (refocus && was) focusKey = "arm:" + was;
      return !!was;
    },
    async run(key, fn) {
      if (busy) return;
      busy = key;
      repaint();
      try { await fn(); } finally { busy = ""; repaint(); }
    },
    confirmable(key, label, confirmText, onRun, opts = {}) {
      const sm = opts.small ? "btn--sm" : null;
      const ic = opts.icon ? icon(opts.icon, opts.small ? 14 : 16) : null;
      if (armed.key === key) {
        return [
          el("button", { class: ["btn", "btn--confirm", sm], type: "button", "data-focus": "go:" + key, onclick: () => { api.disarm(true); onRun(); } }, ic, confirmText),
          el("button", { class: ["btn", "btn--ghost", sm], type: "button", onclick: () => { api.disarm(true); repaint(); } }, "Huỷ"),
        ];
      }
      return [el("button", {
        class: ["btn", opts.danger && "btn--danger", sm], type: "button", "data-focus": "arm:" + key,
        disabled: !!(opts.disabled || busy === key), onclick: () => api.arm(key),
      }, ic, busy === key ? (opts.busyText || label) : label)];
    },
    focus(root) {
      if (!focusKey) return;
      const target = root.querySelector(`[data-focus="${CSS.escape(focusKey)}"]`);
      focusKey = "";
      if (target && !target.disabled) target.focus();
    },
    destroy() { clearTimeout(armed.timer); armed = { key: "", timer: 0 }; },
  };
  return api;
}
