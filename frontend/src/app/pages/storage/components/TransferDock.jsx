import clsx from "clsx";
import { Link, useLocation } from "react-router";
import {
  ArrowPathIcon,
  ArrowsPointingOutIcon,
  ArrowUpTrayIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ExclamationTriangleIcon,
  PauseIcon,
  PlayIcon,
  TrashIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { Button } from "components/ui/Button";
import { formatBinaryBytes } from "utils/formatStorage";
import {
  isRecordTerminalAndClean,
  useGlobalUpload,
} from "app/pages/storageV2/context/uploadContext";
import FileGlyph from "./FileGlyph";
import UploadStageBar from "./UploadStageBar";
import { formatEta, formatSpeed } from "../utils/statusMeta";

function phaseHeadline(phase) {
  switch (phase) {
    case "preparing":
      return "Bước 1/3 · Đang kiểm tra SHA-256";
    case "creating":
      return "Bước 2/3 · Đang khởi tạo phiên";
    case "uploading":
      return "Bước 2/3 · Đang tải lên cụm";
    case "verifying":
      return "Bước 3/3 · Đang xác minh toàn vẹn";
    case "aborting":
      return "Đang hủy & thu hồi dữ liệu";
    case "paused":
      return "Đã tạm dừng";
    case "completed":
      return "Tải lên hoàn tất";
    case "failed":
      return "Tải lên thất bại";
    case "aborted":
      return "Đã hủy phiên";
    default:
      return "Tải tệp lên";
  }
}

export default function TransferDock() {
  const { pathname } = useLocation();
  const upload = useGlobalUpload();
  const { view, file, speedBps, totalUploadedBytes } = upload;
  const { record, session } = view;

  if (pathname === "/uploads-v2") return null;
  if (!upload.dockVisible && !view.busy) return null;
  if (!record && !view.busy && !view.error) return null;

  const fileName =
    record?.request?.original_name || file?.name || "Tệp đang tải lên";
  const expectedSize =
    session?.size_bytes ?? record?.request?.size_bytes ?? file?.size ?? 0;

  const stagePct =
    view.phase === "preparing"
      ? view.total > 0
        ? Math.min(100, Math.round((view.prepared / view.total) * 100))
        : 0
      : view.phase === "verifying" || view.phase === "completed"
        ? 100
        : expectedSize > 0
          ? Math.min(100, Math.round((totalUploadedBytes / expectedSize) * 100))
          : 0;

  const remainingBytes = Math.max(0, expectedSize - totalUploadedBytes);
  const etaSeconds =
    view.phase === "uploading" && speedBps > 0 ? remainingBytes / speedBps : 0;

  const terminalClean = isRecordTerminalAndClean(record);
  const alreadyViewingFile =
    Boolean(session?.file_id) && pathname === `/files/${session.file_id}`;
  const canResumeDirectly =
    !view.busy &&
    !terminalClean &&
    view.phase !== "aborting" &&
    Boolean(file);
  const needsReselect =
    !view.busy &&
    !terminalClean &&
    view.phase !== "aborting" &&
    !file;

  if (upload.dockMinimized) {
    return (
      <div className="fixed right-4 bottom-4 z-30 sm:right-6 sm:bottom-6">
        <button
          type="button"
          onClick={() => upload.setDockMinimized(false)}
          className="dark:border-white/15 dark:bg-[#141821] flex items-center gap-3 rounded-full border border-slate-300/80 bg-[#fafbfc] px-4 py-2.5 text-left shadow-lg shadow-slate-900/10 dark:shadow-black/50"
        >
          {view.phase === "completed" ? (
            <CheckCircleIcon className="size-5 shrink-0 text-emerald-500" />
          ) : view.error || view.phase === "failed" ? (
            <ExclamationTriangleIcon className="size-5 shrink-0 text-red-500" />
          ) : (
            <span className="bg-primary-500/15 text-primary-600 dark:text-primary-400 inline-flex size-6 shrink-0 items-center justify-center rounded-full">
              <ArrowUpTrayIcon
                className={clsx("size-3.5", view.busy && "animate-pulse")}
              />
            </span>
          )}
          <div className="max-w-[11rem] min-w-0">
            <p className="dark:text-slate-50 truncate text-xs font-semibold text-slate-900">
              {fileName}
            </p>
            <p className="dark:text-slate-300 text-[11px] tabular-nums text-slate-600">
              {view.busy
                ? `${stagePct}%${speedBps > 0 ? ` · ${formatSpeed(speedBps)}` : ""}`
                : phaseHeadline(view.phase)}
            </p>
          </div>
          <ChevronUpIcon className="dark:text-slate-300 size-4 text-slate-500" />
        </button>
      </div>
    );
  }

  return (
    <aside
      aria-label="Tiến trình tải lên"
      className="dark:border-white/15 dark:bg-[#141821] fixed right-4 bottom-4 z-30 w-[calc(100vw-2rem)] max-w-md overflow-hidden rounded-2xl border border-slate-300/80 bg-[#fafbfc] shadow-xl shadow-slate-900/12 sm:right-6 sm:bottom-6 dark:shadow-black/60"
    >
      {/* Header bar */}
      <div className="dark:border-white/12 dark:bg-[#1b2130] flex items-center justify-between gap-3 border-b border-slate-200 bg-[#eef1f5] px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {view.phase === "completed" ? (
            <CheckCircleIcon className="size-4.5 shrink-0 text-emerald-500" />
          ) : view.phase === "failed" || view.error ? (
            <ExclamationTriangleIcon className="size-4.5 shrink-0 text-red-500" />
          ) : (
            <span
              className={clsx(
                "size-2 shrink-0 rounded-full",
                view.busy
                  ? "bg-primary-500 animate-pulse"
                  : view.phase === "paused"
                    ? "bg-amber-500"
                    : "bg-slate-400",
              )}
            />
          )}
          <span className="dark:text-slate-100 truncate text-xs font-semibold text-slate-800">
            {phaseHeadline(view.phase)}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Link
            to="/uploads-v2"
            title="Mở trang chi tiết phiên tải lên"
            className="dark:text-slate-300 dark:hover:bg-white/10 rounded-lg p-1.5 text-slate-500 hover:bg-slate-200/70 hover:text-slate-800"
          >
            <ArrowsPointingOutIcon className="size-4" />
          </Link>
          <button
            type="button"
            onClick={() => upload.setDockMinimized(true)}
            title="Thu gọn"
            className="dark:text-slate-300 dark:hover:bg-white/10 rounded-lg p-1.5 text-slate-500 hover:bg-slate-200/70 hover:text-slate-800"
          >
            <ChevronDownIcon className="size-4" />
          </button>
          {(!view.busy || terminalClean) && (
            <button
              type="button"
              onClick={() => upload.dismissDock()}
              title={terminalClean ? "Đóng & dọn thông báo" : "Thu gọn"}
              className="dark:text-slate-300 dark:hover:bg-white/10 rounded-lg p-1.5 text-slate-500 hover:bg-slate-200/70 hover:text-slate-800"
            >
              <XMarkIcon className="size-4" />
            </button>
          )}
        </div>
      </div>

      {/* Body */}
      <div className="space-y-3.5 p-4">
        <div className="flex items-center gap-3">
          <FileGlyph name={fileName} />
          <div className="min-w-0 flex-1">
            <p className="dark:text-slate-50 truncate text-sm font-medium text-slate-900">
              {fileName}
            </p>
            <p className="dark:text-slate-300 mt-0.5 text-xs tabular-nums text-slate-600">
              {view.phase === "uploading"
                ? `${formatBinaryBytes(totalUploadedBytes)} / ${formatBinaryBytes(expectedSize)}`
                : formatBinaryBytes(expectedSize)}
              {session
                ? ` · ${session.confirmed_parts}/${session.part_count} phần`
                : ""}
              {view.phase === "uploading" && speedBps > 0
                ? ` · ${formatSpeed(speedBps)}`
                : ""}
              {etaSeconds > 0 ? ` · ${formatEta(etaSeconds)}` : ""}
            </p>
          </div>
          {view.busy && (
            <span className="dark:text-slate-50 shrink-0 text-sm font-semibold tabular-nums text-slate-900">
              {view.phase === "verifying" ? "…" : `${stagePct}%`}
            </span>
          )}
        </div>

        {/* Monotonic 3-Stage Segmented Bar */}
        <UploadStageBar
          phase={view.phase}
          prepared={view.prepared}
          total={view.total}
          uploadedBytes={totalUploadedBytes}
          expectedSize={expectedSize}
          hasSession={Boolean(session)}
        />

        {needsReselect && !view.error && (
          <div className="dark:border-amber-500/30 dark:bg-amber-500/12 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
            Chọn lại đúng tệp <strong className="font-semibold">{fileName}</strong>{" "}
            để tiếp tục từ phần chưa xong.
          </div>
        )}

        {record?.cleanup_pending && (
          <div className="dark:border-amber-500/30 dark:bg-amber-500/12 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
            Đang thu hồi dữ liệu phần dở dang trên cụm.
          </div>
        )}

        {view.error && (
          <div
            role="alert"
            className="dark:border-red-500/35 dark:bg-red-500/15 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:text-red-300"
          >
            {view.error}
          </div>
        )}

        {/* Contextual Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <div className="flex flex-wrap items-center gap-2">
            {view.busy && (
              <Button
                type="button"
                variant="outlined"
                className="gap-1.5 px-3 py-1.5 text-xs"
                onClick={() => upload.pause()}
              >
                <PauseIcon className="size-3.5" />
                Tạm dừng
              </Button>
            )}

            {canResumeDirectly && (
              <Button
                type="button"
                color="primary"
                className="gap-1.5 px-3 py-1.5 text-xs"
                onClick={() => void upload.resume(file)}
              >
                <PlayIcon className="size-3.5" />
                Tiếp tục
              </Button>
            )}

            {needsReselect && (
              <Button
                type="button"
                color="primary"
                className="gap-1.5 px-3 py-1.5 text-xs"
                onClick={() => upload.openFilePicker()}
              >
                <ArrowUpTrayIcon className="size-3.5" />
                Chọn lại tệp
              </Button>
            )}

            {view.phase === "completed" &&
              session?.file_id &&
              !alreadyViewingFile && (
                <Link
                  to={`/files/${session.file_id}`}
                  className="bg-primary-600 hover:bg-primary-700 inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium text-white"
                >
                  Xem chi tiết tệp
                </Link>
              )}

            {terminalClean && !view.busy && (
              <Button
                type="button"
                variant="outlined"
                className="gap-1.5 px-3 py-1.5 text-xs"
                onClick={() => upload.openFilePicker()}
              >
                <ArrowUpTrayIcon className="size-3.5" />
                Tải tệp khác
              </Button>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {record?.upload_id && !view.busy && !terminalClean && (
              <Button
                type="button"
                variant="flat"
                className="gap-1 px-2.5 py-1.5 text-xs"
                onClick={() => void upload.refresh()}
                title="Kiểm tra trạng thái"
              >
                <ArrowPathIcon className="size-3.5" />
                Kiểm tra
              </Button>
            )}
            {record && !terminalClean && (
              <Button
                type="button"
                color="error"
                variant="flat"
                className="gap-1 px-2.5 py-1.5 text-xs"
                disabled={view.phase === "aborting"}
                onClick={() => void upload.abort()}
              >
                <TrashIcon className="size-3.5" />
                Hủy phiên
              </Button>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}
