import clsx from "clsx";

/**
 * 3-stage segmented progress indicator that keeps each phase on its own monotonic
 * track: hashing (0->100%) completes Segment 1 permanently, data upload (0->100%)
 * fills Segment 2 monotonically without double-counting, and final verification
 * completes Segment 3.
 */
export default function UploadStageBar({
  phase,
  prepared = 0,
  total = 0,
  uploadedBytes = 0,
  expectedSize = 0,
  hasSession = false,
}) {
  const hashPct =
    total > 0 ? Math.min(100, Math.round((prepared / total) * 100)) : 0;

  const uploadPct =
    phase === "verifying" || phase === "completed"
      ? 100
      : expectedSize > 0
        ? Math.min(100, Math.round((uploadedBytes / expectedSize) * 100))
        : 0;

  const seg1Pct =
    phase === "preparing"
      ? hashPct
      : ["creating", "uploading", "verifying", "completed"].includes(phase) ||
          (phase === "paused" && hasSession)
        ? 100
        : 0;

  const seg2Pct =
    phase === "verifying" || phase === "completed"
      ? 100
      : ["uploading", "paused"].includes(phase)
        ? uploadPct
        : 0;

  const seg3Pct = phase === "completed" ? 100 : phase === "verifying" ? 65 : 0;

  const stages = [
    {
      id: "prepare",
      label: "Kiểm tra",
      pct: seg1Pct,
      active: phase === "preparing",
      done: seg1Pct >= 100 && phase !== "preparing",
      paused: false,
    },
    {
      id: "upload",
      label: "Truyền tải",
      pct: seg2Pct,
      active: phase === "uploading" || phase === "creating",
      done: seg2Pct >= 100 && !["uploading", "paused"].includes(phase),
      paused: phase === "paused",
    },
    {
      id: "verify",
      label: "Xác minh",
      pct: seg3Pct,
      active: phase === "verifying",
      done: phase === "completed",
      paused: false,
    },
  ];

  return (
    <div className="grid grid-cols-3 gap-1.5" aria-label="Tiến trình 3 bước">
      {stages.map((stage) => (
        <div key={stage.id} className="space-y-1">
          <div className="dark:bg-white/10 h-2 w-full overflow-hidden rounded-full bg-slate-200">
            <div
              className={clsx(
                "h-full rounded-full transition-[width] duration-150 ease-out",
                stage.done || phase === "completed"
                  ? "bg-emerald-500"
                  : stage.paused
                    ? "bg-amber-500"
                    : stage.active
                      ? stage.id === "verify"
                        ? "bg-primary-500 animate-pulse"
                        : "bg-primary-600"
                      : "bg-transparent",
              )}
              style={{
                width: `${stage.active && stage.pct === 0 ? 12 : stage.pct}%`,
              }}
            />
          </div>
          <div className="flex items-center justify-between text-[11px] tabular-nums">
            <span
              className={clsx(
                "truncate",
                stage.done || phase === "completed"
                  ? "font-medium text-emerald-700 dark:text-emerald-400"
                  : stage.active
                    ? "text-primary-700 dark:text-primary-300 font-semibold"
                    : stage.paused
                      ? "font-medium text-amber-700 dark:text-amber-300"
                      : "text-slate-500 dark:text-slate-400",
              )}
            >
              {stage.label}
            </span>
            {(stage.active || stage.paused) && (
              <span className="font-semibold text-slate-700 dark:text-slate-200">
                {stage.id === "verify" ? "…" : `${stage.pct}%`}
              </span>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
