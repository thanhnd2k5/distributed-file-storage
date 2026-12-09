export const STATUS_META = {
  AVAILABLE: { label: "Sẵn sàng", color: "success" },
  ACTIVE: { label: "Hoạt động", color: "success" },
  VERIFIED: { label: "Đã xác minh", color: "success" },
  STORED: { label: "Đã lưu", color: "success" },
  COMPLETED: { label: "Hoàn tất", color: "success" },
  DONE: { label: "Đã xong", color: "success" },

  UPLOADING: { label: "Đang tải lên", color: "info" },
  OPEN: { label: "Đang mở", color: "info" },
  PREPARING: { label: "Đang kiểm tra", color: "info" },
  CREATING: { label: "Đang khởi tạo", color: "info" },
  VERIFYING: { label: "Đang xác minh", color: "info" },
  FINALIZING: { label: "Đang hoàn tất", color: "info" },
  FINALIZE: { label: "Xác minh tệp", color: "info" },
  RECONCILE: { label: "Đối soát", color: "info" },
  RECONCILING: { label: "Đang đối soát", color: "info" },
  READY: { label: "Chờ chạy", color: "info" },
  RUNNING: { label: "Đang chạy", color: "info" },
  JOINING: { label: "Đang gia nhập", color: "info" },

  PAUSED: { label: "Tạm dừng", color: "warning" },
  ABORTING: { label: "Đang hủy", color: "warning" },
  CLEANUP: { label: "Dọn dữ liệu", color: "warning" },
  REPAIR: { label: "Tự khôi phục", color: "warning" },
  DELETING: { label: "Đang xóa", color: "warning" },
  SUSPECTED: { label: "Chậm phản hồi", color: "warning" },
  RETRY: { label: "Chờ thử lại", color: "warning" },
  RECOVERING: { label: "Đang phục hồi", color: "warning" },
  UNDER_REPLICATED: { label: "Thiếu bản sao", color: "warning" },
  DELETE_PENDING: { label: "Chờ thu hồi", color: "warning" },

  FAILED: { label: "Thất bại", color: "error" },
  DOWN: { label: "Mất kết nối", color: "error" },
  QUARANTINED: { label: "Cách ly", color: "error" },
  DEAD: { label: "Dừng do lỗi", color: "error" },
  MISSING: { label: "Thiếu dữ liệu", color: "error" },
  CORRUPT: { label: "Hỏng dữ liệu", color: "error" },
  CORRUPTED: { label: "Hỏng dữ liệu", color: "error" },
  UNAVAILABLE: { label: "Không khả dụng", color: "error" },

  IDLE: { label: "Sẵn sàng", color: "neutral" },
  SCRUB: { label: "Quét toàn vẹn", color: "neutral" },
  HEALTH: { label: "Kiểm tra sức khỏe", color: "neutral" },
  DELETED: { label: "Đã xóa", color: "neutral" },
  ABORTED: { label: "Đã hủy", color: "neutral" },
  EXPIRED: { label: "Hết hạn", color: "neutral" },
  RETIRED: { label: "Đã ngừng dùng", color: "neutral" },
  INACTIVE: { label: "Ngừng hoạt động", color: "neutral" },
  DISABLED: { label: "Đã tắt", color: "neutral" },
  UNKNOWN: { label: "Chưa rõ", color: "neutral" },
};

export function getStatusMeta(status) {
  const key = String(status || "UNKNOWN").toUpperCase();
  return STATUS_META[key] || { label: status || "Chưa rõ", color: "neutral" };
}

export const JOB_KIND_OPTIONS = [
  { value: "", label: "Tất cả loại" },
  { value: "FINALIZE", label: "Xác minh tệp (FINALIZE)" },
  { value: "REPAIR", label: "Khôi phục bản sao (REPAIR)" },
  { value: "CLEANUP", label: "Dọn dữ liệu (CLEANUP)" },
  { value: "RECONCILE", label: "Đối soát (RECONCILE)" },
  { value: "SCRUB", label: "Quét toàn vẹn (SCRUB)" },
  { value: "HEALTH", label: "Kiểm tra node (HEALTH)" },
];

export const JOB_STATE_OPTIONS = [
  { value: "", label: "Đang xử lý / Cần chú ý" },
  { value: "READY", label: "Chờ chạy (READY)" },
  { value: "RUNNING", label: "Đang chạy (RUNNING)" },
  { value: "RETRY", label: "Chờ thử lại (RETRY)" },
  { value: "DEAD", label: "Dừng do lỗi (DEAD)" },
  { value: "DONE", label: "Đã hoàn tất (DONE)" },
];

export function formatRelativeTimeVi(value) {
  if (!value) return "Chưa có";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "Chưa có";
  const diffSec = Math.round((date.getTime() - Date.now()) / 1000);
  const absSec = Math.abs(diffSec);
  if (absSec < 15) return "Vừa xong";
  if (absSec < 60) {
    return diffSec < 0 ? `${absSec} giây trước` : `sau ${absSec} giây`;
  }
  const absMin = Math.round(absSec / 60);
  if (absMin < 60) {
    return diffSec < 0 ? `${absMin} phút trước` : `sau ${absMin} phút`;
  }
  const absHour = Math.round(absMin / 60);
  if (absHour < 24) {
    return diffSec < 0 ? `${absHour} giờ trước` : `sau ${absHour} giờ`;
  }
  const absDay = Math.round(absHour / 24);
  if (absDay < 7) {
    return diffSec < 0 ? `${absDay} ngày trước` : `sau ${absDay} ngày`;
  }
  return new Intl.DateTimeFormat("vi-VN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function formatSpeed(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "";
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  const kib = bytesPerSec / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KiB/s`;
  return `${(kib / 1024).toFixed(1)} MiB/s`;
}

export function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86400) return "";
  if (seconds < 60) return `còn ~${Math.max(1, Math.ceil(seconds))}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.ceil(seconds % 60);
  if (mins < 60) return `còn ~${mins}p ${secs}s`;
  const hours = Math.floor(mins / 60);
  return `còn ~${hours}g ${mins % 60}p`;
}

export function getFileCategory(name = "") {
  const ext = name.includes(".")
    ? name.slice(name.lastIndexOf(".") + 1).toLowerCase()
    : "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"].includes(ext)) {
    return "image";
  }
  if (["mp4", "mov", "webm", "mkv", "avi", "mp3", "wav", "flac", "aac", "ogg"].includes(ext)) {
    return "media";
  }
  if (
    [
      "txt",
      "md",
      "pdf",
      "doc",
      "docx",
      "json",
      "xml",
      "csv",
      "xls",
      "xlsx",
      "tsv",
      "log",
      "yml",
      "yaml",
      "py",
      "js",
      "jsx",
      "ts",
      "tsx",
      "css",
      "html",
      "sql",
      "sh",
      "conf",
      "ini",
      "toml",
    ].includes(ext)
  ) {
    return "document";
  }
  return "other";
}

export function getFileExtension(name = "") {
  if (!name || !name.includes(".")) return "";
  return name.slice(name.lastIndexOf(".") + 1).toUpperCase().slice(0, 8);
}
