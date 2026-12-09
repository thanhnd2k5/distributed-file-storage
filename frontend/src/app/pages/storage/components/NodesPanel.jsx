import { useMemo } from "react";
import clsx from "clsx";
import {
  CheckBadgeIcon,
  ExclamationTriangleIcon,
  ServerIcon,
} from "@heroicons/react/24/outline";
import { formatBinaryBytes, formatTimestampVi } from "utils/formatStorage";
import StatusBadge from "./StatusBadge";
import { formatRelativeTimeVi, getStatusMeta } from "../utils/statusMeta";

export default function NodesPanel({ query }) {
  const nodes = useMemo(() => query.data?.nodes || [], [query.data?.nodes]);

  const domains = useMemo(() => {
    const groups = new Map();
    for (const node of nodes) {
      const key = node.failure_domain || "default";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(node);
    }
    return Array.from(groups.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [nodes]);

  return (
    <section aria-label="Storage Node theo vùng lỗi" className="mt-8">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="dark:text-slate-50 text-base font-semibold text-slate-900">
          Storage Node theo vùng lỗi
        </h2>
        {nodes.length > 0 && (
          <span className="dark:text-slate-400 text-xs tabular-nums text-slate-500">
            {domains.length} vùng lỗi · {nodes.length} node
          </span>
        )}
      </div>

      {query.isPending && !query.data && (
        <div className="mt-4 grid gap-5 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 3 }).map((_, idx) => (
            <div
              key={idx}
              className="dark:bg-white/[0.04] h-44 animate-pulse rounded-xl bg-slate-100"
            />
          ))}
        </div>
      )}

      {query.isError && !query.data && (
        <div
          role="alert"
          className="dark:border-red-500/30 dark:bg-red-500/10 mt-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:text-red-300"
        >
          Không thể tải danh sách Storage Node: {query.error?.message}
        </div>
      )}

      {query.data && nodes.length === 0 && (
        <div className="dark:border-white/[0.08] dark:text-slate-400 mt-4 border-t border-slate-200 py-8 text-center text-sm text-slate-500">
          Chưa có Storage Node nào trong cụm.
        </div>
      )}

      {/* 1-level columns by failure domain — NO outer box wrapping inner box */}
      {domains.length > 0 && (
        <div className="mt-4 grid gap-6 md:grid-cols-2 xl:grid-cols-3">
          {domains.map(([domainName, domainNodes]) => {
            const healthyCount = domainNodes.filter(
              (n) => n.enabled && n.health_state === "ACTIVE",
            ).length;
            const domainHealthy = healthyCount === domainNodes.length;

            return (
              <div key={domainName} className="flex flex-col">
                {/* Clean Domain Column Header with Hairline */}
                <div className="dark:border-white/[0.08] mb-3 flex items-center justify-between gap-2 border-b border-slate-300/75 pb-2">
                  <span className="dark:text-slate-300 text-xs font-semibold tracking-wider text-slate-600 uppercase">
                    {domainName}
                  </span>
                  <span
                    className={clsx(
                      "text-xs font-medium tabular-nums",
                      domainHealthy
                        ? "text-emerald-700 dark:text-emerald-400"
                        : "text-amber-700 dark:text-amber-400",
                    )}
                  >
                    {healthyCount}/{domainNodes.length} hoạt động
                  </span>
                </div>

                {/* Single-Level Node Surface(s) */}
                <div className="space-y-3">
                  {domainNodes.map((node) => {
                    const effectiveStatus = node.enabled
                      ? node.health_state
                      : "DISABLED";
                    const isOnline =
                      node.enabled && node.health_state === "ACTIVE";
                    const alloc = node.allocatable_bytes || 0;
                    const charged = node.charged_bytes || 0;
                    const pct =
                      alloc > 0
                        ? Math.min(100, Math.round((charged / alloc) * 1000) / 10)
                        : 0;
                    const hasDataIssue =
                      node.corrupt_allocations + node.missing_allocations > 0;
                    const abnormalIncarnation =
                      node.incarnation_state &&
                      node.incarnation_state !== "ACTIVE";

                    return (
                      <article
                        key={node.node_id}
                        className={clsx(
                          "dark:bg-white/[0.03] rounded-xl border bg-[#fafbfc] p-4 shadow-[0_1px_2px_rgba(15,23,42,0.03)]",
                          isOnline
                            ? "dark:border-white/[0.09] border-slate-300/75"
                            : "border-red-300 dark:border-red-500/40",
                        )}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2.5">
                            <span
                              className={clsx(
                                "flex size-8 shrink-0 items-center justify-center rounded-lg",
                                isOnline
                                  ? "bg-emerald-100/80 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400"
                                  : "bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-400",
                              )}
                            >
                              <ServerIcon className="size-4" />
                            </span>
                            <div>
                              <h3 className="dark:text-slate-50 text-sm font-semibold text-slate-900">
                                {node.node_id}
                              </h3>
                              <p className="dark:text-slate-400 text-[11px] text-slate-600">
                                {node.writable === null
                                  ? "Chưa kiểm tra ghi"
                                  : node.writable
                                    ? "Cho phép ghi"
                                    : "Chỉ đọc / Hết chỗ"}
                              </p>
                            </div>
                          </div>
                          <StatusBadge
                            status={effectiveStatus}
                            dot
                            className="text-[11px]"
                          />
                        </div>

                        {abnormalIncarnation && (
                          <div className="dark:bg-amber-500/15 mt-2.5 flex items-center justify-between rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900 dark:text-amber-200">
                            <span>Trạng thái phiên bản</span>
                            <span className="font-semibold">
                              {getStatusMeta(node.incarnation_state).label}
                            </span>
                          </div>
                        )}

                        <div className="mt-3.5 space-y-1.5">
                          <div className="flex items-center justify-between text-xs tabular-nums">
                            <span className="dark:text-slate-100 font-medium text-slate-800">
                              {formatBinaryBytes(charged)}{" "}
                              <span className="dark:text-slate-400 font-normal text-slate-500">
                                / {formatBinaryBytes(alloc)}
                              </span>
                            </span>
                            <span className="dark:text-slate-400 text-[11px] text-slate-500">
                              Trống{" "}
                              {formatBinaryBytes(node.available_budget_bytes)}
                            </span>
                          </div>
                          <div className="dark:bg-white/10 h-1.5 w-full overflow-hidden rounded-full bg-slate-300/80">
                            <div
                              className={clsx(
                                "h-full rounded-full transition-[width] duration-300",
                                pct >= 85
                                  ? "bg-red-500"
                                  : pct >= 65
                                    ? "bg-amber-500"
                                    : "bg-primary-600",
                              )}
                              style={{
                                width: `${Math.max(pct > 0 ? 3 : 0, pct)}%`,
                              }}
                            />
                          </div>
                          <p
                            className="dark:text-slate-400 text-[11px] tabular-nums text-slate-500"
                            title={
                              node.available_bytes == null
                                ? undefined
                                : `${node.available_bytes} byte`
                            }
                          >
                            Đĩa trống vật lý:{" "}
                            {formatBinaryBytes(node.available_bytes)}
                          </p>
                        </div>

                        <div className="dark:border-white/[0.07] mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/80 pt-2.5 text-[11px]">
                          <div className="flex items-center gap-3 tabular-nums">
                            <span className="dark:text-slate-300 text-slate-600">
                              Đã lưu:{" "}
                              <strong className="dark:text-slate-100 font-semibold text-slate-900">
                                {node.stored_allocations}
                              </strong>
                            </span>
                            {hasDataIssue ? (
                              <span className="inline-flex items-center gap-1 font-semibold text-red-600 dark:text-red-400">
                                <ExclamationTriangleIcon className="size-3.5" />
                                {node.corrupt_allocations} hỏng /{" "}
                                {node.missing_allocations} thiếu
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400">
                                <CheckBadgeIcon className="size-3.5" />
                                Toàn vẹn
                              </span>
                            )}
                            {node.cleanup_pending_allocations > 0 && (
                              <span className="text-amber-700 dark:text-amber-400">
                                Dọn: {node.cleanup_pending_allocations}
                              </span>
                            )}
                          </div>
                          <time
                            dateTime={node.health_observed_at ?? undefined}
                            title={`Kiểm tra gần nhất: ${formatTimestampVi(node.health_observed_at)} · OK: ${node.consecutive_successes}, lỗi: ${node.consecutive_failures}`}
                            className="dark:text-slate-400 tabular-nums text-slate-500"
                          >
                            {formatRelativeTimeVi(node.health_observed_at)}
                          </time>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
