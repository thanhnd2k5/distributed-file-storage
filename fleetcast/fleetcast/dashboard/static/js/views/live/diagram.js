/**
 * The live architecture diagram of "Hệ thống": category tiles in group boxes, fixed connectors that follow
 * the real topology, and flows that travel along those connectors.
 *
 *   createDiagram(host, { onNode(id) }) → {
 *     root,
 *     setTopology(topo) → bool   build nodes and groups (topology of demo/model.js topologyFromFrame)
 *     paint(views, { touched })  views[id] = { parts: [{ t, tone }], vc, ring: { p, pre?, c } | null, lead, off, cut,
 *                                busy }: ring.pre the share already held from the previous version (muted), busy a
 *                                part working right now (a soft pulse)
 *     play(messages, opts)       messages [{ from, to[], label, mk, w, v?, n? }]; waves play one after the
 *                                other, a wave in parallel; opts { instant, onDone } → { finish(), cancel() }
 *     sendChunks(jobs, { onLand })  numbered chunk blocks along the connectors, one hop each: jobs [{ src, dst,
 *                                idx, key, id?, version?, kind: origin | peer | cross | upload }]. A job whose id
 *                                matches a transfer on screen lands that block; any other job is queued (≥ 900 ms a
 *                                hop, a hop out of a machine waits until the same chunk has landed there); onLand(job)
 *                                on arrival
 *     syncTransfers(list, t, { onLand })  the hops in progress (frame.transfers, mapped to node ids: [{ id, src,
 *                                dst, idx, version, kind, t_start, t_end, bytes }], times on the frame clock t): a
 *                                block waits at the sender until t_start, then moves with (now − t_start) / (t_end −
 *                                t_start), easing to a stop near the end until its flow arrives; a hop that
 *                                disappears with no flow fades out
 *     setRelay(on)               show the relay arcs between the room leaders (cross-room hops always use them)
 *     opts.onNarrate(n)          the hop worth naming right now (the selected chunk's, then relay, then kho gốc, then
 *                                inside a room), n = { idx, version, src, dst, kind, done, bytes, others, waiting } or
 *                                null when nothing moves; called when it changes. Only that hop carries a byte
 *                                counter; lesser hops moving at the same time are dimmed; hops waiting at a sender
 *                                show as a small stack of mini blocks by it
 *     opts.onChunk({ idx, version, src, dst, kind })  a block (or a waiting stack) was clicked or Entered
 *     selectChunk({ idx, version } | null)  every other block, stack and trail leaves the diagram
 *     showJourney(hops | null)   a chunk's hops [{ step, src, dst, kind, state: done | moving | waiting }]: each along
 *                                its route in the hop colour; highlightHop(step | null) brings one hop forward with
 *                                its step number (no number otherwise: thirty numbers at once read as noise)
 *     spotlight(ids | null, half, tags)  the boxes a step of the release involves get an accent outline (tags[gid]: a
 *                                short word on the box's title, e.g. "đang kiểm định · 14 s"), those it touches in
 *                                the background (half: a Set) step back a little, the rest a little more; tiles and
 *                                labels never below 0.7, the wiring that is not the step's recedes to 0.45
 *     setReplay(on), replayDraw(items)  "Mô phỏng": the fleet's own hops are not drawn; items [{ key, src, dst, kind,
 *                                idx, version, p, cur }] are blocks at p (0..1) along their routes; flash(ids)
 *     opts.onRelayout()          after a new layout (a replay that is paused draws itself again)
 *     dock(node, onDock(bool))   keep node in the cards' column (wide: the fourth column, full height, reserved
 *                                whether a card shows or not); onDock(false) when the layout has none (narrow): the
 *                                caller places it elsewhere
 *     wouldDock(extraH)          whether the slot would exist with the canvas extraH px taller
 *     setSelected(id), relayout(), clearFlows(), destroy()
 *   }
 *
 * A room is a ring: its machines sit on a circle, the room leader (crown) at the top facing the origins and
 * the other leaders, the app host at the foot facing the customers' lane (system.js puts the leader first).
 * At most MAX_SHOWN blocks move on screen at once (people follow about four moving things; the narration line
 * counts the others). Chunks move as small isometric blocks numbered with their chunk, in the legend's colours: kho gốc → trưởng phòng in blue (one trunk dropping onto every leader), trưởng
 * phòng → trưởng phòng in purple (arcs over the rooms: the relay), and inside a room in orange (chords across
 * the ring).
 *
 * Wide layout (wideLayout): four columns read left to right, as on the architecture slide: the people (người phát
 * hành, khách hàng, người duyệt), the services stacked (Kiểm định, Cổng, Quan sát), the core (Kho gốc over the
 * rooms, the trial room first), then the cards' column. One dashed control trunk at the services/core boundary
 * carries the verdict, Cổng's new version and a person's rollback to Kho gốc; Cổng's bus runs under the rooms.
 *
 * Narrow layout (under ~1100 px): the same story top to bottom (Kiểm định, Cổng, Quan sát, then người phát
 * hành → Kho gốc and the rooms side by side); the diagram scrolls.
 *
 * "Quan sát" (topo.watch = { monitor, bot, reviewer }: node ids; absent, no group): the post-release watch path.
 * Bộ giám sát asks its probes through Cổng, its alert goes to Telegram and on to Người duyệt (the person who
 * decides), and that person's press comes back to Kho gốc as a Raft command (on the control trunk).
 */
import { el, setText, injectCSS, prefersReducedMotion } from "../../core.js";
import { nodeIcon, glyph, categoryOf } from "./icons.js";

injectCSS("diagram", `
.dg, .dg-legend {
  --dg-data: var(--flow-data, var(--accent, #338ced));
  --dg-req: var(--flow-request, #0e9384);
  --dg-ctl: var(--flow-control, #7a63d8);
  --dg-rev: var(--flow-revoke, var(--critical, #dc3c3d));
  --dg-edge: var(--diagram-edge, var(--border-hover, #3d3f45));
  --dg-grp-line: var(--diagram-group, var(--border-strong, #2e3035));
}
.dg {
  position: relative; flex: 1 1 0; min-height: 0; overflow-x: hidden; overflow-y: auto;
}
.dg-canvas { position: relative; width: 100%; margin: 0 auto; }
.dg-svg { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
.dg-svg--edges { z-index: 1; }
.dg-svg--dots { z-index: 4; }
.dg-grp {
  position: absolute; z-index: 0; border: 1px solid var(--dg-grp-line); border-radius: var(--r-card, 8px);
  background: var(--diagram-group-bg, transparent);
}
.dg-grp.is-trial { border-color: var(--warning, #fbb315); border-width: 1.5px; }
.dg-grp.is-cluster { border-style: dashed; }
.dg-grp-h {
  position: absolute; left: 10px; top: 0; height: var(--dg-gh, 30px); display: flex; align-items: center; gap: 6px;
  font-size: var(--dg-fs-grp, 13px); font-weight: 600; color: var(--text-2); white-space: nowrap;
}
.dg-grp-h .fc-glyph { flex: none; }
/* wide: the services and Kho gốc carry their title on the top border (the box keeps its height for the tiles) */
.dg-grp.is-legend > .dg-grp-h { top: -9px; left: 8px; height: 18px; padding: 0 6px; border-radius: 4px; background: var(--bg); line-height: 18px; }
/* rooms: the leader sits at the top centre of the ring, so the name (and the trial tag under it) takes the corner */
.dg-grp.is-room .dg-grp-h { height: auto; min-height: var(--dg-gh, 30px); flex-wrap: wrap; align-content: flex-start; row-gap: 4px; padding-top: 6px; }
.dg-grp-sub { font-weight: 400; color: var(--text-3); }
/* the corner is narrow: the name alone on its row, "thử" under it (the room's amber border says the rest) */
.dg-grp.is-room .dg-grp-h > span:first-child { display: none !important; }
.dg:not(.is-narrow) .dg-grp.is-room .dg-grp-h { min-height: 0; row-gap: 3px; padding-top: 5px; }
.dg:not(.is-narrow) .dg-tag-l { display: none; }
.dg:not(.is-narrow) .dg-tag { height: 18px; padding: 0 6px; font-size: 11px; }
.dg.is-narrow .dg-tag { padding: 0 5px; }
.dg.is-narrow .dg-tag i { display: none; }
/* a step's focus: the boxes it involves get an accent outline and a short tag on their title, nothing fades much */
.dg-grp.is-focus { border-color: var(--accent, #338ced); box-shadow: 0 0 0 1px var(--accent, #338ced), 0 0 14px color-mix(in srgb, var(--accent, #338ced) 28%, transparent); }
.dg-grp.is-trial.is-focus { border-color: var(--warning, #fbb315); box-shadow: 0 0 0 1px var(--warning, #fbb315), 0 0 14px color-mix(in srgb, var(--warning, #fbb315) 30%, transparent); }
.dg-ftag {
  display: inline-flex; align-items: center; gap: 5px; height: 18px; padding: 0 7px; border-radius: 9px; font-size: 11px; font-weight: 600;
  color: #fff; background: var(--accent, #338ced); white-space: nowrap; font-variant-numeric: tabular-nums;
}
.dg-ftag[hidden] { display: none; }
.dg-ftag i { width: 6px; height: 6px; border-radius: 50%; background: #fff; animation: dg-blink 1.2s ease-in-out infinite; }
@keyframes dg-blink { 50% { opacity: 0.35; } }
.dg-tag {
  display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 7px; border-radius: var(--r-sm, 4px);
  border: 1px solid var(--warning, #fbb315); font-size: 12px; font-weight: 500; color: var(--text); background: var(--bg);
}
.dg-tag i { width: 7px; height: 7px; border-radius: 50%; background: var(--warning, #fbb315); }
.dg-lane-label {
  position: absolute; z-index: 1; transform: translate(-50%, -50%); padding: 0 6px; font-size: 12px; line-height: 16px;
  color: var(--text-3); background: var(--bg); white-space: nowrap; pointer-events: none;
}

.dg-node {
  position: absolute; z-index: 2; display: flex; flex-direction: column; align-items: center; cursor: pointer;
  border-radius: var(--r-ctl, 6px); outline: none;
}
.dg-tile { position: relative; flex: none; width: var(--T); height: var(--T); }
.dg-tile > svg.fc-tile { display: block; width: 100%; height: 100%; transition: opacity var(--dur, 160ms) var(--ease, ease); }
.dg-node:hover .dg-tile > svg.fc-tile { opacity: 0.88; }
.dg-ring { position: absolute; left: -6px; top: -6px; width: calc(var(--T) + 12px); height: calc(var(--T) + 12px); overflow: visible; }
.dg-ring rect { fill: none; stroke-width: 3; stroke-linecap: round; }
.dg-ring .dg-ring-bg { stroke: var(--border-strong, #2e3035); }
/* chunks the machine already had from the previous version (identical, not sent again): a muted share first */
.dg-ring .dg-ring-pre { stroke: color-mix(in srgb, var(--text-3) 70%, var(--border-strong, #2e3035)); stroke-linecap: butt; }
.dg-vdot {
  position: absolute; right: -5px; bottom: -5px; width: 14px; height: 14px; border-radius: 50%;
  background: var(--c, var(--v-none)); border: 2.5px solid var(--bg);
}
.dg-crown {
  position: absolute; right: -9px; top: -9px; width: 22px; height: 22px; display: grid; place-items: center;
  border-radius: 50%; background: var(--bg); border: 1.5px solid var(--text-2); color: var(--text);
}
.dg-ring[hidden], .dg-slash[hidden] { display: none; }
.dg-slash { position: absolute; inset: -4px; width: calc(100% + 8px); height: calc(100% + 8px); color: var(--critical, #dc3c3d); }
/* the label masks the lines behind it (groups are transparent on the canvas colour) */
.dg-lab {
  display: flex; flex-direction: column; align-items: center; min-width: 0; max-width: 100%; margin-top: 5px;
  padding: 0 3px; border-radius: 4px; background: var(--bg);
}
.dg-node.is-lab-r { flex-direction: row; align-items: center; }
.dg-node.is-lab-l { flex-direction: row-reverse; align-items: center; }
.dg-node:is(.is-lab-r, .is-lab-l) .dg-lab { flex: 1 1 auto; margin-top: 0; }
.dg-node.is-lab-r .dg-lab { align-items: flex-start; margin-left: 10px; }
.dg-node.is-lab-l .dg-lab { align-items: flex-end; margin-right: 10px; }
.dg-node.is-lab-r .dg-name { text-align: left; }
.dg-node.is-lab-l .dg-name { text-align: right; }
.dg-node.is-lab-r .dg-st { justify-content: flex-start; }
.dg-node.is-lab-l .dg-st { justify-content: flex-end; }
.dg-name {
  font-size: var(--dg-fs-name, 14px); line-height: var(--dg-lh-name, 20px); font-weight: 600;
  color: var(--text); white-space: nowrap; text-align: center;
}
/* a name set on two lines where its column is narrow ("Người / phát hành") */
.dg-node.is-wrap .dg-name { white-space: pre; }
.dg-st {
  display: flex; justify-content: center; gap: 8px; min-height: var(--dg-lh-st, 18px);
  font-size: var(--dg-fs-st, 13px); line-height: var(--dg-lh-st, 18px); color: var(--text-2); white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.dg-st .is-strong { color: var(--text); font-weight: 500; }
.dg-st .is-muted { color: var(--text-3); }
.dg-st .is-good { color: var(--good-ink, var(--good)); font-weight: 600; }
.dg-st .is-warning { color: var(--warning-ink, var(--warning)); font-weight: 600; }
.dg-st .is-critical { color: var(--critical-ink, var(--critical)); font-weight: 600; }
.dg-node.is-off .dg-tile > svg.fc-tile { opacity: 0.28; filter: grayscale(1); }
.dg-node.is-off .dg-name { color: var(--text-3); }
.dg-node.is-cut .dg-tile > svg.fc-tile { opacity: 0.45; }
.dg-node.is-hit .dg-tile::after {
  content: ""; position: absolute; inset: -5px; border-radius: calc(var(--T) * 0.23 + 5px);
  border: 2px solid var(--text-2); pointer-events: none;
}
.dg-node.is-selected .dg-tile::after {
  content: ""; position: absolute; inset: -5px; border-radius: calc(var(--T) * 0.23 + 5px);
  border: 2px solid var(--text); pointer-events: none;
}
.dg-node:focus-visible .dg-tile::after {
  content: ""; position: absolute; inset: -5px; border-radius: calc(var(--T) * 0.23 + 5px);
  border: 2px solid var(--accent, #338ced); pointer-events: none;
}

/* a part that is working right now (the validator asking, the judge marking): a soft pulse round its tile */
.dg-node.is-busy .dg-tile::before {
  content: ""; position: absolute; inset: -4px; border-radius: calc(var(--T) * 0.23 + 4px); pointer-events: none;
  box-shadow: 0 0 0 2px var(--accent, #338ced); animation: dg-busy 1.6s ease-out infinite;
}
@keyframes dg-busy {
  0% { box-shadow: 0 0 0 2px var(--accent, #338ced), 0 0 0 0 color-mix(in srgb, var(--accent, #338ced) 50%, transparent); }
  100% { box-shadow: 0 0 0 2px var(--accent, #338ced), 0 0 0 10px transparent; }
}
/* people (no box of their own) in a step's focus: an accent ring round the tile */
.dg-node.is-focus .dg-tile::before {
  content: ""; position: absolute; inset: -4px; border-radius: calc(var(--T) * 0.23 + 4px); pointer-events: none;
  box-shadow: 0 0 0 2px var(--accent, #338ced), 0 0 12px color-mix(in srgb, var(--accent, #338ced) 40%, transparent);
}

.dg-e { fill: none; stroke: var(--dg-edge); stroke-width: 1.5; stroke-linejoin: round; transition: opacity 300ms var(--ease, ease); }
.dg-e.is-ctl { stroke-dasharray: 5 5; }
/* the alert's way to a person: Bộ giám sát → Telegram → Người duyệt */
.dg-e.is-alert { stroke: color-mix(in srgb, var(--dg-rev) 60%, var(--dg-edge)); }
.dg-head.is-alert { fill: color-mix(in srgb, var(--dg-rev) 60%, var(--dg-edge)); }
.dg-e.is-bus { stroke: var(--dg-grp-line); stroke-width: 1.5; }
.dg-head { fill: var(--dg-edge); }
.dg-fp { fill: none; stroke-width: 3.5; stroke-linecap: round; stroke-linejoin: round; transition: opacity 700ms var(--ease, ease); }
.dg-fp.is-out { opacity: 0; }
.dg-dot { stroke: var(--bg); stroke-width: 2.5; }

/* a room's ring, tinted with the colour of the chunks that cross it */
.dg-e.is-ring { stroke: color-mix(in srgb, var(--cat-compute) 30%, var(--dg-grp-line)); stroke-width: 1.5; }
/* the relay: arcs between the room leaders, the strongest line on the diagram while a chunk crosses */
.dg-e.is-relay {
  stroke: var(--cat-network); stroke-width: 2.5; stroke-dasharray: 1 5; stroke-linecap: round; opacity: 0;
  transition: opacity 400ms var(--ease, ease), stroke-width 300ms var(--ease, ease);
}
.dg.is-relay .dg-e.is-relay { opacity: 0.9; }
.dg .dg-e.is-relay.is-hot {
  opacity: 1; stroke-width: 5; stroke-dasharray: none;
  filter: drop-shadow(0 0 4px color-mix(in srgb, var(--cat-network) 70%, transparent));
}
.dg-svg--tiles { z-index: 6; }
/* a chunk block: solid faces in the hop colour (front), lighter (top), darker (side), the number in white */
.dg-pk {
  --pk-front: var(--c);
  --pk-top: color-mix(in srgb, var(--c) 65%, #fff);
  --pk-side: color-mix(in srgb, var(--c) 80%, #000);
  --pk-edge: color-mix(in srgb, var(--c) 55%, #000);
  transition: opacity 400ms var(--ease, ease);
}
[data-theme="dark"] .dg-pk {
  /* the dark theme's hop colours are light: a deeper front keeps the white number readable */
  --pk-front: color-mix(in srgb, var(--c) 62%, #000);
  --pk-top: color-mix(in srgb, var(--c) 92%, #fff);
  --pk-side: color-mix(in srgb, var(--c) 42%, #000);
  --pk-edge: color-mix(in srgb, var(--c) 30%, #000);
}
.dg-pk[role="button"] { pointer-events: auto; cursor: pointer; outline: none; }
.dg-pk .pk-front { fill: var(--pk-front); }
.dg-pk .pk-top { fill: var(--pk-top); }
.dg-pk .pk-side { fill: var(--pk-side); }
.dg-pk :is(.pk-front, .pk-top, .pk-side) { stroke: var(--pk-edge); stroke-width: 0.75; stroke-linejoin: round; }
.dg-pk .pk-shadow { fill: rgb(0 0 0 / 0.2); stroke: none; }
[data-theme="dark"] .dg-pk .pk-shadow { fill: rgb(0 0 0 / 0.55); }
.dg-pk .pk-num {
  fill: #fff; font-size: 12px; font-weight: 700; text-anchor: middle; dominant-baseline: central;
  font-variant-numeric: tabular-nums; pointer-events: none;
}
.dg-pk.is-lg .pk-num { font-size: 13px; }
.dg-pk .pk-ring { fill: none; stroke: var(--accent, #338ced); stroke-width: 2; opacity: 0; }
.dg-pk:focus-visible .pk-ring, .dg-qs:focus-visible .dg-qs-ring { opacity: 1; }
.dg-pk.is-cur .pk-ring { opacity: 1; stroke: var(--text); stroke-width: 1.5; }
/* landing: the block shrinks and fades into the receiver's tile */
.dg-pk .pk-body { transform-box: fill-box; transform-origin: center; transition: transform 300ms var(--ease, ease), opacity 300ms var(--ease, ease); }
.dg-pk.is-sink .pk-body { transform: scale(0.3); opacity: 0; }
.dg-pk.is-sink .dg-pk-note { opacity: 0; }
.dg-pk-note {
  font-size: 11px; font-weight: 600; fill: var(--text); text-anchor: middle; dominant-baseline: alphabetic;
  paint-order: stroke; stroke: var(--bg); stroke-width: 3.5px; stroke-linejoin: round;
}
.dg-ctrail { fill: none; stroke-width: 2.5; stroke-linecap: round; stroke-linejoin: round; opacity: 0.55; transition: opacity 900ms var(--ease, ease); }
.dg-ctrail.is-cross { stroke-width: 3.5; opacity: 0.8; }
/* while a more important hop moves (the one the narration names), the others step back */
.dg-ctrail.is-dim { opacity: 0.18; }
/* past the few blocks a viewer can follow: off the diagram (the narration line counts them) */
.dg-pk.is-over { opacity: 0; pointer-events: none; transition: none; }  /* out at once (no ghost fading out), back in softly */
.dg-ctrail.is-over { opacity: 0; transition: none; }
/* a step of the release: what it does not involve steps back a little. Tiles and labels never go below 0.7 (a
   faded diagram read as broken); the wiring recedes further, the step's own parts are outlined instead */
.dg-node, .dg-grp { transition: opacity 300ms var(--ease, ease), box-shadow 300ms var(--ease, ease); }
.dg-node.is-back { opacity: 0.7; }
.dg-grp.is-back { opacity: 0.7; }
.dg-node.is-half { opacity: 0.85; }
.dg-grp.is-half { opacity: 0.85; }
.dg.has-spot .dg-e:not(.is-lit):not(.is-relay) { opacity: 0.45; }
.dg.has-spot .dg-head:not(.is-lit) { opacity: 0.45; }
.dg-ctrail.is-out { opacity: 0; }
.dg-pk.is-dim { opacity: 0.6; }
.dg-pk.is-out { opacity: 0; }
/* a chunk is selected: every other block and trail at about a quarter */
/* one chunk's journey on screen: every other block, stack and trail steps out entirely (a busy diagram reads as noise) */
.dg-pk.is-faded, .dg-qs.is-faded { opacity: 0; pointer-events: none; }
.dg-ctrail.is-faded { opacity: 0; }
.dg-cguide { fill: none; stroke-width: 1.5; stroke-dasharray: 1 5; stroke-linecap: round; opacity: 0.55; transition: opacity 500ms var(--ease, ease); }
.dg-cguide.is-out { opacity: 0; }
/* hops waiting at a sender: a stack of mini blocks beside its tile, "+n" past three */
.dg-qs { pointer-events: auto; cursor: pointer; outline: none; transition: opacity 400ms var(--ease, ease); }
.dg-qs-n {
  font-size: 11px; font-weight: 600; fill: var(--text-2); dominant-baseline: central; font-variant-numeric: tabular-nums;
  paint-order: stroke; stroke: var(--bg); stroke-width: 3px; stroke-linejoin: round;
}
.dg-qs-ring { fill: none; stroke: var(--accent, #338ced); stroke-width: 2; opacity: 0; }
/* a chunk's journey: each hop along its route in the hop colour; the rest of the wiring recedes. A step number
   shows only for the hop whose timeline row is hovered (a number on every hop was unreadable) */
.dg.has-journey .dg-e:not(.is-relay), .dg.has-journey .dg-head { opacity: 0.45; }
.dg.has-journey .dg-e.is-relay { opacity: 0.3; }
.dg-jr { fill: none; stroke-width: 3; stroke-linecap: round; stroke-linejoin: round; opacity: 0.9; transition: opacity 200ms var(--ease, ease), stroke-width 200ms var(--ease, ease); }
.dg-jr.is-cross { stroke-width: 3.5; }
.dg-jr.is-moving { stroke-dasharray: 6 5; opacity: 0.75; }
.dg-jr.is-waiting { stroke-width: 1.5; stroke-dasharray: 2 5; opacity: 0.6; }
.dg-jr.is-hl { stroke-width: 5.5; opacity: 1; }
.dg-jr.is-low { opacity: 0.25; }
.dg-jm circle { fill: var(--panel); stroke: var(--c); stroke-width: 2; }
.dg-jm text {
  fill: var(--text); font-size: 11px; font-weight: 700; text-anchor: middle; dominant-baseline: central;
  font-variant-numeric: tabular-nums;
}
.dg-jm.is-waiting circle { stroke-dasharray: 2 2; }
.dg-jm { opacity: 0; transition: opacity 200ms var(--ease, ease); }
.dg-jm.is-hl { opacity: 1; }
.dg-jm.is-hl circle { fill: var(--c); }
.dg-jm.is-hl text { fill: #fff; }
.dg-dock { position: absolute; z-index: 7; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }
.dg-pills { position: absolute; left: 0; top: 0; width: 100%; height: 100%; z-index: 5; pointer-events: none; }
.dg-pill {
  position: absolute; transform: translate(-50%, -50%); display: inline-flex; align-items: center; gap: 7px; height: 26px; padding: 0 10px;
  background: var(--panel); border: 1px solid var(--border-strong); border-radius: var(--r-ctl, 6px);
  font-size: 13px; font-weight: 600; color: var(--text); white-space: nowrap; font-variant-numeric: tabular-nums;
  opacity: 0; transition: opacity 400ms var(--ease, ease);
}
.dg-pill.is-on { opacity: 1; }
.dg-pill i { width: 9px; height: 9px; border-radius: 50%; flex: none; }

.dg-legend {
  flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 6px 14px; min-height: 20px;
  font-size: 12px; line-height: 16px; color: var(--text-3);
}
.dg-legend .dg-lg { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.dg-legend .dg-lg-sep { width: 1px; height: 14px; background: var(--border-strong); }
.dg-legend .dg-lg-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--c); }
.dg-legend .dg-lg-dot.is-off { background: transparent; border: 1.5px dashed var(--text-4, var(--text-3)); }
.dg-legend .dg-lg-line { width: 22px; height: 0; border-top: 3px solid var(--c); border-radius: 2px; }
.dg-legend .dg-lg-line.is-ctl { border-top-style: dashed; }
.dg-legend .dg-lg-line.is-relay { border-top-style: dotted; }
.dg-legend svg { flex: none; }
@media (prefers-reduced-motion: reduce) {
  html:not([data-motion="full"]) :is(.dg-fp, .dg-pill, .dg-tile > svg.fc-tile, .dg-pk .pk-body, .dg-jr, .dg-jm) { transition: none; }
  html:not([data-motion="full"]) :is(.dg-node.is-busy .dg-tile::before, .dg-ftag i) { animation: none; }
}
[data-motion="reduced"] :is(.dg-pk .pk-body, .dg-jr, .dg-jm) { transition: none; }
[data-motion="reduced"] :is(.dg-node.is-busy .dg-tile::before, .dg-ftag i) { animation: none; }
`);

