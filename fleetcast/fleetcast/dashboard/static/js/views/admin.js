/**
 * "Quản trị phát hành": the operator's release console.
 *
 *   left    Bản hiện hành (version in large type, notes, facts as separate fields)
 *           Release lane: the release in flight as five stages left to right
 *             Tải lên → Thử ở phòng A → Giám khảo → Rào sẵn sàng → Hiện hành (or → Thu hồi in red)
 *           each stage tagged with the component kind doing the work (same icon/colour as "Hệ thống");
 *           with nothing in flight it shows how the last release ended
 *           Gói vừa tải lên (js/views/live/split.js): the dropped package cut into numbered chunks that fly
 *             to the origins, then "Đã ghi vào Raft #N"
 *           Kiểm định (js/views/live/validation.js): the judge's questions and A4's answers one by one
 *           Các phiên bản: every version; a row expands into its lane, the judge's reason and every check
 *           A held verdict ("Dừng sau giám khảo") shows a large "Tiếp" bar above everything
 *   right   Phát hành bản mới: drop a package .zip (POST /api/upload/package), or one of the prepared
 *             releases (POST /api/release/demo {variant}) as a secondary option
 *           Trình bày: "Chạy chậm để trình bày" (POST /api/action/pace) and "Dừng sau giám khảo" (…/hold)
 *           Sự cố: isolate a machine / the Raft leader / a gateway, heal all, judge kind, block the judge
 *
 * Risky actions confirm inline in two steps (the button turns red, "Huỷ" next to it; Esc cancels).
 * Everything on screen comes from the live frame; actions only POST and toast, the frame does the rest.
 * Toasts repeat the button's verb: "Phát hành v4" → "Đã phát hành v4".
 */
import { el, icon, setText, syncList, injectCSS, versionColor, toast, fmt } from "../core.js";
import {
  releases, inFlight, current, fleetOn, remember, act, postJSON, laneOf, STAGE_WORD, KIND_WORD, IN_FLIGHT,
  paceOf, holdOf, setPace, setHold, uploadPackage, slowBps,
} from "./live/release.js";
import { createValidation, createHoldBar } from "./live/validation.js";
import { createSplit } from "./live/split.js";

