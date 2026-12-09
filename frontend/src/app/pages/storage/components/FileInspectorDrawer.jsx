import { useState } from "react";
import clsx from "clsx";
import { Link } from "react-router";
import { Dialog, DialogPanel, DialogTitle } from "@headlessui/react";
import {
  ArrowDownTrayIcon,
  ArrowRightIcon,
  CheckIcon,
  ClipboardDocumentIcon,
  ShieldCheckIcon,
  ShieldExclamationIcon,
  TrashIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { toast } from "sonner";
import {
  getV2FileChunks,
  preflightAndDownloadV2File,
} from "api/storageV2/catalog";
import { storageV2Keys } from "api/storageV2/queryKeys";
import { Button } from "components/ui/Button";
import {
  formatBinaryBytes,
  formatTimestampVi,
  shortSha256,
} from "utils/formatStorage";
import { useSnapshotQuery } from "../hooks/useSnapshotQuery";
import FileGlyph from "./FileGlyph";
import FilePreview from "./FilePreview";
import StatusBadge from "./StatusBadge";

function CopyChip({ value, label, display }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toast.success(`Đã sao chép ${label}`);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("Trình duyệt không cho phép sao chép tự động.");
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      title={`Sao chép ${label}: ${value}`}
      className="dark:text-slate-100 dark:hover:bg-white/10 group inline-flex max-w-full items-center gap-1.5 rounded-md px-1.5 py-0.5 font-mono text-xs text-slate-800 hover:bg-slate-100"
    >
      <span className="truncate">{display || value}</span>
      {copied ? (
        <CheckIcon className="size-3.5 shrink-0 text-emerald-500" />
      ) : (
        <ClipboardDocumentIcon className="dark:text-slate-400 size-3.5 shrink-0 text-slate-500 group-hover:text-slate-800 dark:group-hover:text-white" />
      )}
    </button>
  );
}

