import { formatBinaryBytes } from "utils/formatStorage";
import SnapshotStatus from "./SnapshotStatus";

export default function ClusterPanel({ query }) {
  const data = query.data;
  const counters = data
    ? [
        ["Node ACTIVE", data.nodes.active],
        ["Node SUSPECTED", data.nodes.suspected],
        ["Node DOWN", data.nodes.down],
        ["Node QUARANTINED", data.nodes.quarantined],
        ["Node Disabled", data.nodes.disabled],
        ["File AVAILABLE", data.files.available],
        ["Phiên upload mở", `${data.sessions.active_upload_sessions}/${data.sessions.upload_sessions_limit}`],
        ["Luồng đọc ACTIVE", data.downloads.active_read_leases],
        ["Chunk khỏe", `${data.chunks.healthy_chunks}/${data.chunks.available_chunks}`],
        ["Chunk thiếu replica", data.chunks.under_replicated_chunks],
        ["Chunk thiếu domain", data.chunks.domain_degraded_chunks],
        ["Chunk không đọc được", data.chunks.unavailable_chunks],
        ["Chunk dư replica", data.chunks.over_replicated_chunks],
        ["Allocation corrupt / missing", `${data.chunks.corrupt_allocations} / ${data.chunks.missing_allocations}`],
        ["Job backlog", `${data.jobs.backlog} / ${data.max_job_backlog}`],
      ]
    : [];

  return (
    <section
      aria-label="Tổng quan cluster V2"
      className="dark:border-dark-600 dark:bg-dark-800 mt-6 rounded-xl border border-gray-200 bg-white p-5"
    >
      <h2 className="text-lg font-semibold">Tổng quan cụm V2</h2>
      <SnapshotStatus query={query} />
      {data && (
        <>
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[
              ["Ngân sách cấp phát", data.capacity.allocatable_bytes],
              ["Đã giữ chỗ / đã ghi (charged)", data.capacity.charged_bytes],
              ["Ngân sách khả dụng", data.capacity.available_budget_bytes],
              ["Tổng dung lượng file AVAILABLE", data.files.total_available_bytes],
            ].map(([label, bytes]) => (
              <div
                key={label}
                className="dark:bg-dark-700/70 dark:border-dark-600 rounded-lg border border-gray-200 bg-gray-50 p-3"
              >
                <p className="dark:text-dark-300 text-xs text-gray-500">
                  {label}
                </p>
                <p
                  className="mt-1 text-lg font-semibold"
                  title={`${bytes} byte`}
                >
                  {formatBinaryBytes(bytes)}
                </p>
              </div>
            ))}
          </div>

          <dl className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {counters.map(([name, value]) => (
              <div
                className="dark:bg-dark-700 rounded-lg bg-gray-50 p-3"
                key={name}
              >
                <dt className="dark:text-dark-200 text-xs text-gray-600">
                  {name}
                </dt>
                <dd className="mt-1.5 text-lg font-semibold">{value}</dd>
              </div>
            ))}
          </dl>

          <p className="dark:text-dark-200 mt-4 text-sm text-gray-700">
            Chế độ: <strong>{data.cluster_mode}</strong> · Domains hoạt động:{" "}
            {data.nodes.active_domains} / {data.nodes.configured_domains} · RF{" "}
            {data.replication_factor} (tối thiểu {data.min_distinct_domains}{" "}
            domain) · Chunk {formatBinaryBytes(data.chunk_size_bytes)} · Tối đa{" "}
            {data.max_parallel_parts} parts song song · Giới hạn file{" "}
            {formatBinaryBytes(data.max_file_bytes)}
          </p>
          <p className="dark:text-dark-300 mt-2 text-xs text-gray-500">
            Đang tải lên: {data.files.uploading} · Đang kiểm tra finalize:{" "}
            {data.files.verifying} · Đang xóa dọn nền: {data.files.deleting} ·
            Lỗi: {data.files.failed} · Cleanup chờ thu hồi:{" "}
            {data.chunks.cleanup_pending_allocations} · Disk trống các node báo
            cáo: {formatBinaryBytes(data.capacity.reported_free_bytes)}
          </p>
        </>
      )}
    </section>
  );
}