injectCSS("admin", `
.v-admin { container-type: inline-size; }
.v-admin a.btn { text-decoration: none; }
.v-admin .ad-grid { display: grid; grid-template-columns: minmax(0, 1fr) 360px; gap: 16px; align-items: start; }
.v-admin .ad-col { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
@container (max-width: 1080px) {
  .v-admin .ad-grid { grid-template-columns: minmax(0, 1fr); }
  .v-admin .ad-col { display: contents; }
  .v-admin .hb { order: 0; }
  .v-admin .ad-cur { order: 1; }
  .v-admin .ad-pub { order: 2; }
  .v-admin .sp { order: 3; }
  .v-admin .ad-lane-card { order: 4; }
  .v-admin .ad-valcard { order: 5; }
  .v-admin .ad-present { order: 6; }
  .v-admin .ad-faults { order: 7; }
  .v-admin .ad-tablecard { order: 8; }
}
.v-admin .card-title { font-size: var(--fs-base); line-height: var(--lh-lg); }

/* ---- current version */
.v-admin .ad-cur-body { display: flex; align-items: center; flex-wrap: wrap; gap: 12px 28px; padding: 16px 20px; }
.v-admin .ad-cur-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.v-admin .ad-label { font-size: var(--fs-xs); line-height: var(--lh-sm); color: var(--text-3); white-space: nowrap; }
.v-admin .ad-cur-v { display: flex; align-items: center; gap: 12px; font-family: var(--font-display); font-size: var(--fs-2xl); line-height: var(--lh-2xl); font-weight: 600; letter-spacing: -0.01em; white-space: nowrap; }
.v-admin .ad-ring { width: 14px; height: 14px; border-radius: 50%; flex: none; background: var(--c, var(--v-none)); box-shadow: 0 0 0 3px color-mix(in srgb, var(--c, var(--v-none)) 22%, transparent); }
.v-admin .ad-cur-notes { flex: 1 1 220px; min-width: 0; font-size: var(--fs-base); line-height: var(--lh-lg); color: var(--text-2); }
.v-admin .ad-cur-notes:empty { display: none; }
.v-admin .ad-facts { display: flex; flex-wrap: wrap; gap: 8px 0; margin: 0; }
.v-admin .ad-fact { display: flex; flex-direction: column; gap: 2px; padding: 0 16px; border-left: 1px solid var(--border); min-width: 0; }
.v-admin .ad-fact:first-child { border-left: 0; padding-left: 0; }
.v-admin .ad-fact dd { margin: 0; font-size: var(--fs-base); line-height: var(--lh-lg); font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }

/* ---- release lane */
.v-admin .ad-lane-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px; padding: 14px 20px 4px; min-height: 52px; }
.v-admin .ad-lane-k { font-size: var(--fs-base); line-height: var(--lh-lg); font-weight: 600; color: var(--text); white-space: nowrap; }
.v-admin .ad-lane-v { display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-xl); line-height: var(--lh-xl); font-weight: 600; white-space: nowrap; }
.v-admin .ad-vdot { width: 10px; height: 10px; border-radius: 50%; flex: none; display: inline-block; background: var(--c, var(--v-none)); }
.v-admin .ad-lane-notes { flex: 1 1 160px; min-width: 0; font-size: var(--fs-base); line-height: var(--lh-lg); color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-admin .ad-acts { display: flex; align-items: center; flex-wrap: wrap; justify-content: flex-end; gap: 6px; margin-left: auto; }
.v-admin .ad-lane-foot { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 10px; margin: 0 20px 16px; padding-top: 12px; border-top: 1px solid var(--grid); font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); }
.v-admin .ad-lane-foot:empty { display: none; }
.v-admin .ad-lane-foot b { font-weight: 600; color: var(--text); }
.v-admin .ad-lane-foot .is-good { color: var(--good); }
.v-admin .ad-lane-foot .is-critical { color: var(--critical-ink); }

.v-admin .lane { list-style: none; margin: 0; padding: 8px 12px 16px; display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 0; }
.v-admin .lane-stage {
  position: relative; display: flex; flex-direction: column; align-items: flex-start; gap: 6px; min-width: 0;
  padding: 14px 12px 14px; border-radius: var(--r-card);
}
.v-admin .lane-stage::after {
  content: ""; position: absolute; top: 35px; left: 64px; right: -4px; height: 2px; border-radius: 1px;
  background: repeating-linear-gradient(90deg, var(--border-strong) 0 5px, transparent 5px 10px);
}
.v-admin .lane-stage:last-child::after { display: none; }
.v-admin .lane-stage.is-done::after { background: var(--text-2); }
.v-admin .lane-stage.is-error::after, .v-admin .lane-stage.to-dead::after { background: var(--critical); }
.v-admin .lane-glyph { position: relative; }
.v-admin .ad-tile { display: block; flex: none; border-radius: 10px; }
.v-admin .ad-tile > svg { display: block; width: 100%; height: 100%; }
.v-admin .lane-stage .cat-glyph:not(.cat-glyph--solid) { color: var(--text-3); background: var(--raised); box-shadow: inset 0 0 0 1px var(--border-strong); border-radius: 10px; }
.v-admin .lane-stage .cat-glyph > svg { width: 55%; height: 55%; }
.v-admin .lane-stage.is-active .ad-tile { box-shadow: 0 0 0 3px var(--panel), 0 0 0 5px var(--cat); }
.v-admin .lane-mark {
  position: absolute; right: -5px; bottom: -5px; display: grid; place-items: center; width: 20px; height: 20px; border-radius: 50%;
  color: #fff; box-shadow: 0 0 0 2px var(--panel);
}
.v-admin .lane-mark svg { width: 12px; height: 12px; stroke-width: 3; }
.v-admin .lane-stage.is-done .lane-mark { background: var(--good); }
.v-admin .lane-stage.is-error .lane-mark { background: var(--critical); }
.v-admin .lane-name { margin-top: 4px; font-size: var(--fs-base); line-height: var(--lh-lg); font-weight: 600; color: var(--text-2); overflow-wrap: anywhere; }
.v-admin .lane-stage:is(.is-done, .is-active, .is-error) .lane-name { color: var(--text); }
.v-admin .lane-value { font-family: var(--font-display); font-size: var(--fs-2xl); line-height: var(--lh-2xl); font-weight: 600; font-variant-numeric: tabular-nums; letter-spacing: -0.01em; color: var(--text); }
.v-admin .lane-cap { font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); overflow-wrap: anywhere; }
.v-admin .lane-stage .progress { align-self: stretch; height: 6px; border-radius: 3px; margin-top: 2px; }
.v-admin .lane-stage.is-active { background: color-mix(in srgb, var(--cat) 6%, var(--panel)); box-shadow: inset 0 3px 0 var(--cat); }
.v-admin .lane-stage.is-error { background: var(--critical-soft); box-shadow: inset 0 3px 0 var(--critical); }
.v-admin .lane-stage.is-error .lane-value, .v-admin .lane-stage.is-error .lane-name, .v-admin .lane-stage.is-error .lane-cap { color: var(--critical-ink); }
.v-admin .lane-stage.is-final { background: var(--good-soft); box-shadow: inset 0 3px 0 var(--good); }
.v-admin .lane-stage.is-entering .ad-tile { animation: ad-pop 520ms var(--ease) both; }
.v-admin .lane-stage.is-entering { animation: ad-glow 900ms var(--ease) both; }
@keyframes ad-pop { 0% { transform: scale(0.8); } 60% { transform: scale(1.08); } 100% { transform: none; } }
@keyframes ad-glow { from { background: color-mix(in srgb, var(--cat) 22%, var(--panel)); } }
.v-admin .lane.is-ghost .lane-stage { opacity: 0.75; }
@container (max-width: 680px) {
  .v-admin .lane { grid-auto-flow: row; padding: 4px 12px 12px; }
  .v-admin .lane-stage { display: grid; grid-template-columns: 44px minmax(0, 1fr) auto; column-gap: 14px; row-gap: 0; align-items: center; padding: 10px 12px; }
  .v-admin .lane-stage::after { top: 58px; bottom: -6px; left: 33px; right: auto; width: 2px; height: auto;
    background: repeating-linear-gradient(180deg, var(--border-strong) 0 5px, transparent 5px 10px); }
  .v-admin .lane-glyph { grid-row: 1 / span 2; }
  .v-admin .lane-name { margin: 0; }
  .v-admin .lane-value { grid-column: 3; grid-row: 1 / span 2; font-size: var(--fs-xl); line-height: var(--lh-xl); }
  .v-admin .lane-cap { grid-column: 2; }
  .v-admin .lane-stage .progress { grid-column: 2 / span 2; }
}
/* compact lane inside an expanded table row */
.v-admin .lane--compact { padding: 4px 0 8px; }
.v-admin .lane--compact .lane-stage { padding: 8px 10px; gap: 4px; }
.v-admin .lane--compact .ad-tile { border-radius: 8px; }
.v-admin .lane--compact .lane-stage::after { top: 23px; left: 48px; }
.v-admin .lane--compact .lane-name { font-size: var(--fs-md); line-height: var(--lh-md); margin-top: 2px; }
.v-admin .lane--compact .lane-value { font-size: var(--fs-base); line-height: var(--lh-lg); }
.v-admin .lane--compact .lane-cap { font-size: var(--fs-sm); line-height: var(--lh-sm); }
.v-admin .lane--compact .lane-mark { width: 16px; height: 16px; right: -4px; bottom: -4px; }
.v-admin .lane--compact .lane-mark svg { width: 10px; height: 10px; }

/* ---- publish */
.v-admin .ad-pub-body { display: flex; flex-direction: column; gap: 14px; }
.v-admin .ad-opts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.v-admin .ad-opt {
  display: grid; grid-template-columns: 16px minmax(0, 1fr); column-gap: 8px; row-gap: 4px; align-items: start; align-content: start;
  padding: 10px; text-align: left; cursor: pointer; color: var(--text);
  background: var(--panel); border: 1px solid var(--border); border-radius: var(--r-card);
  transition: border-color var(--dur-fast) var(--ease), background-color var(--dur-fast) var(--ease);
}
.v-admin .ad-opt:hover { border-color: var(--border-hover); }
.v-admin .ad-opt[aria-checked="true"] { border-color: var(--text); box-shadow: inset 0 0 0 1px var(--text); background: var(--raised); }
.v-admin .ad-opt-radio { grid-row: 1; width: 16px; height: 16px; margin-top: 3px; border-radius: 50%; border: 2px solid var(--border-strong); background: var(--panel); }
.v-admin .ad-opt[aria-checked="true"] .ad-opt-radio { border-color: var(--text); box-shadow: inset 0 0 0 3px var(--panel); background: var(--text); }
.v-admin .ad-opt-t { font-size: var(--fs-base); line-height: var(--lh-lg); font-weight: 600; }
.v-admin .ad-opt-x { grid-column: 2; display: inline-flex; align-items: center; gap: 4px; font-size: var(--fs-sm); line-height: var(--lh-sm); font-weight: 600; white-space: nowrap; }
.v-admin .ad-opt-x svg { width: 14px; height: 14px; }
.v-admin .ad-opt-x.is-good { color: var(--good); }
.v-admin .ad-opt-x.is-critical { color: var(--critical-ink); }
.v-admin .ad-opt-s { grid-column: 2; font-size: var(--fs-sm); line-height: var(--lh-sm); color: var(--text-2); }
.v-admin .ad-pub .field { display: flex; }
.v-admin .ad-hint { font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); }
.v-admin .ad-hint.is-busy { color: var(--text); }
.v-admin .ad-drop {
  display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 22px 16px 18px; text-align: center;
  border: 2px dashed var(--border-strong); border-radius: var(--r-card); background: var(--raised); cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease), background-color var(--dur-fast) var(--ease);
}
.v-admin .ad-drop:hover { border-color: var(--border-hover); }
.v-admin .ad-drop.is-over { border-color: var(--cat-people); background: color-mix(in srgb, var(--cat-people) 8%, var(--panel)); }
.v-admin .ad-drop.is-off { cursor: not-allowed; opacity: 0.6; }
.v-admin .ad-drop-ic { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 10px; color: var(--on-cat); background: var(--cat-people); }
.v-admin .ad-drop-ic svg { width: 24px; height: 24px; }
.v-admin .ad-drop-t { font-size: var(--fs-base); line-height: var(--lh-lg); font-weight: 600; }
.v-admin .ad-drop-s { font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); max-width: 34ch; }
.v-admin .ad-drop .btn { margin-top: 2px; }
.v-admin .ad-more { border-top: 1px solid var(--grid); padding-top: 10px; }
.v-admin .ad-more > summary { display: flex; align-items: center; gap: 6px; cursor: pointer; list-style: none; font-size: var(--fs-md); line-height: var(--lh-md); font-weight: 600; color: var(--text-2); }
.v-admin .ad-more > summary::-webkit-details-marker { display: none; }
.v-admin .ad-more > summary svg { width: 14px; height: 14px; transition: transform var(--dur) var(--ease); }
.v-admin .ad-more[open] > summary svg { transform: rotate(90deg); }
.v-admin .ad-more-body { display: flex; flex-direction: column; gap: 10px; padding-top: 10px; }
.v-admin .ad-go2 { height: 36px; font-size: var(--fs-base); font-weight: 500; width: 100%; }

/* ---- presenting */
.v-admin .ad-sw { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 14px; align-items: center; padding: 12px 0; border-bottom: 1px solid var(--grid); cursor: pointer; }
.v-admin .ad-sw:first-child { padding-top: 0; }
.v-admin .ad-sw:last-child { border-bottom: 0; padding-bottom: 0; }
.v-admin .ad-sw-t { font-size: var(--fs-base); line-height: var(--lh-lg); font-weight: 600; }
.v-admin .ad-sw-s { grid-column: 1; font-size: var(--fs-md); line-height: var(--lh-md); color: var(--text-2); }
.v-admin .ad-sw .switch { grid-column: 2; grid-row: 1 / span 2; }
.v-admin .switch {
  position: relative; width: 44px; height: 26px; flex: none; border: 0; padding: 0; border-radius: 13px; cursor: pointer;
  background: var(--raised-2); box-shadow: inset 0 0 0 1px var(--border-strong); transition: background-color var(--dur) var(--ease);
}
.v-admin .switch::after {
  content: ""; position: absolute; left: 3px; top: 3px; width: 20px; height: 20px; border-radius: 50%;
  background: var(--panel); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25); transition: transform var(--dur) var(--ease);
}
.v-admin .switch[aria-checked="true"] { background: var(--primary); box-shadow: none; }
.v-admin .switch[aria-checked="true"]::after { transform: translateX(18px); background: var(--on-primary); }
.v-admin .switch[disabled] { opacity: 0.45; cursor: not-allowed; }

/* ---- validation */
.v-admin .ad-valcard .vd-list { max-height: 520px; }

/* ---- incidents */
.v-admin .ad-fstate { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; margin-left: auto; min-width: 0; }
.v-admin .ad-fstate .badge { height: 24px; padding: 0 8px; font-size: var(--fs-md); }
.v-admin .ad-frow { display: flex; flex-direction: column; gap: 10px; padding: 14px 0; border-bottom: 1px solid var(--grid); }
.v-admin .ad-frow:first-child { padding-top: 0; }
.v-admin .ad-frow:last-child { border-bottom: 0; padding-bottom: 0; }
.v-admin .ad-frow-h { display: flex; align-items: center; gap: 10px; min-width: 0; }
.v-admin .ad-frow-h .ad-tile { width: 28px; height: 28px; border-radius: 6px; }
.v-admin .ad-frow-t { font-size: var(--fs-base); line-height: var(--lh-lg); font-weight: 600; white-space: nowrap; }
.v-admin .ad-frow-side { margin-left: auto; min-width: 0; font-size: var(--fs-md); color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-admin .ad-frow-side b { color: var(--text); font-weight: 600; }
.v-admin .ad-frow-c { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.v-admin .ad-frow-c .select { flex: 1 1 110px; height: 32px; }
.v-admin .ad-btns { display: inline-flex; flex-wrap: wrap; gap: 6px; }
.v-admin .ad-btns .btn, .v-admin .ad-heal { height: 32px; font-size: var(--fs-md); }
.v-admin .ad-cuts { display: flex; flex-wrap: wrap; gap: 6px; }
.v-admin .ad-cut { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 4px 0 10px; border: 1px solid var(--warning); border-radius: var(--r-ctl); font-size: var(--fs-md); font-weight: 600; color: var(--text); background: var(--warning-soft); }
.v-admin .ad-cut button { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 6px; border: 0; border-radius: var(--r-sm); background: transparent; color: var(--text-2); font-size: var(--fs-sm); font-weight: 500; cursor: pointer; }
.v-admin .ad-cut button:hover { background: var(--panel); color: var(--text); }
.v-admin .ad-cut svg { width: 12px; height: 12px; }
.v-admin .ad-heal { width: 100%; }
.v-admin .seg > button.is-arming, .v-admin .seg > button.is-arming:hover { background: var(--critical); color: #fff; box-shadow: none; }

/* ---- table */
.v-admin .ad-tablewrap { padding-top: 4px; overflow-x: auto; }
.v-admin .ad-table td { vertical-align: middle; }
.v-admin .ad-row { cursor: pointer; }
.v-admin .ad-row.is-open td { background: var(--raised); }
.v-admin .ad-ver { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; white-space: nowrap; }
.v-admin .ad-chev { color: var(--text-3); transition: transform var(--dur) var(--ease); }
.v-admin .ad-row.is-open .ad-chev { transform: rotate(90deg); }
.v-admin .ad-kind { color: var(--text-2); white-space: nowrap; }
.v-admin .ad-notes { max-width: 240px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-admin .ad-out { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; font-weight: 500; }
.v-admin .ad-out svg { width: 16px; height: 16px; }
.v-admin .ad-out.is-good { color: var(--good); }
.v-admin .ad-out.is-critical { color: var(--critical-ink); }
.v-admin .ad-out.is-muted { color: var(--text-2); font-weight: 400; }
.v-admin .ad-judge { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.v-admin .ad-judge svg { width: 16px; height: 16px; }
.v-admin .ad-judge.is-good svg { color: var(--good); }
.v-admin .ad-judge.is-critical svg { color: var(--critical-ink); }
.v-admin .ad-judge-by { color: var(--text-3); font-size: var(--fs-sm); }
.v-admin .ad-time { color: var(--text-2); white-space: nowrap; }
.v-admin .ad-table .ad-acts { flex-wrap: nowrap; }
.v-admin .ad-detail td { padding: 0 12px 16px; background: var(--raised); cursor: default; }
.v-admin .ad-dgrid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.v-admin .ad-reason { font-size: var(--fs-md); color: var(--text-2); }
.v-admin .ad-reason b { font-weight: 600; color: var(--text); }
.v-admin .ad-checks { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 2px 16px; }
.v-admin .ad-check { display: grid; grid-template-columns: 16px minmax(0, 1fr); gap: 8px; padding: 6px 0; font-size: var(--fs-md); line-height: 20px; border-top: 1px solid var(--grid); }
.v-admin .ad-check svg { width: 16px; height: 16px; margin-top: 2px; }
.v-admin .ad-check.is-pass svg { color: var(--good); }
.v-admin .ad-check.is-fail svg { color: var(--critical-ink); }
.v-admin .ad-check.is-wait svg { color: var(--text-3); }
.v-admin .ad-check-t { color: var(--text); overflow-wrap: anywhere; }
.v-admin .ad-check-w { font-size: var(--fs-sm); line-height: 16px; color: var(--text-2); }
.v-admin .ad-empty-row td { padding: 28px 12px; text-align: center; color: var(--text-2); }
.v-admin .ad-tablecard { container: ad-table / inline-size; }
@container ad-table (max-width: 980px) { .v-admin .ad-col-time { display: none; } }
@container ad-table (max-width: 820px) { .v-admin .ad-col-kind { display: none; } }
@container ad-table (max-width: 640px) { .v-admin .ad-col-notes { display: none; } }
@container ad-table (max-width: 460px) { .v-admin .ad-col-judge { display: none; } }
`);

