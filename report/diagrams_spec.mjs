import {
  PALETTE,
  buildSvgDiagram,
  connect,
  connectBus,
  drawEdgeLabel,
  drawGroupBox,
  drawIconCard,
  esc,
  nodeBox,
  polyline,
  port,
  roundedPolyline,
  textLines,
} from "./scripts/svg_helpers.mjs";
import { buildErdDiagram } from "./scripts/erd_svg.mjs";

function cleanBox(
  x,
  y,
  w,
  h,
  title,
  lines = [],
  {
    strokeWidth = 1.5,
    dashed = false,
    titleSize = 13.5,
    bodySize = 12,
    rx = 4,
    lineHeight = 1.38,
  } = {}
) {
  const dashAttr = dashed ? ' stroke-dasharray="6 4"' : "";
  const hasLines = Array.isArray(lines) && lines.length > 0;
  const cx = x + w / 2;
  const step = bodySize * lineHeight;
  const bodyBlockH = hasLines ? lines.length * step : 0;
  const titleH = titleSize * 1.25;
  const gap = hasLines ? 6 : 0;
  const totalH = titleH + gap + bodyBlockH;
  const topY = y + (h - totalH) / 2;
  const titleY = topY + titleH / 2;
  const bodyCy = topY + titleH + gap + bodyBlockH / 2;

  return `
  <g>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="#FFFFFF" stroke="${PALETTE.stroke}" stroke-width="${strokeWidth}"${dashAttr}/>
    <text x="${cx}" y="${titleY.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-size="${titleSize}" font-weight="700" fill="${PALETTE.ink}">${esc(title)}</text>
    ${hasLines ? textLines(cx, bodyCy, lines, { size: bodySize, weight: 400, fill: "#111827", lineHeight }) : ""}
  </g>`;
}

function tierFrame(
  x,
  y,
  w,
  h,
  title,
  { stroke = "#4B5563", dashed = true, titleOffsetX = 16, fontSize = 12 } = {}
) {
  const dashAttr = dashed ? ' stroke-dasharray="6 4"' : "";
  return `
  <g>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" fill="none" stroke="${stroke}" stroke-width="1.2"${dashAttr}/>
    <text x="${x + titleOffsetX}" y="${y}" dominant-baseline="central" font-size="${fontSize}" font-weight="700" fill="${PALETTE.ink}" class="halo">${esc(title)}</text>
  </g>`;
}

function dbCylinder(
  x,
  y,
  w,
  h,
  title,
  lines = [],
  { ry = 9, strokeWidth = 1.5, titleSize = 13, bodySize = 11.8 } = {}
) {
  const rx = w / 2;
  const cx = x + rx;
  const topCy = y + ry;
  const botCy = y + h - ry;
  const bodyTop = y + ry * 2;
  const bodyH = h - ry * 2;
  const hasLines = Array.isArray(lines) && lines.length > 0;
  const step = bodySize * 1.36;
  const bodyBlockH = hasLines ? lines.length * step : 0;
  const titleH = titleSize * 1.25;
  const gap = hasLines ? 5 : 0;
  const totalTextH = titleH + gap + bodyBlockH;
  const textTop = bodyTop + (bodyH - totalTextH) / 2;
  const titleY = textTop + titleH / 2;
  const bodyCy = textTop + titleH + gap + bodyBlockH / 2;

  return `
  <g>
    <path d="M ${x},${topCy} L ${x},${botCy} A ${rx},${ry} 0 0 0 ${x + w},${botCy} L ${x + w},${topCy} Z" fill="#FFFFFF" stroke="${PALETTE.stroke}" stroke-width="${strokeWidth}"/>
    <ellipse cx="${cx}" cy="${topCy}" rx="${rx}" ry="${ry}" fill="#FFFFFF" stroke="${PALETTE.stroke}" stroke-width="${strokeWidth}"/>
    <text x="${cx}" y="${titleY.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-size="${titleSize}" font-weight="700" fill="${PALETTE.ink}">${esc(title)}</text>
    ${hasLines ? textLines(cx, bodyCy, lines, { size: bodySize, weight: 400, fill: "#111827", lineHeight: 1.36 }) : ""}
  </g>`;
}

function colHeader(x, y, w, title) {
  return `
  <g>
    <text x="${x + w / 2}" y="${y}" text-anchor="middle" dominant-baseline="central" font-size="12.5" font-weight="700" fill="${PALETTE.ink}">${esc(title)}</text>
    <line x1="${x}" y1="${y + 14}" x2="${x + w}" y2="${y + 14}" stroke="${PALETTE.stroke}" stroke-width="1.2"/>
  </g>`;
}