export default function FileInspectorDrawer({
  file,
  open,
  onClose,
  onRequestDelete,
}) {
  const [downloading, setDownloading] = useState(false);

  const chunksQuery = useSnapshotQuery({
    queryKey: storageV2Keys.chunks(file?.file_id, { afterIndex: null, limit: 50 }),
    queryFn: ({ signal }) =>
      getV2FileChunks(file.file_id, { afterIndex: null, limit: 50 }, { signal }),
    enabled: Boolean(open && file?.file_id && file?.state === "AVAILABLE"),
  });

  const chunks = chunksQuery.data?.items || [];
  const domainsSet = new Set();
  let healthyChunks = 0;
  for (const chunk of chunks) {
    const verifiedReplicas = chunk.replicas.filter(
      (r) => r.replica_health === "VERIFIED" && r.node_health === "ACTIVE",
    );
    verifiedReplicas.forEach((r) => domainsSet.add(r.failure_domain));
    if (verifiedReplicas.length >= 2) {
      healthyChunks += 1;
    }
  }
  const domains = Array.from(domainsSet).sort();
  const allChunksHealthy =
    chunks.length > 0 && healthyChunks === chunks.length;

  const handleDownload = async () => {
    if (!file) return;
    setDownloading(true);
    try {
      await preflightAndDownloadV2File(file.file_id, file.original_name);
      toast.success(`Đang tải xuống “${file.original_name}”`);
    } catch (error) {
      toast.error(error?.message || "Không thể tải xuống tệp.");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <Dialog open={open && Boolean(file)} onClose={onClose} className="relative z-40">
      <div
        className="fixed inset-0 bg-slate-950/35 backdrop-blur-[1px]"
        aria-hidden="true"
      />
      <div className="fixed inset-0 flex justify-end overflow-hidden">
        <DialogPanel className="dark:border-white/10 dark:bg-[#11151e] flex h-full w-full max-w-md flex-col border-l border-slate-300/80 bg-[#f6f7f9] shadow-2xl">
          {file && (
            <>
              {/* Drawer Header */}
              <div className="dark:border-white/[0.08] flex items-start justify-between gap-3 border-b border-slate-300/70 px-6 py-5">
                <div className="flex min-w-0 items-center gap-3">
                  <FileGlyph name={file.original_name} />
                  <div className="min-w-0">
                    <DialogTitle className="dark:text-slate-50 truncate text-base font-semibold text-slate-900">
                      {file.original_name}
                    </DialogTitle>
                    <div className="dark:text-slate-400 mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                      <span className="font-medium tabular-nums">
                        {formatBinaryBytes(file.size_bytes)}
                      </span>
                      <span>·</span>
                      <StatusBadge status={file.state} dot className="text-[11px]" />
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Đóng bảng thông tin tệp"
                  className="dark:text-slate-400 dark:hover:bg-white/10 rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                >
                  <XMarkIcon className="size-5" />
                </button>
              </div>

              {/* Scrollable Inspector Body — flat sections with hairlines, zero nested boxes */}
              <div className="flex-1 divide-y divide-slate-300/70 overflow-y-auto px-6 dark:divide-white/[0.08]">
                {/* Actions + Preview */}
                <div className="space-y-4 py-5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      color="primary"
                      className="flex-1 gap-2"
                      disabled={downloading || file.state !== "AVAILABLE"}
                      onClick={() => void handleDownload()}
                    >
                      <ArrowDownTrayIcon className="size-4" />
                      {downloading ? "Đang chuẩn bị…" : "Tải xuống"}
                    </Button>
                    <Link
                      to={`/files/${file.file_id}`}
                      onClick={onClose}
                      className="dark:border-white/15 dark:text-slate-100 dark:hover:bg-white/[0.06] inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50"
                    >
                      Chi tiết
                      <ArrowRightIcon className="size-4" />
                    </Link>
                    <Button
                      type="button"
                      color="error"
                      variant="outlined"
                      isIcon
                      className="size-9"
                      aria-label="Xóa tệp"
                      title="Xóa tệp"
                      onClick={() => onRequestDelete?.(file)}
                    >
                      <TrashIcon className="size-4" />
                    </Button>
                  </div>

                  <FilePreview file={file} compact />
                </div>

                {/* Replication Health Strip (flat section) */}
                <div className="space-y-3 py-5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="dark:text-slate-400 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                      Phân bố bản sao
                    </span>
                    <span className="dark:text-slate-300 inline-flex items-center gap-1.5 text-xs font-medium tabular-nums text-slate-700">
                      {file.size_bytes === 0 || allChunksHealthy ? (
                        <ShieldCheckIcon className="size-4 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <ShieldExclamationIcon className="size-4 text-amber-600 dark:text-amber-400" />
                      )}
                      {chunksQuery.isPending
                        ? "Đang kiểm tra…"
                        : file.size_bytes === 0
                          ? "Tệp 0 byte"
                          : chunks.length === 0
                            ? "Chưa có chunk"
                            : `${healthyChunks}/${chunks.length} phần khỏe`}
                    </span>
                  </div>

                  {chunks.length > 0 && (
                    <div className="space-y-2">
                      <div
                        className="flex flex-wrap gap-1"
                        aria-label="Sơ đồ sức khỏe từng phần"
                      >
                        {chunks.map((chunk) => {
                          const okCount = chunk.replicas.filter(
                            (r) =>
                              r.replica_health === "VERIFIED" &&
                              r.node_health === "ACTIVE",
                          ).length;
                          const nodesLabel = chunk.replicas
                            .map((r) => `${r.node_id} (${r.failure_domain})`)
                            .join(", ");
                          return (
                            <span
                              key={chunk.chunk_id}
                              title={`Phần #${chunk.index} (${formatBinaryBytes(chunk.size_bytes)}) · ${nodesLabel}`}
                              className={clsx(
                                "h-2 min-w-[14px] flex-1 rounded-xs",
                                okCount >= 2
                                  ? "bg-emerald-500"
                                  : okCount === 1
                                    ? "bg-amber-500"
                                    : "bg-red-500",
                              )}
                            />
                          );
                        })}
                      </div>

                      {domains.length > 0 && (
                        <p className="dark:text-slate-400 text-xs text-slate-500">
                          Vùng lỗi:{" "}
                          <span className="dark:text-slate-200 font-medium text-slate-700">
                            {domains.join(" · ")}
                          </span>
                        </p>
                      )}
                    </div>
                  )}
                </div>

                {/* Flat Key-Value Metadata List (no wrapper box) */}
                <div className="space-y-2 py-5">
                  <h3 className="dark:text-slate-400 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                    Thông tin tệp
                  </h3>
                  <dl className="dark:divide-white/[0.06] divide-y divide-slate-100 text-sm">
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <dt className="dark:text-slate-400 text-xs text-slate-500">
                        Kích thước
                      </dt>
                      <dd
                        className="dark:text-slate-100 text-xs font-medium tabular-nums text-slate-900"
                        title={`${file.size_bytes} byte`}
                      >
                        {formatBinaryBytes(file.size_bytes)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <dt className="dark:text-slate-400 text-xs text-slate-500">
                        Loại tệp
                      </dt>
                      <dd className="dark:text-slate-200 max-w-[14rem] truncate text-xs text-slate-800">
                        {file.content_type || "application/octet-stream"}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <dt className="dark:text-slate-400 text-xs text-slate-500">
                        Hoàn tất lúc
                      </dt>
                      <dd className="dark:text-slate-200 text-xs tabular-nums text-slate-800">
                        {formatTimestampVi(file.available_at ?? file.created_at)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <dt className="dark:text-slate-400 text-xs text-slate-500">
                        SHA-256
                      </dt>
                      <dd className="min-w-0">
                        <CopyChip
                          value={file.checksum_sha256}
                          label="SHA-256"
                          display={shortSha256(file.checksum_sha256)}
                        />
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <dt className="dark:text-slate-400 text-xs text-slate-500">
                        File ID
                      </dt>
                      <dd className="min-w-0">
                        <CopyChip
                          value={file.file_id}
                          label="File ID"
                          display={`${file.file_id.slice(0, 8)}…${file.file_id.slice(-4)}`}
                        />
                      </dd>
                    </div>
                  </dl>
                </div>
              </div>
            </>
          )}
        </DialogPanel>
      </div>
    </Dialog>
  );
}
