import { Badge } from "components/ui/Badge";

const colors = {
  AVAILABLE: "success",
  ACTIVE: "success",
  VERIFIED: "success",
  STORED: "success",
  COMPLETED: "success",
  DONE: "success",
  UPLOADING: "info",
  OPEN: "info",
  PREPARING: "info",
  CREATING: "info",
  VERIFYING: "info",
  FINALIZING: "info",
  FINALIZE: "info",
  RECONCILE: "info",
  RECONCILING: "info",
  READY: "info",
  RUNNING: "info",
  JOINING: "info",
  PAUSED: "warning",
  ABORTING: "warning",
  CLEANUP: "warning",
  REPAIR: "warning",
  DELETING: "warning",
  SUSPECTED: "warning",
  RETRY: "warning",
  RECOVERING: "warning",
  UNDER_REPLICATED: "warning",
  DELETE_PENDING: "warning",
  FAILED: "error",
  DOWN: "error",
  QUARANTINED: "error",
  DEAD: "error",
  MISSING: "error",
  CORRUPT: "error",
  CORRUPTED: "error",
  UNAVAILABLE: "error",
  IDLE: "neutral",
  SCRUB: "neutral",
  HEALTH: "neutral",
  DELETED: "neutral",
  ABORTED: "neutral",
  EXPIRED: "neutral",
  RETIRED: "neutral",
  INACTIVE: "neutral",
  DISABLED: "neutral",
  UNKNOWN: "neutral",
};

export default function StatusBadge({ status }) {
  return (
    <Badge color={colors[status] ?? "neutral"} variant="soft">
      {status}
    </Badge>
  );
}
