import { useState } from "react";
import clsx from "clsx";
import { Link } from "react-router";
import {
  CheckCircleIcon,
  ClockIcon,
  ExclamationCircleIcon,
} from "@heroicons/react/24/outline";
import { Button } from "components/ui/Button";
import { formatTimestampVi, isUuid } from "utils/formatStorage";
import StatusBadge from "./StatusBadge";
import {
  JOB_KIND_OPTIONS,
  JOB_STATE_OPTIONS,
  formatRelativeTimeVi,
} from "../utils/statusMeta";

const ACTIVE_STATE_OPTIONS = JOB_STATE_OPTIONS.filter(
  (opt) => opt.value !== "DONE",
);

const INITIAL_LIMIT = 15;

export default function JobsPanel({ query, filters, setFilter }) {
  const items = query.data?.items || [];
  const isDoneTab = filters.state === "DONE";
  const [expanded, setExpanded] = useState(false);

  const visibleItems = expanded ? items : items.slice(0, INITIAL_LIMIT);

  const selectClass =
    "dark:bg-white/[0.06] dark:text-slate-200 rounded-lg bg-[#e8ecf2] px-2.5 py-1.5 text-xs font-medium text-slate-700 outline-none focus:ring-2 focus:ring-primary-500/30";

  return (
    <section aria-label="Hoạt động xử lý nền" className="mt-10">
      {/* Header + Toolbar on clean bottom hairline */}
      <div className="dark:border-white/[0.08] flex flex-col gap-3 border-b border-slate-300/75 pb-3 sm:flex-row sm:items-center sm:justify-between">
        <h2 className="dark:text-slate-50 text-base font-semibold text-slate-900">
          Hoạt động xử lý nền
        </h2>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                setExpanded(false);
                setFilter({ state: "" });
              }}
              className={clsx(
                "rounded-lg px-2.5 py-1.5 text-xs font-medium",
                !isDoneTab
                  ? "bg-[#dde2eb] text-slate-900 dark:bg-white/12 dark:text-white"
                  : "dark:text-slate-400 dark:hover:text-slate-100 text-slate-600 hover:bg-[#e8ecf2] hover:text-slate-900 dark:hover:bg-white/[0.05]",
              )}
            >
              Đang chờ / Chạy
            </button>
            <button
              type="button"
              onClick={() => {
                setExpanded(false);
                setFilter({ state: "DONE" });
              }}
              className={clsx(
                "rounded-lg px-2.5 py-1.5 text-xs font-medium",
                isDoneTab
                  ? "bg-[#dde2eb] text-slate-900 dark:bg-white/12 dark:text-white"
                  : "dark:text-slate-400 dark:hover:text-slate-100 text-slate-600 hover:bg-[#e8ecf2] hover:text-slate-900 dark:hover:bg-white/[0.05]",
              )}
            >
              Đã hoàn tất
            </button>
          </div>

          <select
            aria-label="Lọc theo loại tác vụ"
            className={selectClass}
            value={filters.kind}
            onChange={(event) => setFilter({ kind: event.target.value })}
          >
            {JOB_KIND_OPTIONS.map((opt) => (
              <option
                key={opt.value || "all"}
                value={opt.value}
                className="dark:bg-[#161b26] dark:text-slate-100"
              >
                {opt.label}
              </option>
            ))}
          </select>

          {!isDoneTab && (
            <select
              aria-label="Lọc theo trạng thái tác vụ"
              className={selectClass}
              value={filters.state}
              onChange={(event) => setFilter({ state: event.target.value })}
            >
              {ACTIVE_STATE_OPTIONS.map((opt) => (
                <option
                  key={opt.value || "active"}
                  value={opt.value}
                  className="dark:bg-[#161b26] dark:text-slate-100"
                >
                  {opt.label}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>

      {query.isPending && !query.data && (
        <div className="dark:divide-white/[0.06] divide-y divide-slate-100">
          {Array.from({ length: 3 }).map((_, idx) => (
            <div key={idx} className="py-3.5">
              <div className="dark:bg-white/10 h-10 animate-pulse rounded-lg bg-slate-100" />
            </div>
          ))}
        </div>
      )}

      {query.isError && !query.data && (
        <div
          role="alert"
          className="dark:border-red-500/30 dark:bg-red-500/10 mt-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:text-red-300"
        >
          Không thể tải hàng đợi tác vụ nền: {query.error?.message}
        </div>
      )}

      {query.data && items.length === 0 && (
        <div className="py-10 text-center">
          <CheckCircleIcon className="mx-auto size-7 text-emerald-500" />
          <p className="dark:text-slate-200 mt-2 text-sm font-medium text-slate-800">
            {isDoneTab
              ? "Chưa có tác vụ hoàn tất khớp bộ lọc"
              : "Không có tác vụ nền đang chờ"}
          </p>
          {!isDoneTab && (
            <Button
              type="button"
              variant="outlined"
              className="mt-3 text-xs"
              onClick={() => setFilter({ state: "DONE" })}
            >
              Xem lịch sử đã hoàn tất
            </Button>
          )}
        </div>
      )}

      {/* Borderless Hairline List Directly on Canvas */}
      {query.data && items.length > 0 && (
        <div>
          <ul className="dark:divide-white/[0.06] divide-y divide-slate-200/75">
            {visibleItems.map((job) => {
              const linkableFile =
                job.kind === "FINALIZE" && isUuid(job.target_id);
              return (
                <li
                  key={job.job_id}
                  className="dark:hover:bg-white/[0.02] flex flex-col gap-2 py-3.5 hover:bg-[#eaedf2]/70 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusBadge status={job.kind} />
                      <StatusBadge status={job.state} dot />
                      <span className="dark:text-slate-400 text-xs tabular-nums text-slate-500">
                        Lượt thử: {job.attempts}
                      </span>
                    </div>
                    <p className="dark:text-slate-400 truncate font-mono text-[11px] text-slate-500">
                      ID: {job.job_id.slice(0, 8)}… · Đối tượng:{" "}
                      {linkableFile ? (
                        <Link
                          to={`/files/${job.target_id}`}
                          className="text-primary-600 dark:text-primary-400 font-medium underline"
                        >
                          {job.target_id.slice(0, 12)}…
                        </Link>
                      ) : (
                        <span>{job.target_id.slice(0, 12)}…</span>
                      )}
                    </p>
                    {job.last_error && (
                      <p className="inline-flex items-center gap-1 font-mono text-xs text-red-600 dark:text-red-400">
                        <ExclamationCircleIcon className="size-3.5 shrink-0" />
                        {job.last_error}
                      </p>
                    )}
                  </div>

                  <div className="dark:text-slate-400 flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-slate-500">
                    <ClockIcon className="size-3.5" />
                    <time
                      dateTime={job.created_at ?? undefined}
                      title={`Tạo lúc: ${formatTimestampVi(job.created_at)} · Chạy từ: ${formatTimestampVi(job.run_after)}`}
                    >
                      {formatRelativeTimeVi(job.created_at)}
                    </time>
                  </div>
                </li>
              );
            })}
          </ul>

          {items.length > INITIAL_LIMIT && (
            <div className="dark:border-white/[0.08] flex items-center justify-between border-t border-slate-200 pt-3 text-xs">
              <span className="dark:text-slate-400 tabular-nums text-slate-500">
                Hiển thị {visibleItems.length}/{items.length} tác vụ
              </span>
              <button
                type="button"
                onClick={() => setExpanded((prev) => !prev)}
                className="text-primary-600 dark:text-primary-400 font-semibold hover:underline"
              >
                {expanded ? "Thu gọn" : `Xem tất cả (${items.length})`}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