const SVG = (tag, attrs, ...kids) => el(`svg:${tag}`, attrs, ...kids);
const NAME = { publisher: "Người phát hành", customer: "Khách hàng", judge: "Giám khảo", monitor: "Bộ giám sát", telegram: "Telegram", reviewer: "Người duyệt" };
const FLOW_VAR = { data: "var(--dg-data)", req: "var(--dg-req)", ctl: "var(--dg-ctl)", rev: "var(--dg-rev)" };
/** Labels worth showing even where space is tight. */
const KEY_LABELS = new Set(["trial", "eval", "eval-reply", "judge", "verdict-pass", "verdict-fail", "prepare", "vote-yes",
  "vote-wait", "vote-no", "commit-tx", "abort-tx", "revoke", "death", "ask", "read", "raft", "alert", "rollback", "quarantine"]);
const BULK = new Set(["chunk", "upload", "read", "shadow", "repair", "push"]);

/** Which colour family a message belongs to. A probe is a question (it goes through Cổng like a customer's), an
 *  alert is drawn like a revocation, a person's rollback or quarantine is a Raft command (control). */
export function flowKind(mk) {
  switch (mk) {
    case "upload": case "chunk": case "trial": case "repair": case "push": return "data";
    case "ask": case "read": case "eval": case "eval-reply": case "shadow": case "probe": return "req";
    case "revoke": case "death": case "alert": return "rev";
    default: return "ctl";
  }
}

/** The dot of a label pill: an answer's tone, else the flow colour. */
function pillTone(mk, kind) {
  if (mk === "vote-yes" || mk === "verdict-pass" || mk === "commit-tx") return "var(--good)";
  if (mk === "vote-no" || mk === "verdict-fail" || mk === "abort-tx") return "var(--critical)";
  if (mk === "vote-wait") return "var(--warning)";
  return FLOW_VAR[kind];
}

/* ------------------------------------------------------------- geometry */

function dedupe(pts) {
  const out = [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (q && Math.abs(q.x - p.x) < 0.5 && Math.abs(q.y - p.y) < 0.5) continue;
    out.push({ x: p.x, y: p.y });
  }
  // drop middle points of straight runs
  for (let i = out.length - 2; i > 0; i--) {
    const a = out[i - 1], b = out[i], c = out[i + 1];
    if ((Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - c.x) < 0.5) || (Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - c.y) < 0.5)) {
      const dot = (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y);
      if (dot >= 0) out.splice(i, 1);
    }
  }
  return out;
}

