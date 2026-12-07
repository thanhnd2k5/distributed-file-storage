import { Link } from "react-router";
import {
  ArrowPathIcon,
  ArrowUpTrayIcon,
  PauseIcon,
  PlayIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { Button } from "components/ui/Button";
import { formatBinaryBytes, shortSha256 } from "utils/formatStorage";
import { useV2Upload } from "app/pages/storageV2/hooks/useV2Upload";
import FileGlyph from "./FileGlyph";
import StatusBadge from "./StatusBadge";

const PHASE_LABELS = {
  idle: "Sẵn sàng tải lên có tiếp tục (V2)",
  preparing: "Đang tính SHA-256 nguồn trong Web Worker…",
  creating: "Đang mở phiên upload V2…",
  uploading: "Đang truyền từng part qua Transfer…",
  verifying: "Worker đang chạy FINALIZE kiểm chứng SHA-256 toàn file…",
  aborting: "Đang hủy phiên và thu hồi replica…",
  paused: "Đã tạm dừng · có thể chọn lại cùng file để tiếp tục",
  completed: "Hoàn tất (AVAILABLE)",
  failed: "Phiên upload thất bại",
  aborted: "Đã hủy / hết hạn",
};

export default function UploadPanel({
  selectedFile,
  onClearSelected,
  openPicker,
  onCompleted,
}) {
  const flow = useV2Upload({ onCompleted });
  const state = flow.view;

  const record = state.record;
  const session = state.session;
  const expectedSize = session?.size_bytes ?? record?.request?.size_bytes ?? 0;
  const confirmedBytes = session?.confirmed_bytes ?? 0;
  const hashPct =
    state.total > 0 ? Math.min(100, Math.round((state.prepared / state.total) * 100)) : 0;
  const uploadPct =
    expectedSize > 0
      ? Math.min(100, Math.round((confirmedBytes / expectedSize) * 100))
      : session?.state === "COMPLETED"
        ? 100
        : 0;

  return (
    <section
      aria-label="Tải lên file V2 có tiếp tục"
      className="dark:border-dark-600 dark:bg-dark-800 mt-6 rounded-xl border border-gray-200 bg-white p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-semibold">Tải lên V2 (Resumable &amp; Pre-hashed)</h2>
            <StatusBadge
              status={
                session?.state ||
                (state.phase === "paused" ? "PAUSED" : state.phase.toUpperCase())
              }
            />
          </div>
          <p className="dark:text-dark-300 mt-1 text-sm text-gray-500">
            {PHASE_LABELS[state.phase] || state.phase}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            className="gap-2"
            disabled={state.busy}
            onClick={(event) => {
              event.stopPropagation();
              openPicker();
            }}
          >
            <ArrowUpTrayIcon className="size-4" />
            Chọn file
          </Button>
          {record && !state.busy && (
            <Button
              type="button"
              variant="outlined"
              className="gap-1.5"
              onClick={() => void flow.refresh()}
            >
              <ArrowPathIcon className="size-4" />
              Tra trạng thái
            </Button>
          )}
        </div>
      </div>

      {selectedFile && (
        <div className="dark:border-dark-600 dark:bg-dark-700/60 mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3">
          <FileGlyph name={selectedFile.name} />
          <div className="min-w-0 flex-1">
            <p className="dark:text-dark-50 truncate text-sm font-medium text-gray-900">
              {selectedFile.name}
            </p>
            <p className="dark:text-dark-300 text-xs text-gray-500">
              {formatBinaryBytes(selectedFile.size)}
            </p>
          </div>
          <Button
            type="button"
            disabled={state.busy}
            onClick={() => void flow.resume(selectedFile)}
          >
            {record ? "Tiếp tục / Xác minh phiên" : "Bắt đầu tải lên V2"}
          </Button>
          {!state.busy && (
            <button
              type="button"
              className="dark:hover:bg-dark-600 rounded-lg p-2 text-gray-500 hover:bg-white"
              aria-label="Bỏ chọn file"
              onClick={onClearSelected}
            >
              <XMarkIcon className="size-5" />
            </button>
          )}
        </div>
      )}

      {(record || state.busy) && (
        <div className="dark:border-dark-600 mt-4 space-y-3 rounded-lg border border-gray-100 p-4 text-sm">
          {record && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="font-medium break-all">
                  {record.request.original_name} ({formatBinaryBytes(record.request.size_bytes)})
                </p>
                <p className="dark:text-dark-400 font-mono text-xs text-gray-500">
                  SHA-256: {shortSha256(record.request.expected_sha256)}
                  {record.upload_id ? ` · Upload: ${record.upload_id}` : ""}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {state.busy && (
                  <Button
                    type="button"
                    variant="outlined"
                    className="gap-1"
                    onClick={() => flow.pause()}
                  >
                    <PauseIcon className="size-4" />
                    Tạm dừng
                  </Button>
                )}
                {!state.busy &&
                  record.server_state !== "COMPLETED" &&
                  selectedFile && (
                    <Button
                      type="button"
                      className="gap-1"
                      onClick={() => void flow.resume(selectedFile)}
                    >
                      <PlayIcon className="size-4" />
                      Tiếp tục
                    </Button>
                  )}
                {record.server_state !== "COMPLETED" && (
                  <Button
                    type="button"
                    color="error"
                    variant="outlined"
                    disabled={state.phase === "aborting"}
                    onClick={() => void flow.abort()}
                  >
                    Hủy phiên
                  </Button>
                )}
                {["completed", "failed", "aborted"].includes(state.phase) && (
                  <Button
                    type="button"
                    variant="outlined"
                    onClick={() => void flow.newUpload(onClearSelected)}
                  >
                    Phiên mới
                  </Button>
                )}
              </div>
            </div>
          )}

          {state.phase === "preparing" && (
            <div>
              <progress max="100" value={hashPct} className="w-full" />
              <p className="dark:text-dark-300 mt-1 text-xs text-gray-500">
                Đã hash {formatBinaryBytes(state.prepared)} /{" "}
                {formatBinaryBytes(state.total)} ({hashPct}%)
              </p>
            </div>
          )}

          {session && (
            <div>
              <progress max="100" value={uploadPct} className="w-full" />
              <p className="dark:text-dark-300 mt-1 text-xs text-gray-500">
                Part đã xác nhận: {session.confirmed_parts}/{session.part_count} ·{" "}
                {formatBinaryBytes(confirmedBytes)} /{" "}
                {formatBinaryBytes(expectedSize)} ({uploadPct}%)
                {state.currentPart !== null && ` · Đang gửi part #${state.currentPart}`}
              </p>
            </div>
          )}

          {state.phase === "completed" && session?.file_id && (
            <p className="text-emerald-700 dark:text-emerald-400">
              File đã sẵn sàng (AVAILABLE).{" "}
              <Link
                className="font-medium underline"
                to={`/files/${session.file_id}`}
              >
                Mở chi tiết &amp; chunks file
              </Link>
            </p>
          )}
        </div>
      )}

      {state.error && (
        <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">
          {state.error}
        </p>
      )}
    </section>
  );
}
