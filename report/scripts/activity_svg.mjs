/**
 * Crisp monochrome UML Activity Diagram generator (HTML + SVG -> high-DPI PNG via render_diagrams.mjs).
 * Pure black-and-white academic UML styling (solid black start circle, sharp white/black step boxes,
 * white decision nodes, plain bracketed guard labels, and concentric bullseye UML end circle).
 */

const NODE_THEMES = {
  action: { fill: "#ffffff", stroke: "#000000", text: "#000000", bold: false },
  primary: { fill: "#ffffff", stroke: "#000000", text: "#000000", bold: false },
  decision: { fill: "#ffffff", stroke: "#000000", text: "#000000", bold: false },
  success: { fill: "#ffffff", stroke: "#000000", text: "#000000", bold: false },
  error: { fill: "#ffffff", stroke: "#000000", text: "#000000", bold: false },
  warn: { fill: "#ffffff", stroke: "#000000", text: "#000000", bold: false },
  outbox: { fill: "#ffffff", stroke: "#000000", text: "#000000", bold: false },
};

function esc(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function wrapLines(text, maxChars) {
  const rawLines = String(text).split("\n");
  const lines = [];
  for (const raw of rawLines) {
    const words = raw.trim().split(/\s+/);
    let cur = "";
    for (const w of words) {
      if (!cur) cur = w;
      else if (cur.length + 1 + w.length <= maxChars) cur += " " + w;
      else {
        lines.push(cur);
        cur = w;
      }
    }
    if (cur) lines.push(cur);
  }
  return lines;
}

export function buildActivityDiagram({ name, title, cols = [240, 320, 240], colGap = 104, rowGap = 36, nodes, edges }) {
  const padX = 28;
  const padY = 24;
  const titleH = title ? 36 : 0;

  // Compute column center X coordinates
  const colStarts = [];
  let curX = padX;
  for (let c = 0; c < cols.length; c++) {
    colStarts.push(curX);
    curX += cols[c] + (c < cols.length - 1 ? colGap : 0);
  }
  const maxViaX = Math.max(0, ...edges.map((e) => e.viaX ?? 0));
  const totalW = Math.max(curX + padX, maxViaX ? maxViaX + padX : 0);

  // Measure every node's width & height
  const measured = new Map();
  const rowHeights = new Map();

  for (const n of nodes) {
    const colW = cols[Math.floor(n.col)] ?? 260;
    const w =
      n.w ??
      (n.type === "start" || n.type === "end"
        ? 30
        : n.type === "fork" || n.type === "join"
          ? Math.min(colW * 1.6, n.barW ?? 280)
          : Math.min(colW, n.maxW ?? colW));
    let h;
    let lines = [];
    if (n.type === "start" || n.type === "end") {
      h = 30;
    } else if (n.type === "fork" || n.type === "join") {
      h = 8;
    } else {
      const innerPad = n.type === "decision" ? 44 : 24;
      const approxChars = Math.max(16, Math.floor((w - innerPad) / 6.7));
      lines = wrapLines(n.label, approxChars);
      h = Math.max(42, lines.length * 17 + (n.type === "decision" ? 22 : 18));
    }
    const cx =
      n.col % 1 === 0
        ? colStarts[n.col] + cols[n.col] / 2
        : colStarts[Math.floor(n.col)] + (cols[Math.floor(n.col)] + colGap + cols[Math.ceil(n.col)]) / 2;

    const item = { ...n, w, h, cx, lines };
    measured.set(n.id, item);
    rowHeights.set(n.row, Math.max(rowHeights.get(n.row) ?? 0, h));
  }

  // Compute row Y coordinates
  const rowsSorted = [...rowHeights.keys()].sort((a, b) => a - b);
  const rowTops = new Map();
  let curY = padY + titleH;
  for (const r of rowsSorted) {
    rowTops.set(r, curY);
    curY += rowHeights.get(r) + rowGap;
  }
  const totalH = curY - rowGap + padY;

  for (const item of measured.values()) {
    const rh = rowHeights.get(item.row);
    const rt = rowTops.get(item.row);
    item.cy = rt + rh / 2;
    item.x = item.cx - item.w / 2;
    item.y = item.cy - item.h / 2;
  }

  function anchor(item, side, off = 0) {
    switch (side) {
      case "t": return { x: item.cx + off, y: item.y };
      case "b": return { x: item.cx + off, y: item.y + item.h };
      case "l": return { x: item.x, y: item.cy + off };
      case "r": return { x: item.x + item.w, y: item.cy + off };
      default: return { x: item.cx + off, y: item.y + item.h };
    }
  }

  // Draw edges first
  const edgeSvgs = [];
  for (const e of edges) {
    const fromNode = measured.get(e.from);
    const toNode = measured.get(e.to);
    if (!fromNode || !toNode) throw new Error(`Missing edge node in ${name}: ${e.from} -> ${e.to}`);

    const fs = e.fromSide ?? "b";
    const ts = e.toSide ?? "t";
    const p1 = anchor(fromNode, fs, e.fromOff ?? 0);
    const p2 = anchor(toNode, ts, e.toOff ?? 0);
    const color = "#000000";

    let d;
    let lx;
    let ly;
    if (e.viaX !== undefined) {
      if (Math.abs(e.viaX - p2.x) < 1) {
        d = `M ${p1.x},${p1.y} L ${e.viaX},${p1.y} L ${p2.x},${p2.y}`;
      } else {
        d = `M ${p1.x},${p1.y} L ${e.viaX},${p1.y} L ${e.viaX},${p2.y} L ${p2.x},${p2.y}`;
      }
      lx = (p1.x + e.viaX) / 2;
      ly = p1.y;
    } else if (e.viaY !== undefined) {
      d = `M ${p1.x},${p1.y} L ${p1.x},${e.viaY} L ${p2.x},${e.viaY} L ${p2.x},${p2.y}`;
      lx = (p1.x + p2.x) / 2;
      ly = e.viaY;
    } else if (Math.abs(p1.x - p2.x) < 1 && (fs === "b" || fs === "t")) {
      d = `M ${p1.x},${p1.y} L ${p2.x},${p2.y}`;
      lx = p1.x;
      ly = (p1.y + p2.y) / 2;
    } else if ((fs === "r" || fs === "l") && (ts === "t" || ts === "b")) {
      d = `M ${p1.x},${p1.y} L ${p2.x},${p1.y} L ${p2.x},${p2.y}`;
      lx = (p1.x + p2.x) / 2;
      ly = p1.y;
    } else if ((fs === "b" || fs === "t") && (ts === "l" || ts === "r")) {
      d = `M ${p1.x},${p1.y} L ${p1.x},${p2.y} L ${p2.x},${p2.y}`;
      lx = (p1.x + p2.x) / 2;
      ly = p2.y;
    } else if ((fs === "r" || fs === "l") && (ts === "l" || ts === "r")) {
      const mx = (p1.x + p2.x) / 2;
      d = `M ${p1.x},${p1.y} L ${mx},${p1.y} L ${mx},${p2.y} L ${p2.x},${p2.y}`;
      lx = mx;
      ly = (p1.y + p2.y) / 2;
    } else {
      const my = (p1.y + p2.y) / 2;
      d = `M ${p1.x},${p1.y} L ${p1.x},${my} L ${p2.x},${my} L ${p2.x},${p2.y}`;
      lx = (p1.x + p2.x) / 2;
      ly = my;
    }

    if (e.lx !== undefined) lx = e.lx;
    if (e.ly !== undefined) ly = e.ly;

    const dash = e.dashed ? `stroke-dasharray="5,4"` : "";
    edgeSvgs.push(
      `<path d="${d}" fill="none" stroke="${color}" stroke-width="1.4" stroke-linejoin="round" ${dash} marker-end="url(#actArr_000000)"/>`
    );

    if (e.label) {
      const guard = `[${e.label}]`;
      const tw = Math.max(36, guard.length * 6.3 + 10);
      edgeSvgs.push(`
        <rect x="${lx - tw / 2}" y="${ly - 9}" width="${tw}" height="18" fill="#ffffff" stroke="none"/>
        <text x="${lx}" y="${ly + 4}" text-anchor="middle" font-size="10.8" font-weight="600" fill="#000000">${esc(guard)}</text>
      `);
    }
  }

  // Monochrome arrow marker
  const markers = `<marker id="actArr_000000" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
    <path d="M0,1 L7,4 L0,7 Z" fill="#000000"/>
  </marker>`;

  // Draw nodes
  const nodeSvgs = [];
  for (const item of measured.values()) {
    if (item.type === "start") {
      nodeSvgs.push(`<circle cx="${item.cx}" cy="${item.cy}" r="11" fill="#000000"/>`);
    } else if (item.type === "end") {
      nodeSvgs.push(`
        <circle cx="${item.cx}" cy="${item.cy}" r="13" fill="#ffffff" stroke="#000000" stroke-width="2"/>
        <circle cx="${item.cx}" cy="${item.cy}" r="7.5" fill="#000000"/>
      `);
    } else if (item.type === "fork" || item.type === "join") {
      nodeSvgs.push(`
        <rect x="${item.x}" y="${item.y}" width="${item.w}" height="${item.h}" rx="1.5" fill="#000000"/>
      `);
    } else if (item.type === "decision") {
      const theme = NODE_THEMES.decision;
      const tip = 18;
      const lineH = 16.5;
      const startY = item.cy - ((item.lines.length - 1) * lineH) / 2 + 4.5;
      const textEls = item.lines
        .map(
          (line, idx) =>
            `<text x="${item.cx}" y="${startY + idx * lineH}" text-anchor="middle" font-size="12" font-weight="600" fill="${theme.text}">${esc(line)}</text>`
        )
        .join("");
      const pts = `${item.x + tip},${item.y} ${item.x + item.w - tip},${item.y} ${item.x + item.w},${item.cy} ${item.x + item.w - tip},${item.y + item.h} ${item.x + tip},${item.y + item.h} ${item.x},${item.cy}`;
      nodeSvgs.push(`
        <polygon points="${pts}" fill="${theme.fill}" stroke="${theme.stroke}" stroke-width="1.5" stroke-linejoin="round"/>
        ${textEls}
      `);
    } else {
      const theme = NODE_THEMES[item.type ?? "action"] ?? NODE_THEMES.action;
      const lineH = 16.5;
      const startY = item.cy - ((item.lines.length - 1) * lineH) / 2 + 4.5;
      const textEls = item.lines
        .map(
          (line, idx) =>
            `<text x="${item.cx}" y="${startY + idx * lineH}" text-anchor="middle" font-size="12" font-weight="${
              theme.bold ? 600 : 500
            }" fill="${theme.text}">${esc(line)}</text>`
        )
        .join("");

      nodeSvgs.push(`
        <rect x="${item.x}" y="${item.y}" width="${item.w}" height="${item.h}" rx="6" fill="${theme.fill}" stroke="${theme.stroke}" stroke-width="1.5"/>
        ${textEls}
      `);
    }
  }

  const titleSvg = title
    ? `<text x="${totalW / 2}" y="${padY + 14}" text-anchor="middle" font-size="14" font-weight="700" fill="#000000">${esc(title)}</text>`
    : "";

  return {
    name,
    width: totalW + 4,
    scale: 2,
    body: `
      <div style="background:#ffffff;">
        <svg width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}" xmlns="http://www.w3.org/2000/svg" style="display:block;font-family:'Segoe UI',Arial,sans-serif;">
          <defs>${markers}</defs>
          ${titleSvg}
          ${edgeSvgs.join("")}
          ${nodeSvgs.join("")}
        </svg>
      </div>
    `,
  };
}
