import clsx from "clsx";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  ServerStackIcon,
  ShieldCheckIcon,
  ShieldExclamationIcon,
} from "@heroicons/react/24/outline";
import { Button } from "components/ui/Button";
import {
  formatBinaryBytes,
  formatTimestampVi,
  shortSha256,
} from "utils/formatStorage";
import StatusBadge from "./StatusBadge";
import { formatRelativeTimeVi } from "../utils/statusMeta";

export default function PlacementPanel({
  query,
  file,
  chunkPage,
  hasNextChunks,
  hasPrevChunks,
  nextChunksPage,
  prevChunksPage,
}) {
  const chunks = query.data?.items || [];
  const domainsSet = new Set();
  let healthyChunks = 0;

  for (const chunk of chunks) {
    const okReplicas = chunk.replicas.filter(
      (r) => r.replica_health === "VERIFIED" && r.node_health === "ACTIVE",
    );
    okReplicas.forEach((r) => domainsSet.add(r.failure_domain));
    if (okReplicas.length >= 2) healthyChunks += 1;
  }
  const domains = Array.from(domainsSet).sort();
  const allHealthy = chunks.length > 0 && healthyChunks === chunks.length;

  return (
    <section aria-label="Phân bố lưu trữ" className="space-y-4">
      <div className="dark:border-white/[0.08] flex flex-wrap items-center justify-between gap-3 border-b border-slate-300/75 pb-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="dark:text-slate-50 text-sm font-semibold text-slate-900">
            Phân bố dữ liệu trên cụm
          </h2>
          {query.data && chunks.length > 0 && (
            <span className="dark:text-slate-300 inline-flex items-center gap-1.5 text-xs tabular-nums text-slate-600">
              {allHealthy ? (
                <ShieldCheckIcon className="size-4 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <ShieldExclamationIcon className="size-4 text-amber-600 dark:text-amber-400" />
              )}
              {healthyChunks}/{chunks.length} phần khỏe
              {domains.length > 0 ? ` · ${domains.join(", ")}` : ""}
            </span>
          )}
        </div>

        {(hasPrevChunks || hasNextChunks) && (
          <div className="flex items-center gap-1.5 text-xs">
            <span className="dark:text-slate-400 mr-1 tabular-nums text-slate-500">
              Trang {chunkPage}
            </span>
            <Button
              variant="outlined"
              className="gap-1 px-2 py-1 text-xs"
              disabled={!hasPrevChunks}
              onClick={prevChunksPage}
            >
              <ChevronLeftIcon className="size-3.5" />
              Trước
            </Button>
            <Button
              variant="outlined"
              className="gap-1 px-2 py-1 text-xs"
              disabled={!hasNextChunks}
              onClick={nextChunksPage}
            >
              Sau
              <ChevronRightIcon className="size-3.5" />
            </Button>
          </div>
        )}
      </div>

      {query.isPending && !query.data && (
        <div className="space-y-3">
          {Array.from({ length: 2 }).map((_, idx) => (
            <div
              key={idx}
              className="dark:bg-white/[0.04] h-20 animate-pulse rounded-xl bg-slate-100"
            />
          ))}
        </div>
      )}

      {query.error && !query.data && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {query.error.message}
        </p>
      )}

      {query.data && (
        <>
          {chunks.length === 0 ? (
            <p className="dark:text-slate-400 py-4 text-sm text-slate-500">
              {file?.state === "AVAILABLE" && file.size_bytes === 0
                ? "Tệp rỗng (0 byte): không cần chia phần vật lý."
                : "Chưa có dữ liệu phân bố."}
            </p>
          ) : (
            /* Flat hairline-separated chunks — only 1 level on replica chips */
            <div className="dark:divide-white/[0.07] divide-y divide-slate-200/80">
              {chunks.map((chunk) => {
                const okCount = chunk.replicas.filter(
                  (r) =>
                    r.replica_health === "VERIFIED" &&
                    r.node_health === "ACTIVE",
                ).length;

                return (
                  <article
                    key={chunk.chunk_id}
                    className="space-y-3 py-4 first:pt-1"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2.5 text-xs">
                        <span className="dark:text-slate-100 font-semibold tabular-nums text-slate-900">
                          Phần #{chunk.index}
                        </span>
                        <span className="dark:text-slate-300 tabular-nums text-slate-600">
                          {formatBinaryBytes(chunk.size_bytes)}
                        </span>
                        <span className="dark:text-slate-400 hidden font-mono text-[11px] text-slate-500 sm:inline">
                          · {shortSha256(chunk.checksum_sha256)}
                        </span>
                      </div>
                      <span
                        className={clsx(
                          "text-xs font-medium tabular-nums",
                          okCount >= 2
                            ? "text-emerald-700 dark:text-emerald-400"
                            : "text-amber-700 dark:text-amber-400",
                        )}
                      >
                        {okCount}/{chunk.replicas.length} bản sao khỏe
                      </span>
                    </div>

                    <div className="grid gap-2.5 sm:grid-cols-2">
                      {chunk.replicas.map((replica) => {
                        const nodeOk = replica.node_health === "ACTIVE";
                        return (
                          <div
                            key={`${chunk.chunk_id}-${replica.node_id}`}
                            className="dark:border-white/[0.09] dark:bg-white/[0.03] flex items-center justify-between gap-3 rounded-xl border border-slate-300/75 bg-[#fafbfc] px-3.5 py-2.5"
                          >
                            <div className="flex min-w-0 items-center gap-2.5">
                              <ServerStackIcon
                                className={clsx(
                                  "size-4 shrink-0",
                                  nodeOk
                                    ? "text-emerald-600 dark:text-emerald-400"
                                    : "text-red-600 dark:text-red-400",
                                )}
                              />
                              <div className="min-w-0">
                                <p className="dark:text-slate-100 truncate text-xs font-semibold text-slate-900">
                                  {replica.node_id}
                                </p>
                                <p className="dark:text-slate-400 truncate text-[11px] text-slate-500">
                                  {replica.failure_domain}
                                </p>
                              </div>
                            </div>
                            <div className="flex shrink-0 flex-col items-end gap-1">
                              <StatusBadge
                                status={replica.replica_health}
                                dot
                                className="text-[11px]"
                              />
                              <time
                                dateTime={replica.observed_at ?? undefined}
                                title={formatTimestampVi(replica.observed_at)}
                                className="dark:text-slate-400 text-[10px] tabular-nums text-slate-500"
                              >
                                {formatRelativeTimeVi(replica.observed_at)}
                              </time>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}
    </section>
  );
}