function diagramProblemSpace() {
  const w = 1040;
  const h = 408;
  const body = `
    <text x="${w / 2}" y="22" text-anchor="middle" font-size="16" font-weight="700" fill="${PALETTE.ink}">BÀI TOÁN LƯU TRỮ TỆP LỚN VÀ BỐN ĐIỂM NGHẼN PHÂN TÁN</text>

    ${colHeader(24, 58, 248, "1. BỐI CẢNH VÀ TÁC NHÂN")}
    ${cleanBox(24, 90, 248, 134, "Tệp lớn & đa luồng", [
      "Dung lượng vài GiB trở lên",
      "Đọc/ghi song song nhiều client",
      "Hỗ trợ tải từng đoạn từ một cổng",
    ], { titleSize: 13.5, bodySize: 12 })}
    ${cleanBox(24, 248, 248, 134, "Sự cố vận hành thực tế", [
      "Đứt mạng hoặc rớt tiến trình",
      "Đầy đĩa, hỏng ổ hoặc lỗi bit",
      "Khôi phục CSDL về mốc cũ",
    ], { titleSize: 13.5, bodySize: 12 })}

    ${colHeader(314, 58, 386, "2. BỐN ĐIỂM NGHẼN CỐT LÕI")}
    ${cleanBox(314, 90, 386, 64, "1. Tràn RAM & mất tiến độ", [
      "Đệm trọn tệp gây phình RAM; rớt mạng gửi lại",
    ], { titleSize: 13, bodySize: 12 })}
    ${cleanBox(314, 168, 386, 64, "2. Tranh chấp ghi/xóa & lệch chỗ", [
      "Ghi đè trễ; trả dung lượng trước khi đĩa xóa",
    ], { titleSize: 13, bodySize: 12 })}
    ${cleanBox(314, 246, 386, 64, "3. Mất miền lỗi & hỏng âm thầm", [
      "Bản sao chung vùng dễ sập; lỗi bit khó tự biết",
    ], { titleSize: 13, bodySize: 12 })}
    ${cleanBox(314, 324, 386, 64, "4. Điểm lỗi đơn & lệch sau PITR", [
      "Treo DB/cổng gây đứng cụm; backup cũ gây lệch",
    ], { titleSize: 13, bodySize: 12 })}

    ${colHeader(742, 58, 274, "3. ĐỊNH HƯỚNG GIẢI PHÁP")}
    ${cleanBox(742, 90, 274, 64, "Truyền dòng & nối tiếp", [
      "Đệm hữu hạn, băm trước ở client",
    ], { titleSize: 13, bodySize: 12 })}
    ${cleanBox(742, 168, 274, 64, "Hàng rào phiên & sổ cái", [
      "Chặn bản tin trễ; trả chỗ sau xóa",
    ], { titleSize: 13, bodySize: 12 })}
    ${cleanBox(742, 246, 274, 64, "Nhân bản đa miền & tự sửa", [
      "Khác vùng lỗi; kiểm tra & bù định kỳ",
    ], { titleSize: 13, bodySize: 12 })}
    ${cleanBox(742, 324, 274, 64, "Sẵn sàng cao & đối soát", [
      "Đồng bộ chặt; cách ly dữ liệu lệch",
    ], { titleSize: 13, bodySize: 12 })}

    ${polyline([[272, 157], [293, 157], [293, 122], [314, 122]], { markerEnd: "arrow" })}
    ${polyline([[293, 157], [293, 200], [314, 200]], { markerEnd: "arrow" })}
    ${polyline([[272, 315], [293, 315], [293, 278], [314, 278]], { markerEnd: "arrow" })}
    ${polyline([[293, 315], [293, 356], [314, 356]], { markerEnd: "arrow" })}

    ${polyline([[700, 122], [742, 122]], { markerEnd: "arrow" })}
    ${polyline([[700, 200], [742, 200]], { markerEnd: "arrow" })}
    ${polyline([[700, 278], [742, 278]], { markerEnd: "arrow" })}
    ${polyline([[700, 356], [742, 356]], { markerEnd: "arrow" })}
  `;
  return buildSvgDiagram({ name: "hinh-1-1-bai-toan-phan-tan", width: w, height: h, body });
}

function diagramHld() {
  const w = 1180;
  const h = 496;

  // Left-to-right planar HLD: zero shared buses, every arrow is 1-to-1 and clearly labeled
  const client = nodeBox(24, 114, 224, 66);       // cx = 136, b = 180
  const ingress = nodeBox(24, 244, 224, 66);      // cx = 136, r = 248, cy = 277

  const pubApi = nodeBox(342, 92, 246, 66);       // cx = 465, cy = 125, r = 588
  const intApi = nodeBox(342, 214, 246, 66);      // cx = 465, cy = 247, r = 588, b = 280
  const transfer = nodeBox(342, 372, 246, 66);    // cx = 465, cy = 405, r = 588

  const pg = nodeBox(786, 92, 268, 66);           // cx = 920, l = 786, cy = 125, b = 158
  const worker = nodeBox(786, 234, 268, 64);      // cx = 920, l = 786, t = 234, b = 298

  const s1 = nodeBox(702, 372, 138, 72);          // cx = 771
  const s2 = nodeBox(851, 372, 138, 72);          // cx = 920
  const s3 = nodeBox(1000, 372, 138, 72);         // cx = 1069
  const storagePool = nodeBox(684, 346, 472, 114); // l = 684, cy = 403

  const ingressViaX = 290;
  const pubSqlY = 110;
  const intSqlY = 142;

  const body = `
    <text x="${w / 2}" y="22" text-anchor="middle" font-size="16" font-weight="700" fill="#111827">SƠ ĐỒ KIẾN TRÚC TỔNG QUAN (HLD) HỆ THỐNG LƯU TRỮ TỆP PHÂN TÁN</text>

    ${drawGroupBox(322, 66, 286, 234, "CONTROL PLANE", { titleOffsetX: 16 })}
    ${drawGroupBox(322, 346, 286, 114, "DATA PLANE", { titleOffsetX: 16 })}

    ${drawGroupBox(684, 66, 472, 114, "CSDL METADATA", { titleOffsetX: 16 })}
    ${drawGroupBox(684, 210, 472, 106, "XỬ LÝ NỀN", { titleOffsetX: 16 })}
    ${drawGroupBox(storagePool.x, storagePool.y, storagePool.w, storagePool.h, "LƯU TRỮ VẬT LÝ (ĐA MIỀN)", { titleOffsetX: 16 })}

    ${connect(client, ingress, { fromSide: "b", toSide: "t", markerStart: "arrow", markerEnd: "arrow" })}
    <text x="${client.cx + 14}" y="${(client.b + ingress.t) / 2}" text-anchor="start" dominant-baseline="central" font-size="12" font-weight="600" fill="#111827">HTTPS</text>

    ${connect(ingress, pubApi, { fromSide: "r", toSide: "l", fromRatio: 0.28, toRatio: 0.5, viaX: ingressViaX, markerEnd: "arrow" })}
    ${drawEdgeLabel(ingressViaX, 185, "JSON", { size: 12 })}

    ${connect(ingress, transfer, { fromSide: "r", toSide: "l", fromRatio: 0.72, toRatio: 0.5, viaX: ingressViaX, markerStart: "arrow", markerEnd: "arrow" })}
    ${drawEdgeLabel(ingressViaX, 348, "Streaming", { size: 12 })}

    ${connect(intApi, transfer, { fromSide: "b", toSide: "t", dashed: true, markerStart: "arrow", markerEnd: "arrow" })}
    ${drawEdgeLabel(intApi.cx, 323, "Nội bộ", { size: 11.8 })}

    ${polyline([port(pubApi, "r", 0.27), [636, pubSqlY], port(pg, "l", 0.27)], { markerEnd: "arrow" })}
    ${drawEdgeLabel(646, pubSqlY, "SQL", { size: 11.8 })}

    ${roundedPolyline([port(intApi, "r", 0.5), [646, intApi.cy], [646, intSqlY], port(pg, "l", 0.76)], { r: 8, markerEnd: "arrow" })}
    ${drawEdgeLabel(646, 195, "SQL", { size: 11.8 })}

    ${connect(worker, pg, { fromSide: "t", toSide: "b", markerStart: "arrow", markerEnd: "arrow" })}
    <text x="${worker.cx + 12}" y="${(pg.b + worker.t) / 2}" text-anchor="start" dominant-baseline="central" font-size="11.8" font-weight="600" fill="#111827">SQL</text>

    ${connect(transfer, storagePool, { fromSide: "r", toSide: "l", fromRatio: 0.5, toRatio: 0.517, markerStart: "arrow", markerEnd: "arrow" })}
    ${drawEdgeLabel((transfer.r + storagePool.l) / 2, transfer.cy - 15, "gRPC", { size: 12 })}

    ${connect(worker, storagePool, { fromSide: "b", toSide: "t", fromRatio: 0.5, toRatio: 0.5, markerStart: "arrow", markerEnd: "arrow" })}
    <text x="${worker.cx + 12}" y="${(worker.b + storagePool.t) / 2}" text-anchor="start" dominant-baseline="central" font-size="11.8" font-weight="600" fill="#111827">gRPC</text>

    ${drawIconCard(client.x, client.y, client.w, client.h, "monitor", "Client / Trình duyệt", ["Băm trước & tiếp tục tải"], { titleSize: 13 })}
    ${drawIconCard(ingress.x, ingress.y, ingress.w, ingress.h, "network", "Lớp cổng vào (Ingress)", ["Định tuyến & lọc biên"], { titleSize: 13 })}

    ${drawIconCard(pubApi.x, pubApi.y, pubApi.w, pubApi.h, "server", "Public API (Công khai)", ["Điều khiển qua Ingress"], { titleSize: 13 })}
    ${drawIconCard(intApi.x, intApi.y, intApi.w, intApi.h, "lock", "Internal API (Private)", ["Nội bộ • chặn tại Ingress"], { titleSize: 13 })}

    ${drawIconCard(transfer.x, transfer.y, transfer.w, transfer.h, "arrow-left-right", "Dịch vụ Transfer", ["Truyền dòng (RF = 2)"], { titleSize: 13 })}
    ${drawIconCard(worker.x, worker.y, worker.w, worker.h, "cpu", "Dịch vụ Worker", ["Không qua Ingress • tự sửa nền"], { titleSize: 13 })}

    ${drawIconCard(pg.x, pg.y, pg.w, pg.h, "database", "PostgreSQL", ["Metadata & sổ cái"], { titleSize: 13 })}

    ${drawIconCard(s1.x, s1.y, s1.w, s1.h, "hard-drive", "Storage Node 1", ["Miền lỗi A"], { iconPos: "top", tileSize: 28, iconSize: 16, titleSize: 12.2, bodySize: 11.2 })}
    ${drawIconCard(s2.x, s2.y, s2.w, s2.h, "hard-drive", "Storage Node 2", ["Miền lỗi B"], { iconPos: "top", tileSize: 28, iconSize: 16, titleSize: 12.2, bodySize: 11.2 })}
    ${drawIconCard(s3.x, s3.y, s3.w, s3.h, "hard-drive", "Storage Node 3", ["Miền lỗi C"], { iconPos: "top", tileSize: 28, iconSize: 16, titleSize: 12.2, bodySize: 11.2 })}
  `;
  return buildSvgDiagram({ name: "hinh-2-1-hld-kien-truc", width: w, height: h, body });
}

