/**
 * Node glyphs of the FleetCast architecture diagram (original line drawings, 24 × 24 grid).
 *
 *   nodeIcon(kind, size = 40)  → <svg> tile: a rounded square filled with the kind's category colour and a
 *                                white line glyph (for the diagram, the version lanes, legends)
 *   glyph(kind, size = 16)     → <svg> line glyph only, in currentColor (group headers, small labels)
 *   CATEGORY[kind]             → the CSS colour of a kind's category (var(--cat-…) with a fallback)
 *
 * Kinds: operator, origin, validator, judge, gateway, machine, app, customer, room, monitor (the post-release
 * monitor), telegram (the bot that brings its alert to a person), reviewer (that person, who decides).
 */

const SVG_NS = "http://www.w3.org/2000/svg";

/** Category colours (tokens from css/app.css; the hex values are fallbacks only). */
export const CATEGORY = Object.freeze({
  storage: "var(--cat-storage, #2659C9)",
  compute: "var(--cat-compute, #C46A12)",
  app: "var(--cat-app, #9A5B00)",
  network: "var(--cat-network, #6B46C1)",
  gate: "var(--cat-gate, #B4233C)",
  people: "var(--cat-people, #23805A)",
});

const KIND_CATEGORY = {
  operator: "people", customer: "people", origin: "storage", machine: "compute", room: "compute",
  app: "app", gateway: "network", validator: "gate", judge: "gate",
  // the monitor checks answers after a release, as the validator does before it; the bot is the way to a person
  monitor: "gate", telegram: "people", reviewer: "people",
};

/** Line drawings on a 24 grid (stroke only). */
const PATHS = {
  // a tray with an arrow going up: someone publishing a package
  operator: '<path d="M12 15.5V4M7.5 8.5 12 4l4.5 4.5"/><path d="M4 14v4.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V14"/>',
  // a database cylinder: the replicated store
  origin: '<ellipse cx="12" cy="5.5" rx="7.5" ry="2.75"/><path d="M4.5 5.5v13c0 1.52 3.36 2.75 7.5 2.75s7.5-1.23 7.5-2.75v-13"/><path d="M4.5 12c0 1.52 3.36 2.75 7.5 2.75s7.5-1.23 7.5-2.75"/>',
  // a shield with a check: the quality gate
  validator: '<path d="M12 2.8 19.5 6v5.5c0 4.6-3.1 8.4-7.5 10-4.4-1.6-7.5-5.4-7.5-10V6z"/><path d="m8.6 12 2.4 2.4 4.4-4.6"/>',
  // a rosette: the one who scores
  judge: '<circle cx="12" cy="9.5" r="6"/><path d="m9.4 9.7 1.8 1.8 3.4-3.6"/><path d="M8.6 14.5 7 21.5l5-2.6 5 2.6-1.6-7"/>',
  // a round router with two opposite arrows
  gateway: '<circle cx="12" cy="12" r="9"/><path d="M7 9.8h9.6M14.2 7.4l2.4 2.4-2.4 2.4"/><path d="M17 14.2H7.4M9.8 11.8l-2.4 2.4 2.4 2.4"/>',
  // a chip with pins: a machine
  machine: '<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/><path d="M9.5 2.5V6M14.5 2.5V6M9.5 18v3.5M14.5 18v3.5M2.5 9.5H6M2.5 14.5H6M18 9.5h3.5M18 14.5h3.5"/>',
  // a window with a spark: the machine that runs the assistant
  app: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 8.5h18"/><path d="M12 11l1.2 2.6 2.6 1.2-2.6 1.2L12 18.6 10.8 16l-2.6-1.2 2.6-1.2z"/>',
  // a person
  customer: '<circle cx="12" cy="8" r="4"/><path d="M4.5 21c.7-4.1 3.7-6.5 7.5-6.5s6.8 2.4 7.5 6.5"/>',
  // an open eye: the monitor that keeps watching the answers after a release
  monitor: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
  // a paper plane: a message sent to the person on call
  telegram: '<path d="M21 3.5 3 10.6l6.6 2.8L12.4 20z"/><path d="M21 3.5 9.6 13.4"/>',
  // a person with a tick: the one on duty who approves (or refuses) what the alert suggests
  reviewer: '<circle cx="10" cy="8" r="4"/><path d="M3 21c.7-4.1 3.4-6.5 7-6.5 1.6 0 3 .4 4.1 1.2"/><path d="m15 18.5 2 2 4-4.2"/>',
  // four boxes: a room of machines
  room: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
  // small marks used on tiles and in legends
  crown: '<path d="M4 17.5 3 7.5l5 4 4-6.5 4 6.5 5-4-1 10z"/>',
  slash: '<path d="M5 19 19 5"/>',
};

export const KINDS = Object.freeze(Object.keys(KIND_CATEGORY));

export function categoryOf(kind) {
  return CATEGORY[KIND_CATEGORY[kind] || "compute"];
}

function build(markup, size, attrs) {
  const tpl = document.createElementNS(SVG_NS, "svg");
  tpl.setAttribute("viewBox", "0 0 24 24");
  tpl.setAttribute("width", String(size));
  tpl.setAttribute("height", String(size));
  tpl.setAttribute("aria-hidden", "true");
  tpl.setAttribute("focusable", "false");
  for (const [k, v] of Object.entries(attrs || {})) tpl.setAttribute(k, v);
  tpl.innerHTML = markup;
  return tpl;
}

/** The kind's glyph alone (stroke = currentColor). */
export function glyph(kind, size = 16) {
  return build(PATHS[kind] || PATHS.machine, size, {
    class: "fc-glyph", fill: "none", stroke: "currentColor", "stroke-width": "1.8",
    "stroke-linecap": "round", "stroke-linejoin": "round",
  });
}

/** A category tile: rounded square in the category colour with the white glyph inside. */
export function nodeIcon(kind, size = 40) {
  const fill = categoryOf(kind);
  const inner = PATHS[kind] || PATHS.machine;
  const markup =
    `<rect x="0" y="0" width="24" height="24" rx="5.5" style="fill: ${fill}"/>` +
    `<g transform="translate(4.6 4.6) scale(0.6167)" fill="none" style="stroke: var(--on-cat, #fff)" stroke-width="1.9" ` +
    `stroke-linecap="round" stroke-linejoin="round">${inner}</g>`;
  return build(markup, size, { class: `fc-tile fc-tile--${kind}` });
}
