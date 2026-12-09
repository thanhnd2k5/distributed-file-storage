import { Link } from "react-router";
import {
  ArrowLeftIcon,
  ArrowPathIcon,
  ArrowUpTrayIcon,
  CloudArrowUpIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { Page } from "components/shared/Page";
import { Button } from "components/ui/Button";
import { formatBinaryBytes } from "utils/formatStorage";
import FileGlyph from "app/pages/storage/components/FileGlyph";
import {
  isRecordTerminalAndClean,
  useGlobalUpload,
} from "./context/uploadContext";
import UploadSession from "./components/UploadSession";

export default function UploadV2Page() {
  const upload = useGlobalUpload();
  const { view, file } = upload;
  const record = view.record;
  const terminalClean = isRecordTerminalAndClean(record);
  const hasUnfinished = Boolean(record && !terminalClean);

  return (
    <Page title="Phiên tải lên — DFS Storage">
      <div className="max-w-3xl">
        <Link
          to="/"
          className="dark:text-slate-400 dark:hover:text-white inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-900"
        >
          <ArrowLeftIcon className="size-3.5" />
          Quay lại Kho tệp
        </Link>

        <h1 className="dark:text-slate-50 mt-4 text-2xl font-semibold tracking-tight text-slate-900">
          Phiên tải lên
        </h1>
        <p className="dark:text-slate-400 mt-1 text-sm text-slate-500">
          Tính SHA-256 và chia phần trước khi gửi. Khi rớt mạng hoặc tải lại
          trang, chọn lại đúng tệp để tiếp tục.
        </p>

        {/* Single-level Drop / Picker Surface directly on canvas */}
        <div className="mt-6">
          <button
            type="button"
            disabled={view.busy}
            onClick={() => upload.openFilePicker()}
            className="dark:border-white/15 dark:bg-white/[0.03] dark:hover:border-primary-400 hover:border-primary-400 hover:bg-primary-500/[0.05] dark:hover:bg-primary-500/10 flex w-full flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-[#fafbfc] px-6 py-9 text-center disabled:cursor-not-allowed disabled:opacity-60"
          >
            <CloudArrowUpIcon className="text-primary-600 dark:text-primary-400 size-8" />
            <span className="dark:text-slate-100 mt-3 text-sm font-medium text-slate-900">
              {hasUnfinished
                ? `Chọn lại tệp “${record.request.original_name}” để tiếp tục`
                : "Chọn tệp từ máy hoặc kéo thả vào đây"}
            </span>
            <span className="dark:text-slate-400 mt-1 text-xs text-slate-500">
              {hasUnfinished
                ? "Khớp SHA-256 để nối tiếp các phần đã xác nhận"
                : "Nhấp để mở trình chọn tệp"}
            </span>
          </button>

          {file && (
            <div className="dark:border-white/[0.08] mt-3 flex items-center gap-3 border-b border-slate-100 pb-3">
              <FileGlyph name={file.name} />
              <div className="min-w-0 flex-1">
                <p className="dark:text-slate-100 truncate text-sm font-medium text-slate-900">
                  {file.name}
                </p>
                <p className="dark:text-slate-400 text-xs tabular-nums text-slate-500">
                  {formatBinaryBytes(file.size)}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Contextual Session Controls */}
        {record && (
          <div className="mt-5 flex flex-wrap items-center gap-2">
            {view.busy ? (
              <Button
                type="button"
                variant="outlined"
                className="gap-1.5"
                onClick={() => upload.pause()}
              >
                <PauseIcon className="size-4" />
                Tạm dừng
              </Button>
            ) : hasUnfinished ? (
              file ? (
                <Button
                  type="button"
                  color="primary"
                  className="gap-1.5"
                  onClick={() => void upload.resume(file)}
                >
                  <PlayIcon className="size-4" />
                  Tiếp tục phiên
                </Button>
              ) : (
                <Button
                  type="button"
                  color="primary"
                  className="gap-1.5"
                  onClick={() => upload.openFilePicker()}
                >
                  <ArrowUpTrayIcon className="size-4" />
                  Chọn lại tệp
                </Button>
              )
            ) : null}

            {record?.upload_id && !view.busy && (
              <Button
                type="button"
                variant="outlined"
                className="gap-1.5"
                onClick={() => void upload.refresh()}
              >
                <ArrowPathIcon className="size-4" />
                Kiểm tra trạng thái
              </Button>
            )}

            {hasUnfinished && (
              <Button
                type="button"
                color="error"
                variant="outlined"
                className="gap-1.5"
                disabled={view.phase === "aborting"}
                onClick={() => void upload.abort()}
              >
                <TrashIcon className="size-4" />
                Hủy phiên
              </Button>
            )}

            {terminalClean && !view.busy && (
              <Button
                type="button"
                variant="outlined"
                className="gap-1.5"
                onClick={() => void upload.newUpload()}
              >
                <PlusIcon className="size-4" />
                Xóa lịch sử phiên
              </Button>
            )}
          </div>
        )}

        <UploadSession
          view={view}
          speedBps={upload.speedBps}
          totalUploadedBytes={upload.totalUploadedBytes}
        />
      </div>
    </Page>
  );
}