function diagramHaTopology() {
  const w = 1120;
  const h = 870;

  const edgeLb = nodeBox(380, 42, 360, 52);      // cx = 560
  const ing1 = nodeBox(180, 120, 340, 54);       // cx = 350
  const ing2 = nodeBox(600, 120, 340, 54);       // cx = 770

  // Row 3: Public edge-facing services (all receive from Ingress; api cx=350 aligns collinearly with ing1 cx=350)
  const web = nodeBox(42, 260, 184, 62);         // cx = 134
  const api = nodeBox(245, 260, 210, 62);        // cx = 350
  const transfer = nodeBox(842, 260, 232, 62);   // cx = 958

  // Row 4: Private & Background services (blocked from Ingress)
  const intApi = nodeBox(434, 396, 212, 62);     // cx = 540, l = 434
  const worker = nodeBox(674, 396, 218, 62);     // cx = 783, r = 892

  // Row 5: DB Router cluster on left (cx = 390), Storage cluster on right
  const dbRouterBox = nodeBox(120, 514, 540, 98); // x = 120..660, cx = 390
  const rtr1 = nodeBox(140, 540, 234, 56);       // cx = 257
  const rtr2 = nodeBox(406, 540, 234, 56);       // cx = 523
  const storage = nodeBox(810, 532, 286, 66);    // cx = 953, r = 1096

  // Row 6: Patroni synchronous cluster centered around x = 390 + WAL volume
  const p1 = nodeBox(42, 692, 196, 98);          // cx = 140
  const p2 = nodeBox(292, 692, 196, 98);         // cx = 390
  const p3 = nodeBox(542, 692, 196, 98);         // cx = 640
  const wal = nodeBox(810, 708, 286, 66);        // cy = 741

  const ingressBusY = 198;
  const intApiInternalX = port(intApi, "t", 0.35)[0]; // 508.2 — clear left of group box title
  const transferInternalX = port(transfer, "b", 0.18)[0]; // 883.8

  const body = `
    <text x="${w / 2}" y="22" text-anchor="middle" font-size="16" font-weight="700" fill="#111827">KIẾN TRÚC TRIỂN KHAI SẴN SÀNG CAO (PATRONI, ETCD VÀ HAPROXY)</text>

    ${drawGroupBox(24, 236, 1072, 102, "TẦNG BIÊN CÔNG KHAI (×2 THỰC THỂ — TIẾP NHẬN QUA INGRESS)", { titleOffsetX: 392 })}
    ${drawGroupBox(414, 372, 498, 102, "DỊCH VỤ NỘI BỘ & NỀN (CHẶN TỪ INGRESS)", { titleOffsetX: 152 })}
    ${drawGroupBox(dbRouterBox.x, dbRouterBox.y, dbRouterBox.w, dbRouterBox.h, "CỤM DB ROUTER (2×HAPROXY)", { titleOffsetX: 16 })}
    ${drawGroupBox(24, 664, 732, 166, "CỤM CSDL ĐỒNG BỘ (PATRONI + PG + ETCD)", { titleOffsetX: 16 })}

    ${connectBus(
      [{ node: edgeLb, side: "b", ratio: 0.5 }],
      [
        { node: ing1, side: "t", ratio: 0.5 },
        { node: ing2, side: "t", ratio: 0.5 },
      ],
      107
    )}

    ${connectBus(
      [
        { node: ing1, side: "b", ratio: 0.5 },
        { node: ing2, side: "b", ratio: 0.5 },
      ],
      [
        { node: web, side: "t", ratio: 0.5 },
        { node: api, side: "t", ratio: 0.5 },
        { node: transfer, side: "t", ratio: 0.5 },
      ],
      ingressBusY
    )}
    ${drawEdgeLabel(web.cx, 217, "Tĩnh", { size: 11.5 })}
    ${drawEdgeLabel(api.cx, 217, "JSON", { size: 11.5 })}
    ${drawEdgeLabel(transfer.cx, 217, "Streaming", { size: 11.5 })}

    ${connect(transfer, intApi, { fromSide: "b", toSide: "t", fromRatio: 0.18, toRatio: 0.35, viaY: 354, dashed: true, markerStart: "arrow", markerEnd: "arrow" })}
    ${drawEdgeLabel((transferInternalX + intApiInternalX) / 2, 354, "Nội bộ", { size: 11.8 })}

    ${connect(api, dbRouterBox, { fromSide: "b", toSide: "t", fromRatio: 0.5, toRatio: 0.4259, markerEnd: "arrow" })}
    ${drawEdgeLabel(api.cx, 427, "SQL", { size: 12 })}

    ${connect(intApi, dbRouterBox, { fromSide: "b", toSide: "t", fromRatio: 0.5, toRatio: 0.7778, markerEnd: "arrow" })}
    ${drawEdgeLabel(intApi.cx, 494, "SQL", { size: 11.8 })}

    ${roundedPolyline([port(worker, "b", 0.2), [717.6, 568], port(dbRouterBox, "r", 0.55)], { r: 8, markerEnd: "arrow" })}
    ${drawEdgeLabel(717.6, 520, "SQL", { size: 11.8 })}

    ${connect(worker, storage, { fromSide: "b", toSide: "t", fromRatio: 0.8, toRatio: 0.134, markerStart: "arrow", markerEnd: "arrow" })}
    ${drawEdgeLabel(848.4, 498, "gRPC", { size: 11.8 })}

    ${connect(transfer, storage, { fromSide: "b", toSide: "t", fromRatio: 0.5, toRatio: 0.517, markerStart: "arrow", markerEnd: "arrow" })}
    ${drawEdgeLabel(transfer.cx, 427, "gRPC", { size: 12 })}

    ${connect(dbRouterBox, p2, { fromSide: "b", toSide: "t", markerEnd: "arrow" })}
    ${drawEdgeLabel(390, 638, "Truy vấn Primary", { size: 12 })}

    ${connect(p1, p2, { fromSide: "r", toSide: "l", dashed: true, markerStart: "arrow", markerEnd: "arrow" })}
    ${connect(p2, p3, { fromSide: "r", toSide: "l", dashed: true, markerStart: "arrow", markerEnd: "arrow" })}
    ${drawEdgeLabel((p1.r + p2.l) / 2, p1.cy - 15, "Sync", { size: 11 })}
    ${drawEdgeLabel((p2.r + p3.l) / 2, p2.cy - 15, "Sync", { size: 11 })}

    ${polyline([[756, wal.cy], [wal.l, wal.cy]], { dashed: true, markerEnd: "arrow" })}
    ${drawEdgeLabel(783, wal.cy - 16, "WAL", { size: 11.2 })}

    <text x="390" y="810" text-anchor="middle" dominant-baseline="central" font-size="11.8" font-weight="600" fill="#111827">HAProxy kiểm tra GET /primary • Nhân bản đồng bộ (RPO = 0) &amp; đồng thuận etcd</text>

    ${drawIconCard(edgeLb.x, edgeLb.y, edgeLb.w, edgeLb.h, "network", "Cân bằng tải biên (Edge LB)", ["Phân phối TCP tới hai cổng vào"])}

    ${drawIconCard(ing1.x, ing1.y, ing1.w, ing1.h, "shield", "Ingress 1 (HAProxy)", ["Kiểm tra nút & định tuyến động"])}
    ${drawIconCard(ing2.x, ing2.y, ing2.w, ing2.h, "shield", "Ingress 2 (HAProxy)", ["Dự phòng nóng & chặn tuyến nội bộ"])}

    ${drawIconCard(web.x, web.y, web.w, web.h, "monitor", "Web (×2)", ["Giao diện tĩnh"], { tileSize: 32, iconSize: 18, titleSize: 13 })}
    ${drawIconCard(api.x, api.y, api.w, api.h, "server", "Public API (×2)", ["Điều khiển công khai"], { tileSize: 32, iconSize: 18, titleSize: 13 })}
    ${drawIconCard(transfer.x, transfer.y, transfer.w, transfer.h, "arrow-left-right", "Transfer (×2)", ["Truyền dòng (RF = 2)"], { tileSize: 32, iconSize: 18, titleSize: 13 })}

    ${drawIconCard(intApi.x, intApi.y, intApi.w, intApi.h, "lock", "Internal API (×2)", ["Private • điều phối nội bộ"], { tileSize: 32, iconSize: 18, titleSize: 12.6 })}
    ${drawIconCard(worker.x, worker.y, worker.w, worker.h, "cpu", "Worker (×2)", ["Xử lý nền & tự sửa"], { tileSize: 32, iconSize: 18, titleSize: 13 })}

    ${drawIconCard(rtr1.x, rtr1.y, rtr1.w, rtr1.h, "network", "DB Router 1 (HAProxy)", ["Định tuyến Primary"], { tileSize: 30, iconSize: 17, titleSize: 12.6, bodySize: 11.2 })}
    ${drawIconCard(rtr2.x, rtr2.y, rtr2.w, rtr2.h, "network", "DB Router 2 (HAProxy)", ["Dự phòng & ngắt phiên cũ"], { tileSize: 30, iconSize: 17, titleSize: 12.6, bodySize: 11.2 })}

    ${drawIconCard(p1.x, p1.y, p1.w, p1.h, "database", "patroni-1 (Miền A)", ["PostgreSQL + etcd", "Sync Standby (lag = 0)"], { iconPos: "top", tileSize: 30, iconSize: 17, titleSize: 12.8, bodySize: 11.4 })}
    ${drawIconCard(p2.x, p2.y, p2.w, p2.h, "database", "patroni-2 (Miền B)", ["PostgreSQL + etcd", "Primary (mẫu) • Đọc/Ghi"], { iconPos: "top", tileSize: 30, iconSize: 17, titleSize: 12.8, bodySize: 11.4 })}
    ${drawIconCard(p3.x, p3.y, p3.w, p3.h, "database", "patroni-3 (Miền C)", ["PostgreSQL + etcd", "Standby / tự nối lịch sử"], { iconPos: "top", tileSize: 30, iconSize: 17, titleSize: 12.8, bodySize: 11.4 })}

    ${drawIconCard(storage.x, storage.y, storage.w, storage.h, "hard-drive", "Cụm Storage Node (3+ nút)", ["Đa miền lỗi (RF = 2)"], { titleSize: 13 })}
    ${drawIconCard(wal.x, wal.y, wal.w, wal.h, "file-text", "Kho lưu trữ WAL (Volume)", ["Lưu nhật ký WAL (PITR)"], { titleSize: 13 })}
  `;
  return buildSvgDiagram({ name: "hinh-2-2-topo-ha-dong-bo", width: w, height: h, body });
}