/** An orthogonal polyline with rounded corners. */
function pathD(pts, r = 9) {
  pts = dedupe(pts);
  if (pts.length < 2) return "";
  const f = (n) => n.toFixed(1);
  let d = `M${f(pts[0].x)} ${f(pts[0].y)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i - 1], q = pts[i], s = pts[i + 1];
    const l1 = Math.hypot(q.x - p.x, q.y - p.y) || 1;
    const l2 = Math.hypot(s.x - q.x, s.y - q.y) || 1;
    const rr = Math.min(r, l1 / 2, l2 / 2);
    const a = { x: q.x - ((q.x - p.x) / l1) * rr, y: q.y - ((q.y - p.y) / l1) * rr };
    const b = { x: q.x + ((s.x - q.x) / l2) * rr, y: q.y + ((s.y - q.y) / l2) * rr };
    d += ` L${f(a.x)} ${f(a.y)} Q${f(q.x)} ${f(q.y)} ${f(b.x)} ${f(b.y)}`;
  }
  const z = pts[pts.length - 1];
  return d + ` L${f(z.x)} ${f(z.y)}`;
}

function arrowHead(pts, size = 7) {
  pts = dedupe(pts);
  const b = pts[pts.length - 1], a = pts[pts.length - 2];
  if (!a) return "";
  const ang = Math.atan2(b.y - a.y, b.x - a.x);
  const p1 = { x: b.x - size * Math.cos(ang - 0.5), y: b.y - size * Math.sin(ang - 0.5) };
  const p2 = { x: b.x - size * Math.cos(ang + 0.5), y: b.y - size * Math.sin(ang + 0.5) };
  return `M${b.x.toFixed(1)} ${b.y.toFixed(1)} L${p1.x.toFixed(1)} ${p1.y.toFixed(1)} L${p2.x.toFixed(1)} ${p2.y.toFixed(1)} Z`;
}

function overlap(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** Label sizes for a tile size. Tiles never go past MAX_T, so labels stay at 12–13 px on any screen. */
function fonts(T) {
  if (T >= 40) return { name: 13, st: 12, nl: 18, sl: 16, gh: 30, grp: 13 };
  return { name: 13, st: 12, nl: 18, sl: 16, gh: 28, grp: 12 };
}

/** The largest tile: a wide or fullscreen window gets whitespace around the diagram, never bigger glyphs. */
const MAX_T = 40;
/** How much wider and taller than it needs the diagram may grow (slightly rounder rings, wider gaps). */
const SPARE_W = 260, SPARE_H = 90;

/* --------------------------------------------------------------- layout */

const LG = 13;  // between a tile and the label beside it (clear of the crown and the version dot)
const GP = 12;  // group padding
const HG = 14;  // between nodes in a row

/** Rough width of a short label: n characters at a font size (labels never wrap). */
const textW = (n, size) => n * size * 0.56;

/** A node box: the tile centred on (cx, cy), its label below ("b") or beside it ("r" right, "l" left). */
function nodeBox(cx, cy, T, cw, lab = "b") {
  if (lab === "r") return { x: cx - T / 2, y: cy - T / 2, w: T + LG + cw, cx, cy, lab };
  if (lab === "l") return { x: cx + T / 2 - (T + LG + cw), y: cy - T / 2, w: T + LG + cw, cx, cy, lab };
  return { x: cx - cw / 2, y: cy - T / 2, w: cw, cx, cy, lab: "b" };
}

const rowW = (n, T, cw) => 2 * GP + n * (T + LG + cw) + Math.max(0, n - 1) * HG;

/**
 * A room's machines on a ring: slot 0 at the top (the leader), the others clockwise, R across and Ry down (Ry = R
 * is a circle). dy is measured from the top slot's centre. Labels go under the tiles, the leader's beside it (to the
 * right), so the chords from the leader never cross a label.
 */
function ringGeom(n, T, cw, R, f, Ry = R) {
  const slots = [];
  for (let k = 0; k < n; k++) {
    const a = -Math.PI / 2 + (k * 2 * Math.PI) / Math.max(1, n);
    slots.push({ k, a, dx: n > 1 ? R * Math.cos(a) : 0, dy: n > 1 ? Ry + Ry * Math.sin(a) : 0 });
  }
  const maxDy = Math.max(0, ...slots.map((s) => s.dy));
  const pad = 10;
  return { slots, w: 2 * R + cw + 2 * pad, h: 8 + T + maxDy + 5 + f.nl + f.sl + 6 };
}

/** How far down a ring reaches (Ry): four machines or fewer sit on a flatter ring, as flat as the labels allow (the
 *  leader's label beside it clears the next tile, the bottom label clears the two at the sides); the rooms then
 *  leave the services' column the height it needs. */
const ringRy = (n, T, f, R) => (n <= 4 ? Math.min(R, Math.max(T / 2 + 22, f.nl + f.sl + 6)) : R);

/**
 * Place one room at (x, top): its nodes, ring, and its ports (the leader's top, the app host's foot, the machine
 * furthest left). head: a row for the room's name above the ring (narrow rooms have no corner wide enough for it).
 */
function placeRoom(L, room, x, top, T, cw, R, f, head = 0, Ry = R) {
  const ids = room.machines;
  const g = ringGeom(ids.length, T, cw, R, f, Ry);
  g.h += head;
  const cx = x + g.w / 2;
  const lcy = top + head + 8 + T / 2;
  const apps = new Set(room.apps || []);
  const free = g.slots.slice();
  const take = (s) => free.splice(free.indexOf(s), 1)[0];
  const at = {};
  if (ids.length) at[ids[0]] = take(free[0]);
  // the app host sits at the foot of the ring, facing the customers' lane
  for (const id of ids.slice(1)) {
    if (!apps.has(id) || !free.length) continue;
    at[id] = take(free.reduce((b, s) => (Math.sin(s.a) > Math.sin(b.a) + 1e-6 ? s : b), free[0]));
  }
  for (const id of ids) if (!at[id]) at[id] = take(free[0]);
  for (const id of ids) {
    const s = at[id];
    L.nodes[id] = nodeBox(cx + s.dx, lcy + s.dy, T, cw, s.k === 0 && ids.length > 1 ? "r" : "b");
  }
  const gid = `room:${room.id}`;
  L.groups[gid] = { x, y: top, w: g.w, h: g.h, hw: head ? g.w - 12 : Math.max(64, g.w / 2 - T / 2 - 14) };
  L.inner[gid] = { type: "ring" };
  if (ids.length > 2) L.rings.push({ cx, cy: lcy + Ry, r: R, ry: Ry, gid });
  const lead = ids[0];
  const low = ids.find((id) => apps.has(id) && id !== lead)
    || ids.slice().sort((a, b) => L.nodes[b].cy - L.nodes[a].cy)[0];
  // the machine furthest to the left: the validator's line (wide) comes in at its tile
  const left = ids.length > 1 ? ids.slice(1).reduce((b, id) => (L.nodes[id].cx < L.nodes[b].cx - 0.5 ? id : b)) : lead;
  return {
    x, y: top, w: g.w, h: g.h, b: top + g.h, cx,
    top: lead ? { node: lead, x: cx, y: lcy - T / 2 } : null,
    low: low ? { node: low, x: L.nodes[low].cx, y: L.nodes[low].cy + T / 2 } : null,
    left: left ? { node: left, x: L.nodes[left].cx - T / 2, y: L.nodes[left].cy } : null,
  };
}

/** The tile row of the leftmost machine of a ring of n (relative to the room's top), for laying out before placing. */
function leftDy(n, T, R, Ry) {
  if (n < 2) return 8 + T / 2;
  const slots = ringGeom(n, T, 0, R, { nl: 0, sl: 0 }, Ry).slots.slice(1);
  const s = slots.reduce((b, x) => (x.dx < b.dx - 0.5 ? x : b), slots[0]);
  return 8 + T / 2 + s.dy;
}

/** A cubic arc from a to b that rises by h (as points: pathD draws polylines). */
function arcPts(a, b, h, n = 28) {
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    out.push({
      x: u * u * u * a.x + 3 * u * u * t * a.x + 3 * u * t * t * b.x + t * t * t * b.x,
      y: u * u * u * a.y + 3 * u * u * t * (a.y - h) + 3 * u * t * t * (b.y - h) + t * t * t * b.y,
    });
  }
  return out;
}

/**
 * Positions for every node and group, the group graph (edges with ports at both ends), the lines drawn at
 * rest and the canvas height. Node box: { x, y, w, cx, cy, lab } with the tile centred on (cx, cy).
 */
function computeLayout(topo, W, H) {
  const rooms = topo.rooms || [];
  if (!rooms.length && !(topo.origins || []).length) return null;
  const wide = wideLayout(topo, W, H);
  return wide || narrowLayout(topo, W);
}

function groupsOf(topo) {
  const gate = [topo.validator, topo.judge || "judge"].filter(Boolean);
  return {
    origins: topo.origins || [],
    gate,
    gateways: topo.gateways || [],
    rooms: (topo.rooms || []).map((r) => ({
      id: r.id, trial: !!r.trial, machines: (r.machines || []).map((m) => m.id), apps: (r.machines || []).filter((m) => m.app).map((m) => m.id),
    })),
    // the post-release watch: [monitor, bot], or none; the person its alert goes to
    watch: topo.watch ? [topo.watch.monitor || "monitor", topo.watch.bot || "telebot"] : [],
    reviewer: topo.watch ? topo.watch.reviewer || "reviewer" : "",
  };
}

/** Label widths for one tile size. */
function widths(T, f) {
  return {
    M: Math.max(T + 12, textW(10, f.st)),                        // machines: "chưa có bản" (may spill a little)
    O: Math.max(textW(8, f.name), textW(8, f.st)) + 6,          // origins: "origin-3", "follower"
    G: Math.max(textW(9, f.name), textW(11, f.st)) + 6,         // validator, judge (narrow)
    W: Math.max(textW(4, f.name), textW(11, f.st)) + 4,         // gateways (narrow)
    P: textW(15, f.name) + 6,                                   // "Người phát hành" (narrow, beside the tile)
    C: Math.max(textW(10, f.name), textW(12, f.st)) + 6,        // "Khách hàng", "hỏi 12 câu" (narrow)
    X: Math.max(textW(11, f.name), textW(12, f.st)) + 6,        // "Bộ giám sát", "chờ cảnh báo" (narrow)
    // wide, the services' column: one label width for its three groups, so their tiles line up (Bộ giám sát
    // sits right under a gateway); a status past twelve characters drops its second part ("14 s", "8 s/lượt")
    K: Math.max(textW(11, f.name), textW(12, f.st)) + 4,
    // wide, the people's column: labels under the tiles, eleven characters ("Người phát hành" on two lines)
    Q: Math.max(T + 12, textW(11, f.st) + 4),
  };
}

/**
 * Wide: a group whose title sits on its top border, its nodes in a row with labels beside them and a bus under the
 * tiles that every line in or out of the group runs along (so no line crosses a label). w: the box width (the
 * column's), at least what the row needs.
 */
const PT = 12;  // from a legend-titled group's top border to its tiles
function legendRow(L, gid, ids, x, y, T, cw, w, busLine) {
  const cy = y + PT + T / 2;
  const busY = y + PT + T + 7;
  const h = PT + T + 14;
  ids.forEach((id, i) => { L.nodes[id] = nodeBox(x + GP + i * (T + LG + cw + HG) + T / 2, cy, T, cw, "r"); });
  w = Math.max(w || 0, rowW(ids.length, T, cw));
  L.groups[gid] = { x, y, w, h, legend: true };
  L.inner[gid] = { type: "bus", y: busY };
  if (busLine && ids.length > 1) {
    const xs = ids.map((id) => L.nodes[id].cx);
    L.statics.push({ pts: [{ x: xs[0], y: busY }, { x: xs[xs.length - 1], y: busY }], cls: "is-ctl", gs: [gid] });
    for (const xx of xs) L.statics.push({ pts: [{ x: xx, y: cy + T / 2 }, { x: xx, y: busY }], cls: "is-ctl", gs: [gid] });
  }
  return { x, y, w, h, cy, busY, r: x + w, b: y + h };
}

/**
 * A row group (narrow: Kho gốc, Kiểm định, Cổng, Quan sát): the name in a header row, labels beside the tiles and a
 * bus under them that every line in or out of the group runs along, so no line crosses a label.
 */
function rowGroup(L, gid, ids, x, y, T, cw, GH, busLine) {
  const w = rowW(ids.length, T, cw);
  const cy = y + GH + T / 2;
  const busY = y + GH + T + 8;
  const h = GH + T + 16;
  ids.forEach((id, i) => {
    const x0 = x + GP + i * (T + LG + cw + HG);
    L.nodes[id] = nodeBox(x0 + T / 2, cy, T, cw, "r");
  });
  L.groups[gid] = { x, y, w, h };
  L.inner[gid] = { type: "bus", y: busY };
  if (busLine && ids.length > 1) {
    const xs = ids.map((id) => L.nodes[id].cx);
    L.statics.push({ pts: [{ x: xs[0], y: busY }, { x: xs[xs.length - 1], y: busY }], cls: "is-ctl", gs: [gid] });
    for (const xx of xs) L.statics.push({ pts: [{ x: xx, y: cy + T / 2 }, { x: xx, y: busY }], cls: "is-ctl", gs: [gid] });
  }
  return { x, y, w, h, cy, busY, r: x + w, b: y + h };
}

/** The relay arcs between the room leaders (the first–last arc rises above the others) and their group edges. */
function relayArcs(L, G, rooms, T, hAdj, hFar, E) {
  if (rooms.length < 2) return;
  L.relay = { arcs: [] };
  for (let i = 0; i < rooms.length; i++) {
    for (let j = i + 1; j < rooms.length; j++) {
      const a = rooms[i].top, b = rooms[j].top;
      if (!a || !b) continue;
      const ga = `room:${G.rooms[i].id}`, gb = `room:${G.rooms[j].id}`;
      const h = j - i === 1 ? hAdj : hFar + (j - i - 2) * 10;
      const s = { x: a.x + T * 0.22, y: a.y }, e = { x: b.x - T * 0.22, y: b.y };
      const pts = arcPts(s, e, h);
      const k = [ga, gb].sort().join("|");
      E(ga, gb, pts, { node: a.node, x: s.x, y: s.y }, { node: b.node, x: e.x, y: e.y }, "data", { relay: k });
      L.relay.arcs.push({ k, pts });
    }
  }
}

/**
 * Wide: four columns, read left to right as on the architecture slide (outside world → services → core), then the
 * cards:
 *
 *   BÊN NGOÀI       DỊCH VỤ                 LÕI                                         THẺ
 *   Người phát hành ──────────────────────► [Kho gốc · Raft]                            (dock,
 *                                       ┆ (trunk)  │ blue: kho gốc → trưởng phòng        full
 *                   [Kiểm định] ────────┼──► (Phòng A, thử)  (Phòng B)  (Phòng C)         height)
 *   Khách hàng ───► [Cổng] ─────────────┼─┐        ▲            ▲           ▲
 *                     ▲ probes          ┆ └────────┴────────────┴───────────┘ under the rooms
 *   Người duyệt ◄── [Quan sát: Telegram ◄ Bộ giám sát]
 *
 * Every control line (the verdict, the new version for Cổng, a person's rollback) meets one dashed trunk at the
 * boundary of services and core, which rises to Kho gốc's left edge and is labelled once. Kiểm định sits where its
 * bus runs straight into the trial room's leftmost machine (the trial room is the first room); Bộ giám sát sits
 * right under a gateway, so its probe line goes straight up. The cards' column is reserved at full height whether
 * a card shows or not, so nothing moves when one appears.
 */
const DOCK_MIN = 250, DOCK_MAX = 340;
function wideLayout(topo, W, H) {
  const G = groupsOf(topo);
  const nR = G.rooms.length;
  if (!nR) return null;
  // the trial room first: the validator's line comes in from the left
  const ti0 = G.rooms.findIndex((r) => r.trial);
  const roomsG = ti0 > 0 ? [G.rooms[ti0], ...G.rooms.filter((_, i) => i !== ti0)] : G.rooms;
  const nO = Math.max(1, G.origins.length);
  const maxM = Math.max(1, ...roomsG.map((r) => r.machines.length));
  const nFirst = Math.max(1, roomsG[0].machines.length);
  const watchIds = G.watch.length ? [G.watch[1], G.watch[0]] : [];  // Telegram first: it faces Người duyệt
  // the largest tiles that fit; then rooms whose machine labels keep to eight characters ("chờ khối", "sẵn sàng")
  for (const [T, tight] of [[40, false], [36, false], [40, true], [36, true], [32, true], [28, true]]) {
    const f = fonts(T);
    const cw = widths(T, f);
    const cwM = tight ? textW(8, f.st) + 2 : cw.M;
    const R0 = (cwM + T) / 2 + 6 + (maxM > 4 ? (maxM - 4) * T * 0.35 : 0);
    const hAdj = 24, hFar = nR > 2 ? 36 : 24;
    const gH = PT + T + 14;  // every legend-titled group (Kho gốc, Kiểm định, Cổng, Quan sát)
    const gap1 = 14;         // between the services' groups (clear of the next one's title)
    // across
    const c0w = cw.Q;
    const c1x = 6 + c0w + 10;
    const W1 = Math.max(...[G.gate.length, Math.max(1, G.gateways.length), watchIds.length].filter(Boolean).map((n) => rowW(n, T, cw.K)));
    const xT = c1x + W1 + 12;   // the control trunk
    const xD = xT + 8;          // where Cổng's bus goes down to run under the rooms
    const c2x = xT + 16;
    const oW = rowW(nO, T, cw.O);
    const roomW = (R) => ringGeom(maxM, T, cwM, R, f).w;
    const rgap0 = 10;
    const needW = c2x + Math.max(nR * roomW(R0) + (nR - 1) * rgap0, oW) + 14 + DOCK_MIN + 6;
    if (needW > W) continue;
    // down: Kho gốc, the zone of the blue trunk and the relay arcs, the rooms, the bus under them; the services'
    // column hangs from the trial room's leftmost machine; the people sit level with their groups
    const plan = (Ry, zone, oy) => {
      const ogY = oy + 9;                       // the Kho gốc title sits above its border
      const top = ogY + gH + zone;
      const roomH = ringGeom(maxM, T, cwM, R0, f, Ry).h;
      const yBot = top + roomH + 10;
      const ly = top + leftDy(nFirst, T, R0, Ry);
      const gateY = G.gate.length ? ly - (PT + T + 7) : top + 10;
      const gwY = G.gate.length ? gateY + gH + gap1 : gateY;
      const waY = gwY + gH + gap1;
      const col1B = watchIds.length ? waY + gH : gwY + gH;
      const lastCy = (watchIds.length ? waY : gwY) + PT + T / 2;
      const peopleB = lastCy + T / 2 + 5 + f.nl + f.sl;
      return { ogY, top, yBot, gateY, gwY, waY, need: Math.max(yBot + 8, col1B + 4, peopleB + 4) };
    };
    const Ry0 = ringRy(maxM, T, f, R0);
    const zone0 = 18 + 0.75 * hFar;  // Kho gốc's foot → the rooms' top: the blue trunk, room for a block over the arcs
    const p0 = plan(Ry0, zone0, 0);
    if (p0.need > H) continue;
    // spare height: a rounder ring and a taller relay zone, then whitespace above (about a third of what is left)
    const spH = H - p0.need;
    const Ry = Math.min(R0, Ry0 + Math.min(10, spH * 0.25));
    const zone = zone0 + Math.min(12, spH * 0.2);
    const p1 = plan(Ry, zone, 0);
    const p = plan(Ry, zone, Math.max(0, Math.min(24, (H - p1.need) * 0.3)));
    // spare width: the cards' column first (up to DOCK_MAX), then rounder rings and wider gaps between rooms; the
    // rest is whitespace around the centred diagram
    const spW = W - needW;
    const dock = DOCK_MIN + Math.min(DOCK_MAX - DOCK_MIN, spW);
    const rest = spW - (dock - DOCK_MIN);
    const R = R0 + Math.max(0, Math.min(10, rest * 0.04));
    const room = ringGeom(maxM, T, cwM, R, f, Ry);
    const rgap = rgap0 + Math.max(0, Math.min(30, (rest - nR * 2 * (R - R0)) * 0.15));
    const c2w = Math.max(nR * room.w + (nR - 1) * rgap, oW);
    const dockX = c2x + c2w + 14;
    const width = Math.min(W, dockX + dock + 6);

    const L = { T, f, wide: true, nodes: {}, groups: {}, edges: [], statics: [], labels: [], inner: {}, rings: [], relay: null, width, height: H };
    const E = (a, b, pts, pa, pb, kind, opts = {}) => L.edges.push(Object.assign({ a, b, pts, pa, pb, kind }, opts));
    const pubId = topo.publisher || "publisher";
    const cx0 = 6 + c0w / 2;
    // core: Kho gốc, the rooms under it (the trial room first)
    const og = legendRow(L, "origins", G.origins, c2x, p.ogY, T, cw.O, 0, true);
    const rooms = roomsG.map((r, i) => placeRoom(L, r, c2x + i * (room.w + rgap), p.top, T, cwM, R, f, 0, Ry));
    const yBot = Math.max(...rooms.map((r) => r.b)) + 10;
    // services: Kiểm định level with the trial room, Cổng, Quan sát (Telegram, Bộ giám sát)
    const gg = G.gate.length ? legendRow(L, "gate", G.gate, c1x, p.gateY, T, cw.K, W1, false) : null;
    const gw = legendRow(L, "gateways", G.gateways, c1x, p.gwY, T, cw.K, W1, false);
    const wa = watchIds.length ? legendRow(L, "watch", watchIds, c1x, p.waY, T, cw.K, W1, false) : null;
    // outside: each person level with what they use
    L.nodes[pubId] = Object.assign(nodeBox(cx0, og.cy, T, c0w, "b"), { wrap: true });
    L.nodes.customer = nodeBox(cx0, gw.cy, T, c0w, "b");
    if (wa) L.nodes[G.reviewer] = nodeBox(cx0, wa.cy, T, c0w, "b");
    const pub = L.nodes[pubId];
    const cust = L.nodes.customer;

    E("publisher", "origins", [{ x: pub.cx + T / 2, y: og.cy }, { x: og.x, y: og.cy }], { solo: true }, { x: og.x, y: og.cy, side: "l" }, "data", { arrow: "b", draw: true });
    const xDrop = og.x + og.w / 2;
    const yTrunk = og.b + 12;
    rooms.forEach((rm, i) => {
      const gid = `room:${roomsG[i].id}`;
      if (rm.top) {
        E("origins", gid, [{ x: xDrop, y: og.busY }, { x: xDrop, y: yTrunk }, { x: rm.top.x, y: yTrunk }, { x: rm.top.x, y: rm.top.y }],
          { x: xDrop, y: og.busY }, rm.top, "data", { arrow: "b", draw: true });
      }
      // Cổng's bus: out of its right side, past the trunk, under the rooms, up into each room's foot
      if (rm.low) {
        E("gateways", gid, [{ x: gw.r, y: gw.busY }, { x: xD, y: gw.busY }, { x: xD, y: yBot }, { x: rm.low.x, y: yBot }, { x: rm.low.x, y: rm.low.y }],
          { x: gw.r, y: gw.busY, side: "r" }, rm.low, "req", { arrow: "b", draw: true });
      }
    });
    relayArcs(L, { rooms: roomsG }, rooms, T, hAdj, hFar, E);
    const first = rooms[0];
    if (gg && first.left) {
      // the validator's questions: along Kiểm định's bus, straight into the trial room's leftmost machine
      const v = L.nodes[G.gate[0]];
      E("gate", `room:${roomsG[0].id}`, [{ x: gg.r, y: gg.busY }, { x: first.left.x, y: gg.busY }], { x: gg.r, y: gg.busY, side: "r" }, first.left, "req",
        { arrow: "b", draw: true, drawPts: [{ x: v.cx, y: v.cy + T / 2 }, { x: v.cx, y: gg.busY }, { x: first.left.x, y: gg.busY }] });
    }
    E("customer", "gateways", [{ x: cust.cx + T / 2, y: gw.cy }, { x: gw.x, y: gw.cy }], { solo: true }, { x: gw.x, y: gw.cy, side: "l" }, "req", { arrow: "b", draw: true });
    if (wa) {
      const [botId, monId] = watchIds;
      const bot = L.nodes[botId], mon = L.nodes[monId];
      // probes: straight up from Bộ giám sát into the gateway above it
      const above = G.gateways.map((id) => L.nodes[id]).find((n) => Math.abs(n.cx - mon.cx) < 1);
      E("watch", "gateways", [{ x: mon.cx, y: mon.cy - T / 2 }, { x: mon.cx, y: gw.b }], { node: monId, x: mon.cx, y: mon.cy - T / 2 }, { x: mon.cx, y: gw.b }, "req",
        { arrow: "b", draw: true, drawPts: above ? [{ x: mon.cx, y: mon.cy - T / 2 }, { x: mon.cx, y: above.cy + T / 2 }] : null });
      // the alert: Bộ giám sát → Telegram along the bus under them, then on to Người duyệt
      L.statics.push({ pts: [{ x: mon.cx, y: mon.cy + T / 2 }, { x: mon.cx, y: wa.busY }, { x: bot.cx, y: wa.busY }, { x: bot.cx, y: bot.cy + T / 2 }], cls: "is-alert", arrow: true, gs: ["watch"] });
      const rev = L.nodes[G.reviewer];
      E("watch", "reviewer", [{ x: wa.x, y: wa.cy }, { x: rev.cx + T / 2, y: wa.cy }], { x: wa.x, y: wa.cy, side: "l" }, { solo: true }, "rev",
        { arrow: "b", draw: true, cls: "is-alert", drawPts: [{ x: bot.cx - T / 2, y: wa.cy }, { x: rev.cx + T / 2, y: wa.cy }] });
    }
    // the control trunk: one dashed line from Kho gốc's left edge down the boundary, a stub into each service
    const ends = [gg && ["gate", gg], ["gateways", gw], wa && ["watch", wa]].filter(Boolean);
    for (const [gid, g] of ends) {
      E("origins", gid, [{ x: og.x, y: og.busY }, { x: xT, y: og.busY }, { x: xT, y: g.cy }, { x: g.r, y: g.cy }],
        { x: og.x, y: og.busY, side: "l" }, { x: g.r, y: g.cy, side: "r" }, "ctl", { ctl: true });
    }
    const [lastGid, last] = ends[ends.length - 1];
    L.statics.push({ pts: [{ x: og.x, y: og.busY }, { x: xT, y: og.busY }, { x: xT, y: last.cy }, { x: last.r, y: last.cy }], cls: "is-ctl", gs: ["origins", lastGid] });
    for (const [gid, g] of ends.slice(0, -1)) L.statics.push({ pts: [{ x: g.r, y: g.cy }, { x: xT, y: g.cy }], cls: "is-ctl", gs: ["origins", gid] });
    // its one label, in the services' column just left of it, under Kho gốc's row
    const labW = textW(16, 12) + 12;
    L.labels.push({ x: xT - 6 - labW / 2, y: (og.b + (gg || gw).y - 9) / 2, text: "Raft, điều khiển" });
    // the cards' column, full height
    L.slot = { x: dockX, y: 4, w: width - 6 - dockX, h: H - 8 };
    L.columns = { c0: [6, 6 + c0w], c1: [c1x, c1x + W1], trunk: xT, c2: [c2x, c2x + c2w], dock: [dockX, width - 6] };
    return L;
  }
  return null;
}

/**
 * Narrow (under ~1100 px): the same story top to bottom: the services (Kiểm định; Cổng ← khách hàng; Quan sát →
 * người duyệt), then the core (người phát hành → Kho gốc, the rooms side by side as rings); the diagram scrolls.
 * Control lines run down the left edge, the questions to the machines down the right edge and under the rooms.
 */
function narrowLayout(topo, W) {
  const G = groupsOf(topo);
  const nR = Math.max(1, G.rooms.length);
  const maxM = Math.max(1, ...G.rooms.map((r) => r.machines.length));
  const X0 = 14, X1 = W - 14, xL = 6, xR = W - 6;
  // the largest tiles whose rooms fit side by side; at the end, machine labels may spill past their cell
  let T = W >= 820 ? MAX_T : W >= 600 ? 32 : 28;
  let f, cw, R, room;
  const sizes = [];
  for (let t = T; t >= 24; t -= 4) sizes.push([t, false]);
  for (let t = T; t >= 24; t -= 4) sizes.push([t, true]);
  for (const [t, tight] of sizes) {
    T = t;
    f = fonts(T);
    cw = widths(T, f);
    if (tight) cw.M = T + 14;
    R = (cw.M + T) / 2 + 6 + (maxM > 4 ? (maxM - 4) * T * 0.35 : 0);
    room = ringGeom(maxM, T, cw.M, R, f);
    if (nR * room.w + (nR - 1) * 8 <= X1 - X0) break;
  }
  const GH = f.gh;
  const L = { T, f, wide: false, nodes: {}, groups: {}, edges: [], statics: [], labels: [], inner: {}, rings: [], relay: null, width: W, height: 0 };
  const E = (a, b, pts, pa, pb, kind, opts = {}) => L.edges.push(Object.assign({ a, b, pts, pa, pb, kind }, opts));
  const pubId = topo.publisher || "publisher";
  let y = 0;
  // services: Kiểm định
  const gg = G.gate.length ? rowGroup(L, "gate", G.gate, X0, y, T, cw.G, GH, true) : null;
  if (gg) y = gg.b + 14;
  // Cổng, the customer beside it
  const gw = rowGroup(L, "gateways", G.gateways, X0, y, T, cw.W, GH, false);
  L.nodes.customer = nodeBox(gw.r + 24 + T / 2, gw.cy, T, cw.C, "r");
  const cust = L.nodes.customer;
  y = gw.b + 14;
  // Quan sát (Telegram, Bộ giám sát), the person its alert goes to beside it
  let wa = null;
  if (G.watch.length) {
    wa = rowGroup(L, "watch", [G.watch[1], G.watch[0]], X0, y, T, cw.X, GH, false);
    L.nodes[G.reviewer] = nodeBox(wa.r + 24 + T / 2, wa.cy, T, cw.C, "r");
    y = wa.b + 18;
  }
  // core: người phát hành → Kho gốc (the publisher goes above when both do not fit)
  const pubW = T + LG + cw.P;
  const oW = rowW(Math.max(1, G.origins.length), T, cw.O);
  const side = X0 + pubW + 16 + oW <= X1;
  let og;
  if (side) {
    og = rowGroup(L, "origins", G.origins, X0 + pubW + 16, y, T, cw.O, GH, true);
    L.nodes[pubId] = nodeBox(X0 + pubW - T / 2, og.cy, T, cw.P, "l");
    const pub = L.nodes[pubId];
    E("publisher", "origins", [{ x: pub.cx + T / 2, y: og.cy }, { x: og.x, y: og.cy }], { solo: true }, { x: og.x, y: og.cy, side: "l" }, "data", { arrow: "b", draw: true });
  } else {
    L.nodes[pubId] = nodeBox(X0 + 12 + T / 2, y + T / 2, T, cw.P, "r");
    const pub = L.nodes[pubId];
    og = rowGroup(L, "origins", G.origins, X0, y + T + 18, T, cw.O, GH, true);
    E("publisher", "origins", [{ x: pub.cx, y: pub.cy + T / 2 }, { x: pub.cx, y: og.y }],
      { solo: true }, { x: pub.cx, y: og.y }, "data", { arrow: "b", draw: true });
  }
  // the rooms, centred
  const hAdj = 24, hFar = nR > 2 ? 42 : 24;
  const yTrunk = og.b + 14;
  const top = yTrunk + 12 + 0.75 * hFar + 10;
  const roomsW = nR * room.w + (nR - 1) * 8;
  const rx0 = Math.max(X0, (W - roomsW) / 2);
  const rooms = G.rooms.map((r, i) => placeRoom(L, r, rx0 + i * (room.w + 8), top, T, cw.M, R, f, GH - 4));
  const roomsB = rooms.length ? Math.max(...rooms.map((r) => r.b)) : top;
  const yBot = roomsB + 10;
  L.height = yBot + 12;
  const xDrop = G.origins.length ? L.nodes[G.origins[0]].cx : og.x + og.w / 2;
  rooms.forEach((rm, i) => {
    const gid = `room:${G.rooms[i].id}`;
    if (rm.top) {
      E("origins", gid, [{ x: xDrop, y: og.busY }, { x: xDrop, y: yTrunk }, { x: rm.top.x, y: yTrunk }, { x: rm.top.x, y: rm.top.y }],
        { x: xDrop, y: og.busY }, rm.top, "data", { arrow: "b", draw: true });
    }
    // Cổng's bus: out of its right side, down the right edge, under the rooms, up into each room's foot
    if (rm.low) {
      E("gateways", gid, [{ x: gw.r, y: gw.busY }, { x: xR, y: gw.busY }, { x: xR, y: yBot }, { x: rm.low.x, y: yBot }, { x: rm.low.x, y: rm.low.y }],
        { x: gw.r, y: gw.busY, side: "r" }, rm.low, "req", { arrow: "b", draw: true });
    }
  });
  relayArcs(L, G, rooms, T, hAdj, hFar, E);
  const ti = Math.max(0, G.rooms.findIndex((r) => r.trial));
  const trial = rooms[ti];
  if (gg && trial && trial.low) {
    // the validator's questions join Cổng's lane down the right edge
    E("gate", `room:${G.rooms[ti].id}`, [{ x: gg.r, y: gg.busY }, { x: xR, y: gg.busY }, { x: xR, y: yBot }, { x: trial.low.x, y: yBot }, { x: trial.low.x, y: trial.low.y }],
      { x: gg.r, y: gg.busY, side: "r" }, trial.low, "req", { arrow: "b", draw: true });
  }
  E("customer", "gateways", [{ x: cust.cx - T / 2, y: gw.cy }, { x: gw.r, y: gw.cy }], { solo: true }, { x: gw.r, y: gw.cy, side: "r" }, "req", { arrow: "b", draw: true });
  // control: from Kho gốc's left edge up the left edge into each service's left side
  const ends = [gg && ["gate", gg], ["gateways", gw], wa && ["watch", wa]].filter(Boolean);
  for (const [gid, g] of ends) {
    E("origins", gid, [{ x: og.x, y: og.busY }, { x: xL, y: og.busY }, { x: xL, y: g.cy }, { x: g.x, y: g.cy }],
      { x: og.x, y: og.busY, side: "l" }, { x: g.x, y: g.cy, side: "l" }, "ctl", { ctl: true });
  }
  const [firstGid, firstEnd] = ends[0];
  L.statics.push({ pts: [{ x: og.x, y: og.busY }, { x: xL, y: og.busY }, { x: xL, y: firstEnd.cy }, { x: firstEnd.x, y: firstEnd.cy }], cls: "is-ctl", gs: ["origins", firstGid] });
  for (const [gid, g] of ends.slice(1)) L.statics.push({ pts: [{ x: xL, y: g.cy }, { x: g.x, y: g.cy }], cls: "is-ctl", gs: ["origins", gid] });
  if (wa) {
    const [botId, monId] = [G.watch[1], G.watch[0]];
    const bot = L.nodes[botId], mon = L.nodes[monId];
    E("watch", "gateways", [{ x: mon.cx, y: mon.cy - T / 2 }, { x: mon.cx, y: gw.b }], { node: monId, x: mon.cx, y: mon.cy - T / 2 }, { x: mon.cx, y: gw.b }, "req", { arrow: "b", draw: true });
    L.statics.push({ pts: [{ x: mon.cx, y: mon.cy + T / 2 }, { x: mon.cx, y: wa.busY }, { x: bot.cx, y: wa.busY }, { x: bot.cx, y: bot.cy + T / 2 }], cls: "is-alert", arrow: true, gs: ["watch"] });
    const rev = L.nodes[G.reviewer];
    E("watch", "reviewer", [{ x: wa.r, y: wa.busY }, { x: rev.cx, y: wa.busY }, { x: rev.cx, y: rev.cy + T / 2 }], { x: wa.r, y: wa.busY, side: "r" }, { solo: true }, "rev",
      { arrow: "b", draw: true, cls: "is-alert" });
  }
  return L;
}

/* ---------------------------------------------------------- chunk blocks */

/** Hop colours, the legend's: kho gốc → trưởng phòng, relay between leaders, inside a room, upload. */
const CHUNK_COLOR = { origin: "var(--cat-storage)", peer: "var(--cat-compute)", cross: "var(--cat-network)", upload: "var(--cat-people)" };
const HOP_WORD = { origin: "từ kho gốc", cross: "relay giữa hai phòng", peer: "trong phòng", upload: "tải lên kho gốc" };
/** Block sizes: front face height, depth (top and side faces), px per digit, padding, narrowest front. */
const PK = {
  md: { h: 18, d: 6, cw: 7, pad: 9, min: 20 },   // ~26 px with its shadow
  lg: { h: 21, d: 7, cw: 8, pad: 10, min: 24 },  // a hop between rooms, ~30 px
  sm: { h: 9, d: 4, cw: 0, pad: 0, min: 10 },    // waiting stacks, the legend
};
const SINK_MS = 300;  // a landed block shrinks into the receiver

/**
 * A small isometric block centred on (0, 0): the front face in the hop colour with the chunk number in white,
 * the top face lighter, the side darker, a soft shadow under it. Solid faces, so it reads on a thin line and
 * on either theme. → <g class="dg-pk"> with _top (y of its upper edge, for a note above it).
 */
function packet(label, color, size = "md") {
  const S = PK[size] || PK.md;
  const w = Math.max(S.min, String(label || "").length * S.cw + S.pad);
  const x0 = -(w + S.d) / 2, y0 = -(S.h - S.d) / 2;
  const P = (pts) => pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const body = SVG("g", { class: "pk-body" },
    SVG("ellipse", { class: "pk-shadow", cx: (x0 + (w + S.d) / 2 + S.d * 0.25).toFixed(1), cy: (y0 + S.h + (size === "sm" ? 1.5 : 2.5)).toFixed(1), rx: ((w + S.d) / 2 + 1).toFixed(1), ry: size === "sm" ? "1.6" : "2.8" }),
    SVG("polygon", { class: "pk-top", points: P([[x0, y0], [x0 + S.d, y0 - S.d], [x0 + w + S.d, y0 - S.d], [x0 + w, y0]]) }),
    SVG("polygon", { class: "pk-side", points: P([[x0 + w, y0], [x0 + w + S.d, y0 - S.d], [x0 + w + S.d, y0 - S.d + S.h], [x0 + w, y0 + S.h]]) }),
    SVG("rect", { class: "pk-front", x: x0.toFixed(1), y: y0.toFixed(1), width: w, height: S.h }));
  if (size !== "sm") {
    body.append(SVG("rect", { class: "pk-ring", x: (x0 - 3.5).toFixed(1), y: (y0 - S.d - 3.5).toFixed(1), width: (w + S.d + 7).toFixed(1), height: (S.h + S.d + 7).toFixed(1), rx: "5" }));
  }
  if (label) {
    const t = SVG("text", { class: "pk-num", x: (x0 + w / 2).toFixed(1), y: (y0 + S.h / 2 + 0.5).toFixed(1) });
    t.textContent = String(label);
    body.append(t);
  }
  const g = SVG("g", { class: `dg-pk is-${size}`, style: `--c: ${color}` }, body);
  g._top = y0 - S.d;
  return g;
}

/** A mini block as a legend swatch (n blocks stacked 4 px apart). */
function blockSwatch(color, n = 1, colors = null) {
  const S = PK.sm;
  const W = S.min + S.d + (n - 1) * 4 + 2, H = S.h + S.d + (n - 1) * 4 + 3;
  const svg = SVG("svg", { class: "dg-lg-pk", width: W, height: H, viewBox: `0 0 ${W} ${H}`, "aria-hidden": "true" });
  for (let i = 0; i < n; i++) {
    const m = packet("", (colors && colors[i]) || color, "sm");
    m.setAttribute("transform", `translate(${((S.min + S.d) / 2 + 1 + i * 4).toFixed(1)} ${(H - (S.h + S.d) / 2 - 2 - i * 4).toFixed(1)})`);
    svg.append(m);
  }
  return svg;
}

/* ---------------------------------------------------------------- diagram */

export function createDiagram(host, opts = {}) {
  const groupLayer = el("div", { class: "dg-groups" });
  const edgeSvg = SVG("svg", { class: "dg-svg dg-svg--edges", "aria-hidden": "true" });
  const staticG = SVG("g");
  const flowG = SVG("g");
  edgeSvg.append(staticG, flowG);
  const nodeLayer = el("div", { class: "dg-nodes" });
  const dotSvg = SVG("svg", { class: "dg-svg dg-svg--dots", "aria-hidden": "true" });
  const pillLayer = el("div", { class: "dg-pills", "aria-hidden": "true" });
  const labelLayer = el("div", { class: "dg-labels", "aria-hidden": "true" });
  const relayG = SVG("g");
  const trailG = SVG("g");
  const journeyG = SVG("g", { class: "dg-jrs" });  // a selected chunk's journey: one line per hop
  const markG = SVG("g", { class: "dg-jms" });     // and its step numbers (above the tiles)
  edgeSvg.insertBefore(relayG, flowG);
  edgeSvg.append(journeyG, trailG);
  dotSvg.append(markG);
  // the moving blocks are buttons (a chunk's journey), so this layer is not hidden from assistive tech
  const tileSvg = SVG("svg", { class: "dg-svg dg-svg--tiles", role: "group", "aria-label": "Khối đang chuyển" });
  const canvas = el("div", { class: "dg-canvas" }, groupLayer, edgeSvg, labelLayer, nodeLayer, dotSvg, tileSvg, pillLayer);
  const root = el("div", { class: "dg", role: "group", "aria-label": "Sơ đồ hệ thống" }, canvas);
  host.append(root);

  let topo = null;
  let topoKey = "";
  let L = null;
  let selected = "";
  const nodes = new Map();    // id → { id, kind, group, node, p, key }
  const groupEls = new Map(); // gid → element
  const anims = new Set();
  const timers = new Set();
  let lastViews = null;
  let lastTouched = null;
  let dockNode = null;
  let onDock = null;

  const later = (fn, ms) => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
    return t;
  };

  /* ---- build */
  function makeNode(id, kind, group, name) {
    const p = {
      tile: el("div", { class: "dg-tile" }, nodeIcon(kind, 40)),
      name: el("div", { class: "dg-name" }, name),
      st: el("div", { class: "dg-st" }),
      lab: null,
      vdot: el("i", { class: "dg-vdot", hidden: true }),
      crown: el("span", { class: "dg-crown", hidden: true, title: "Trưởng" }, glyph("crown", 13)),
      ring: SVG("svg", { class: "dg-ring", hidden: true }),
      slash: SVG("svg", { class: "dg-slash", viewBox: "0 0 24 24", hidden: true }),
    };
    p.ringBg = SVG("rect", { class: "dg-ring-bg", x: "1.5", y: "1.5", rx: "11", pathLength: "100" });
    p.ringPre = SVG("rect", { class: "dg-ring-pre", x: "1.5", y: "1.5", rx: "11", pathLength: "100" });
    p.ringFg = SVG("rect", { x: "1.5", y: "1.5", rx: "11", pathLength: "100" });
    p.ring.append(p.ringBg, p.ringPre, p.ringFg);
    p.slash.append(SVG("path", { d: "M3 21 21 3", stroke: "currentColor", "stroke-width": "2.2", "stroke-linecap": "round" }));
    p.tile.append(p.ring, p.slash, p.vdot, p.crown);
    p.lab = el("div", { class: "dg-lab" }, p.name, p.st);
    const node = el("div", {
      class: "dg-node", role: "button", tabindex: "0", "data-id": id,
      onclick: () => opts.onNode && opts.onNode(id),
      onkeydown: (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (opts.onNode) opts.onNode(id);
        }
      },
    }, p.tile, p.lab);
    nodes.set(id, { id, kind, group, node, p, key: "", lab: "b", name });
    nodeLayer.append(node);
  }

  function makeGroup(gid, label, kind, extra = {}) {
    // a step's focus names what the box is doing in a short tag on its title (spotlight)
    const ftag = el("span", { class: "dg-ftag", hidden: true }, el("i"), el("span"));
    const head = el("div", { class: "dg-grp-h" }, el("span", { style: { color: categoryOf(kind), display: "inline-flex" } }, glyph(kind, 16)), label,
      extra.sub ? el("span", { class: "dg-grp-sub" }, extra.sub) : null,
      // "phòng thử" where the room has a row for its name; "thử" in a wide layout's narrow corner
      extra.tag ? el("span", { class: "dg-tag" }, el("i"), el("span", { class: "dg-tag-l" }, "phòng "), extra.tag) : null, ftag);
    const g = el("div", { class: ["dg-grp", extra.trial && "is-trial", extra.cluster && "is-cluster", extra.room && "is-room"], "aria-hidden": "true" }, head);
    g._ftag = ftag;
    groupEls.set(gid, g);
    groupLayer.append(g);
  }

  function setTopology(t) {
    const key = JSON.stringify(t || {});
    if (key === topoKey) return false;
    topoKey = key;
    topo = Object.assign({}, t);
    clearFlows();
    nodes.clear();
    groupEls.clear();
    nodeLayer.replaceChildren();
    groupLayer.replaceChildren();
    const G = groupsOf(topo);
    makeGroup("origins", "Kho gốc", "origin", { sub: `Raft, ${G.origins.length} nút`, cluster: true });
    if (G.gate.length) makeGroup("gate", "Kiểm định", "validator");
    for (const r of G.rooms) makeGroup(`room:${r.id}`, `Phòng ${r.id}`, "room", r.trial ? { trial: true, tag: "thử", room: true } : { room: true });
    makeGroup("gateways", "Cổng", "gateway");
    if (G.watch.length) makeGroup("watch", "Quan sát", "monitor");
    makeNode(topo.publisher || "publisher", "operator", "publisher", NAME.publisher);
    for (const id of G.origins) makeNode(id, "origin", "origins", id);
    if (topo.validator) makeNode(topo.validator, "validator", "gate", "Validator");
    makeNode(topo.judge || "judge", "judge", "gate", NAME.judge);
    for (const r of topo.rooms || []) for (const m of r.machines || []) makeNode(m.id, m.app ? "app" : "machine", `room:${r.id}`, m.id);
    for (const id of G.gateways) makeNode(id, "gateway", "gateways", id);
    makeNode("customer", "customer", "customer", NAME.customer);
    if (G.watch.length) {
      makeNode(G.watch[0], "monitor", "watch", NAME.monitor);
      makeNode(G.watch[1], "telegram", "watch", NAME.telegram);
      // the person the alert goes to: the human in the loop of a rollback
      makeNode(G.reviewer, "reviewer", "reviewer", NAME.reviewer);
    }
    relayout();
    if (selected) setSelected(selected);
    applySpot();
    if (lastViews) paint(lastViews, { touched: lastTouched });
    return true;
  }

  /* ---- layout */
  function relayout() {
    if (!topo) return;
    clearFlows();
    const W = Math.max(320, root.clientWidth);
    const H = Math.max(260, root.clientHeight);
    L = computeLayout(topo, W, H);
    if (!L) return;
    const T = L.T;
    root.style.setProperty("--T", `${T}px`);
    root.style.setProperty("--dg-fs-name", `${L.f.name}px`);
    root.style.setProperty("--dg-lh-name", `${L.f.nl}px`);
    root.style.setProperty("--dg-fs-st", `${L.f.st}px`);
    root.style.setProperty("--dg-lh-st", `${L.f.sl}px`);
    root.style.setProperty("--dg-gh", `${L.f.gh}px`);
    root.style.setProperty("--dg-fs-grp", `${L.f.grp}px`);
    root.classList.toggle("is-narrow", !L.wide);
    const height = L.wide ? Math.min(H, L.height) : L.height;
    const width = Math.min(W, L.width || W);
    // the diagram keeps its natural size, centred; nearer the top than the middle, so it stays close to the line above it
    Object.assign(canvas.style, { height: `${height}px`, width: `${width}px`, marginTop: L.wide ? `${Math.max(0, Math.floor((H - height) * 0.3))}px` : "" });
    for (const s of [edgeSvg, dotSvg, tileSvg]) {
      s.setAttribute("width", String(width));
      s.setAttribute("height", String(height));
    }
    for (const [gid, g] of groupEls) {
      const b = L.groups[gid];
      g.hidden = !b;
      if (b) Object.assign(g.style, { left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, height: `${b.h}px` });
      g.classList.toggle("is-legend", !!(b && b.legend));
      const head = g.firstElementChild;
      if (head) head.style.maxWidth = b && b.hw ? `${b.hw}px` : "";
    }
    for (const n of nodes.values()) {
      const b = L.nodes[n.id];
      n.node.hidden = !b;
      if (!b) continue;
      Object.assign(n.node.style, { left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px` });
      n.node.classList.toggle("is-wrap", !!b.wrap);
      setText(n.p.name, b.wrap ? String(n.name).replace(" ", "\n") : n.name);
      n.lab = b.lab || "b";
      n.node.classList.toggle("is-lab-r", n.lab === "r");
      n.node.classList.toggle("is-lab-l", n.lab === "l");
      const rr = T + 9;
      for (const r of [n.p.ringBg, n.p.ringFg]) {
        r.setAttribute("width", String(rr));
        r.setAttribute("height", String(rr));
        r.setAttribute("rx", String(Math.round(T * 0.23 + 4)));
      }
    }
    // lines at rest
    staticG.replaceChildren();
    // each line at rest knows the boxes it joins (data-gs), so a step's focus keeps its own wiring at full strength
    for (const c of L.rings) {
      const ry = c.ry || c.r;
      staticG.append(SVG("ellipse", { class: "dg-e is-ring", "data-gs": c.gid || "", cx: c.cx.toFixed(1), cy: c.cy.toFixed(1), rx: c.r.toFixed(1), ry: ry.toFixed(1) }));
    }
    for (const s of L.statics) {
      const gs = (s.gs || []).join(" ");
      staticG.append(SVG("path", { class: `dg-e ${s.cls || ""}`, "data-gs": gs, d: pathD(s.pts) }));
      if (s.arrow) staticG.append(SVG("path", { class: `dg-head ${s.cls || ""}`, "data-gs": gs, d: arrowHead(s.pts) }));
    }
    for (const e of L.edges) {
      if (!e.draw) continue;
      const pts = e.drawPts || e.pts;
      const gs = `${e.a} ${e.b}`;
      staticG.append(SVG("path", { class: `dg-e${e.ctl ? " is-ctl" : ""}${e.cls ? ` ${e.cls}` : ""}`, "data-gs": gs, d: pathD(pts) }));
      if (e.arrow) staticG.append(SVG("path", { class: `dg-head${e.cls ? ` ${e.cls}` : ""}`, "data-gs": gs, d: arrowHead(e.arrow === "b" ? pts : pts.slice().reverse()) }));
    }
    relayG.replaceChildren();
    hotKey = "";
    if (L.relay) for (const a of L.relay.arcs) relayG.append(SVG("path", { class: "dg-e is-relay", "data-k": a.k, d: pathD(a.pts, 4) }));
    placeDock();
    for (const n of nodes.values()) if (!n.node.hidden) fit(n);
    labelLayer.replaceChildren(...(L.wide ? L.labels : []).map((l) => el("div", { class: "dg-lane-label", style: { left: `${l.x}px`, top: `${l.y}px` } }, l.text)));
    applySpot();
    drawJourney();
    if (opts.onRelayout) { try { opts.onRelayout(); } catch (err) { console.error(err); } }
  }

  /* ---- paint */
  function paint(views, o = {}) {
    lastViews = views;
    lastTouched = o.touched || null;
    for (const n of nodes.values()) {
      const v = views[n.id] || {};
      const key = JSON.stringify(v);
      if (o.touched) n.node.classList.toggle("is-touched", o.touched.has(n.id));
      if (key === n.key) continue;
      n.key = key;
      const parts = (v.parts || []).filter((x) => x && x.t);
      n.p.st.replaceChildren(...parts.map((x) => el("span", { class: x.tone ? `is-${x.tone}` : "" }, x.t)));
      fit(n);
      if (v.name) setText(n.p.name, v.name);
      n.p.vdot.hidden = !v.vc;
      if (v.vc) n.p.vdot.style.setProperty("--c", v.vc);
      n.p.crown.hidden = !v.lead;
      n.p.slash.toggleAttribute("hidden", !v.cut);
      n.p.ring.toggleAttribute("hidden", !v.ring);
      if (v.ring) {
        // ring = { p: share held, pre: the part of it the machine already had (reused chunks), c }: the reused share
        // in a muted shade first, then what arrived, so a ring reads "8 có sẵn + 4 arriving", never a jump to full
        const pp = Math.max(0, Math.min(1, v.ring.p));
        const pre = Math.max(0, Math.min(pp, Number(v.ring.pre) || 0));
        n.p.ringPre.setAttribute("stroke-dasharray", `${(pre * 100).toFixed(1)} 100`);
        n.p.ringFg.setAttribute("stroke-dasharray", `${((pp - pre) * 100).toFixed(1)} 100`);
        n.p.ringFg.setAttribute("stroke-dashoffset", (-pre * 100).toFixed(1));
        n.p.ringFg.style.stroke = v.ring.c;
      }
      n.node.classList.toggle("is-busy", !!v.busy);
      n.node.classList.toggle("is-off", !!v.off);
      n.node.classList.toggle("is-cut", !!v.cut);
      const words = [n.p.name.textContent, v.lead ? "trưởng" : "", ...parts.map((x) => x.t)].filter(Boolean);
      n.node.setAttribute("aria-label", words.join(", "));
    }
  }

  /** A status line wider than its cell drops its secondary words (never cut mid-word). */
  function fit(n) {
    const spans = [...n.p.st.children];
    for (const s of spans) s.hidden = false;
    const room = (n.lab === "b" ? n.node.clientWidth : n.p.lab.clientWidth - 6) + 1;
    for (let i = spans.length - 1; i > 0 && n.p.st.scrollWidth > room; i--) spans[i].hidden = true;
  }

  /* ---- the step of the release: its boxes are outlined (a short tag says what they do), the rest steps back a
   *      little; tiles and labels stay readable (≥ 0.7), only the wiring that is not the step's recedes */
  let spot = null;
  let half = null;
  let tags = null;
  let spotKey = "";
  function spotlight(ids, mid, tagMap) {
    const next = ids && ids.size ? ids : null;
    const nextHalf = next && mid && mid.size ? mid : null;
    const nextTags = next && tagMap ? tagMap : null;
    const key = next ? `${[...next].sort().join(",")}|${nextHalf ? [...nextHalf].sort().join(",") : ""}|${nextTags ? JSON.stringify(nextTags) : ""}` : "";
    if (key === spotKey) return;
    spotKey = key;
    spot = next;
    half = nextHalf;
    tags = nextTags;
    applySpot();
  }
  function applySpot() {
    const lit = new Set();
    const dim = new Set();
    for (const n of nodes.values()) {
      const on = !spot || spot.has(n.id);
      const mid = !on && !!half && half.has(n.id);
      n.node.classList.toggle("is-back", !on && !mid);
      n.node.classList.toggle("is-half", mid);
      // people have no box of their own: their tile carries the outline
      n.node.classList.toggle("is-focus", !!spot && on && !groupEls.has(n.group));
      if (on && n.group) lit.add(n.group);
      if (mid && n.group) dim.add(n.group);
    }
    for (const [gid, g] of groupEls) {
      const on = !spot || lit.has(gid);
      g.classList.toggle("is-half", !on && dim.has(gid));
      g.classList.toggle("is-back", !on && !dim.has(gid));
      g.classList.toggle("is-focus", !!spot && on);
      const t = (tags && tags[gid]) || "";
      if (g._ftag) {
        g._ftag.hidden = !t;
        if (t) setText(g._ftag.lastChild, t);
      }
    }
    root.classList.toggle("has-spot", !!spot);
    for (const p of staticG.querySelectorAll("[data-gs]")) {
      const gs = p.getAttribute("data-gs").split(" ").filter(Boolean);
      p.classList.toggle("is-lit", !!spot && gs.length > 0 && gs.every((g) => lit.has(g)));
    }
  }

  function setSelected(id) {
    selected = id || "";
    for (const n of nodes.values()) n.node.classList.toggle("is-selected", n.id === selected);
  }

  /* ---- routes */
  /** Tile edge to tile edge, straight (a chord across a room's ring). */
  function chord(a, b) {
    const dx = b.cx - a.cx, dy = b.cy - a.cy;
    const k = (L.T / 2 + 3) / (Math.max(Math.abs(dx), Math.abs(dy)) || 1);
    return [{ x: a.cx + dx * k, y: a.cy + dy * k }, { x: b.cx - dx * k, y: b.cy - dy * k }];
  }

  /** From a node to a group port: a port on a node (a room's leader or app host) goes by chord to that node;
   *  in a row group the line drops to the bus under the tiles, runs along it, then out at the port. */
  function hop(id, nb, port, gid) {
    if (!port || port.solo) return [];
    if (port.node) {
      if (port.node === id) return [];
      const pn = L.nodes[port.node];
      return pn ? [...chord(nb, pn), { x: port.x, y: port.y }] : [];
    }
    const inner = L.inner[gid] || {};
    if (inner.type !== "bus") return [];
    const T = L.T;
    const g = L.groups[gid];
    // a port on the left side, level with the tiles: straight in when the node is the first one (no label between)
    if (port.side === "l" && Math.abs(port.y - nb.cy) < 1 && g && nb.cx - T / 2 - g.x <= GP + 1) return [{ x: nb.cx - T / 2, y: nb.cy }, { x: port.x, y: port.y }];
    if (Math.abs(port.y - inner.y) < 1) return [{ x: nb.cx, y: nb.cy + T / 2 }, { x: nb.cx, y: inner.y }, { x: port.x, y: port.y }];
    // a port on a side above the bus: along the bus, up the group's padding (clear of the labels), out
    const px = port.side === "l" ? port.x + 6 : port.side === "r" ? port.x - 6 : port.x;
    return [{ x: nb.cx, y: nb.cy + T / 2 }, { x: nb.cx, y: inner.y }, { x: px, y: inner.y }, { x: px, y: port.y }, { x: port.x, y: port.y }];
  }

  function internal(a, b, gid) {
    const inner = L.inner[gid] || {};
    if (inner.type === "bus") {
      const T = L.T;
      return [{ x: a.cx, y: a.cy + T / 2 }, { x: a.cx, y: inner.y }, { x: b.cx, y: inner.y }, { x: b.cx, y: b.cy + T / 2 }];
    }
    return chord(a, b);
  }

  function groupPath(ga, gb) {
    if (ga === gb) return [];
    const adj = new Map();
    for (const e of L.edges) {
      if (!adj.has(e.a)) adj.set(e.a, []);
      if (!adj.has(e.b)) adj.set(e.b, []);
      adj.get(e.a).push({ to: e.b, e, fwd: true });
      adj.get(e.b).push({ to: e.a, e, fwd: false });
    }
    const prev = new Map([[ga, null]]);
    const q = [ga];
    while (q.length) {
      const g = q.shift();
      if (g === gb) break;
      for (const x of adj.get(g) || []) {
        if (prev.has(x.to)) continue;
        prev.set(x.to, { from: g, x });
        q.push(x.to);
      }
    }
    if (!prev.has(gb)) return null;
    const chain = [];
    for (let g = gb; prev.get(g); g = prev.get(g).from) chain.unshift(prev.get(g).x);
    return chain.map(({ e, fwd }) => (fwd ? { pts: e.pts, pa: e.pa, pb: e.pb } : { pts: e.pts.slice().reverse(), pa: e.pb, pb: e.pa }));
  }

  function route(from, to) {
    const a = nodes.get(from), b = nodes.get(to);
    if (!a || !b || !L || a === b) return null;
    const na = L.nodes[from], nb = L.nodes[to];
    if (!na || !nb) return null;
    if (a.group === b.group) return dedupe(internal(na, nb, a.group));
    const chain = groupPath(a.group, b.group);
    if (!chain || !chain.length) return null;
    const pts = [];
    pts.push(...hop(from, na, chain[0].pa, a.group));
    for (const c of chain) pts.push(...c.pts);
    const last = chain[chain.length - 1];
    pts.push(...hop(to, nb, last.pb, b.group).reverse());
    return dedupe(pts);
  }

  /** The relay arc a hop crosses ("room:A|room:C"), or "". */
  function relayKey(from, to) {
    const ga = (nodes.get(from) || {}).group || "", gb = (nodes.get(to) || {}).group || "";
    if (!ga.startsWith("room:") || !gb.startsWith("room:") || ga === gb) return "";
    return [ga, gb].sort().join("|");
  }

  /* ---- flows */
  function clearFlows() {
    flushChunks();
    for (const a of anims) a.cancel();
    anims.clear();
    for (const t of timers) clearTimeout(t);
    timers.clear();
    flowG.replaceChildren();
    dotSvg.replaceChildren(markG);
    pillLayer.replaceChildren();
    for (const n of nodes.values()) n.node.classList.remove("is-hit");
  }

  function hit(id) {
    const n = nodes.get(id);
    if (!n) return;
    n.node.classList.add("is-hit");
    clearTimeout(n.hitT);
    n.hitT = setTimeout(() => n.node.classList.remove("is-hit"), 1400);
  }

  function obstacles() {
    const out = [];
    if (!L) return out;
    for (const n of nodes.values()) {
      const b = L.nodes[n.id];
      if (b && !n.node.hidden) out.push({ x: b.x, y: b.y, w: b.w, h: b.lab === "b" ? L.T + 5 + L.f.nl + L.f.sl : L.T });
    }
    for (const [gid, g] of groupEls) {
      const b = L.groups[gid];
      if (b && !g.hidden) out.push(b.legend ? { x: b.x + 4, y: b.y - 10, w: Math.min(b.w - 8, 240), h: 20 } : { x: b.x + 4, y: b.y, w: Math.min(b.w - 8, 240), h: L.f.gh });
    }
    return out;
  }

  const placedPills = [];

  function placePill(path, len, label, prefer, rects) {
    const w = Math.min(300, label.length * 7.6 + 34);
    const h = 26;
    let best = null;
    const live = placedPills.filter((p) => p.until > performance.now());
    placedPills.length = 0;
    placedPills.push(...live);
    for (const t of prefer) {
      const pt = path.getPointAtLength(len * t);
      for (const dy of [0, -h - 4, h + 4, -2 * h - 8, 2 * h + 8]) {
        const box = { x: pt.x - w / 2, y: pt.y + dy - h / 2, w, h };
        let score = Math.abs(dy) / h * 0.08;
        for (const r of rects) score += (overlap(box, r) / (w * h)) * 2;
        for (const q of live) score += (overlap(box, q) / (w * h)) * 3;
        if (box.x < 0 || box.x + w > (L ? L.width || root.clientWidth : 9999)) score += 1;
        if (!best || score < best.score - 0.02) best = { score, x: pt.x, y: pt.y + dy, box };
        if (score === 0) break;
      }
      if (best && best.score === 0) break;
    }
    return best;
  }

  /**
   * Animate messages. Waves play one after the other; inside a wave every message starts together and a
   * message to several receivers sends one dot per receiver along its route.
   */
  function play(messages, o = {}) {
    if (!L) {
      if (o.onDone) o.onDone();
      return null;
    }
    const instant = !!o.instant || prefersReducedMotion();
    const rects = obstacles();
    // the biggest bulk transfers only
    const bulk = messages.filter((m) => BULK.has(m.mk)).sort((a, b) => (b.n || 0) - (a.n || 0));
    const bulkShown = new Set(bulk.slice(0, 14));
    const bulkPills = new Set(bulk.slice(0, 3));
    messages = messages.filter((m) => !BULK.has(m.mk) || bulkShown.has(m));
    // many senders, one receiver, one answer (12 machines say "sẵn sàng"): one label "sẵn sàng ×12"
    const groupKey = (m) => `${m.mk}|${m.label}|${(m.to || []).join(",")}|${m.w}`;
    const groupN = new Map();
    for (const m of messages) groupN.set(groupKey(m), (groupN.get(groupKey(m)) || 0) + 1);
    const groupSeen = new Map();

    const entries = [];
    for (const m of messages) {
      const kind = flowKind(m.mk);
      const color = FLOW_VAR[kind];
      const legs = [];
      for (const to of m.to || []) {
        const pts = route(m.from, to);
        if (!pts || pts.length < 2) continue;
        const d = pathD(pts);
        const path = SVG("path", { class: "dg-fp", d, style: `stroke: ${color}` });
        flowG.append(path);
        const len = path.getTotalLength() || 1;
        path.style.strokeDasharray = `${len} ${len}`;
        path.style.strokeDashoffset = instant ? "0" : String(len);
        path.style.opacity = "0.85";
        const dot = SVG("circle", { class: "dg-dot", r: "6", cx: pts[0].x, cy: pts[0].y, style: `fill: ${color}`, opacity: "0" });
        dotSvg.append(dot);
        legs.push({ to, path, dot, len, arrived: false, D: Math.max(900, Math.min(2600, 620 + len * 1.5)) });
      }
      if (!legs.length) continue;
      let label = m.label || "";
      let showPill = !!label && (!BULK.has(m.mk) || bulkPills.has(m));
      const gk = groupKey(m);
      const gn = groupN.get(gk) || 0;
      let many = false;
      if (showPill && gn >= 3) {
        const i = groupSeen.get(gk) || 0;
        groupSeen.set(gk, i + 1);
        if (i === Math.floor((gn - 1) / 2)) { label = `${label} ×${gn}`; many = true; } else showPill = false;
      }
      entries.push({ m, legs, label: showPill ? label : "", many, kind, w: m.w || 0, pill: null });
    }
    // wave timing
    const waves = [...new Set(entries.map((e) => e.w))].sort((a, b) => a - b);
    let t = 0;
    for (const w of waves) {
      const inWave = entries.filter((e) => e.w === w);
      let longest = 0;
      inWave.forEach((e, i) => {
        e.start = t + (BULK.has(e.m.mk) ? Math.min(400, i * 50) : Math.min(200, i * 25));
        longest = Math.max(longest, ...e.legs.map((l) => l.D + (e.start - t)));
      });
      t += longest + 180;
    }
    const total = Math.max(0, t - 180);
    // labels: on the middle receiver's route, early for one-to-many, late for many-to-one
    for (const e of entries) {
      if (!e.label) continue;
      const leg = e.legs[Math.floor((e.legs.length - 1) / 2)];
      const prefer = e.many ? [0.72, 0.6, 0.82, 0.5] : e.legs.length > 1 ? [0.3, 0.4, 0.22, 0.5] : [0.5, 0.4, 0.6, 0.3, 0.7];
      const best = placePill(leg.path, leg.len, e.label, prefer, rects);
      // a minor label that would cover a node or another label is left out (its dot still travels)
      if (!best || (!KEY_LABELS.has(e.m.mk) && best.score > 0.25)) continue;
      e.pill = el("div", { class: "dg-pill", style: { left: `${best.x.toFixed(1)}px`, top: `${best.y.toFixed(1)}px` } },
        el("i", { style: { background: pillTone(e.m.mk, e.kind) } }), e.label);
      pillLayer.append(e.pill);
      const end = e.start + Math.max(...e.legs.map((l) => l.D));
      placedPills.push(Object.assign({}, best.box, { until: performance.now() + (instant ? 2200 : end + 1800) }));
    }

    let raf = 0;
    let t0 = 0;
    let stopped = false;
    const fadeOut = (e, delay) => {
      later(() => {
        for (const l of e.legs) l.path.classList.add("is-out");
        if (e.pill) e.pill.classList.remove("is-on");
      }, delay);
      later(() => {
        for (const l of e.legs) { l.path.remove(); l.dot.remove(); }
        if (e.pill) e.pill.remove();
      }, delay + 800);
    };
    const depart = (e) => {
      if (e.departed) return;
      e.departed = true;
      if (e.pill) e.pill.classList.add("is-on");
    };
    const arrive = (e, l) => {
      if (l.arrived) return;
      l.arrived = true;
      l.path.style.strokeDashoffset = "0";
      l.dot.setAttribute("opacity", "0");
      hit(l.to);
      if (e.legs.every((x) => x.arrived)) fadeOut(e, 1500);
    };
    const ctl = {
      finish() {
        if (stopped) return;
        for (const e of entries) {
          depart(e);
          for (const l of e.legs) arrive(e, l);
        }
        done();
      },
      cancel() {
        stopped = true;
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        anims.delete(ctl);
      },
      get duration() { return total; },
    };
    const done = () => {
      if (stopped) return;
      stopped = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      anims.delete(ctl);
      if (o.onDone) o.onDone();
    };
    const frame = (now) => {
      raf = 0;
      if (stopped) return;
      if (!t0) t0 = now;
      const el2 = now - t0;
      for (const e of entries) {
        if (el2 < e.start) continue;
        depart(e);
        for (const l of e.legs) {
          if (l.arrived) continue;
          const p = Math.min(1, (el2 - e.start) / l.D);
          if (p >= 1) { arrive(e, l); continue; }
          const q = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
          l.path.style.strokeDashoffset = String(l.len * (1 - q));
          const pt = l.path.getPointAtLength(l.len * q);
          l.dot.setAttribute("cx", pt.x.toFixed(1));
          l.dot.setAttribute("cy", pt.y.toFixed(1));
          l.dot.setAttribute("opacity", "1");
        }
      }
      if (el2 >= total && entries.every((e) => e.legs.every((l) => l.arrived))) {
        done();
        return;
      }
      raf = requestAnimationFrame(frame);
    };
    anims.add(ctl);
    if (!entries.length) {
      done();
    } else if (instant) {
      // reduced motion: the routes and labels appear at once, stay a moment, then fade
      for (const e of entries) {
        depart(e);
        for (const l of e.legs) { l.arrived = true; hit(l.to); }
        fadeOut(e, 2200);
      }
      later(done, 1200);
    } else {
      raf = requestAnimationFrame(frame);
    }
    return ctl;
  }

  /* ---- the cards' column (wide): its whole height, so a card that grows (the event list) scrolls inside it */
  function placeDock() {
    if (!dockNode) return;
    const b = L && L.slot;
    if (b) {
      if (dockNode.parentNode !== canvas) canvas.append(dockNode);
      dockNode.classList.add("dg-dock");
      Object.assign(dockNode.style, { left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, height: `${b.h}px`, maxHeight: `${b.h}px` });
    } else {
      dockNode.classList.remove("dg-dock");
      Object.assign(dockNode.style, { left: "", top: "", width: "", height: "", maxHeight: "" });
    }
    if (onDock) onDock(!!b);
  }
  /** Would the slot exist if the canvas were extraH taller (the docked node, placed below, takes that much)? */
  function wouldDock(extraH) {
    if (!topo) return false;
    const L2 = computeLayout(topo, Math.max(320, root.clientWidth), Math.max(260, root.clientHeight + (extraH || 0)));
    return !!(L2 && L2.slot);
  }
  function dock(node, cb) {
    dockNode = node;
    onDock = cb || null;
    if (L) placeDock();
  }

  /* ---- chunk blocks: one numbered block per hop. A hop the server reports in progress (frame.transfers) follows
   *      the real transfer; any other hop is queued and drawn after the fact, causally (a hop out of a machine
   *      waits for the chunk). A block can be clicked (or Enter) to ask for its chunk's journey (opts.onChunk). */
  const LAND_MS = 420;    // a transfer block's last stretch once its chunk is stored
  const GONE_MS = 2500;   // a transfer that vanished with no stored chunk this long ago was dropped
  const MIN_HOP_S = 0.9;  // the shortest a followed hop takes on screen
  const STALE_S = 20;     // a hop this far past its estimated end with nothing stored is taken off the diagram
  const cq = [];          // queued jobs
  const cfly = [];        // blocks in flight
  const live = new Map(); // transfer id → a block following that transfer
  const stale = new Set(); // transfer ids taken off as stale (not drawn again while the server lists them)
  const inbound = new Map(); // "<node>:<idx>" → hops not yet landed there
  let clock = { t: 0, at: 0 };  // the frame clock (seconds) at a performance.now()
  let craf = 0;
  let lastLaunch = 0;
  let landCb = null;
  let relayOn = false;
  let hotKey = "";
  const stacks = new Map(); // sender → its stack of waiting blocks
  let focus = null;         // the block the narration names
  let narrKey = "";
  let sel = null;           // the chunk whose journey is shown: { idx, version }
  let replayOn = false;     // "Mô phỏng": blocks come from a recorded run (replayDraw), not from the fleet
  const rtiles = new Map(); // replay key → block

  const inKey = (node, idx) => `${node}:${idx}`;
  function addInbound(job) {
    const k = inKey(job.dst, job.idx);
    inbound.set(k, (inbound.get(k) || 0) + 1);
  }
  function dropInbound(job) {
    const k = inKey(job.dst, job.idx);
    const n = (inbound.get(k) || 0) - 1;
    if (n > 0) inbound.set(k, n); else inbound.delete(k);
  }
  function landChunk(job) {
    dropInbound(job);
    hit(job.dst);
    if (landCb) { try { landCb(job); } catch (err) { console.error(err); } }
  }

  /** "32 KB", "3,1 MB". */
  function sizeWord(b) {
    if (!(b > 0)) return "0";
    if (b < 1048576) return `${Math.round(b / 1024)} KB`;
    return `${String(Math.round((b / 1048576) * 10) / 10).replace(".", ",")} MB`;
  }

  /** Does a hop carry the selected chunk? */
  function matches(job) {
    if (!sel || !job || job.idx === null || job.idx === undefined) return false;
    if (Number(job.idx) !== Number(sel.idx)) return false;
    return !sel.version || !job.version || Number(job.version) === Number(sel.version);
  }

  function pick(job) {
    if (!opts.onChunk || job.idx === null || job.idx === undefined) return;
    try {
      opts.onChunk({ idx: job.idx, version: job.version ?? null, src: job.src, dst: job.dst, kind: job.kind });
    } catch (err) { console.error(err); }
  }

  /** Make a block a button: click or Enter / Space asks for its chunk's journey. */
  function pickable(node, job, label) {
    node.setAttribute("tabindex", "0");
    node.setAttribute("role", "button");
    node.setAttribute("aria-label", label);
    node.addEventListener("click", (e) => { e.stopPropagation(); pick(job); });
    node.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(job); }
    });
  }

  /** The block, its trail (drawn as it moves) and optionally the dotted route it will take. */
  function buildTile(job, pts, o = {}) {
    const kind = CHUNK_COLOR[job.kind] ? job.kind : "peer";
    const color = CHUNK_COLOR[kind];
    const cross = kind === "cross";
    const d = pathD(pts);
    const guide = o.guide ? SVG("path", { class: "dg-cguide", d, style: `stroke: ${color}` }) : null;
    if (guide) trailG.append(guide);
    const trail = SVG("path", { class: `dg-ctrail${cross ? " is-cross" : ""}`, d, style: `stroke: ${color}` });
    trailG.append(trail);
    const len = trail.getTotalLength() || 1;
    trail.style.strokeDasharray = `${len} ${len}`;
    trail.style.strokeDashoffset = String(len);
    const label = job.idx === null || job.idx === undefined ? "" : String(job.idx);
    const tile = packet(label, color, cross ? "lg" : "md");
    tile.setAttribute("transform", `translate(${pts[0].x} ${pts[0].y})`);
    const who = (id) => (id === ((topo && topo.publisher) || "publisher") ? "người phát hành" : id);
    if (label) pickable(tile, job, `Khối ${label}, ${HOP_WORD[kind]}: ${who(job.src)} tới ${job.dst}. Xem hành trình`);
    // bytes so far ("31 KB/64 KB") on the hops between buildings only, above the block: inside a ring the
    // machines' own rings tell it
    const note = o.note && (kind === "cross" || kind === "origin") ? SVG("text", { class: "dg-pk-note", x: 0, y: tile._top - 5 }) : null;
    if (note) tile.append(note);
    if (sel && !matches(job)) { tile.classList.add("is-faded"); trail.classList.add("is-faded"); }
    tileSvg.append(tile);
    return { trail, guide, tile, len, cross, note, rk: cross ? relayKey(job.src, job.dst) : "" };
  }

  /** A block that has arrived shrinks and fades into the receiver (~300 ms); reduced motion: it just goes. */
  function sink(tile) {
    if (!tile || !tile.isConnected) return;
    tile.removeAttribute("tabindex");
    if (prefersReducedMotion()) { tile.remove(); return; }
    tile.classList.add("is-sink");
    later(() => tile.remove(), SINK_MS + 40);
  }

  function flushChunks() {
    for (const f of cfly) { f.tile.remove(); f.trail.remove(); }
    for (const f of cfly) landChunk(f.job);
    cfly.length = 0;
    for (const j of cq.splice(0)) landChunk(j);
    // blocks that follow a transfer come back with the next frame (their place is read from the clock)
    for (const r of live.values()) { r.tile.remove(); r.trail.remove(); if (r.guide) r.guide.remove(); }
    for (const r of live.values()) if (r.state === "land") landChunk(r.landJob);
    live.clear();
    rtiles.clear();
    inbound.clear();
    setHot("");
    trailG.replaceChildren();
    tileSvg.replaceChildren();
    stacks.clear();
    focus = null;
    narrate(null);
    if (craf) cancelAnimationFrame(craf);
    craf = 0;
  }

  function kick() {
    if (!craf && (cq.length || cfly.length || live.size)) craf = requestAnimationFrame(chunkTick);
  }

  function sendChunks(jobs, o = {}) {
    if (o.onLand) landCb = o.onLand;
    // in "Mô phỏng" the fleet's hops are not drawn: they land at once (the matrix still fills)
    const instant = prefersReducedMotion() || document.hidden || !L || replayOn;
    for (const job of jobs) {
      // the block of this hop is already on screen, following the transfer: it lands now
      const r = job.id ? live.get(job.id) : null;
      if (r && r.state !== "land") {
        if (instant) { endLive(r); landChunk(job); continue; }
        r.state = "land";
        r.landJob = job;
        r.l0 = performance.now();
        r.from = r.shown;
        continue;
      }
      if (instant) { landChunk(job); continue; }
      job.qAt = performance.now();
      addInbound(job);
      cq.push(job);
    }
    if (instant) return;
    // a long backlog: land the oldest hops inside a room first, then anything
    if (cq.length > 160) {
      for (let i = 0; i < cq.length && cq.length > 120; ) {
        if (cq[i].kind === "peer") landChunk(cq.splice(i, 1)[0]);
        else i += 1;
      }
      while (cq.length > 160) landChunk(cq.shift());
    }
    kick();
  }

  const finite = (x) => typeof x === "number" && Number.isFinite(x);

  /** Follow the hops in progress: list [{ id, src, dst, idx, kind, t_start, t_end, bytes }] at frame time t. */
  function syncTransfers(list, t, o = {}) {
    if (o.onLand) landCb = o.onLand;
    clock = { t: Number(t) || 0, at: performance.now() };
    if (prefersReducedMotion() || document.hidden || !L || replayOn) {
      // nothing travels: the matrix fills when the chunk is stored
      for (const r of [...live.values()]) { endLive(r); if (r.state === "land") landChunk(r.landJob); else dropInbound(r.job); }
      paintStacks(new Map());
      focus = null;
      if (!replayOn) narrate(null);
      return;
    }
    const seen = new Set();
    for (const x of list || []) {
      if (!x || !x.id) continue;
      seen.add(x.id);
      if (stale.has(x.id)) continue;
      if (!live.has(x.id) && finite(x.t_end) && clock.t - x.t_end > STALE_S) { stale.add(x.id); continue; }
      let r = live.get(x.id);
      if (!r) {
        const pts = route(x.src, x.dst);
        if (!pts || pts.length < 2) continue;
        r = Object.assign({ id: x.id, job: x, state: "run", shown: 0, gone: 0, t0: null, t1: null, bytes: 0 }, buildTile(x, pts, { guide: true, note: true }));
        r.tile.classList.add("is-q");
        addInbound(x);
        live.set(x.id, r);
      }
      if (r.state !== "run") continue;
      r.gone = 0;
      const t0 = finite(x.t_start) ? x.t_start : r.t0 ?? clock.t;
      const t1 = finite(x.t_end) ? x.t_end : r.t1 ?? t0 + MIN_HOP_S;
      r.t0 = t0;
      r.t1 = Math.max(t1, t0 + MIN_HOP_S);
      r.slow = t1 - t0 >= 2;
      if (Number(x.bytes) > 0) r.bytes = Number(x.bytes);
    }
    const now = performance.now();
    for (const r of live.values()) if (r.state === "run" && !seen.has(r.id) && !r.gone) r.gone = now;
    for (const id of stale) if (!seen.has(id)) stale.delete(id);
    kick();
  }

  /** Take a followed block off the diagram (its trail fades): it sinks into the receiver, or fades out. */
  function endLive(r, fade) {
    live.delete(r.id);
    if (r.guide) { r.guide.classList.add("is-out"); later(() => r.guide.remove(), 600); }
    r.trail.classList.add("is-out");
    later(() => r.trail.remove(), r.cross ? 1800 : 950);
    if (fade) { r.tile.classList.add("is-out"); later(() => r.tile.remove(), 600); } else sink(r.tile);
  }

  function placeLive(r, s) {
    r.shown = s;
    const pt = r.trail.getPointAtLength(r.len * s);
    r.tile.setAttribute("transform", `translate(${pt.x.toFixed(1)} ${pt.y.toFixed(1)})`);
    r.trail.style.strokeDashoffset = String(r.len * (1 - s));
  }

  function setNote(r, text) {
    if (!r.note || r.noteText === text) return;
    r.noteText = text;
    r.note.textContent = text;
  }

  /** Move the followed blocks; → { moving: [{ o, job, at }], waiting: Map(sender → jobs) }. */
  function tickLive(now) {
    const tNow = clock.t + (now - clock.at) / 1000;
    const moving = [];
    const waiting = new Map();
    for (const r of [...live.values()]) {
      if (r.state === "land") {
        const k = Math.min(1, (now - r.l0) / LAND_MS);
        placeLive(r, r.from + (1 - r.from) * (1 - Math.pow(1 - k, 3)));
        setNote(r, "");
        if (k >= 1) { endLive(r); landChunk(r.landJob); }
        else moving.push({ o: r, job: r.job, at: r.movedAt || now });
        continue;
      }
      if (tNow - r.t1 > STALE_S) {
        // far past its estimate and still not stored: the server lost track of it
        stale.add(r.id);
        endLive(r, true);
        dropInbound(r.job);
        continue;
      }
      if (r.gone && now - r.gone > GONE_MS) {
        // the transfer went away and no chunk was stored: dropped or cancelled
        endLive(r, true);
        dropInbound(r.job);
        continue;
      }
      if (tNow < r.t0) {
        // waiting at the sender: in the sender's stack, the block itself stays off the diagram
        r.tile.classList.add("is-q");
        r.tile.style.display = "none";
        if (r.guide) r.guide.style.display = "none";
        if (!waiting.has(r.job.src)) waiting.set(r.job.src, []);
        waiting.get(r.job.src).push(r.job);
        setNote(r, "");
        continue;
      }
      r.tile.classList.remove("is-q");
      r.tile.style.display = "";
      if (r.guide) r.guide.style.display = "";
      if (!r.movedAt) r.movedAt = now;
      const p = (tNow - r.t0) / Math.max(0.05, r.t1 - r.t0);
      // past the estimate and still not stored: creep towards the end, never reach it
      const s = p <= 0.92 ? p : 0.92 + 0.06 * (1 - 1 / (1 + 3 * (p - 0.92)));
      placeLive(r, Math.max(r.shown, Math.max(0, s)));
      // parked: at the receiver's door, waiting for the log to say the chunk is stored (shown after the movers)
      moving.push({ o: r, job: r.job, at: r.movedAt, parked: p > 0.92 });
    }
    return { moving, waiting };
  }

  /* ---- the hop worth naming: the selected chunk's first, then a relay hop, then one from the origins, then
   *      one inside a room; the named hop stays named until it lands unless a more important one starts */
  const PRIO = { cross: 3, origin: 2, upload: 2, peer: 1 };
  const MAX_SHOWN = 4;  // blocks moving on screen at once: about what a viewer can follow (multiple-object tracking)
  const prio = (m) => (matches(m.job) ? 10 : 0) + (PRIO[m.job.kind] || 1);

  function pickFocus(moving) {
    let best = null;
    for (const m of moving) if (!best || prio(m) > prio(best) || (prio(m) === prio(best) && m.at < best.at)) best = m;
    const cur = focus ? moving.find((m) => m.o === focus) : null;
    return cur && (!best || prio(cur) >= prio(best)) ? cur : best;
  }

  function narrate(n) {
    const key = n ? JSON.stringify(n) : "";
    if (key === narrKey) return;
    narrKey = key;
    if (opts.onNarrate) { try { opts.onNarrate(n); } catch (err) { console.error(err); } }
  }

  /**
   * Hops waiting at a sender: a small stack of mini blocks beside its tile (three at most, 4 px apart, then
   * "+n"), coloured by the hop each will make; its title lists the chunks. Click or Enter: the top one's journey.
   */
  function paintStacks(waiting) {
    for (const [src, b] of stacks) if (!waiting.has(src)) { b.remove(); stacks.delete(src); }
    for (const [src, jobs] of waiting) {
      const nb = L && L.nodes[src];
      if (!nb) continue;
      const fade = !!sel && !jobs.some(matches);
      const key = `${jobs.map((j) => `${j.idx}:${j.kind}`).join(",")}|${fade}`;
      let b = stacks.get(src);
      if (b && b._k === key) continue;
      if (b) b.remove();
      const shown = jobs.slice(0, 3);
      const more = jobs.length - shown.length;
      // one line per send: the same chunk can wait for two receivers
      const sends = jobs.filter((j) => j.idx !== null && j.idx !== undefined).slice(0, 8).map((j) => `khối ${j.idx} tới ${j.dst}`);
      if (sends.length && jobs.length > sends.length) sends.push(`và ${jobs.length - sends.length} lượt nữa`);
      const words = `${jobs.length} lượt gửi đang chờ ở ${src}${sends.length ? `: ${sends.join(", ")}` : ""}`;
      // the stack's footprint: mini block 10 + 4 deep, 4 px per extra block; "+n" after it
      const S = PK.sm;
      const w = S.min + S.d + (shown.length - 1) * 4 + (more > 0 ? 6 + String(more).length * 7 + 7 : 0);
      const h = S.h + S.d + (shown.length - 1) * 4;
      b = SVG("g", { class: ["dg-qs", fade && "is-faded"] }, SVG("title", null, words),
        SVG("rect", { class: "dg-qs-ring", x: "-3", y: "-3", width: String(w + 6), height: String(h + 6), rx: "4" }));
      shown.forEach((j, i) => {
        const m = packet("", CHUNK_COLOR[j.kind] || CHUNK_COLOR.peer, "sm");
        m.setAttribute("transform", `translate(${((S.min + S.d) / 2 + i * 4).toFixed(1)} ${(h - (S.h + S.d) / 2 - i * 4).toFixed(1)})`);
        b.append(m);
      });
      if (more > 0) {
        const t = SVG("text", { class: "dg-qs-n", x: S.min + S.d + (shown.length - 1) * 4 + 5, y: h / 2 + 0.5 });
        t.textContent = `+${more}`;
        b.append(t);
      }
      const lead = jobs.find(matches) || jobs[0];
      pickable(b, lead, lead.idx !== null && lead.idx !== undefined ? `${words}. Xem hành trình khối ${lead.idx}` : words);
      // label beside the tile (room leaders, origins): under the label, clear of the room's name; label under
      // the tile: by the tile's lower-left corner, clear of the label
      const side = nb.lab === "r";
      const x = side ? nb.cx + L.T / 2 + LG - 3 : nb.cx - L.T / 2 + 6 - w;
      const y = side ? nb.cy + L.T / 2 + 6 - h / 2 : nb.cy + L.T / 2 - 4 - h / 2;
      b.setAttribute("transform", `translate(${x.toFixed(1)} ${y.toFixed(1)})`);
      b._k = key;
      tileSvg.append(b);
      stacks.set(src, b);
    }
  }

  function paintFocus(moving, waiting) {
    const fm = pickFocus(moving);
    focus = fm ? fm.o : null;
    const top = fm ? prio(fm) : 0;
    // the named block, then the most important others, earliest first; the rest wait off screen
    const order = moving.slice().sort((a, b) => Number(b.o === focus) - Number(a.o === focus)
      || Number(!!a.parked) - Number(!!b.parked) || prio(b) - prio(a) || a.at - b.at);
    const shown = new Set(order.slice(0, MAX_SHOWN).map((m) => m.o));
    for (const m of moving) {
      // a chunk is selected: every other block and trail steps back to about a quarter; else the lesser hops
      // moving next to the named one are dimmed
      const fade = !!sel && !matches(m.job);
      const dim = !sel && !!fm && prio(m) < top;
      m.o.tile.classList.toggle("is-faded", fade);
      m.o.trail.classList.toggle("is-faded", fade);
      m.o.tile.classList.toggle("is-dim", dim);
      m.o.trail.classList.toggle("is-dim", dim);
      const over = !sel && !shown.has(m.o);
      m.o.tile.classList.toggle("is-over", over);
      m.o.trail.classList.toggle("is-over", over);
      if (m.o.guide) m.o.guide.style.display = (m.o === focus || !dim) && !fade && !over ? "" : "none";
    }
    // the byte counter: on the named hop only, so counters never pile up
    let done = null, bytes = null;
    for (const r of live.values()) {
      if (r === focus && r.state === "run" && r.slow && r.bytes) {
        done = r.bytes * Math.min(1, r.shown);
        bytes = r.bytes;
        setNote(r, `${sizeWord(done)}/${sizeWord(bytes)}`);
      } else setNote(r, "");
    }
    let nWait = 0;
    for (const jobs of waiting.values()) nWait += jobs.length;
    if (!fm) { narrate(nWait ? { waiting: nWait } : null); return; }
    const j = fm.job;
    // the counter moves in steps (1/32 of the chunk, at least 1 KB) so the line does not churn every frame
    const q = bytes ? Math.max(1024, bytes / 32) : 1;
    const step = (b) => (b === null ? null : Math.round(b / q) * q);
    narrate({ idx: j.idx ?? null, version: j.version ?? null, src: j.src, dst: j.dst, kind: CHUNK_COLOR[j.kind] ? j.kind : "peer",
      done: step(done), bytes, others: moving.length - 1, waiting: nWait });
  }

  function setHot(k) {
    if (k === hotKey) return;
    hotKey = k;
    const on = new Set(k ? k.split(",") : []);
    for (const p of relayG.children) p.classList.toggle("is-hot", on.has(p.dataset.k));
  }

  function launchChunk(job, now) {
    const pts = route(job.src, job.dst);
    if (!pts || pts.length < 2) { landChunk(job); return; }
    const t = buildTile(job, pts);
    const D = t.cross ? Math.max(1400, Math.min(2200, 900 + t.len)) : job.kind === "peer" || !CHUNK_COLOR[job.kind] ? Math.max(900, Math.min(1300, 650 + t.len * 1.4)) : Math.max(950, Math.min(1700, 550 + t.len));
    cfly.push(Object.assign(t, { job, t0: now, D }));
  }

  function ready(job, now) {
    if (job.kind === "origin" || job.kind === "upload") return true;
    // the source must hold the chunk first (its own inbound hop has landed), unless it waited too long
    return !inbound.has(inKey(job.src, job.idx)) || now - job.qAt > 4000;
  }

  function chunkTick(now) {
    craf = 0;
    if (!L) return;
    const backlog = cq.length;
    const gap = backlog > 60 ? 50 : backlog > 20 ? 110 : 200;
    const cap = backlog > 60 ? 22 : 16;
    if (now - lastLaunch >= gap) {
      for (let i = 0; i < cq.length && cfly.length < cap; i++) {
        const job = cq[i];
        if (!ready(job, now)) continue;
        cq.splice(i, 1);
        lastLaunch = now;
        launchChunk(job, now);
        break;  // one launch per gap keeps a burst readable
      }
    }
    for (let i = cfly.length - 1; i >= 0; i--) {
      const f = cfly[i];
      const k = Math.min(1, (now - f.t0) / f.D);
      const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      const pt = f.trail.getPointAtLength(f.len * e);
      f.tile.setAttribute("transform", `translate(${pt.x.toFixed(1)} ${pt.y.toFixed(1)})`);
      f.trail.style.strokeDashoffset = String(f.len * (1 - e));
      if (k >= 1) {
        cfly.splice(i, 1);
        sink(f.tile);
        f.trail.classList.add("is-out");
        later(() => f.trail.remove(), f.cross ? 1800 : 950);
        landChunk(f.job);
      }
    }
    const { moving, waiting } = tickLive(now);
    for (const f of cfly) moving.push({ o: f, job: f.job, at: f.t0 });
    paintStacks(waiting);
    paintFocus(moving, waiting);
    // the relay arcs a chunk is crossing right now glow
    const hot = new Set();
    for (const f of cfly) if (f.rk) hot.add(f.rk);
    const tNow = clock.t + (now - clock.at) / 1000;
    for (const r of live.values()) if (r.rk && (r.state === "land" || tNow >= r.t0)) hot.add(r.rk);
    setHot([...hot].sort().join(","));
    kick();
  }

  function setRelay(on) {
    relayOn = !!on;
    root.classList.toggle("is-relay", relayOn);
  }

  /* ---- a chunk's journey: while a chunk is selected every other block steps back, and each hop it made is drawn
   *      along the route its block used, in the hop's colour, with its step number at the middle */
  let journey = null;
  let hlStep = null;

  function selectChunk(s) {
    sel = s && s.idx !== null && s.idx !== undefined ? { idx: Number(s.idx), version: s.version ? Number(s.version) : null } : null;
    root.classList.toggle("has-sel", !!sel);
    for (const b of stacks.values()) b._k = "";  // repainted with the next tick
    const all = [...cfly, ...live.values(), ...rtiles.values()];
    for (const o of all) {
      const fade = !!sel && !matches(o.job);
      o.tile.classList.toggle("is-faded", fade);
      o.trail.classList.toggle("is-faded", fade);
      if (sel) { o.tile.classList.remove("is-dim"); o.trail.classList.remove("is-dim"); }
    }
    if (!sel) showJourney(null);
    kick();
  }

  /** hops [{ step, src, dst, kind: origin | cross | peer | upload, state: done | moving | waiting }] (node ids), or null. */
  function showJourney(hops) {
    journey = hops && hops.length ? hops : null;
    drawJourney();
  }

  function drawJourney() {
    journeyG.replaceChildren();
    markG.replaceChildren();
    root.classList.toggle("has-journey", !!journey);
    if (!journey || !L) return;
    const placed = [];
    for (const h of journey) {
      const pts = route(h.src, h.dst);
      if (!pts || pts.length < 2) continue;
      const kind = CHUNK_COLOR[h.kind] ? h.kind : "peer";
      const color = CHUNK_COLOR[kind];
      const state = h.state === "moving" || h.state === "waiting" ? h.state : "done";
      const path = SVG("path", { class: `dg-jr is-${state}${kind === "cross" ? " is-cross" : ""}`, d: pathD(pts), style: `stroke: ${color}`, "data-step": String(h.step) });
      journeyG.append(path);
      const len = path.getTotalLength() || 1;
      // the step number at the middle of the hop, moved along it when another number sits there
      let at = null;
      for (const t of [0.5, 0.38, 0.62, 0.28, 0.72, 0.2, 0.8]) {
        const pt = path.getPointAtLength(len * t);
        if (!at) at = pt;
        if (!placed.some((q) => Math.hypot(q.x - pt.x, q.y - pt.y) < 20)) { at = pt; break; }
      }
      placed.push(at);
      const num = SVG("text");
      num.textContent = String(h.step);
      markG.append(SVG("g", { class: `dg-jm is-${state}`, "data-step": String(h.step), transform: `translate(${at.x.toFixed(1)} ${at.y.toFixed(1)})`, style: `--c: ${color}` },
        SVG("circle", { r: "9" }), num));
    }
    applyHl();
  }

  /** Bring one step of the journey forward (hovering its row in the timeline); null: all steps alike. */
  function highlightHop(step) {
    hlStep = step === null || step === undefined ? null : String(step);
    applyHl();
  }
  function applyHl() {
    for (const n of [...journeyG.children, ...markG.children]) {
      const on = hlStep !== null && n.getAttribute("data-step") === hlStep;
      n.classList.toggle("is-hl", on);
      n.classList.toggle("is-low", hlStep !== null && !on);
    }
  }

  /* ---- "Mô phỏng": the blocks of a recorded run, placed by the caller's replay clock */
  function setReplay(on) {
    on = !!on;
    if (on === replayOn) return;
    replayOn = on;
    flushChunks();  // the live blocks go (their hops land), or the replay's
    root.classList.toggle("is-replay", on);
  }

  /** items [{ key, src, dst, kind, idx, version, p (0..1), cur }]: one block per item at p along its route; blocks
   *  no longer listed sink into their receiver (or just go, if they had not got there). */
  function replayDraw(items) {
    if (!L || !replayOn) return;
    const seen = new Set();
    const hot = new Set();
    for (const it of items || []) {
      let r = rtiles.get(it.key);
      if (!r) {
        const pts = route(it.src, it.dst);
        if (!pts || pts.length < 2) continue;
        r = Object.assign({ key: it.key, job: it, shown: 0 }, buildTile(it, pts));
        rtiles.set(it.key, r);
      }
      seen.add(it.key);
      r.job = it;
      const s = Math.max(0, Math.min(1, Number(it.p) || 0));
      placeLive(r, s);
      r.tile.classList.toggle("is-cur", !!it.cur);
      const fade = !!sel && !matches(it);
      r.tile.classList.toggle("is-faded", fade);
      r.trail.classList.toggle("is-faded", fade);
      if (r.rk && s > 0 && s < 1) hot.add(r.rk);
    }
    for (const [k, r] of rtiles) {
      if (seen.has(k)) continue;
      rtiles.delete(k);
      if (r.shown >= 0.85) sink(r.tile); else r.tile.remove();
      r.trail.classList.add("is-out");
      later(() => r.trail.remove(), r.cross ? 1200 : 800);
    }
    setHot([...hot].sort().join(","));
  }

  return {
    root,
    setTopology,
    relayout,
    paint,
    play,
    sendChunks,
    syncTransfers,
    setRelay,
    selectChunk,
    showJourney,
    highlightHop,
    spotlight,
    setReplay,
    replayDraw,
    flash(ids) { for (const id of ids || []) hit(id); },
    dock,
    wouldDock,
    get chunksBusy() { return cq.length + cfly.length + live.size; },
    setSelected,
    clearFlows,
    has: (id) => nodes.has(id),
    destroy() {
      clearFlows();
      root.remove();
    },
  };
}

