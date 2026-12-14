import { buildActivityDiagram } from "./scripts/activity_svg.mjs";
import { buildErdDiagram } from "./scripts/erd_svg.mjs";

export const DIAGRAMS = [
  buildActivityDiagram({
    name: "hinh-1-1-hoat-dong-mau",
    title: "Biểu đồ hoạt động xử lý yêu cầu mẫu",
    cols: [220, 260, 220],
    nodes: [
      { id: "st", type: "start", col: 1, row: 0 },
      { id: "n1", type: "action", col: 1, row: 1, label: "Tiếp nhận và kiểm tra hợp lệ đầu vào" },
      { id: "d1", type: "decision", col: 1, row: 2, label: "Dữ liệu hợp lệ?" },
      { id: "n2", type: "action", col: 0, row: 3, label: "Trả mã lỗi 400 kèm lý do từ chối" },
      { id: "n3", type: "action", col: 2, row: 3, label: "Lưu bản ghi và phát sự kiện xử lý" },
      { id: "end", type: "end", col: 1, row: 4 },
    ],
    edges: [
      { from: "st", to: "n1" },
      { from: "n1", to: "d1" },
      { from: "d1", to: "n2", fromSide: "l", toSide: "t", label: "Không" },
      { from: "d1", to: "n3", fromSide: "r", toSide: "t", label: "Có" },
      { from: "n2", to: "end", fromSide: "b", toSide: "l" },
      { from: "n3", to: "end", fromSide: "b", toSide: "r" },
    ],
  }),
  buildErdDiagram({
    name: "hinh-1-2-erd-mau",
    title: "Sơ đồ thực thể liên kết mẫu",
    width: 760,
    height: 320,
    entities: [
      {
        id: "orders",
        x: 40,
        y: 70,
        w: 240,
        cols: [
          ["id", "PK"],
          ["code", "UNI"],
          ["status", ""],
          ["created_at", ""],
        ],
      },
      {
        id: "order_items",
        x: 460,
        y: 70,
        w: 250,
        cols: [
          ["id", "PK"],
          ["order_id", "FK"],
          ["item_code", ""],
          ["quantity", ""],
        ],
      },
    ],
    relations: [
      {
        from: "orders",
        to: "order_items",
        fromSide: "r",
        toSide: "l",
        label: "gồm",
        cardFrom: "1",
        cardTo: "N",
      },
    ],
  }),
];