const erdDiagram = buildErdDiagram({
  name: "hinh-2-3-erd-tong-quat",
  title: "SƠ ĐỒ THỰC THỂ – LIÊN KẾT (ERD) TỔNG QUÁT POSTGRESQL 16 VÀ SQLITE LOCAL LEDGER",
  width: 1180,
  height: 720,
  entities: [
    {
      id: "cluster_control",
      x: 20,
      y: 54,
      w: 220,
      cols: [
        ["singleton", "PK"],
        ["namespace_id", "UNI"],
        ["recovery_epoch", ""],
        ["mode (ACTIVE/RECOVER)", ""],
      ],
    },
    {
      id: "files",
      x: 300,
      y: 54,
      w: 225,
      cols: [
        ["file_id", "PK"],
        ["version_id", "UNI"],
        ["original_name", ""],
        ["size_bytes", ""],
        ["expected_sha256", ""],
        ["state / revision", ""],
      ],
    },
    {
      id: "upload_sessions",
      x: 615,
      y: 54,
      w: 235,
      cols: [
        ["upload_id", "PK"],
        ["file_id", "FK, UNI"],
        ["state / revision", ""],
        ["chunk_size / RF", ""],
        ["active_claims", ""],
        ["expires_at", ""],
      ],
    },
    {
      id: "idempotency_records",
      x: 940,
      y: 54,
      w: 220,
      cols: [
        ["operation, key", "PK"],
        ["request_sha256", ""],
        ["upload_id", "FK, UNI"],
        ["created_at", ""],
      ],
    },
    {
      id: "download_leases",
      x: 20,
      y: 274,
      w: 220,
      cols: [
        ["read_id", "PK"],
        ["file_id, version_id", "FK"],
        ["lease_token", "UNI"],
        ["state", ""],
        ["expires_at", ""],
      ],
    },
    {
      id: "manifest_parts",
      x: 300,
      y: 274,
      w: 225,
      cols: [
        ["version_id, part_index", "PK, FK"],
        ["chunk_id", "FK, UNI"],
        ["size_bytes", ""],
        ["checksum_sha256", ""],
      ],
    },
    {
      id: "upload_parts",
      x: 615,
      y: 274,
      w: 235,
      cols: [
        ["chunk_id", "PK"],
        ["upload_id", "FK"],
        ["part_index", ""],
        ["checksum_sha256", ""],
        ["state / revision", ""],
        ["claim_token", ""],
      ],
    },
    {
      id: "jobs",
      x: 940,
      y: 274,
      w: 220,
      cols: [
        ["job_id", "PK"],
        ["kind, dedup_key", "UNI"],
        ["target_id", ""],
        ["state / attempts", ""],
        ["fencing_token", ""],
      ],
    },
    {
      id: "storage_nodes",
      x: 20,
      y: 500,
      w: 220,
      cols: [
        ["node_id", "PK"],
        ["failure_domain", ""],
        ["active_incarnation", "FK"],
        ["health_state", ""],
        ["health_generation", ""],
      ],
    },
    {
      id: "node_budgets",
      x: 300,
      y: 500,
      w: 225,
      cols: [
        ["node_id, incarnation", "PK, FK"],
        ["recovery_epoch", ""],
        ["incarnation_state", ""],
        ["allocatable_bytes", ""],
        ["charged_bytes", ""],
      ],
    },
    {
      id: "allocations",
      x: 615,
      y: 500,
      w: 235,
      cols: [
        ["allocation_id", "PK"],
        ["chunk_id", "FK"],
        ["node_id, incarnation", "FK"],
        ["recovery_epoch / gen", ""],
        ["state / replica_health", ""],
        ["charged_bytes", ""],
        ["ack_hash / cleanup_at", ""],
      ],
    },
    {
      id: "sqlite_allocations",
      x: 940,
      y: 500,
      w: 220,
      infra: true,
      cols: [
        ["allocation_id", "PK"],
        ["epoch / generation", ""],
        ["chunk_id", ""],
        ["state (STORED/DEL)", ""],
        ["cleanup_complete", ""],
      ],
    },
  ],
  relations: [
    {
      from: "files",
      to: "upload_sessions",
      fromSide: "r",
      toSide: "l",
      label: "tạo",
      cardFrom: "1",
      cardTo: "1",
      dx: 570,
      dw: 28,
      dh: 18,
    },
    {
      from: "upload_sessions",
      to: "idempotency_records",
      fromSide: "r",
      toSide: "l",
      label: "khớp",
      cardFrom: "1",
      cardTo: "1",
      c1x: 0,
      c1y: -6,
      c2x: 0,
      c2y: -6,
      dx: 895,
      dw: 28,
      dh: 18,
    },
    {
      from: "files",
      to: "manifest_parts",
      fromSide: "b",
      toSide: "t",
      label: "chốt",
      cardFrom: "1",
      cardTo: "N",
      dx: 412,
      dy: 239,
      dw: 28,
      dh: 17,
    },
    {
      from: "upload_sessions",
      to: "upload_parts",
      fromSide: "b",
      toSide: "t",
      label: "chứa",
      cardFrom: "1",
      cardTo: "N",
      dx: 732,
      dy: 239,
      dw: 28,
      dh: 17,
    },
    {
      from: "manifest_parts",
      to: "upload_parts",
      fromSide: "r",
      toSide: "l",
      label: "trỏ",
      cardFrom: "1",
      cardTo: "1",
      c1y: -5,
      c2y: -5,
      dx: 570,
      dw: 28,
      dh: 18,
    },
    {
      from: "files",
      to: "download_leases",
      fromSide: "l",
      toSide: "t",
      fromOff: 62,
      route: "hv",
      label: "khóa đọc",
      cardFrom: "1",
      cardTo: "N",
      dx: 130,
      dy: 232,
      dw: 34,
      dh: 17,
    },
    {
      from: "upload_parts",
      to: "allocations",
      fromSide: "b",
      toSide: "t",
      label: "cấp phát",
      cardFrom: "1",
      cardTo: "N",
      dx: 732,
      dy: 463,
      dw: 34,
      dh: 17,
    },
    {
      from: "storage_nodes",
      to: "node_budgets",
      fromSide: "r",
      toSide: "l",
      label: "gồm",
      cardFrom: "1",
      cardTo: "N",
      c1y: -5,
      c2y: -5,
      dx: 270,
      dw: 24,
      dh: 17,
    },
    {
      from: "node_budgets",
      to: "allocations",
      fromSide: "r",
      toSide: "l",
      label: "tính tải",
      cardFrom: "1",
      cardTo: "N",
      c1y: -5,
      c2y: -5,
      dx: 570,
      dw: 32,
      dh: 18,
    },
    {
      from: "allocations",
      to: "sqlite_allocations",
      fromSide: "r",
      toSide: "l",
      dashed: true,
      label: "đối soát",
      cardFrom: "1",
      cardTo: "0..1",
      c1y: -6,
      c2y: -6,
      dx: 895,
      dw: 32,
      dh: 18,
    },
  ],
  notes: [
    {
      x: 20,
      y: 676,
      w: 1140,
      h: 30,
      text: "Ghi chú: Sơ đồ gom node_incarnations và node_budgets theo khóa (node_id, incarnation); cụm PostgreSQL 16 còn gồm write_attempts, node_health_polls và admission_counters.",
    },
  ],
});