/* ------------------------------------------------------------------ copy */

const OPTIONS = [
  { id: "good", title: "Cập nhật trợ lý", sub: "Bản tốt, trả lời đầy đủ hơn", expect: "Dự kiến đạt", tone: "good" },
  { id: "price", title: "Đổi bảng giá", sub: "Giá mới cho các gói dịch vụ", expect: "Dự kiến đạt", tone: "good" },
  { id: "bad", title: "Bản lỗi", sub: "Mô hình hỏng, phải dừng ở phòng thử", expect: "Dự kiến trượt", tone: "critical" },
];
const JUDGE_NAME = { rules: "Luật", sim: "Giả lập", claude: "Claude" };
const KIND_CAT = { operator: "people", customer: "people", origin: "storage", room: "compute", app: "app", judge: "gate", validator: "gate", machine: "compute", gateway: "network" };
const KIND_FALLBACK = { operator: "upload", customer: "user", origin: "database", room: "room", app: "app", judge: "judge", validator: "judge", machine: "machine", gateway: "gateway" };
const ARM_MS = 6000;

/* Survives tab switches. */
const memory = { open: "", option: "good", notes: "", lastFlight: null, toasted: {}, laneActive: "", more: false, pkg: null };

/*
 * Component glyphs come from js/views/live/icons.js (shared with "Hệ thống": nodeIcon = filled category tile,
 * glyph = line drawing) when it loads; core icons in a CSS tile otherwise, so nothing waits on it.
 */
