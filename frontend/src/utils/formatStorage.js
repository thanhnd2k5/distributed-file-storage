export const V2_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isUuid(value) {
  return V2_UUID_RE.test(value ?? "");
}

export function formatBinaryBytes(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return "Chưa có";
  }
  const bytes = Number(value);
  if (bytes < 1024) return `${bytes} byte`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let size = bytes / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${new Intl.NumberFormat("vi-VN", {
    maximumFractionDigits: 2,
  }).format(size)} ${units[index]}`;
}

export function formatTimestampVi(value) {
  if (!value) return "Chưa có";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "Chưa có";
  return new Intl.DateTimeFormat("vi-VN", {
    dateStyle: "short",
    timeStyle: "medium",
  }).format(date);
}

export function shortSha256(hash) {
  if (!hash || typeof hash !== "string") return "Chưa có";
  if (hash.length <= 16) return hash;
  return `${hash.slice(0, 12)}…${hash.slice(-8)}`;
}