function diagramStreamingUpload() {
  const w = 1080;
  const h = 804;
  const cols = [115, 326, 540, 754, 965];
  const lifelines = cols
    .map(
      (cx) =>
        `<line x1="${cx}" y1="88" x2="${cx}" y2="776" stroke="#9CA3AF" stroke-width="1.3" stroke-dasharray="5 4"/>`
    )
    .join("");

  const body = `
    <text x="${w / 2}" y="22" text-anchor="middle" font-size="16" font-weight="700" fill="${PALETTE.ink}">LUỒNG UPLOAD STREAMING CÓ TIẾP TỤC VÀ ĐỐI SOÁT LỖI</text>

    ${lifelines}

    ${cleanBox(20, 44, 190, 44, "Client (Trình duyệt)", [], { titleSize: 13 })}
    ${cleanBox(228, 44, 196, 44, "API / Internal", [], { titleSize: 13 })}
    ${cleanBox(442, 44, 196, 44, "Dịch vụ Transfer", [], { titleSize: 13 })}
    ${cleanBox(656, 44, 196, 44, "Storage Node (RF = 2)", [], { titleSize: 13 })}
    ${cleanBox(870, 44, 190, 44, "Dịch vụ Worker", [], { titleSize: 13 })}

    ${cleanBox(26, 102, 178, 40, "Băm SHA-256 trước", [
      "Từng phần & toàn tệp",
    ], { titleSize: 12, bodySize: 11 })}

    ${polyline([[115, 162], [326, 162]], { markerEnd: "arrow" })}
    ${drawEdgeLabel(220, 152, "1. Mở phiên (khóa chống lặp)", { size: 11.5 })}

    ${polyline([[326, 188], [115, 188]], { markerEnd: "arrow", dashed: true })}
    ${drawEdgeLabel(220, 188, "Trả mã phiên tải lên", { size: 11.2 })}

    ${tierFrame(24, 212, 1032, 232, "LẶP CHO TỪNG PHẦN (STREAMING)")}

    ${polyline([[115, 244], [540, 244]], { markerEnd: "arrow" })}
    ${drawEdgeLabel(327, 236, "2. Gửi luồng dữ liệu từng phần", { size: 11.8 })}

    ${polyline([[540, 274], [326, 274]], { markerEnd: "arrow" })}
    ${drawEdgeLabel(433, 266, "3. Kiểm tra ngưỡng & xin giữ chỗ", { size: 11.5 })}

    ${polyline([[326, 300], [540, 300]], { markerEnd: "arrow", dashed: true })}
    ${drawEdgeLabel(433, 300, "Cấp phát nút khác miền lỗi", { size: 11.2 })}

    ${polyline([[540, 334], [754, 334]], { markerEnd: "arrow" })}
    ${drawEdgeLabel(647, 334, ["4. Ghi dòng song song", "(đệm ≤ 256 KiB, áp lực ngược)"], { size: 11.2 })}

    ${cleanBox(666, 360, 176, 36, "Ghi bền đĩa & sổ cái", [], { titleSize: 12 })}

    ${polyline([[754, 410], [540, 410]], { markerEnd: "arrow", dashed: true })}
    ${drawEdgeLabel(647, 410, "Xác nhận đã lưu", { size: 11.2 })}

    ${polyline([[540, 430], [326, 430]], { markerEnd: "arrow" })}
    ${drawEdgeLabel(433, 430, "5. Xác nhận phần xong", { size: 11.5 })}

    ${tierFrame(24, 462, 1032, 114, "NHÁNH A: PHỤC HỒI KHI ĐỨT MẠNG (RESUME)")}
    ${polyline([[115, 488], [326, 488]], { markerEnd: "arrow" })}
    ${drawEdgeLabel(220, 482, "Hỏi phần đã xác nhận", { size: 11.2 })}
    ${polyline([[326, 512], [115, 512]], { markerEnd: "arrow", dashed: true })}
    ${drawEdgeLabel(220, 512, "Danh sách phần hợp lệ", { size: 11.2 })}
    ${cleanBox(34, 526, 178, 42, "Khớp băm & gửi phần thiếu", [
      "Quay lại Bước 2 truyền tiếp",
    ], { titleSize: 11.5, bodySize: 10.8 })}

    ${tierFrame(24, 592, 1032, 92, "NHÁNH B: MẤT PHẢN HỒI XÁC NHẬN (RECONCILE)")}
    ${polyline([[540, 620], [326, 620]], { markerEnd: "arrow" })}
    ${drawEdgeLabel(433, 614, ["Báo chưa rõ kết quả", "(giữ nguyên giữ chỗ)"], { size: 11 })}
    ${polyline([[326, 646], [965, 646]], { markerEnd: "arrow" })}
    ${drawEdgeLabel(645, 646, "Giao việc đối soát bản sao", { size: 11.5 })}
    ${polyline([[965, 668], [754, 668]], { markerEnd: "arrow", markerStart: "arrow", dashed: true })}
    ${drawEdgeLabel(860, 668, ["Kiểm tra đĩa thật", "→ khôi phục / thử lại"], { size: 11 })}

    ${polyline([[115, 706], [326, 706]], { markerEnd: "arrow" })}
    ${drawEdgeLabel(220, 700, "6. Yêu cầu hoàn tất tệp", { size: 11.8 })}

    ${polyline([[326, 732], [965, 732]], { markerEnd: "arrow" })}
    ${drawEdgeLabel(645, 728, "7. Chốt danh mục & xếp hàng xác minh", { size: 11.8 })}

    ${polyline([[965, 764], [754, 764]], { markerEnd: "arrow", markerStart: "arrow" })}
    ${drawEdgeLabel(860, 764, ["8. Đọc dòng xác minh", "→ công bố sẵn sàng"], { size: 11.2 })}
  `;
  return buildSvgDiagram({ name: "hinh-2-4-streaming-upload-resume", width: w, height: h, body });
}

