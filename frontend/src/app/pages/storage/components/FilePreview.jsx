import { useEffect, useState } from "react";
import clsx from "clsx";
import {
  DocumentTextIcon,
  ExclamationCircleIcon,
  FilmIcon,
  MusicalNoteIcon,
  PhotoIcon,
  PlayIcon,
} from "@heroicons/react/24/outline";
import { v2DownloadUrl } from "api/storageV2/catalog";
import { formatBinaryBytes } from "utils/formatStorage";
import {
  MAX_TEXT_PREVIEW_BYTES,
  detectPreviewKind,
} from "../utils/filePreview";

export default function FilePreview({ file, compact = false }) {
  const detection = detectPreviewKind(file);
  const [mediaActive, setMediaActive] = useState(false);
  const [mediaError, setMediaError] = useState(false);
  const [state, setState] = useState({
    loading: false,
    error: "",
    text: "",
    imageUrl: "",
  });

  const fileId = file?.file_id;
  const detectionKind = detection.kind;
  const detectionMime = detection.mime || "";

  useEffect(() => {
    setMediaActive(false);
    setMediaError(false);
  }, [fileId]);

  useEffect(() => {
    if (!fileId || (detectionKind !== "image" && detectionKind !== "text")) {
      setState({ loading: false, error: "", text: "", imageUrl: "" });
      return undefined;
    }

    const controller = new AbortController();
    let objectUrl = "";
    setState({ loading: true, error: "", text: "", imageUrl: "" });

    async function load() {
      try {
        const headers = {};
        if (detectionKind === "text") {
          headers.Range = `bytes=0-${MAX_TEXT_PREVIEW_BYTES - 1}`;
        }
        const response = await fetch(v2DownloadUrl(fileId), {
          method: "GET",
          credentials: "omit",
          headers,
          signal: controller.signal,
        });
        if (!response.ok && response.status !== 206) {
          throw new Error(
            `Không thể tải bản xem trước (HTTP ${response.status}).`,
          );
        }
        const buffer = await response.arrayBuffer();
        if (controller.signal.aborted) return;

        if (detectionKind === "image") {
          const blob = new Blob([buffer], {
            type: detectionMime || "image/png",
          });
          objectUrl = URL.createObjectURL(blob);
          setState({ loading: false, error: "", text: "", imageUrl: objectUrl });
        } else {
          const decoder = new TextDecoder("utf-8", { fatal: false });
          const content = decoder.decode(buffer);
          setState({ loading: false, error: "", text: content, imageUrl: "" });
        }
      } catch (error) {
        if (error?.name === "AbortError" || controller.signal.aborted) return;
        setState({
          loading: false,
          error: error?.message || "Không thể tải bản xem trước.",
          text: "",
          imageUrl: "",
        });
      }
    }

    void load();

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [fileId, detectionKind, detectionMime]);

  if (detection.kind === "none") return null;

  if (detection.kind === "empty") {
    return (
      <div className="dark:border-white/12 dark:bg-[#1a1f2c] dark:text-slate-300 rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-6 text-center text-xs text-slate-600">
        Tệp rỗng (0 byte).
      </div>
    );
  }

  if (detection.kind === "too_large") {
    return (
      <div className="dark:border-white/12 dark:bg-[#1a1f2c] dark:text-slate-300 flex items-center gap-2.5 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-3 text-xs text-slate-700">
        <PhotoIcon className="size-4 shrink-0 text-slate-500 dark:text-slate-400" />
        <span>{detection.reason}</span>
      </div>
    );
  }

  if (detection.kind === "video" || detection.kind === "audio") {
    const isVideo = detection.kind === "video";
    if (!mediaActive) {
      return (
        <div className="dark:border-white/12 dark:bg-[#1a1f2c] flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5 text-xs text-slate-700 dark:text-slate-200">
            {isVideo ? (
              <FilmIcon className="size-4.5 shrink-0 text-violet-600 dark:text-violet-400" />
            ) : (
              <MusicalNoteIcon className="size-4.5 shrink-0 text-fuchsia-600 dark:text-fuchsia-400" />
            )}
            <span className="truncate font-medium">
              {isVideo ? "Phát video trực tiếp" : "Nghe âm thanh trực tiếp"}
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              setMediaError(false);
              setMediaActive(true);
            }}
            className="bg-primary-600 hover:bg-primary-700 inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium text-white"
          >
            <PlayIcon className="size-3.5" />
            Phát thử
          </button>
        </div>
      );
    }

    return (
      <div className="dark:border-white/12 overflow-hidden rounded-xl border border-slate-200 bg-slate-950">
        {mediaError ? (
          <div className="flex items-center gap-2 p-4 text-xs text-slate-300">
            <ExclamationCircleIcon className="size-4 shrink-0 text-amber-400" />
            <span>
              Trình duyệt không phát được luồng media này trực tiếp — hãy tải
              xuống để mở.
            </span>
          </div>
        ) : isVideo ? (
          <video
            src={v2DownloadUrl(file.file_id)}
            controls
            playsInline
            preload="metadata"
            onError={() => setMediaError(true)}
            className={clsx(
              "w-full bg-black",
              compact ? "max-h-56" : "max-h-[26rem]",
            )}
          />
        ) : (
          <div className="p-3">
            <audio
              src={v2DownloadUrl(file.file_id)}
              controls
              preload="metadata"
              onError={() => setMediaError(true)}
              className="w-full"
            />
          </div>
        )}
      </div>
    );
  }

  if (state.loading) {
    return (
      <div
        className={clsx(
          "dark:border-white/12 dark:bg-[#1a1f2c] flex animate-pulse items-center justify-center rounded-xl border border-slate-200 bg-slate-50",
          compact ? "h-44" : "h-64",
        )}
      >
        <span className="dark:text-slate-300 text-xs text-slate-500">
          Đang tải bản xem trước…
        </span>
      </div>
    );
  }

  if (state.error) {
    return (
      <div className="dark:border-white/12 dark:bg-[#1a1f2c] dark:text-slate-300 flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-3 text-xs text-slate-700">
        <ExclamationCircleIcon className="size-4 shrink-0 text-amber-500" />
        <span>{state.error}</span>
      </div>
    );
  }

  if (detection.kind === "image" && state.imageUrl) {
    return (
      <div className="dark:border-white/12 dark:bg-[#0e1118] overflow-hidden rounded-xl border border-slate-200 bg-[radial-gradient(#cbd5e1_1px,transparent_1px)] [background-size:12px_12px] dark:bg-[radial-gradient(#283044_1px,transparent_1px)]">
        <div className="flex items-center justify-center p-3">
          <img
            src={state.imageUrl}
            alt={`Xem trước ${file.original_name}`}
            className={clsx(
              "max-w-full rounded-lg object-contain shadow-xs",
              compact ? "max-h-56" : "max-h-[26rem]",
            )}
          />
        </div>
      </div>
    );
  }

  if (detection.kind === "text") {
    return (
      <div className="dark:border-white/12 overflow-hidden rounded-xl border border-slate-200 bg-[#0d1117] text-slate-100 [color-scheme:dark]">
        <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-white/[0.04] px-3.5 py-2 text-[11px] text-slate-300">
          <span className="flex items-center gap-1.5 font-medium">
            <DocumentTextIcon className="size-3.5 text-sky-400" />
            Xem trước văn bản
          </span>
          <span className="tabular-nums text-slate-400">
            {detection.truncated
              ? `64 KiB đầu / ${formatBinaryBytes(file.size_bytes)}`
              : formatBinaryBytes(file.size_bytes)}
          </span>
        </div>
        <pre
          className={clsx(
            "overflow-x-hidden overflow-y-auto p-3.5 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-slate-200",
            compact ? "max-h-56" : "max-h-96",
          )}
        >
          {state.text || "(Trống)"}
        </pre>
      </div>
    );
  }

  return null;
}