let iconsMod = null;
const iconsReady = import("./live/icons.js")
  .then((m) => { if (m && typeof m.nodeIcon === "function") iconsMod = m; return !!iconsMod; })
  .catch(() => false);

function lineGlyph(kind, size) {
  if (iconsMod && typeof iconsMod.glyph === "function") {
    try { const g = iconsMod.glyph(kind, size); if (g instanceof Node) return g; } catch { /* fall back */ }
  }
  return icon(KIND_FALLBACK[kind] || "server", size);
}

/** A component tile: solid (the kind's category colour, white glyph, as in the diagram) or quiet (pending). */
function tile(kind, size, solid, extra = "") {
  const cat = `cat--${KIND_CAT[kind] || "compute"}`;
  if (solid && iconsMod) {
    try {
      const n = iconsMod.nodeIcon(kind, size);
      if (n instanceof Node) return el("span", { class: ["ad-tile", cat, extra], "aria-hidden": "true", "data-kind": kind, "data-size": String(size), "data-solid": "1" }, n);
    } catch { /* fall back */ }
  }
  const inner = Math.round(size * 0.55);
  return el("span", {
    class: ["cat-glyph", "ad-tile", cat, solid && "cat-glyph--solid", extra], "aria-hidden": "true",
    style: { width: `${size}px`, height: `${size}px` }, "data-kind": kind, "data-size": String(size), "data-solid": solid ? "1" : "",
  }, lineGlyph(kind, inner));
}

/* ------------------------------------------------------------------ view */