function diagramFencing() {
  const w = 1040;
  const h = 422;
  const body = `
    <text x="${w / 2}" y="22" text-anchor="middle" font-size="16" font-weight="700" fill="${PALETTE.ink}">CƠ CHẾ FENCING BA TẦNG VÀ VÒNG ĐỜI SỔ CÁI DUNG LƯỢNG</text>

    ${tierFrame(24, 48, 992, 152, "BA LỚP FENCING BẢO VỆ XUYÊN SUỐT CỤM")}

    ${cleanBox(42, 72, 308, 112, "Tầng 1: Thế hệ (Theo bản sao)", [
      "Tăng đơn điệu mỗi lần cấp phát/thử lại",
      "Chặn tiến trình chậm ghi đè hoặc xóa nhầm",
    ], { titleSize: 13, bodySize: 11.8 })}

    ${cleanBox(366, 72, 308, 112, "Tầng 2: Định danh đĩa (Theo nút)", [
      "Gắn định danh riêng cho từng ổ vật lý",
      "Phát hiện thay đĩa mới và cách ly kịp thời",
    ], { titleSize: 13, bodySize: 11.8 })}

    ${cleanBox(690, 72, 308, 112, "Tầng 3: Kỷ nguyên (Toàn cụm)", [
      "Đồng bộ chung mọi dịch vụ và nút lưu trữ",
      "Chặn yêu cầu thuộc kỷ nguyên cũ sau PITR",
    ], { titleSize: 13, bodySize: 11.8 })}

    ${polyline([[196, 184], [196, 214]], { dashed: true })}
    ${polyline([[520, 184], [520, 214]], { dashed: true })}
    ${polyline([[844, 184], [844, 214]], { dashed: true })}
    ${polyline([[196, 214], [844, 214]], { dashed: true })}
    ${polyline([[520, 214], [520, 262]], { markerEnd: "arrow", dashed: true })}
    ${drawEdgeLabel(520, 236, "Kiểm tra hợp lệ ở mọi bước đọc, ghi và xóa", { size: 11.8 })}

    ${tierFrame(24, 262, 992, 138, "VÒNG ĐỜI SỔ CÁI DUNG LƯỢNG (CHỐNG RÒ RỈ GIỮ CHỖ)")}
    ${cleanBox(42, 290, 212, 92, "1. Giữ chỗ khi cấp phát", [
      "Cộng dung lượng dự kiến",
      "trước khi truyền dữ liệu",
    ], { titleSize: 12.5, bodySize: 11.5 })}
    ${cleanBox(290, 290, 212, 92, "2. Chờ thu hồi khi lỗi/xóa", [
      "Đánh dấu chờ dọn nhưng",
      "giữ nguyên phần đã tính",
    ], { titleSize: 12.5, bodySize: 11.5 })}
    ${cleanBox(538, 290, 212, 92, "3. Xóa vật lý tại đĩa", [
      "Ghi dấu hủy và xóa tệp",
      "thật trên nút lưu trữ",
    ], { titleSize: 12.5, bodySize: 11.5 })}
    ${cleanBox(786, 290, 212, 92, "4. Hoàn trả hạn mức", [
      "Chỉ trừ sổ cái sau khi",
      "nhận xác nhận xóa bền",
    ], { titleSize: 12.5, bodySize: 11.5, strokeWidth: 2 })}

    ${polyline([[254, 336], [290, 336]], { markerEnd: "arrow" })}
    ${polyline([[502, 336], [538, 336]], { markerEnd: "arrow" })}
    ${polyline([[750, 336], [786, 336]], { markerEnd: "arrow" })}
  `;
  return buildSvgDiagram({ name: "hinh-2-5-fencing-ba-tang", width: w, height: h, body });
}

