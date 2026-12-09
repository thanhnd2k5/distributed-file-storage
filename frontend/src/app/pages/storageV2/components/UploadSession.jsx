import { Link } from "react-router";
import { CheckCircleIcon } from "@heroicons/react/24/outline";
import { formatBinaryBytes } from "utils/formatStorage";
import StatusBadge from "app/pages/storage/components/StatusBadge";
import UploadStageBar from "app/pages/storage/components/UploadStageBar";
import { formatEta, formatSpeed } from "app/pages/storage/utils/statusMeta";

const PHASES = {
  idle: "Chưa có phiên tải lên đang mở",
  preparing: "Bước 1/3 · Đang tính mã kiểm tra SHA-256",
  creating: "Bước 2/3 · Đang khởi tạo phiên trên server",
  uploading: "Bước 2/3 · Đang tải từng phần lên cụm",
  verifying: "Bước 3/3 · Đang xác minh toàn vẹn tệp",
  aborting: "Đang hủy phiên & thu hồi dữ liệu tạm",
  paused: "Phiên đang tạm dừng",
  completed: "Hoàn tất — tệp đã sẵn sàng trong kho lưu trữ",
  aborted: "Phiên đã hủy",
  failed: "Phiên thất bại — tệp chưa được công bố",
};

export default function UploadSession({
  view,
  speedBps = 0,
  totalUploadedBytes = 0,
}) {
  const { record, session } = view;
  const expectedSize =
    session?.size_bytes ?? record?.request?.size_bytes ?? view.total ?? 0;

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

  const etaSeconds =
    view.phase === "uploading" && speedBps > 0
      ? Math.max(0, expectedSize - totalUploadedBytes) / speedBps
      : 0;

  return (
    <section
      aria-label="Chi tiết phiên tải lên"
      className="dark:border-white/[0.08] mt-7 space-y-5 border-t border-slate-200 pt-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          className="dark:text-slate-100 text-sm font-semibold text-slate-900"
          role="status"
        >
          {PHASES[view.phase] || view.phase}
        </h2>
        <StatusBadge
          status={
            session?.state ||
            record?.server_state ||
            view.phase.toUpperCase()
          }
          dot
        />
      </div>

      {(view.busy || session || view.phase === "completed") && (
        <div className="space-y-2">
          <UploadStageBar
            phase={view.phase}
            prepared={view.prepared}
            total={view.total}
            uploadedBytes={totalUploadedBytes}
            expectedSize={expectedSize}
            hasSession={Boolean(session)}
          />
          <div className="dark:text-slate-400 flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums text-slate-600">
            <span>
              {view.phase === "preparing"
                ? `SHA-256: ${formatBinaryBytes(view.prepared)} / ${formatBinaryBytes(view.total)}`
                : session
                  ? `Đã xác nhận: ${session.confirmed_parts}/${session.part_count} phần (${formatBinaryBytes(totalUploadedBytes)} / ${formatBinaryBytes(expectedSize)})`
                  : `${formatBinaryBytes(totalUploadedBytes)} / ${formatBinaryBytes(expectedSize)}`}
            </span>
            <span className="dark:text-slate-200 font-semibold text-slate-800">
              {view.phase === "verifying" ? "Đang kiểm tra…" : `${stagePct}%`}
              {speedBps > 0 ? ` · ${formatSpeed(speedBps)}` : ""}
              {etaSeconds > 0 ? ` · ${formatEta(etaSeconds)}` : ""}
            </span>
          </div>
        </div>
      )}

      {view.phase === "completed" && session?.file_id && (
        <div className="dark:bg-emerald-500/12 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-emerald-50 px-4 py-3 text-sm text-emerald-900 dark:text-emerald-200">
          <span className="flex items-center gap-2 font-medium">
            <CheckCircleIcon className="size-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            Tệp đã sẵn sàng trong kho lưu trữ.
          </span>
          <Link
            to={`/files/${session.file_id}`}
            className="font-semibold underline"
          >
            Mở chi tiết tệp →
          </Link>
        </div>
      )}

      {record && (
        <dl className="dark:divide-white/[0.06] divide-y divide-slate-100 text-xs">
          <div className="grid gap-1 py-2.5 sm:grid-cols-3 sm:gap-4">
            <dt className="dark:text-slate-400 text-slate-500">Tệp nguồn</dt>
            <dd className="dark:text-slate-100 font-medium break-all text-slate-900 sm:col-span-2">
              {record.request.original_name} ·{" "}
              <span className="tabular-nums">
                {formatBinaryBytes(record.request.size_bytes)}
              </span>
            </dd>
          </div>
          <div className="grid gap-1 py-2.5 sm:grid-cols-3 sm:gap-4">
            <dt className="dark:text-slate-400 text-slate-500">Upload ID</dt>
            <dd className="dark:text-slate-200 font-mono break-all text-slate-800 sm:col-span-2">
              {record.upload_id ||
                "Đang chờ cấp ID (đã lưu Idempotency-Key)"}
            </dd>
          </div>
          <div className="grid gap-1 py-2.5 sm:grid-cols-3 sm:gap-4">
            <dt className="dark:text-slate-400 text-slate-500">
              SHA-256 toàn tệp
            </dt>
            <dd className="dark:text-slate-200 font-mono break-all text-slate-800 sm:col-span-2">
              {record.request.expected_sha256}
            </dd>
          </div>
          {view.currentPart !== null && (
            <div className="grid gap-1 py-2.5 sm:grid-cols-3 sm:gap-4">
              <dt className="dark:text-slate-400 text-slate-500">
                Đang truyền phần #{view.currentPart}
              </dt>
              <dd className="dark:text-slate-200 tabular-nums text-slate-800 sm:col-span-2">
                Đã gửi {formatBinaryBytes(view.sent)} — chờ Storage Node xác
                nhận
              </dd>
            </div>
          )}
        </dl>
      )}

      {record?.cleanup_pending && (
        <p
          role="status"
          className="dark:bg-amber-500/15 rounded-lg bg-amber-50 p-3 text-xs text-amber-900 dark:text-amber-200"
        >
          Hệ thống đang thu hồi phần dở dang trên cụm.
        </p>
      )}

      {record?.next_retry_at > Date.now() && (
        <p className="dark:text-slate-400 text-xs text-slate-500">
          Thử lại sau{" "}
          {new Date(record.next_retry_at).toLocaleTimeString("vi-VN")}.
        </p>
      )}

      {view.error && (
        <p
          role="alert"
          className="dark:bg-red-500/15 rounded-lg bg-red-50 p-3 text-xs text-red-700 dark:text-red-300"
        >
          {view.error}
        </p>
      )}
    </section>
  );
}