/* ----------------------------------------------------------------- legend */

/** The small key under the diagram: version dots, the moving chunk blocks by the hop they make, flow colours
 *  (opts.relay, opts.apps, opts.watch: "Quan sát" is on the diagram). */
export function legend(currentVersion, versionColor, opts = {}) {
  const item = (mark, text) => el("span", { class: "dg-lg" }, mark, text);
  const sep = () => el("span", { class: "dg-lg-sep", "aria-hidden": "true" });
  const chip = (c) => blockSwatch(c);
  return [
    item(el("i", { class: "dg-lg-dot", style: { "--c": versionColor(currentVersion) } }), currentVersion ? `v${currentVersion} hiện hành` : "Bản hiện hành"),
    item(el("i", { class: "dg-lg-dot", style: { "--c": "var(--text-3)" } }), "Bản khác"),
    item(el("span", { style: { color: "var(--text)", display: "inline-flex" } }, glyph("crown", 14)), "Trưởng"),
    sep(),
    item(chip("var(--cat-people)"), "Khối tải lên"),
    item(chip("var(--cat-storage)"), "Kho gốc → trưởng phòng"),
    item(chip("var(--cat-network)"), "Trưởng phòng → trưởng phòng"),
    item(chip("var(--cat-compute)"), "Trong phòng"),
    item(blockSwatch("var(--text-3)", 3, ["var(--cat-compute)", "var(--cat-network)", "var(--cat-storage)"]), "Đang chờ gửi"),
    sep(),
    item(el("i", { class: "dg-lg-line", style: { "--c": "var(--dg-req)" } }), "Câu hỏi"),
    item(el("i", { class: "dg-lg-line is-ctl", style: { "--c": "var(--dg-ctl)" } }), "Raft, điều khiển"),
    // the watch's alert travels in the revocation colour
    item(el("i", { class: "dg-lg-line", style: { "--c": "var(--dg-rev)" } }), opts.watch ? "Thu hồi, cảnh báo" : "Thu hồi"),
    opts.relay ? item(el("i", { class: "dg-lg-line is-relay", style: { "--c": "var(--cat-network)" } }), "Relay liên phòng: bật") : null,
    opts.apps ? sep() : null,
    opts.apps ? item(nodeIcon("app", 14), opts.apps) : null,
  ].filter(Boolean);
}

/**
 * The legend's line about the machines that run the assistant, from the spec (frame.peers[].app), never
 * typed in: live "12 máy dùng chung 1 tiến trình llama (giả lập)" (every app host asks the one llama.cpp
 * server, standing in for a model on each machine); sim "Mọi máy chạy trợ lý" when every machine does, else
 * the hosts ("Máy chạy trợ lý: A4, B4, C4").
 */
export function appsLine(f) {
  const peers = (f && f.peers) || [];
  const hosts = peers.filter((p) => p.app).map((p) => p.id);
  if (!hosts.length) return "";
  if (f.mode === "live") return `${hosts.length} máy dùng chung 1 tiến trình llama (giả lập)`;
  if (hosts.length === peers.length) return `Mọi máy chạy trợ lý (${hosts.length})`;
  return `Máy chạy trợ lý: ${hosts.join(", ")}`;
}