export function mount(container, ctx = {}) {
  let alive = true;
  let live = null;
  let list = [];
  let busy = "";          // the action running now
  let armed = { key: "", timer: 0 };
  let focusKey = "";      // focus this control after the next paint (two-step confirm)
  let uploading = false;  // a package is on its way to the server
  const show = (node, on) => { if (node.hidden === on) node.hidden = !on; };

  /* ---- two-step confirm: the first click arms (red "Xác nhận …" + "Huỷ"), the second runs */
  function arm(key) {
    clearTimeout(armed.timer);
    armed = { key, timer: setTimeout(() => { armed = { key: "", timer: 0 }; repaint(); }, ARM_MS) };
    focusKey = "go:" + key;
    repaint();
  }
  function disarm(refocus) {
    const was = armed.key;
    clearTimeout(armed.timer);
    armed = { key: "", timer: 0 };
    if (refocus && was) focusKey = "arm:" + was;
  }
  async function run(key, fn) {
    if (busy) return;
    busy = key;
    repaint();
    try { await fn(); } finally { busy = ""; repaint(); }
  }
  /** Buttons for a confirmable action: [label] → [Xác nhận …][Huỷ]. */
  function confirmable(key, label, confirmText, onRun, opts = {}) {
    const ic = opts.icon ? icon(opts.icon, 16) : null;
    if (armed.key === key) {
      return [
        el("button", { class: "btn btn--confirm", type: "button", "data-focus": "go:" + key, onclick: () => { disarm(true); onRun(); } }, ic, confirmText),
        el("button", { class: "btn btn--ghost", type: "button", onclick: () => { disarm(true); repaint(); } }, "Huỷ"),
      ];
    }
    return [el("button", {
      class: ["btn", opts.danger && "btn--danger"], type: "button", "data-focus": "arm:" + key,
      disabled: !!(opts.disabled || busy === key), onclick: () => arm(key),
    }, ic, busy === key ? (opts.busyText || label) : label)];
  }
  container.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && armed.key) { disarm(true); repaint(); }
  });

  /* ---- header */
  container.append(el("header", { class: "view-header" },
    el("h1", ctx.title || "Quản trị phát hành"),
    el("div", { class: "view-actions" },
      el("a", { class: "btn btn--ghost", href: "/chat", target: "_blank", rel: "noopener" }, icon("message", 16), "Trang khách hàng",
        el("span", { class: "sr-only" }, " (mở thẻ mới)")))));

  /* ---- current */
  const curV = el("span");
  const curRing = el("i", { class: "ad-ring" });
  const curNotes = el("div", { class: "ad-cur-notes" });
  const curFacts = el("dl", { class: "ad-facts" });
  const curCard = el("section", { class: "card ad-cur", "aria-label": "Bản hiện hành" },
    el("div", { class: "card-body ad-cur-body" },
      el("div", { class: "ad-cur-main" }, el("span", { class: "ad-label" }, "Bản hiện hành"), el("div", { class: "ad-cur-v num" }, curRing, curV)),
      curNotes, curFacts));

  /* ---- release lane */
  const laneHead = el("div", { class: "ad-lane-head" });
  const lane = el("ol", { class: "lane", "aria-label": "Các bước phát hành" });
  const laneFoot = el("div", { class: "ad-lane-foot" });
  const laneCard = el("section", { class: "card ad-lane-card", "aria-label": "Đang phát hành", "aria-live": "polite" }, laneHead, lane, laneFoot);

  /* ---- publish */
  const optBtns = OPTIONS.map((o) => {
    const b = el("button", {
      class: "ad-opt", type: "button", role: "radio", "aria-checked": "false",
      onclick: () => setOption(o.id),
      onkeydown: (e) => {
        const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : e.key === "ArrowDown" ? 2 : e.key === "ArrowUp" ? -2 : 0;
        if (!d) return;
        e.preventDefault();
        const i = (OPTIONS.findIndex((x) => x.id === memory.option) + d + OPTIONS.length * 2) % OPTIONS.length;
        setOption(OPTIONS[i].id);
        optBtns[i].focus();
      },
    },
    el("span", { class: "ad-opt-radio", "aria-hidden": "true" }),
    el("span", { class: "ad-opt-t" }, o.title),
    el("span", { class: "ad-opt-s" }, o.sub),
    o.expect ? el("span", { class: `ad-opt-x is-${o.tone}` }, icon(o.tone === "good" ? "circleCheck" : "circleX", 14), o.expect) : null);
    b._id = o.id;
    return b;
  });
  const notesInput = el("input", {
    class: "input", type: "text", maxlength: "200", placeholder: "Không bắt buộc",
    oninput: () => { memory.notes = notesInput.value; },
  });
  notesInput.value = memory.notes;
  const notesField = el("label", { class: "field" }, el("span", { class: "field-label" }, "Ghi chú phát hành"), notesInput);
  const goText = el("span", null, "Phát hành");
  const goBtn = el("button", { class: "btn ad-go2", type: "button", onclick: () => publishDemo() }, icon("send", 16), goText);
  const goHint = el("div", { class: "ad-hint" });
  const fileInput = el("input", { type: "file", accept: ".zip,application/zip", hidden: true, onchange: () => { const f = fileInput.files && fileInput.files[0]; fileInput.value = ""; if (f) sendPackage(f); } });
  const pickBtn = el("button", { class: "btn btn--primary", type: "button", onclick: (e) => { e.stopPropagation(); pick(); } }, icon("upload", 16), "Chọn tệp .zip");
  const dropT = el("div", { class: "ad-drop-t" }, "Kéo thả gói phiên bản mới (.zip)");
  const dropS = el("div", { class: "ad-drop-s" }, "Gói có thể gồm model/weights.bin, data/prices.json, model/prompt.txt, eval/cases.json; tệp không có lấy từ bản hiện hành.");
  const drop = el("div", {
    class: "ad-drop", role: "group", "aria-label": "Thả gói .zip vào đây",
    onclick: () => pick(),
    ondragover: (e) => { e.preventDefault(); if (!dropOff()) drop.classList.add("is-over"); },
    ondragleave: () => drop.classList.remove("is-over"),
    ondrop: (e) => {
      e.preventDefault();
      drop.classList.remove("is-over");
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) sendPackage(f);
    },
  }, el("span", { class: "ad-drop-ic", "aria-hidden": "true" }, icon("upload", 24)), dropT, dropS, pickBtn, fileInput);
  const more = el("details", { class: "ad-more", ontoggle: () => { memory.more = more.open; } },
    el("summary", null, icon("chevronRight", 14), "Hoặc dùng bản dựng sẵn"),
    el("div", { class: "ad-more-body" },
      el("div", { class: "ad-opts", role: "radiogroup", "aria-label": "Bản sẽ phát hành" }, optBtns), goBtn));
  more.open = memory.more;
  const pubCard = el("section", { class: "card ad-pub", "aria-label": "Phát hành bản mới" },
    el("div", { class: "card-title" }, "Phát hành bản mới"),
    el("div", { class: "card-body ad-pub-body" }, drop, notesField, goHint, more));

  /* ---- presenting */
  const swPace = el("button", { class: "switch", type: "button", role: "switch", "aria-checked": "false", "aria-labelledby": "ad-sw-pace" });
  const swHold = el("button", { class: "switch", type: "button", role: "switch", "aria-checked": "false", "aria-labelledby": "ad-sw-hold" });
  const paceSub = el("span", { class: "ad-sw-s" });
  const holdSub = el("span", { class: "ad-sw-s" });
  const swRow = (sw, id, title, sub, onFlip) => {
    sw.addEventListener("click", (e) => { e.stopPropagation(); onFlip(); });
    return el("div", { class: "ad-sw", onclick: () => { if (!sw.disabled) onFlip(); } }, el("span", { class: "ad-sw-t", id }, title), sub, sw);
  };
  const presentCard = el("section", { class: "card ad-present", "aria-label": "Trình bày" },
    el("div", { class: "card-title" }, "Trình bày"),
    el("div", { class: "card-body" },
      swRow(swPace, "ad-sw-pace", "Chạy chậm để trình bày", paceSub, () => {
        if (!live || busy) return;
        const on = paceOf(live).limit > 0;
        run("pace", () => setPace(on ? null : slowBps(live)));
      }),
      swRow(swHold, "ad-sw-hold", "Dừng sau giám khảo", holdSub, () => {
        if (!live || busy) return;
        run("hold", () => setHold(!holdOf(live).on));
      })));

  /* ---- hold bar, package split, validation */
  const holdBar = createHoldBar();
  const split = createSplit({ onClose: () => { memory.pkg = null; } });
  if (memory.pkg) split.restore(memory.pkg.name, memory.pkg.reply);
  const valView = createValidation();
  const valCard = el("section", { class: "card card--flush ad-valcard", hidden: true, "aria-label": "Kiểm định" }, valView.root);

  /* ---- releases table */
  const tbody = el("tbody");
  const countText = el("span", { class: "num" });
  const tableCard = el("section", { class: "card card--flush ad-tablecard", "aria-label": "Các phiên bản" },
    el("div", { class: "card-title" }, "Các phiên bản", el("div", { class: "card-actions" }, countText)),
    el("div", { class: "card-body ad-tablewrap" },
      el("table", { class: "table ad-table" },
        el("thead", null, el("tr", null,
          el("th", null, "Phiên bản"),
          el("th", { class: "ad-col-kind" }, "Loại"),
          el("th", { class: "ad-col-notes" }, "Ghi chú"),
          el("th", null, "Kết quả"),
          el("th", { class: "ad-col-judge" }, "Giám khảo"),
          el("th", { class: "ad-col-time" }, "Thời điểm"),
          el("th", null, el("span", { class: "sr-only" }, "Thao tác")))),
        tbody)));

  /* ---- incidents */
  const fState = el("div", { class: "ad-fstate", role: "status" });
  const nodeSel = el("select", { class: "select", "aria-label": "Máy cần cô lập" });
  const nodeBtns = el("span", { class: "ad-btns" });
  const cuts = el("div", { class: "ad-cuts" });
  const leaderBtns = el("span", { class: "ad-btns" });
  const leaderSide = el("span", { class: "ad-frow-side" });
  const gwSel = el("select", { class: "select", "aria-label": "Cổng cần cô lập" });
  const gwBtns = el("span", { class: "ad-btns" });
  const judgeSeg = el("div", { class: "seg", role: "group", "aria-label": "Loại giám khảo" });
  const judgeSide = el("span", { class: "ad-frow-side" });
  const blockBtns = el("span", { class: "ad-btns" });
  const healBtn = el("button", { class: "btn ad-heal", type: "button", onclick: () => run("heal", () => act("heal", {}, "Đã khôi phục tất cả", "khôi phục")) }, icon("refresh", 16), "Khôi phục tất cả");
  const frow = (kind, title, side, ...kids) => el("div", { class: "ad-frow" },
    el("div", { class: "ad-frow-h" }, tile(kind, 28, true), el("span", { class: "ad-frow-t" }, title), side || null), ...kids);
  const faultBody = el("div", { class: "card-body" },
    frow("machine", "Cô lập máy", null, el("div", { class: "ad-frow-c" }, nodeSel, nodeBtns), cuts),
    frow("origin", "Cô lập leader Raft", leaderSide, el("div", { class: "ad-frow-c" }, leaderBtns)),
    frow("gateway", "Cô lập cổng", null, el("div", { class: "ad-frow-c" }, gwSel, gwBtns)),
    frow("judge", "Giám khảo", judgeSide, el("div", { class: "ad-frow-c" }, judgeSeg, blockBtns)),
    el("div", { class: "ad-frow" }, healBtn));
  const faultCard = el("section", { class: "card ad-faults", "aria-label": "Sự cố" },
    el("div", { class: "card-title" }, "Sự cố", fState), faultBody);

  container.append(el("div", { class: "ad-grid" },
    el("div", { class: "ad-col" }, holdBar.root, curCard, split.root, laneCard, valCard, tableCard),
    el("div", { class: "ad-col" }, pubCard, presentCard, faultCard)));

  iconsReady.then((ok) => {
    if (!ok || !alive) return;
    for (const g of container.querySelectorAll(".ad-tile[data-kind]")) g.replaceWith(tile(g.dataset.kind, Number(g.dataset.size) || 28, !!g.dataset.solid));
    lane._k = "";
    tbody.querySelectorAll(".ad-detail").forEach((tr) => { tr._k = ""; });
    repaint();
  });

  /* ---- actions */
  function isolate(node, on) {
    return run(`iso:${node}`, () => act("isolate", { node, on }, on ? `Đã cô lập ${node}` : `Đã nối lại ${node}`, "cô lập máy"));
  }

  async function publishDemo() {
    if (busy || uploading) return;
    const variant = memory.option;
    const body = { variant };
    if (memory.notes.trim()) body.notes = memory.notes.trim();
    busy = "publish";
    repaint();
    const r = await postJSON("/api/release/demo", body);
    busy = "";
    if (r.ok) {
      const d = r.data || {};
      const v = Number(d.version) || 0;
      const meta = OPTIONS.find((x) => x.id === variant);
      remember(v, { notes: d.notes || body.notes || (meta ? meta.title : ""), kind: d.kind || "", variant }, Number(d.raft_index) || 0);
      memory.notes = "";
      notesInput.value = "";
      toast(v ? `Đã phát hành v${v}` : "Đã phát hành", "good");
    } else if (r.status === 404 || r.status === 405) {
      toast("Máy chủ chưa có bản dựng sẵn (POST /api/release/demo). Hãy tải gói .zip.", "warning");
    } else {
      toast(r.error, "critical");
    }
    repaint();
  }

  function approve(r) {
    return run(`approve:${r.v}`, () => act("approve", { version: r.v }, `Đã duyệt tay ${r.label}`, "duyệt tay"));
  }
  function revoke(r) {
    return run(`revoke:${r.v}`, () => act("revoke", { version: r.v, reason: "người vận hành (Quản trị phát hành)" }, `Đã thu hồi ${r.label}`, "thu hồi"));
  }
  function rollback(r) {
    return run(`rollback:${r.v}`, () => act("rollback", { to: r.v }, (d) => `Đã quay về ${r.label}${d.version ? `, phát hành lại thành v${d.version}` : ""}`, "quay về"));
  }

  /* ---- publish panel */
  function setOption(id) {
    memory.option = OPTIONS.some((o) => o.id === id) ? id : "good";
    paintPublish();
  }
  const dropOff = () => uploading || !live || !!inFlight(list);
  function pick() {
    if (dropOff()) return;
    fileInput.click();
  }

  async function sendPackage(file) {
    if (uploading) return;
    if (!live) { toast("Chưa kết nối tới máy chủ", "warning"); return; }
    const fl = inFlight(list);
    if (fl) { toast(`${fl.label} đang phát hành. Mỗi lúc chỉ một bản, chờ bản này xong rồi tải gói mới.`, "warning"); return; }
    if (!/\.zip$/i.test(file.name)) { toast(`${file.name} không phải tệp .zip`, "warning"); return; }
    uploading = true;
    const notes = memory.notes.trim();
    memory.pkg = null;
    split.begin(file);
    paintPublish();
    const r = await uploadPackage(file, notes, (done, total) => split.sending(done, total));
    uploading = false;
    if (!alive) return;
    if (r.ok) {
      const d = r.data || {};
      const v = Number(d.version) || 0;
      remember(v, { notes: notes || d.notes || `Gói ${file.name}`, kind: d.kind || "", variant: "package" }, Number(d.raft_index) || 0);
      memory.notes = "";
      notesInput.value = "";
      memory.pkg = { name: file.name, reply: d };
      split.result(d);
      if (live) split.update(live);
      toast(v ? `Đã tải lên v${v}: ${d.new_chunks ?? "?"} khối mới, ${fmt.bytes(Number(d.new_bytes))}` : "Đã tải gói lên", "good");
    } else {
      split.fail(r.error);
      toast(r.error, "critical");
    }
    repaint();
  }

  function paintPublish() {
    for (const b of optBtns) {
      const on = b._id === memory.option;
      b.setAttribute("aria-checked", String(on));
      b.tabIndex = on ? 0 : -1;
    }
    const fl = inFlight(list);
    const next = Math.max(0, ...list.map((r) => r.v)) + 1;
    goBtn.disabled = !!fl || busy === "publish" || uploading || !live;
    setText(goText, busy === "publish" ? "Đang phát hành…" : `Phát hành bản dựng sẵn v${next}`);
    const off = dropOff();
    drop.classList.toggle("is-off", off);
    drop.setAttribute("aria-disabled", String(off));
    pickBtn.disabled = off;
    setText(dropT, uploading ? "Đang gửi gói lên máy chủ…" : "Kéo thả gói phiên bản mới (.zip)");
    goHint.classList.toggle("is-busy", !!fl);
    setText(goHint, fl ? `${fl.label} đang phát hành. Mỗi lúc chỉ một bản, chờ bản này xong.`
      : "Bản mới chạy thử ở phòng thử trước. Giám khảo chấm đạt thì mới lên cả 12 máy.");
  }

  function paintPresent(f) {
    const pace = paceOf(f);
    const hold = holdOf(f);
    swPace.setAttribute("aria-checked", String(pace.limit > 0));
    swHold.setAttribute("aria-checked", String(hold.on));
    swPace.disabled = !pace.known || busy === "pace";
    swHold.disabled = !hold.known || busy === "hold";
    setText(paceSub, !pace.known ? "Máy chủ chưa hỗ trợ" : pace.limit > 0
      ? `Mỗi máy gửi tối đa ${fmt.num(pace.limit / 1048576, pace.limit % 1048576 ? 1 : 0)} MB/s, đủ chậm để theo dõi từng khối`
      : "Tắt: các máy gửi khối hết tốc độ");
    setText(holdSub, !hold.known ? "Máy chủ chưa hỗ trợ" : hold.on
      ? "Chấm xong, hệ thống chờ bạn bấm Tiếp"
      : "Tắt: chấm xong là đi tiếp ngay");
  }

  /* ---- painting */
  let raf = 0;
  function repaint() {
    if (raf || !alive) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (!alive || !live) return;
      paintNow();
      if (focusKey) {
        const target = container.querySelector(`[data-focus="${CSS.escape(focusKey)}"]`);
        focusKey = "";
        if (target && !target.disabled) target.focus();
      }
    });
  }

  function paintCurrent(f) {
    const cur = current(list);
    const v = cur ? cur.v : 0;
    curRing.style.setProperty("--c", versionColor(v));
    setText(curV, cur ? cur.label : "Chưa có");
    setText(curNotes, cur && cur.notes ? cur.notes : cur ? "" : "Chưa có bản nào được chốt. Phát hành bản đầu tiên ở khung bên phải.");
    const raft = f.raft || {};
    const fo = v ? fleetOn(f, v) : Object.assign(fleetOn(f, -1), { machines: 0, gateways: 0 });
    const facts = [
      cur && cur.kind ? ["Loại", KIND_WORD[cur.kind] || cur.kind] : null,
      cur ? ["Chốt ở", `Raft #${raft.current_index || cur.stateIndex || "?"}`] : null,
      ["Máy chạy", `${fo.machines}/${fo.total}`],
      ["Cổng phục vụ", `${fo.gateways}/${fo.gatewaysTotal}`],
    ].filter(Boolean);
    const key = JSON.stringify(facts);
    if (curFacts._k !== key) {
      curFacts._k = key;
      curFacts.replaceChildren(...facts.map(([k, val]) => el("div", { class: "ad-fact" }, el("dt", { class: "ad-label" }, k), el("dd", null, val))));
    }
  }

  function laneNodes(r, f, compact) {
    const stages = laneOf(r, f);
    return stages.map((s, i) => {
      const next = stages[i + 1];
      const mark = s.state === "done" ? icon("check", 12) : s.state === "error" && s.id !== "dead" ? icon("x", 12) : null;
      const final = s.id === "cur" && r && r.stage === "current";
      const stateWord = s.state === "done" ? "xong" : s.state === "active" ? "đang làm" : s.state === "error" ? "dừng" : "chưa tới";
      return el("li", {
        class: ["lane-stage", `cat--${KIND_CAT[s.kind] || "storage"}`, s.state && `is-${s.state}`, final && "is-final", next && next.id === "dead" && "to-dead"],
        "data-stage": s.id,
        "aria-current": s.state === "active" ? "step" : null,
      },
      el("span", { class: "lane-glyph" },
        s.state === "error"
          ? el("span", { class: "cat-glyph cat-glyph--solid ad-tile", style: { "--cat": "var(--critical)", width: `${compact ? 32 : 44}px`, height: `${compact ? 32 : 44}px` }, "aria-hidden": "true" },
            s.id === "dead" ? icon("circleX", compact ? 18 : 24) : lineGlyph(s.kind, compact ? 18 : 24))
          : tile(s.kind, compact ? 32 : 44, !!s.state),
        mark ? el("span", { class: "lane-mark", "aria-hidden": "true" }, mark) : null),
      el("span", { class: "lane-name" }, s.name, el("span", { class: "sr-only" }, `: ${stateWord}`)),
      s.value && (!compact || s.state !== "done") ? el("span", { class: "lane-value" }, s.value) : null,
      s.caption ? el("span", { class: "lane-cap" }, s.caption) : null,
      !compact && s.p !== null && s.state === "active"
        ? el("span", { class: "progress", style: { "--p": Math.max(0, Math.min(1, s.p)), "--c": "var(--cat)" }, role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(s.p * 100)) }, el("span"))
        : null);
    });
  }

  function paintFlight(f) {
    const r = inFlight(list);
    if (r) memory.lastFlight = r.v;
    const last = r ? null : (memory.lastFlight ? list.find((x) => x.v === memory.lastFlight) : null) || list[0] || null;
    const shown = r || last;
    const stages = laneOf(shown, f);
    const activeId = (stages.find((s) => s.state === "active" || s.state === "error") || stages[stages.length - 1] || {}).id || "";
    const laneKey = JSON.stringify([shown && shown.v, shown && shown.stage, stages, armed.key, busy, !!iconsMod]);
    if (lane._k === laneKey) return;
    lane._k = laneKey;

    // head: what is shown and what you can do about it
    if (r) {
      const acts = [];
      if (!r.decided && !r.manual && ["uploaded", "trial", "judging"].includes(r.stage)) {
        acts.push(el("button", { class: "btn", type: "button", disabled: !!busy, onclick: () => approve(r) }, icon("check", 16), "Duyệt tay"));
      }
      acts.push(...confirmable(`revoke:${r.v}`, "Thu hồi", `Xác nhận thu hồi ${r.label}`, () => revoke(r), { icon: "x", danger: true }));
      laneHead.replaceChildren(
        el("span", { class: "ad-lane-k" }, "Đang phát hành"),
        el("span", { class: "ad-lane-v num" }, el("i", { class: "ad-vdot", style: { "--c": versionColor(r.v) } }), r.label),
        el("span", { class: "ad-lane-notes", title: r.notes || "" }, r.notes || ""),
        el("div", { class: "ad-acts" }, acts));
    } else if (last) {
      laneHead.replaceChildren(
        el("span", { class: "ad-lane-k" }, "Lần phát hành gần nhất"),
        el("span", { class: "ad-lane-v num" }, el("i", { class: "ad-vdot", style: { "--c": versionColor(last.v) } }), last.label),
        el("span", { class: "ad-lane-notes", title: last.notes || "" }, last.notes || ""));
    } else {
      laneHead.replaceChildren(el("span", { class: "ad-lane-k" }, "Chưa có bản nào đang phát hành"));
    }

    lane.classList.toggle("is-ghost", !shown);
    lane.replaceChildren(...laneNodes(shown, f, false));
    const k = shown ? `${shown.v}:${activeId}` : "";
    if (k && memory.laneActive && memory.laneActive !== k) {
      const node = lane.querySelector(`[data-stage="${activeId}"]`);
      if (node) node.classList.add("is-entering");
    }
    memory.laneActive = k;

    // foot: the judge's word, or where things stand
    const foot = [];
    if (shown && shown.decided) {
      const d = shown.decided;
      const pass = d.verdict === "pass";
      foot.push(el("b", { class: pass ? "is-good" : "is-critical" }, `${pass ? "Đạt" : "Trượt"} ${d.passed}/${d.total}`));
      if (d.judge) foot.push(el("span", null, `Giám khảo ${d.judge}`));
      if (d.reason) foot.push(el("span", null, d.reason));
    } else if (shown && shown.manual) {
      foot.push(el("b", null, "Duyệt tay"), el("span", null, "Người vận hành duyệt, không chờ giám khảo."));
    } else if (shown && shown.error && shown.eval && shown.eval.stage === "no_verdict") {
      foot.push(el("b", { class: "is-critical" }, "Lỗi chấm"), el("span", null, shown.error));
    }
    if (!r && shown && shown.stage === "revoked") foot.push(el("span", null, "Khách hàng không nhận bản này; họ vẫn dùng bản hiện hành."));
    if (!shown) foot.push(el("span", null, "Chọn một bản ở khung Phát hành bản mới rồi bấm Phát hành."));
    laneFoot.replaceChildren(...foot);
  }

  function outcomeCell(r) {
    if (r.stage === "current") return el("span", { class: "ad-out is-good" }, icon("circleCheck", 16), "Hiện hành");
    if (r.stage === "revoked") return el("span", { class: "ad-out is-critical" }, icon("circleX", 16), "Đã thu hồi");
    if (r.stage === "retired") return el("span", { class: "ad-out is-muted" }, "Đã thay");
    return el("span", { class: "ad-out" }, el("span", { class: "status-dot is-pulsing", style: { "--dot": "var(--accent)" }, "aria-hidden": "true" }), STAGE_WORD[r.stage]);
  }

  function judgeCell(r) {
    const d = r.decided;
    if (d) {
      const pass = d.verdict === "pass";
      return el("span", { class: ["ad-judge", pass ? "is-good" : "is-critical"] }, icon(pass ? "circleCheck" : "circleX", 16),
        `${pass ? "Đạt" : "Trượt"} ${d.passed}/${d.total}`, d.judge ? el("span", { class: "ad-judge-by" }, d.judge) : null);
    }
    if (r.manual) return el("span", { class: "ad-judge" }, "Duyệt tay");
    if (r.stage === "judging") return el("span", { class: "ad-judge" }, r.eval && r.eval.total ? `Đang chấm ${r.eval.answered}/${r.eval.total}` : "Đang chấm");
    return el("span", { class: "faint" }, "—");
  }

  function rowActions(r) {
    if (IN_FLIGHT.has(r.stage)) {
      const out = [];
      if (!r.decided && !r.manual && ["uploaded", "trial", "judging"].includes(r.stage)) {
        out.push(el("button", { class: "btn btn--sm", type: "button", disabled: !!busy, onclick: () => approve(r) }, "Duyệt tay"));
      }
      out.push(...confirmable(`revoke:${r.v}`, "Thu hồi", `Xác nhận thu hồi ${r.label}`, () => revoke(r), { danger: true }).map(small));
      return out;
    }
    if (r.stage === "retired") return confirmable(`rollback:${r.v}`, "Quay về", `Xác nhận quay về ${r.label}`, () => rollback(r), { icon: "rollback" }).map(small);
    return [];
  }
  const small = (b) => { b.classList.add("btn--sm"); return b; };

  function renderRow(r) {
    const tr = el("tr", { class: "ad-row", tabindex: "0" });
    const toggle = () => { memory.open = memory.open === tr._key ? "" : tr._key; paintTable(); };
    tr.addEventListener("click", (e) => { if (!e.target.closest("button")) toggle(); });
    tr.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && e.target === tr) { e.preventDefault(); toggle(); }
    });
    return tr;
  }

  function updateRow(tr, item) {
    if (item.detail) return;
    const r = item.r;
    tr._key = item.key;
    const open = memory.open === item.key;
    const k = JSON.stringify([r.v, r.stage, r.decided && [r.decided.verdict, r.decided.passed, r.decided.judge], r.eval && r.eval.answered, r.notes, r.kind, open, armed.key, busy, Math.floor((Date.now() - r.at) / 30000)]);
    if (tr._k === k) return;
    tr._k = k;
    tr.classList.toggle("is-open", open);
    tr.setAttribute("aria-expanded", String(open));
    tr.replaceChildren(
      el("td", null, el("span", { class: "ad-ver" }, el("span", { class: "ad-chev", "aria-hidden": "true" }, icon("chevronRight", 14)),
        el("i", { class: "ad-vdot", style: { "--c": versionColor(r.v) } }), r.label)),
      el("td", { class: "ad-col-kind" }, el("span", { class: "ad-kind" }, r.kind ? KIND_WORD[r.kind] || r.kind : "—")),
      el("td", { class: "ad-col-notes" }, el("div", { class: "ad-notes", title: r.notes || "" }, r.notes || el("span", { class: "faint" }, "—"))),
      el("td", null, outcomeCell(r)),
      el("td", { class: "ad-col-judge" }, judgeCell(r)),
      el("td", { class: "ad-col-time num" }, el("span", { class: "ad-time", title: new Date(r.at).toLocaleString("vi-VN") }, ago(r.at))),
      el("td", null, el("div", { class: "ad-acts" }, rowActions(r))));
  }

  function renderDetail() {
    return el("tr", { class: "ad-detail" }, el("td", { colspan: "7" }));
  }

  function updateDetail(tr, item, f) {
    if (!item.detail) return;
    const r = item.r;
    const k = JSON.stringify([r.steps, r.checks, r.reason, r.error, r.notes, r.death, !!iconsMod]);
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
      el("ol", { class: "lane lane--compact", "aria-label": `Các bước của ${r.label}` }, laneNodes(r, f, true)),
      r.notes ? el("div", { class: "ad-reason" }, el("b", null, "Ghi chú: "), r.notes) : null,
      reason,
      checks.length ? el("div", { class: "ad-checks", role: "list" }, checks.map((c) => {
        const st = c.pass === true ? "pass" : c.pass === false ? "fail" : "wait";
        const ic = st === "pass" ? "circleCheck" : st === "fail" ? "circleX" : r.decided ? "minus" : "clock";
        return el("div", { class: `ad-check is-${st}`, role: "listitem" },
          el("span", { role: "img", "aria-label": st === "pass" ? "Đạt" : st === "fail" ? "Trượt" : "Chưa chấm" }, icon(ic, 16)),
          el("div", null, el("div", { class: "ad-check-t" }, c.title || c.id), c.why ? el("div", { class: "ad-check-w" }, c.why) : null));
      })) : el("div", { class: "ad-reason" }, r.stage === "judging" || r.stage === "trial" ? "Chưa có kết quả chấm." : "Không có mục chấm cho bản này.")));
  }

  function paintTable(f = live) {
    const items = [];
    for (const r of list) {
      const key = `${r.v}@${r.index}`;
      items.push({ key, r });
      if (memory.open === key) items.push({ key: key + ":d", r, detail: true });
    }
    if (!items.length) {
      if (!tbody._empty) {
        syncList(tbody, [], "key", renderRow);
        tbody._empty = el("tr", { class: "ad-empty-row" }, el("td", { colspan: "7" }, "Chưa có phiên bản nào. Bản đầu tiên sẽ hiện ở đây."));
        tbody.append(tbody._empty);
      }
    } else {
      if (tbody._empty) { tbody._empty.remove(); tbody._empty = null; }
      syncList(tbody, items, "key", (it) => (it.detail ? renderDetail() : renderRow(it.r)), (tr, it) => (it.detail ? updateDetail(tr, it, f) : updateRow(tr, it)));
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
    const stateKey = JSON.stringify([cutIds, val.blocked, val.judge, val.judge_kind, raft.leader, raft.term, armed.key, busy, nodeSel.value, gwSel.value, peers.map((p) => p.id).join(","), gws.map((g) => g.id).join(",")]);
    if (faultCard._k === stateKey) return;
    faultCard._k = stateKey;

    const problems = [];
    for (const id of cutIds) problems.push(el("span", { class: "badge badge--warning" }, icon("scissors", 12), `Đang cô lập ${id}`));
    if (val.blocked) problems.push(el("span", { class: "badge badge--warning" }, icon("lock", 12), "Giám khảo bị chặn"));
    if (!raft.leader) problems.push(el("span", { class: "badge badge--critical" }, icon("alert", 12), "Chưa có leader Raft"));
    fState.replaceChildren(...(problems.length ? problems : [el("span", { class: "badge badge--good" }, icon("circleCheck", 12), "Bình thường")]));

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
    const n = nodeSel.value;
    nodeBtns.replaceChildren(...confirmable(`iso:${n}`, "Cô lập", `Xác nhận cô lập ${n}`, () => isolate(n, true), { icon: "scissors", disabled: !n || cutIds.includes(n) }));
    const g = gwSel.value;
    gwBtns.replaceChildren(...confirmable(`iso:${g}`, "Cô lập", `Xác nhận cô lập ${g}`, () => isolate(g, true), { icon: "scissors", disabled: !g || cutIds.includes(g) }));
    cuts.replaceChildren(...cutIds.map((id) => el("span", { class: "ad-cut" }, id,
      el("button", { type: "button", disabled: busy === `iso:${id}` || null, onclick: () => isolate(id, false) }, icon("link", 12), "Nối lại"))));
    show(cuts, cutIds.length > 0);

    leaderSide.replaceChildren(...(raft.leader ? [el("b", null, raft.leader), `, nhiệm kỳ ${raft.term}`] : ["đang bầu"]));
    leaderBtns.replaceChildren(...confirmable("iso-leader", raft.leader ? `Cô lập ${raft.leader}` : "Không có leader", `Xác nhận cô lập ${raft.leader || "leader"}`,
      () => run("iso-leader", () => act("isolate_raft_leader", {}, (d) => `Đã cô lập ${d.node || raft.leader || "leader Raft"}`, "cô lập leader Raft")),
      { icon: "scissors", disabled: !raft.leader }));

    const kinds = (Array.isArray(val.kinds) && val.kinds.length ? val.kinds : Array.isArray(val.judges) ? val.judges : ["rules", "sim"]).filter(Boolean);
    const activeKind = val.judge_kind || "";
    const claudeArmed = armed.key === "judge:claude";
    judgeSeg.replaceChildren(...kinds.map((k) => {
      const ak = `judge:${k}`;
      const isClaude = k === "claude";
      const word = JUDGE_NAME[k] || k;
      return el("button", {
        type: "button", "aria-pressed": String(activeKind === k), disabled: busy === ak || null, "data-focus": (claudeArmed && isClaude ? "go:" : "arm:") + ak,
        title: isClaude ? "Gọi API Claude: mỗi lần chấm có tính phí" : "",
        class: isClaude && claudeArmed ? "is-arming" : null,
        onclick: () => {
          if (activeKind === k) return;
          const go = () => run(ak, () => act("judge", { kind: k }, `Đã chuyển giám khảo sang ${word}`, "đổi giám khảo"));
          if (isClaude && !claudeArmed) arm(ak);
          else { disarm(); go(); }
        },
      }, isClaude && claudeArmed ? "Xác nhận Claude (tính phí)" : word);
    }));
    judgeSide.replaceChildren(...(val.judge ? [el("b", null, val.judge)] : []));
    blockBtns.replaceChildren(el("button", {
      class: "btn", type: "button", disabled: busy === "block" || null,
      onclick: () => {
        const blocked = !!val.blocked;
        run("block", () => act("block_judge", { blocked: !blocked }, blocked ? "Đã bỏ chặn giám khảo" : "Đã chặn giám khảo", "chặn giám khảo"));
      },
    }, icon(val.blocked ? "unlock" : "lock", 16), val.blocked ? "Bỏ chặn giám khảo" : "Chặn giám khảo"));
    healBtn.disabled = busy === "heal";
  }

  function notify() {
    // a toast when the release in flight lands or is stopped (once per version)
    for (const r of list) {
      const key = `${r.v}@${r.index}`;
      const was = memory.toasted[key];
      if (was === undefined) { memory.toasted[key] = r.stage; continue; }
      if (was === r.stage) continue;
      memory.toasted[key] = r.stage;
      if (r.stage === "current" && IN_FLIGHT.has(was)) toast(`${r.label} đã lên hiện hành`, "good");
      else if (r.stage === "revoked" && IN_FLIGHT.has(was) && !(r.death && r.death.by === "operator")) {
        const d = r.decided;
        toast(`Đã thu hồi ${r.label}${d && d.verdict !== "pass" ? `: giám khảo chấm trượt ${d.passed}/${d.total}` : ""}. Khách hàng không nhận bản này.`, "warning");
      }
    }
  }

  function paintNow() {
    const f = live;
    list = releases(f);
    notify();
    paintCurrent(f);
    paintFlight(f);
    paintPublish();
    paintPresent(f);
    holdBar.update(f);
    split.update(f);
    valView.update(f);
    show(valCard, !!f.validation);
    paintTable(f);
    paintFaults(f);
  }

  nodeSel.addEventListener("change", () => { disarm(); faultCard._k = ""; repaint(); });
  gwSel.addEventListener("change", () => { disarm(); faultCard._k = ""; repaint(); });
  paintPublish();

  return {
    update(frame) {
      if (!alive || !frame) return;
      live = frame;
      repaint();
    },
    unmount() {
      alive = false;
      disarm();
      if (raf) cancelAnimationFrame(raf);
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
