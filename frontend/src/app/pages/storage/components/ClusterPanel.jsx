import clsx from "clsx";
import {
  CheckCircleIcon,
  ExclamationTriangleIcon,
} from "@heroicons/react/24/outline";
import { formatBinaryBytes } from "utils/formatStorage";

export default function ClusterPanel({ query }) {
  const data = query.data;

  if (query.isPending && !data) {
    return (
      <section className="mt-6 space-y-5">
        <div className="dark:bg-white/10 h-10 animate-pulse rounded-lg bg-slate-100" />
        <div className="dark:border-white/[0.08] grid gap-6 border-y border-slate-200 py-5 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div
              key={i}
              className="dark:bg-white/10 h-16 animate-pulse rounded-lg bg-slate-100"
            />
          ))}
        </div>
      </section>
    );
  }

  if (query.isError && !data) {
    return (
      <section
        role="alert"
        className="dark:border-red-500/30 dark:bg-red-500/10 mt-6 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:text-red-300"
      >
        Không thể tải trạng thái cụm: {query.error?.message}
      </section>
    );
  }

  if (!data) return null;

  const anomalies = [];
  if (data.cluster_mode === "RECOVERING") {
    anomalies.push({ tone: "warning", text: "Cụm đang phục hồi" });
  }
  if (data.nodes.down > 0) {
    anomalies.push({ tone: "error", text: `${data.nodes.down} node mất kết nối` });
  }
  if (data.nodes.quarantined > 0) {
    anomalies.push({ tone: "error", text: `${data.nodes.quarantined} node cách ly` });
  }
  if (data.nodes.suspected > 0) {
    anomalies.push({ tone: "warning", text: `${data.nodes.suspected} node chậm` });
  }
  if (data.nodes.disabled > 0) {
    anomalies.push({ tone: "warning", text: `${data.nodes.disabled} node tắt` });
  }
  if (data.chunks.unavailable_chunks > 0) {
    anomalies.push({
      tone: "error",
      text: `${data.chunks.unavailable_chunks} phần không đọc được`,
    });
  }
  if (data.chunks.corrupt_allocations > 0 || data.chunks.missing_allocations > 0) {
    anomalies.push({
      tone: "error",
      text: `${data.chunks.corrupt_allocations} hỏng · ${data.chunks.missing_allocations} thiếu`,
    });
  }
  if (data.chunks.under_replicated_chunks > 0) {
    anomalies.push({
      tone: "warning",
      text: `${data.chunks.under_replicated_chunks} phần thiếu bản sao`,
    });
  }
  if (data.chunks.domain_degraded_chunks > 0) {
    anomalies.push({
      tone: "warning",
      text: `${data.chunks.domain_degraded_chunks} phần thiếu vùng lỗi`,
    });
  }

  const hasError = anomalies.some((a) => a.tone === "error");
  const hasWarning = anomalies.some((a) => a.tone === "warning");
  const isHealthy = !hasError && !hasWarning && data.cluster_mode === "ACTIVE";

  const allocatable = data.capacity.allocatable_bytes || 0;
  const charged = data.capacity.charged_bytes || 0;
  const available = data.capacity.available_budget_bytes || 0;
  const usedPct =
    allocatable > 0
      ? Math.min(100, Math.round((charged / allocatable) * 1000) / 10)
      : 0;
  const formattedUsedPct = new Intl.NumberFormat("vi-VN", {
    maximumFractionDigits: 1,
  }).format(usedPct);

  const canTolerateNodeLoss =
    data.nodes.active_domains > data.min_distinct_domains;
  const chunkIssues =
    data.chunks.under_replicated_chunks +
    data.chunks.domain_degraded_chunks +
    data.chunks.unavailable_chunks +
    data.chunks.corrupt_allocations +
    data.chunks.missing_allocations;

  return (
    <section aria-label="Tổng quan cụm" className="mt-6">
      {/* Status Banner Line (flat, crisp, zero nested boxes) */}
      <div
        className={clsx(
          "flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-3",
          isHealthy
            ? "border border-emerald-600/15 bg-emerald-600/[0.08] text-emerald-950 dark:border-emerald-500/20 dark:bg-emerald-500/12 dark:text-emerald-100"
            : hasError
              ? "border border-red-600/20 bg-red-600/[0.08] text-red-950 dark:border-red-500/25 dark:bg-red-500/15 dark:text-red-100"
              : "border border-amber-600/20 bg-amber-600/[0.08] text-amber-950 dark:border-amber-500/25 dark:bg-amber-500/15 dark:text-amber-100",
        )}
      >
        <div className="flex flex-wrap items-center gap-2.5 text-sm">
          {isHealthy ? (
            <CheckCircleIcon className="size-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <ExclamationTriangleIcon
              className={clsx(
                "size-5 shrink-0",
                hasError
                  ? "text-red-600 dark:text-red-400"
                  : "text-amber-600 dark:text-amber-400",
              )}
            />
          )}
          <span className="font-semibold">
            {isHealthy
              ? "Cụm đang khỏe mạnh"
              : hasError
                ? "Cụm có sự cố cần chú ý"
                : "Cụm đang suy giảm / phục hồi"}
          </span>
          <span className="text-xs opacity-80 tabular-nums">
            {data.nodes.active}/{data.nodes.total} node ·{" "}
            {data.nodes.active_domains}/{data.nodes.configured_domains} vùng lỗi
            {isHealthy && canTolerateNodeLoss
              ? ` · Chịu mất 1 vùng lỗi`
              : ""}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
          {anomalies.length > 0 ? (
            anomalies.map((item) => (
              <span
                key={item.text}
                className={clsx(
                  "rounded-full px-2.5 py-0.5 font-medium",
                  item.tone === "error"
                    ? "bg-red-100 text-red-900 dark:bg-red-500/30 dark:text-red-100"
                    : "bg-amber-100 text-amber-900 dark:bg-amber-500/30 dark:text-amber-100",
                )}
              >
                {item.text}
              </span>
            ))
          ) : (
            <span className="opacity-75">
              RF={data.replication_factor} · Chunk{" "}
              {formatBinaryBytes(data.chunk_size_bytes)} · Tối đa{" "}
              {data.max_parallel_parts} luồng · Giới hạn{" "}
              {formatBinaryBytes(data.max_file_bytes)}
            </span>
          )}
        </div>
      </div>

      {/* Unified 4-Column Architectural Metric Strip */}
      <div className="dark:border-white/[0.08] lg:dark:divide-white/[0.08] mt-4 grid gap-y-6 border-b border-slate-300/75 pt-2 pb-6 sm:grid-cols-2 lg:grid-cols-4 lg:divide-x lg:divide-slate-300/75">
        {/* 1. Capacity */}
        <div className="lg:pr-6">
          <p className="dark:text-slate-400 text-xs font-medium text-slate-500">
            Dung lượng khả dụng
          </p>
          <p className="dark:text-slate-50 mt-1.5 text-2xl font-semibold tracking-tight tabular-nums text-slate-900">
            {formatBinaryBytes(available)}
            <span className="dark:text-slate-400 ml-1 text-xs font-normal text-slate-500">
              / {formatBinaryBytes(allocatable)}
            </span>
          </p>
          <div className="dark:bg-white/10 mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-300/80">
            <div
              className={clsx(
                "h-full rounded-full transition-[width] duration-300",
                usedPct >= 85
                  ? "bg-red-500"
                  : usedPct >= 65
                    ? "bg-amber-500"
                    : "bg-primary-600",
              )}
              style={{ width: `${Math.max(usedPct > 0 ? 2 : 0, usedPct)}%` }}
            />
          </div>
          <p className="dark:text-slate-400 mt-1.5 text-xs tabular-nums text-slate-500">
            Đã dùng {formatBinaryBytes(charged)} ({formattedUsedPct}%) · Đĩa
            trống {formatBinaryBytes(data.capacity.reported_free_bytes)}
          </p>
        </div>

        {/* 2. Files */}
        <div className="lg:px-6">
          <p className="dark:text-slate-400 text-xs font-medium text-slate-500">
            Tệp trong kho
          </p>
          <p className="dark:text-slate-50 mt-1.5 text-2xl font-semibold tracking-tight tabular-nums text-slate-900">
            {data.files.available}
          </p>
          <p className="dark:text-slate-400 mt-2 text-xs tabular-nums text-slate-500">
            Tổng {formatBinaryBytes(data.files.total_available_bytes)}
            {data.files.uploading + data.files.verifying + data.files.deleting > 0
              ? ` · ${data.files.uploading + data.files.verifying + data.files.deleting} đang xử lý`
              : ""}
          </p>
        </div>

        {/* 3. Chunk Integrity */}
        <div className="lg:px-6">
          <p className="dark:text-slate-400 text-xs font-medium text-slate-500">
            Toàn vẹn dữ liệu
          </p>
          <p
            className={clsx(
              "mt-1.5 text-2xl font-semibold tracking-tight tabular-nums",
              chunkIssues === 0
                ? "dark:text-slate-50 text-slate-900"
                : "text-amber-700 dark:text-amber-400",
            )}
          >
            {data.chunks.healthy_chunks}
            <span className="dark:text-slate-400 text-base font-normal text-slate-500">
              /{data.chunks.available_chunks}
            </span>
          </p>
          <p className="dark:text-slate-400 mt-2 text-xs text-slate-500">
            {chunkIssues === 0
              ? data.chunks.over_replicated_chunks > 0
                ? `Mọi phần khỏe · ${data.chunks.over_replicated_chunks} dư bản sao`
                : "Mọi phần đạt chuẩn nhân bản"
              : `${chunkIssues} cảnh báo bản sao`}
          </p>
        </div>

        {/* 4. Traffic & Queue */}
        <div className="lg:pl-6">
          <p className="dark:text-slate-400 text-xs font-medium text-slate-500">
            Lưu lượng &amp; Hàng đợi
          </p>
          <p className="dark:text-slate-50 mt-1.5 text-2xl font-semibold tracking-tight tabular-nums text-slate-900">
            {data.sessions.active_upload_sessions +
              data.downloads.active_read_leases}
            <span className="dark:text-slate-400 ml-1.5 text-xs font-normal text-slate-500">
              luồng
            </span>
          </p>
          <p className="dark:text-slate-400 mt-2 text-xs tabular-nums text-slate-500">
            {data.sessions.active_upload_sessions}/
            {data.sessions.upload_sessions_limit} upload ·{" "}
            {data.downloads.active_read_leases} đọc · {data.jobs.backlog}/
            {data.max_job_backlog} job
          </p>
        </div>
      </div>
    </section>
  );
}
