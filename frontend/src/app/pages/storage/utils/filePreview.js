const IMAGE_MIMES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
};

const VIDEO_EXTENSIONS = new Set(["mp4", "webm", "mov", "m4v", "ogv"]);
const AUDIO_EXTENSIONS = new Set(["mp3", "wav", "ogg", "m4a", "aac", "flac"]);

const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "json",
  "jsonl",
  "log",
  "csv",
  "tsv",
  "xml",
  "yml",
  "yaml",
  "toml",
  "ini",
  "conf",
  "cfg",
  "env",
  "py",
  "js",
  "jsx",
  "ts",
  "tsx",
  "css",
  "scss",
  "html",
  "htm",
  "sql",
  "sh",
  "bash",
  "ps1",
  "dockerfile",
  "gitignore",
  "proto",
  "go",
  "rs",
  "java",
  "c",
  "h",
  "cpp",
]);

export const MAX_IMAGE_PREVIEW_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_TEXT_PREVIEW_BYTES = 64 * 1024; // 64 KiB via HTTP Range

export function detectPreviewKind(file) {
  if (!file || file.state !== "AVAILABLE") return { kind: "none" };
  const name = file.original_name || "";
  const lower = name.toLowerCase();
  const ext = lower.includes(".") ? lower.slice(lower.lastIndexOf(".") + 1) : "";
  const mime = (file.content_type || "").toLowerCase();
  const size = Number(file.size_bytes ?? 0);

  if (ext in IMAGE_MIMES) {
    if (size === 0) return { kind: "empty" };
    if (size > MAX_IMAGE_PREVIEW_BYTES) {
      return {
        kind: "too_large",
        reason: "Ảnh lớn hơn 10 MiB — tải xuống để xem bản gốc.",
      };
    }
    return { kind: "image", mime: IMAGE_MIMES[ext] };
  }

  if (VIDEO_EXTENSIONS.has(ext) || mime.startsWith("video/")) {
    if (size === 0) return { kind: "empty" };
    return { kind: "video", ext };
  }

  if (AUDIO_EXTENSIONS.has(ext) || mime.startsWith("audio/")) {
    if (size === 0) return { kind: "empty" };
    return { kind: "audio", ext };
  }

  if (
    TEXT_EXTENSIONS.has(ext) ||
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml"
  ) {
    if (size === 0) return { kind: "empty" };
    return {
      kind: "text",
      ext,
      truncated: size > MAX_TEXT_PREVIEW_BYTES,
    };
  }

  return { kind: "none" };
}
