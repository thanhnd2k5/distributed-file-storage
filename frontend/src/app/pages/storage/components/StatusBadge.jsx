import clsx from "clsx";
import { Badge } from "components/ui/Badge";
import { getStatusMeta } from "../utils/statusMeta";

const DOT_COLORS = {
  success: "bg-emerald-500",
  info: "bg-sky-500",
  warning: "bg-amber-500",
  error: "bg-red-500",
  neutral: "bg-gray-400",
};

export default function StatusBadge({
  status,
  label,
  dot = false,
  className = "",
}) {
  const meta = getStatusMeta(status);
  const text = label || meta.label;
  return (
    <Badge
      color={meta.color}
      variant="soft"
      title={status ? `Mã trạng thái: ${status}` : undefined}
      className={clsx("inline-flex items-center gap-1.5 font-medium", className)}
    >
      {dot && (
        <span
          className={clsx(
            "size-1.5 shrink-0 rounded-full",
            DOT_COLORS[meta.color] || DOT_COLORS.neutral,
          )}
          aria-hidden="true"
        />
      )}
      {text}
    </Badge>
  );
}