function diagramHaFailoverPitr() {
  const w = 1040;
  const h = 474;
  const body = `
    <text x="${w / 2}" y="22" text-anchor="middle" font-size="16" font-weight="700" fill="${PALETTE.ink}">CHUYỂN ĐỔI DỰ PHÒNG ĐỒNG BỘ VÀ PHỤC HỒI THEO MỐC THỜI GIAN</text>

    ${tierFrame(24, 50, 484, 400, "A. CHUYỂN ĐỔI DỰ PHÒNG ĐỒNG BỘ (RPO = 0)")}
    ${cleanBox(44, 78, 444, 54, "1. Sự cố nút chính hoặc mất kết nối", [
      "Khóa lãnh đạo hết hạn; đánh giá số nút còn lại",
    ], { titleSize: 13, bodySize: 11.8 })}
    ${cleanBox(44, 166, 212, 84, "2a. Còn nút dự phòng", [
      "Thăng cấp nút không độ trễ",
      "Ngắt phiên & cô lập nút cũ",
    ], { titleSize: 12.5, bodySize: 11.5 })}
    ${cleanBox(276, 166, 212, 84, "2b. Mất hết nút dự phòng", [
      "Giữ chế độ đồng bộ chặt",
      "Chặn thao tác ghi mới",
    ], { titleSize: 12.5, bodySize: 11.5, dashed: true })}
    ${cleanBox(44, 284, 444, 54, "3. Tái gia nhập cụm khi phục hồi", [
      "Nút cũ tự đồng bộ lại lịch sử về mốc mới",
    ], { titleSize: 13, bodySize: 11.8 })}
    ${cleanBox(44, 372, 444, 58, "4. Kết quả bảo đảm", [
      "Không mất giao dịch đã xác nhận • Không tách đôi cụm",
    ], { titleSize: 13, bodySize: 11.8, strokeWidth: 2 })}

    ${tierFrame(532, 50, 484, 400, "B. PHỤC HỒI PITR & ĐỐI SOÁT KỶ NGUYÊN HAI PHA")}
    ${cleanBox(552, 78, 444, 54, "1. Khôi phục CSDL về mốc thời gian T₁", [
      "Đưa cụm vào chế độ bảo trì, chặn truy cập đọc/ghi",
    ], { titleSize: 13, bodySize: 11.8 })}
    ${cleanBox(552, 160, 444, 54, "2. Pha 1: Khóa bảo trì và đối soát nút lưu trữ", [
      "Cấp kỷ nguyên mới và kiểm tra dữ liệu thực tế trên đĩa",
    ], { titleSize: 13, bodySize: 11.8 })}
    ${cleanBox(552, 246, 212, 88, "3a. Dữ liệu thuộc mốc ≤ T₁", [
      "Nhận lại phần khớp danh mục",
      "Tự bù bản thiếu; giữ dấu đã xóa",
    ], { titleSize: 12.5, bodySize: 11.5 })}
    ${cleanBox(784, 246, 212, 88, "3b. Dữ liệu sau mốc T₁", [
      "Không có trong bản khôi phục",
      "Cách ly an toàn, không xóa nhầm",
    ], { titleSize: 12.5, bodySize: 11.5, dashed: true })}
    ${cleanBox(552, 372, 444, 58, "4. Pha 2: Kích hoạt kỷ nguyên mới & mở phục vụ", [
      "Tái lập sổ cái; chỉ dọn vùng cách ly khi xác nhận",
    ], { titleSize: 13, bodySize: 11.8, strokeWidth: 2 })}

    ${polyline([[266, 132], [266, 148], [150, 148], [150, 166]], { markerEnd: "arrow" })}
    ${polyline([[266, 148], [382, 148], [382, 166]], { markerEnd: "arrow" })}
    ${polyline([[150, 250], [150, 266], [266, 266], [266, 284]], { markerEnd: "arrow" })}
    ${polyline([[382, 250], [382, 266], [266, 266]], {})}
    ${polyline([[266, 338], [266, 372]], { markerEnd: "arrow" })}

    ${polyline([[774, 132], [774, 160]], { markerEnd: "arrow" })}
    ${polyline([[774, 214], [774, 230], [658, 230], [658, 246]], { markerEnd: "arrow" })}
    ${polyline([[774, 230], [890, 230], [890, 246]], { markerEnd: "arrow" })}
    ${polyline([[658, 334], [658, 352], [774, 352], [774, 372]], { markerEnd: "arrow" })}
    ${polyline([[890, 334], [890, 352], [774, 352]], {})}
  `;
  return buildSvgDiagram({ name: "hinh-2-6-ha-failover-pitr", width: w, height: h, body });
}

