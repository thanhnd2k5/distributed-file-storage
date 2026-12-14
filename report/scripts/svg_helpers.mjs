/**
 * Shared SVG primitives for academic technical diagrams (monochrome-first default,
 * customizable via PALETTE or per-primitive options). Compatible with render_diagrams.mjs.
 * Built-in vector icons in ICONS are derived from Lucide Icons (https://lucide.dev, ISC License).
 */

export const PALETTE = {
  bg: "#FFFFFF",
  ink: "#000000",
  stroke: "#000000",
  strokeMuted: "#374151",
  borderLight: "#9CA3AF",
  fillTint: "#F3F4F6",
  fillStrong: "#E5E7EB",
  textMuted: "#1F2937",
};

export function esc(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function svgDoc(width, height, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" style="display:block;">
  <defs>
    <style>
      text { font-family: "Segoe UI", Arial, Helvetica, sans-serif; }
      .halo { paint-order: stroke; stroke: #FFFFFF; stroke-width: 7px; stroke-linejoin: round; }
      .halo-sm { paint-order: stroke; stroke: #FFFFFF; stroke-width: 5px; stroke-linejoin: round; }
    </style>
    <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 1.2 L 9.2 5 L 0 8.8 z" fill="${PALETTE.stroke}"/>
    </marker>
    <marker id="arrow-muted" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 1.2 L 9.2 5 L 0 8.8 z" fill="${PALETTE.strokeMuted}"/>
    </marker>
    <marker id="arrow-open" viewBox="0 0 12 12" refX="10.5" refY="6" markerWidth="9" markerHeight="9" orient="auto-start-reverse">
      <path d="M 1.5 1.5 L 10.5 6 L 1.5 10.5" fill="none" stroke="${PALETTE.strokeMuted}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
    </marker>
  </defs>
  <rect x="0" y="0" width="${width}" height="${height}" fill="${PALETTE.bg}"/>
  ${body}
</svg>`;
}

/** Build a diagram spec object ready for render_diagrams.mjs. */
export function buildSvgDiagram({ name, width, height, body, scale = 2 }) {
  return {
    name,
    width,
    scale,
    body: svgDoc(width, height, body),
  };
}

export function textLines(cx, cy, lines, {
  size = 13,
  weight = 400,
  fill = PALETTE.ink,
  lineHeight = 1.32,
  anchor = "middle",
  cls = "",
  style = "",
} = {}) {
  const arr = Array.isArray(lines) ? lines : String(lines).split("\n");
  const step = size * lineHeight;
  const startY = cy - ((arr.length - 1) * step) / 2;
  const clsAttr = cls ? ` class="${cls}"` : "";
  const styleAttr = style ? ` ${style}` : "";
  return arr
    .map((line, i) => {
      const y = (startY + i * step).toFixed(1);
      return `<text x="${cx}" y="${y}" text-anchor="${anchor}" dominant-baseline="central" font-size="${size}" font-weight="${weight}" fill="${fill}"${clsAttr}${styleAttr}>${esc(line)}</text>`;
    })
    .join("\n");
}

export function polyline(pts, {
  stroke = PALETTE.stroke,
  width = 1.6,
  dashed = false,
  markerEnd = "",
  markerStart = "",
} = {}) {
  const d = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p[0]} ${p[1]}`).join(" ");
  const dashAttr = dashed ? ' stroke-dasharray="6 4"' : "";
  const endAttr = markerEnd ? ` marker-end="url(#${markerEnd})"` : "";
  const startAttr = markerStart ? ` marker-start="url(#${markerStart})"` : "";
  return `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${width}" stroke-linejoin="round" stroke-linecap="round"${dashAttr}${startAttr}${endAttr}/>`;
}

export function drawActor(cx, cy, labelLines, {
  stroke = PALETTE.stroke,
  scale = 1,
} = {}) {
  const r = 10 * scale;
  const headCy = cy - 26 * scale;
  const neckY = headCy + r;
  const torsoEnd = neckY + 21 * scale;
  const armY = neckY + 7 * scale;
  const armSpan = 14 * scale;
  const legSpan = 12 * scale;
  const footY = torsoEnd + 16 * scale;
  const labelY = footY + 15 * scale;

  return `
  <g>
    <circle cx="${cx}" cy="${headCy}" r="${r}" fill="#FFFFFF" stroke="${stroke}" stroke-width="1.8"/>
    <line x1="${cx}" y1="${neckY}" x2="${cx}" y2="${torsoEnd}" stroke="${stroke}" stroke-width="1.8" stroke-linecap="round"/>
    <line x1="${cx - armSpan}" y1="${armY}" x2="${cx + armSpan}" y2="${armY}" stroke="${stroke}" stroke-width="1.8" stroke-linecap="round"/>
    <line x1="${cx}" y1="${torsoEnd}" x2="${cx - legSpan}" y2="${footY}" stroke="${stroke}" stroke-width="1.8" stroke-linecap="round"/>
    <line x1="${cx}" y1="${torsoEnd}" x2="${cx + legSpan}" y2="${footY}" stroke="${stroke}" stroke-width="1.8" stroke-linecap="round"/>
    ${textLines(cx, labelY, labelLines, { size: 13.5, weight: 700, fill: PALETTE.ink, lineHeight: 1.25 })}
  </g>`;
}

export function drawUseCase(cx, cy, rx, ry, labelLines, {
  fill = "#FFFFFF",
  stroke = PALETTE.stroke,
  strokeWidth = 1.6,
  fontSize = 13,
  fontWeight = 500,
} = {}) {
  return `
  <g>
    <ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}"/>
    ${textLines(cx, cy, labelLines, { size: fontSize, weight: fontWeight, fill: PALETTE.ink, lineHeight: 1.25 })}
  </g>`;
}

export function drawPackage(x, y, w, h, title, {
  tabW = 200,
  tabH = 26,
  fill = "#FFFFFF",
  tabFill = "#FFFFFF",
  stroke = PALETTE.stroke,
} = {}) {
  return `
  <g>
    <path d="M ${x} ${y + 3} Q ${x} ${y} ${x + 3} ${y} L ${x + tabW - 10} ${y} L ${x + tabW} ${y + tabH} L ${x} ${y + tabH} Z" fill="${tabFill}" stroke="${stroke}" stroke-width="1.3"/>
    <rect x="${x}" y="${y + tabH}" width="${w}" height="${h - tabH}" rx="2" fill="${fill}" stroke="${stroke}" stroke-width="1.3"/>
    <text x="${x + 12}" y="${y + tabH / 2}" dominant-baseline="central" font-size="13" font-weight="700" fill="${PALETTE.ink}">${esc(title)}</text>
  </g>`;
}

export function drawFlowRect(cx, cy, w, h, lines, {
  rx = 4,
  fill = "#FFFFFF",
  stroke = PALETTE.stroke,
  strokeWidth = 1.6,
  fontSize = 13.5,
  fontWeight = 500,
  textFill = PALETTE.ink,
  dashed = false,
} = {}) {
  const x = cx - w / 2;
  const y = cy - h / 2;
  const dashAttr = dashed ? ' stroke-dasharray="6 4"' : "";
  return `
  <g>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}"${dashAttr}/>
    ${textLines(cx, cy, lines, { size: fontSize, weight: fontWeight, fill: textFill, lineHeight: 1.32 })}
  </g>`;
}

export function drawDiamond(cx, cy, w, h, lines, {
  fill = "#FFFFFF",
  stroke = PALETTE.stroke,
  strokeWidth = 1.6,
  fontSize = 13,
  fontWeight = 600,
} = {}) {
  const hw = w / 2;
  const hh = h / 2;
  const pts = `${cx},${cy - hh} ${cx + hw},${cy} ${cx},${cy + hh} ${cx - hw},${cy}`;
  return `
  <g>
    <polygon points="${pts}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linejoin="round"/>
    ${textLines(cx, cy, lines, { size: fontSize, weight: fontWeight, fill: PALETTE.ink, lineHeight: 1.25 })}
  </g>`;
}

/** Render edge label with white stroke halo so text crossing connector lines stays crisp. */
export function drawEdgeLabel(cx, cy, lines, {
  size = 12,
  weight = 600,
  fill = PALETTE.ink,
  cls = "halo",
} = {}) {
  return textLines(cx, cy, lines, {
    size,
    weight,
    fill,
    lineHeight: 1.2,
    cls,
  });
}

/** Orthogonal polyline with smooth rounded 90-degree corners (Eraser/modern architecture style). */
export function roundedPolyline(pts, {
  r = 8,
  stroke = PALETTE.stroke,
  width = 1.6,
  dashed = false,
  markerEnd = "",
  markerStart = "",
} = {}) {
  if (!Array.isArray(pts) || pts.length < 2) return "";
  let d = `M ${pts[0][0]} ${pts[0][1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i - 1];
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[i + 1];
    const dx1 = x1 - x0;
    const dy1 = y1 - y0;
    const dx2 = x2 - x1;
    const dy2 = y2 - y1;
    const l1 = Math.hypot(dx1, dy1);
    const l2 = Math.hypot(dx2, dy2);
    if (l1 === 0 || l2 === 0) continue;
    const rad = Math.min(r, l1 / 2, l2 / 2);
    const sx = x1 - (dx1 / l1) * rad;
    const sy = y1 - (dy1 / l1) * rad;
    const ex = x1 + (dx2 / l2) * rad;
    const ey = y1 + (dy2 / l2) * rad;
    d += ` L ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${x1} ${y1} ${ex.toFixed(1)} ${ey.toFixed(1)}`;
  }
  const last = pts[pts.length - 1];
  d += ` L ${last[0]} ${last[1]}`;
  const dashAttr = dashed ? ' stroke-dasharray="6 4"' : "";
  const endAttr = markerEnd ? ` marker-end="url(#${markerEnd})"` : "";
  const startAttr = markerStart ? ` marker-start="url(#${markerStart})"` : "";
  return `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${width}" stroke-linejoin="round" stroke-linecap="round"${dashAttr}${startAttr}${endAttr}/>`;
}

/** Create a node geometry box { x, y, w, h, cx, cy, l, r, t, b } for exact arrow anchoring. */
export function nodeBox(x, y, w, h) {
  return {
    x,
    y,
    w,
    h,
    cx: x + w / 2,
    cy: y + h / 2,
    l: x,
    r: x + w,
    t: y,
    b: y + h,
  };
}

/** Compute an exact edge anchor [x, y] on a nodeBox ("t" | "b" | "l" | "r", ratio in 0..1). */
export function port(node, side, ratio = 0.5) {
  switch (side) {
    case "t": return [+(node.x + node.w * ratio).toFixed(1), node.y];
    case "b": return [+(node.x + node.w * ratio).toFixed(1), node.y + node.h];
    case "l": return [node.x, +(node.y + node.h * ratio).toFixed(1)];
    case "r": return [node.x + node.w, +(node.y + node.h * ratio).toFixed(1)];
    default: throw new Error(`Invalid port side "${side}". Use "t", "b", "l", or "r".`);
  }
}

/**
 * Connect two nodeBox anchors with an orthogonal rounded path so arrows never drift off edges.
 */
export function connect(fromNode, toNode, {
  fromSide = "b",
  toSide = "t",
  fromRatio = 0.5,
  toRatio = 0.5,
  viaX,
  viaY,
  r = 8,
  stroke = PALETTE.stroke,
  width = 1.6,
  dashed = false,
  markerStart = "",
  markerEnd = "arrow",
} = {}) {
  const p1 = port(fromNode, fromSide, fromRatio);
  const p2 = port(toNode, toSide, toRatio);
  const fromVert = fromSide === "t" || fromSide === "b";
  const toVert = toSide === "t" || toSide === "b";

  let pts;
  if (fromVert && toVert) {
    if (Math.abs(p1[0] - p2[0]) < 0.5 && viaY === undefined) {
      pts = [p1, p2];
    } else {
      const my = viaY ?? +((p1[1] + p2[1]) / 2).toFixed(1);
      pts = [p1, [p1[0], my], [p2[0], my], p2];
    }
  } else if (!fromVert && !toVert) {
    if (Math.abs(p1[1] - p2[1]) < 0.5 && viaX === undefined) {
      pts = [p1, p2];
    } else {
      const mx = viaX ?? +((p1[0] + p2[0]) / 2).toFixed(1);
      pts = [p1, [mx, p1[1]], [mx, p2[1]], p2];
    }
  } else if (fromVert && !toVert) {
    if (viaY !== undefined) {
      pts = [p1, [p1[0], viaY], [p2[0], viaY], p2];
    } else {
      pts = [p1, [p1[0], p2[1]], p2];
    }
  } else {
    if (viaX !== undefined) {
      pts = [p1, [viaX, p1[1]], [viaX, p2[1]], p2];
    } else {
      pts = [p1, [p2[0], p1[1]], p2];
    }
  }
  return roundedPolyline(pts, { r, stroke, width, dashed, markerStart, markerEnd });
}

/**
 * Symmetrical horizontal bus connecting 1+ source points to 1+ target points at y = busY.
 * Outer single-stem corners are rounded identically; interior junctions meet cleanly at 90 degrees.
 * Each item is { pt: [x, y], markerStart?, markerEnd? } or { node, side, ratio?, markerStart?, markerEnd? }.
 */
export function connectBus(sources, targets, busY, {
  r = 8,
  stroke = PALETTE.stroke,
  width = 1.6,
  dashed = false,
  defaultSourceMarker = "",
  defaultTargetMarker = "arrow",
} = {}) {
  const resolve = (item, isSource) => {
    const pt = item.pt ?? port(item.node, item.side ?? (isSource ? "b" : "t"), item.ratio ?? 0.5);
    return {
      x: pt[0],
      y: pt[1],
      isSource,
      marker: isSource
        ? (item.markerStart ?? defaultSourceMarker)
        : (item.markerEnd ?? defaultTargetMarker),
    };
  };
  const stems = [
    ...sources.map((s) => resolve(s, true)),
    ...targets.map((t) => resolve(t, false)),
  ];
  if (stems.length < 2) return "";

  const xs = stems.map((s) => s.x);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const leftStems = stems.filter((s) => Math.abs(s.x - minX) < 0.5);
  const rightStems = stems.filter((s) => Math.abs(s.x - maxX) < 0.5);

  const canRoundLeft = maxX - minX > 1 && leftStems.length === 1;
  const canRoundRight = maxX - minX > 1 && rightStems.length === 1;
  const leftR = canRoundLeft
    ? Math.min(r, Math.abs(leftStems[0].y - busY) / 2, (maxX - minX) / 2)
    : 0;
  const rightR = canRoundRight
    ? Math.min(r, Math.abs(rightStems[0].y - busY) / 2, (maxX - minX) / 2)
    : 0;

  const parts = [];
  const busStartX = +(minX + leftR).toFixed(1);
  const busEndX = +(maxX - rightR).toFixed(1);
  if (busEndX > busStartX) {
    parts.push(polyline([[busStartX, busY], [busEndX, busY]], { stroke, width, dashed }));
  }

  for (const s of stems) {
    const isLeftOuter = canRoundLeft && s === leftStems[0];
    const isRightOuter = canRoundRight && s === rightStems[0];
    const opts = {
      r: isLeftOuter ? leftR : isRightOuter ? rightR : 0,
      stroke,
      width,
      dashed,
      markerStart: s.isSource ? s.marker : "",
      markerEnd: !s.isSource ? s.marker : "",
    };
    if (isLeftOuter) {
      const pts = s.isSource
        ? [[s.x, s.y], [s.x, busY], [busStartX, busY]]
        : [[busStartX, busY], [s.x, busY], [s.x, s.y]];
      parts.push(roundedPolyline(pts, opts));
    } else if (isRightOuter) {
      const pts = s.isSource
        ? [[s.x, s.y], [s.x, busY], [busEndX, busY]]
        : [[busEndX, busY], [s.x, busY], [s.x, s.y]];
      parts.push(roundedPolyline(pts, opts));
    } else {
      const pts = s.isSource
        ? [[s.x, s.y], [s.x, busY]]
        : [[s.x, busY], [s.x, s.y]];
      parts.push(polyline(pts, opts));
    }
  }
  return parts.join("\n");
}

/**
 * Official Lucide 24x24 vector icon paths (ISC License, https://lucide.dev)
 * for standardized system/infrastructure architecture diagrams (HLD, Topology, Network/Security).
 */
const LUCIDE_RAW = {
  "app-window":
    '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M14 4v4"/><path d="M18 4v4"/><path d="M2 8h20"/>',
  monitor:
    '<rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/>',
  globe:
    '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
  user:
    '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  cloud:
    '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9"/>',
  network:
    '<rect x="16" y="16" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect x="9" y="2" width="6" height="6" rx="1"/><path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3"/><path d="M12 12V8"/>',
  split:
    '<path d="M16 3h5v5"/><path d="M8 3H3v5"/><path d="M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3"/><path d="m15 9 6-6"/>',
  server:
    '<rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/>',
  lock:
    '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  "shield-check":
    '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  "arrow-left-right":
    '<path d="M8 3 4 7l4 4"/><path d="M4 7h16"/><path d="m16 21 4-4-4-4"/><path d="M20 17H4"/>',
  cpu:
    '<path d="M12 20v2"/><path d="M12 2v2"/><path d="M17 20v2"/><path d="M17 2v2"/><path d="M2 12h2"/><path d="M2 17h2"/><path d="M2 7h2"/><path d="M20 12h2"/><path d="M20 17h2"/><path d="M20 7h2"/><path d="M7 20v2"/><path d="M7 2v2"/><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="8" y="8" width="8" height="8" rx="1"/>',
  cog:
    '<path d="M11 10.27 7 3.34"/><path d="m11 13.73-4 6.93"/><path d="M12 22v-2"/><path d="M12 2v2"/><path d="M14 12h8"/><path d="m17 20.66-1-1.73"/><path d="m17 3.34-1 1.73"/><path d="M2 12h2"/><path d="m20.66 17-1.73-1"/><path d="m20.66 7-1.73 1"/><path d="m3.34 17 1.73-1"/><path d="m3.34 7 1.73 1"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="12" r="8"/>',
  database:
    '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/>',
  "hard-drive":
    '<path d="M10 16h.01"/><path d="M2.212 11.577a2 2 0 0 0-.212.896V18a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-5.527a2 2 0 0 0-.212-.896L18.55 5.11A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><path d="M21.946 12.013H2.054"/><path d="M6 16h.01"/>',
  "file-text":
    '<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"/><path d="M14 2v5a1 1 0 0 0 1 1h5"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
};

export const ICONS = {
  ...LUCIDE_RAW,
  browser: LUCIDE_RAW["app-window"],
  gateway: LUCIDE_RAW.network,
  api: LUCIDE_RAW.server,
  shield: LUCIDE_RAW["shield-check"],
  transfer: LUCIDE_RAW["arrow-left-right"],
  worker: LUCIDE_RAW.cpu,
  storage: LUCIDE_RAW["hard-drive"],
  file: LUCIDE_RAW["file-text"],
};

/** Render an official Lucide monochrome SVG icon at (x, y). */
export function drawIcon(name, x, y, size = 20, {
  stroke = "#111827",
  strokeWidth = 1.8,
} = {}) {
  const paths = ICONS[name];
  if (!paths) {
    throw new Error(`Unknown SVG icon "${name}". Available: ${Object.keys(ICONS).join(", ")}`);
  }
  return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${stroke}" color="${stroke}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
}

/** Render a dashed or solid boundary group box (tier/zone/subnet) with top-edge .halo title. */
export function drawGroupBox(x, y, w, h, title, {
  titleOffsetX = 16,
  stroke = "#6B7280",
  strokeWidth = 1.25,
  dashed = true,
  rx = 10,
  fontSize = 11.5,
} = {}) {
  const dashAttr = dashed ? ' stroke-dasharray="6 4"' : "";
  return `
  <g>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="#FFFFFF" stroke="${stroke}" stroke-width="${strokeWidth}"${dashAttr}/>
    <text x="${x + titleOffsetX}" y="${y}" dominant-baseline="central" font-size="${fontSize}" font-weight="700" fill="#374151" class="halo">${esc(title)}</text>
  </g>`;
}

/**
 * Grammar 1 (True Icon-First, AWS/CNCF monochrome style):
 * Standalone large Lucide icon (40-44px) with centered title and subtitle underneath — no outer box.
 */
export function drawIconNode(cx, iconTopY, icon, title, subtitle = "", {
  iconSize = 42,
  stroke = "#111827",
  strokeWidth = 1.7,
  titleSize = 13.5,
  subSize = 11.8,
} = {}) {
  const iconX = cx - iconSize / 2;
  const titleY = iconTopY + iconSize + 15;
  const subY = titleY + 17;
  return `
  <g>
    ${drawIcon(icon, iconX.toFixed(1), iconTopY, iconSize, { stroke, strokeWidth })}
    <text x="${cx}" y="${titleY.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-size="${titleSize}" font-weight="700" fill="#111827">${esc(title)}</text>
    ${subtitle ? `<text x="${cx}" y="${subY.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-size="${subSize}" font-weight="400" fill="#4B5563">${esc(subtitle)}</text>` : ""}
  </g>`;
}

/**
 * Grammar 2 (Uniform Icon-Tile Cards, Eraser.io monochrome style):
 * Rounded card (rx=10) with a high-contrast solid dark #111827 icon tile and crisp white Lucide stroke.
 * Supports iconPos = "left" (standard horizontal card) or "top" (compact multi-column grid card).
 */
export function drawIconCard(x, y, w, h, icon, title, lines = [], {
  iconPos = "left",
  tileSize = 36,
  iconSize = 20,
  stroke = "#111827",
  strokeWidth = 1.5,
  tileFill = "#111827",
  dashed = false,
  rx = 10,
  titleSize = 13.5,
  bodySize = 11.8,
  lineHeight = 1.32,
} = {}) {
  const dashAttr = dashed ? ' stroke-dasharray="6 4"' : "";
  const arr = Array.isArray(lines) ? lines : lines ? [String(lines)] : [];
  const hasLines = arr.length > 0;
  const step = bodySize * lineHeight;
  const bodyBlockH = hasLines ? arr.length * step : 0;
  const titleH = titleSize * 1.25;
  const gap = hasLines ? 4 : 0;

  if (iconPos === "top") {
    const cx = x + w / 2;
    const tSize = Math.min(tileSize, 32);
    const iSize = Math.min(iconSize, 18);
    const tileGap = 7;
    const totalH = tSize + tileGap + titleH + gap + bodyBlockH;
    const topY = y + (h - totalH) / 2;
    const tileX = cx - tSize / 2;
    const titleY = topY + tSize + tileGap + titleH / 2;
    const bodyCy = topY + tSize + tileGap + titleH + gap + bodyBlockH / 2;
    return `
    <g>
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="#FFFFFF" stroke="${stroke}" stroke-width="${strokeWidth}"${dashAttr}/>
      <rect x="${tileX.toFixed(1)}" y="${topY.toFixed(1)}" width="${tSize}" height="${tSize}" rx="7" fill="${tileFill}"/>
      ${drawIcon(icon, (tileX + (tSize - iSize) / 2).toFixed(1), (topY + (tSize - iSize) / 2).toFixed(1), iSize, { stroke: "#FFFFFF", strokeWidth: 1.9 })}
      <text x="${cx}" y="${titleY.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-size="${titleSize}" font-weight="700" fill="#111827">${esc(title)}</text>
      ${hasLines ? textLines(cx, bodyCy, arr, { size: bodySize, weight: 400, fill: "#4B5563", lineHeight }) : ""}
    </g>`;
  }

  const tileX = x + 12;
  const tileY = y + (h - tileSize) / 2;
  const textX = tileX + tileSize + 12;
  const totalTextH = titleH + gap + bodyBlockH;
  const topY = y + (h - totalTextH) / 2;
  const titleY = topY + titleH / 2;
  const bodyCy = topY + titleH + gap + bodyBlockH / 2;
  return `
  <g>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="#FFFFFF" stroke="${stroke}" stroke-width="${strokeWidth}"${dashAttr}/>
    <rect x="${tileX}" y="${tileY.toFixed(1)}" width="${tileSize}" height="${tileSize}" rx="8" fill="${tileFill}"/>
    ${drawIcon(icon, (tileX + (tileSize - iconSize) / 2).toFixed(1), (tileY + (tileSize - iconSize) / 2).toFixed(1), iconSize, { stroke: "#FFFFFF", strokeWidth: 1.9 })}
    <text x="${textX}" y="${titleY.toFixed(1)}" text-anchor="start" dominant-baseline="central" font-size="${titleSize}" font-weight="700" fill="#111827">${esc(title)}</text>
    ${hasLines ? textLines(textX, bodyCy, arr, { size: bodySize, weight: 400, fill: "#4B5563", lineHeight, anchor: "start" }) : ""}
  </g>`;
}

/**
 * Grammar 3 (Pure Academic Geometric):
 * Classic white/black database or storage cylinder without redundant inner icons.
 */
export function drawCylinder(x, y, w, h, title, lines = [], {
  ry = 9,
  stroke = PALETTE.stroke,
  strokeWidth = 1.5,
  titleSize = 13,
  bodySize = 11.8,
  lineHeight = 1.36,
} = {}) {
  const rx = w / 2;
  const cx = x + rx;
  const topCy = y + ry;
  const botCy = y + h - ry;
  const bodyTop = y + ry * 2;
  const bodyH = h - ry * 2;
  const arr = Array.isArray(lines) ? lines : lines ? [String(lines)] : [];
  const hasLines = arr.length > 0;
  const step = bodySize * lineHeight;
  const bodyBlockH = hasLines ? arr.length * step : 0;
  const titleH = titleSize * 1.25;
  const gap = hasLines ? 4 : 0;
  const totalTextH = titleH + gap + bodyBlockH;
  const textTop = bodyTop + (bodyH - totalTextH) / 2;
  const titleY = textTop + titleH / 2;
  const bodyCy = textTop + titleH + gap + bodyBlockH / 2;

  return `
  <g>
    <path d="M ${x},${topCy} L ${x},${botCy} A ${rx},${ry} 0 0 0 ${x + w},${botCy} L ${x + w},${topCy} Z" fill="#FFFFFF" stroke="${stroke}" stroke-width="${strokeWidth}"/>
    <ellipse cx="${cx}" cy="${topCy}" rx="${rx}" ry="${ry}" fill="#FFFFFF" stroke="${stroke}" stroke-width="${strokeWidth}"/>
    <text x="${cx}" y="${titleY.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-size="${titleSize}" font-weight="700" fill="${PALETTE.ink}">${esc(title)}</text>
    ${hasLines ? textLines(cx, bodyCy, arr, { size: bodySize, weight: 400, fill: PALETTE.textMuted, lineHeight }) : ""}
  </g>`;
}
