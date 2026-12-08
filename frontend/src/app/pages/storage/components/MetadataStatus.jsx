import { Badge } from "components/ui/Badge";
import { formatBinaryBytes } from "utils/formatStorage";
import SnapshotStatus from "./SnapshotStatus";

export default function MetadataStatus({ cluster }) {
  const data = cluster.data;
  const isActive =
    cluster.isSuccess && data?.cluster_mode === "ACTIVE" && !cluster.isError;
  const isRecovering =
    cluster.isSuccess && data?.cluster_mode === "RECOVERING";

  return (
    <section
      aria-label="Trạng thái cụm V2"
      className="dark:border-dark-600 dark:bg-dark-800 mt-6 rounded-xl border border-gray-200 bg-white p-5"
    >
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="font-semibold">Cụm lưu trữ V2</h2>
        <Badge
          color={isActive ? "success" : isRecovering ? "warning" : "neutral"}
          variant="soft"
        >
          {cluster.isPending
            ? "Đang kết nối"
            : isActive
              ? "ACTIVE"
              : isRecovering
                ? "RECOVERING"
                : "Chưa sẵn sàng"}
        </Badge>
        {data && (
          <span className="dark:text-dark-300 text-sm text-gray-600">
            Node hoạt động: {data.nodes.active}/{data.nodes.total} · Domains:{" "}
            {data.nodes.active_domains}/{data.nodes.configured_domains} · Ngân
            sách trống:{" "}
            {formatBinaryBytes(data.capacity.available_budget_bytes)}
          </span>
        )}
      </div>
      <SnapshotStatus query={cluster} />
    </section>
  );
}