function diagramRssChart() {
  const w = 1120;
  const h = 440;
  const services = [
    { name: "api", vals: [88.5, 89.0, 89.2] },
    { name: "internal", vals: [88.4, 88.9, 88.9] },
    { name: "transfer", vals: [76.2, 82.7, 97.1] },
    { name: "worker", vals: [91.8, 99.6, 99.5] },
    { name: "storage-node-1", vals: [14.5, 14.7, 14.7] },
    { name: "storage-node-2", vals: [14.5, 14.7, 14.6] },
    { name: "storage-node-3", vals: [14.5, 14.5, 14.6] },
  ];
  const chartX = 96;
  const chartY = 84;
  const chartW = 980;
  const chartH = 266;
  const maxY = 120;
  const fills = ["#FFFFFF", "#9CA3AF", "#111827"];
  const labels = ["Baseline (trước tải)", "Sau Upload & Finalize (1 GiB)", "Sau Download & Tải hỗn hợp"];

  const gridLines = [0, 30, 60, 90, 120]
    .map((tick) => {
      const y = chartY + chartH - (tick / maxY) * chartH;
      return `
        <line x1="${chartX}" y1="${y}" x2="${chartX + chartW}" y2="${y}" stroke="${tick === 0 ? "#000000" : "#E5E7EB"}" stroke-width="${tick === 0 ? 1.5 : 1}"/>
        <text x="${chartX - 12}" y="${y}" text-anchor="end" dominant-baseline="central" font-size="11.5" fill="${PALETTE.ink}">${tick} MiB</text>
      `;
    })
    .join("");

  const groupW = chartW / services.length;
  const barW = 28;
  const gap = 8;

  const bars = services
    .map((svc, idx) => {
      const gx = chartX + idx * groupW + groupW / 2;
      const totalGroupW = barW * 3 + gap * 2;
      const startX = gx - totalGroupW / 2;
      const rects = svc.vals
        .map((v, bi) => {
          const bh = (v / maxY) * chartH;
          const bx = startX + bi * (barW + gap);
          const by = chartY + chartH - bh;
          return `
            <rect x="${bx}" y="${by}" width="${barW}" height="${bh}" fill="${fills[bi]}" stroke="#000000" stroke-width="1.2"/>
            <text x="${bx + barW / 2}" y="${by - 8}" text-anchor="middle" font-size="10" font-weight="600" fill="${PALETTE.ink}">${v.toFixed(1)}</text>
          `;
        })
        .join("");
      return `
        ${rects}
        <text x="${gx}" y="${chartY + chartH + 22}" text-anchor="middle" font-size="12" font-weight="700" fill="${PALETTE.ink}">${esc(svc.name)}</text>
      `;
    })
    .join("");

  const legend = labels
    .map((lbl, i) => {
      const lx = 180 + i * 275;
      return `
        <rect x="${lx}" y="46" width="16" height="12" fill="${fills[i]}" stroke="#000000" stroke-width="1.2"/>
        <text x="${lx + 24}" y="52" dominant-baseline="central" font-size="11.5" font-weight="600" fill="${PALETTE.ink}">${esc(lbl)}</text>
      `;
    })
    .join("");

  const body = `
    <text x="${w / 2}" y="22" text-anchor="middle" font-size="15" font-weight="700" fill="${PALETTE.ink}">MỨC TIÊU THỤ BỘ NHỚ VẬT LÝ (RSS) THEO TIẾN TRÌNH KHI TRUYỀN TỆP 1 GiB (RF = 2)</text>
    ${legend}
    ${gridLines}
    <line x1="${chartX}" y1="${chartY}" x2="${chartX}" y2="${chartY + chartH}" stroke="#000000" stroke-width="1.5"/>
    ${bars}
    <text x="${w / 2}" y="${h - 14}" text-anchor="middle" font-size="11.5" fill="${PALETTE.textMuted}">Nguồn: Chỉ số Prometheus (process_resident_memory_bytes) và /proc/&lt;pid&gt;/statm khi tải tệp 1 GiB (128 phần x 8 MiB)</text>
  `;
  return buildSvgDiagram({ name: "hinh-3-1-bieu-do-rss", width: w, height: h, body });
}

export const DIAGRAMS = [
  diagramProblemSpace(),
  diagramHld(),
  diagramHaTopology(),
  erdDiagram,
  diagramStreamingUpload(),
  diagramFencing(),
  diagramHaFailoverPitr(),
  diagramRssChart(),
];
