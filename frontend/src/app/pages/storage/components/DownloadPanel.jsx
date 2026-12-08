import { ArrowDownTrayIcon } from "@heroicons/react/24/outline";
import { v2DownloadUrl } from "api/storageV2/catalog";
import { Button } from "components/ui/Button";

export default function DownloadPanel({
  file,
  notFound,
  downloadState,
  onDownload,
}) {
  const available = !notFound && file?.state === "AVAILABLE";

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          className="gap-2"
          disabled={!available || downloadState.checking}
          onClick={() => void onDownload()}
        >
          <ArrowDownTrayIcon className="size-4" />
          {downloadState.checking
            ? "Đang kiểm tra stream…"
            : "Tải xuống streaming"}
        </Button>
        {available && (
          <a
            href={v2DownloadUrl(file.file_id)}
            download={file.original_name}
            className="dark:border-dark-500 dark:hover:bg-dark-700 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 dark:text-dark-100"
          >
            Liên kết tải trực tiếp
          </a>
        )}
        {!available && (
          <p className="dark:text-dark-300 text-sm text-gray-500">
            Chỉ tải xuống file ở trạng thái AVAILABLE
          </p>
        )}
      </div>
      {downloadState.started && (
        <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
          Trình duyệt đang tải xuống theo luồng trực tiếp (không giữ toàn bộ
          file trong RAM).
        </p>
      )}
      {downloadState.error && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {downloadState.error.message} ({downloadState.error.code})
        </p>
      )}
    </div>
  );
}
