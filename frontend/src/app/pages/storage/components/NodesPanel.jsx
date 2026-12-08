import { Table } from "components/ui/Table/Table";
import { formatBinaryBytes, formatTimestampVi } from "utils/formatStorage";
import SnapshotStatus from "./SnapshotStatus";
import StatusBadge from "./StatusBadge";

export default function NodesPanel({ query }) {
  return (
    <section
      aria-label="Storage nodes V2"
      className="dark:border-dark-600 dark:bg-dark-800 mt-6 rounded-xl border border-gray-200 bg-white p-5"
    >
      <h2 className="text-lg font-semibold">Storage nodes</h2>
      <SnapshotStatus query={query} />
      {query.data && (
        <div className="mt-4 overflow-x-auto">
          <Table className="w-full text-left text-sm">
            <caption className="sr-only">
              Trạng thái health, incarnation, ngân sách và allocation từng node
            </caption>
            <thead>
              <tr>
                {[
                  "Node / Failure domain",
                  "Health / Incarnation / Ghi",
                  "Ngân sách (Allocatable / Charged / Trống)",
                  "Disk trống báo cáo",
                  "Allocations (Stored / Lỗi / Cleanup)",
                  "Health poll gần nhất",
                ].map((label) => (
                  <th
                    key={label}
                    scope="col"
                    className="px-3 py-3 font-semibold"
                  >
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="dark:divide-dark-700 divide-y divide-gray-100">
              {query.data.nodes.map((node) => (
                <tr key={node.node_id}>
                  <td className="px-3 py-3">
                    <p className="font-medium">{node.node_id}</p>
                    <p className="dark:text-dark-300 text-xs text-gray-500">
                      Domain: {node.failure_domain}
                    </p>
                  </td>
                  <td className="px-3 py-3">
                    <div className="flex flex-wrap gap-1.5">
                      <StatusBadge
                        status={node.enabled ? node.health_state : "DISABLED"}
                      />
                      <StatusBadge status={node.incarnation_state} />
                    </div>
                    <p className="dark:text-dark-300 mt-1 text-xs text-gray-500">
                      Ghi:{" "}
                      {node.writable === null
                        ? "Chưa poll"
                        : node.writable
                          ? "Cho phép"
                          : "Chỉ đọc / đầy"}
                      {!node.enabled && ` · Detector: ${node.health_state}`}
                    </p>
                  </td>
                  <td className="px-3 py-3">
                    <dl className="space-y-0.5 text-xs">
                      <div className="flex gap-2">
                        <dt>Allocatable:</dt>
                        <dd title={`${node.allocatable_bytes} byte`}>
                          {formatBinaryBytes(node.allocatable_bytes)}
                        </dd>
                      </div>
                      <div className="flex gap-2">
                        <dt>Charged:</dt>
                        <dd title={`${node.charged_bytes} byte`}>
                          {formatBinaryBytes(node.charged_bytes)}
                        </dd>
                      </div>
                      <div className="flex gap-2 font-medium">
                        <dt>Trống:</dt>
                        <dd title={`${node.available_budget_bytes} byte`}>
                          {formatBinaryBytes(node.available_budget_bytes)}
                        </dd>
                      </div>
                    </dl>
                  </td>
                  <td
                    className="px-3 py-3 text-xs"
                    title={
                      node.available_bytes == null
                        ? undefined
                        : `${node.available_bytes} byte`
                    }
                  >
                    {formatBinaryBytes(node.available_bytes)}
                  </td>
                  <td className="px-3 py-3 text-xs">
                    <p>Stored: {node.stored_allocations}</p>
                    <p
                      className={
                        node.corrupt_allocations + node.missing_allocations > 0
                          ? "font-medium text-red-600 dark:text-red-400"
                          : "dark:text-dark-300 text-gray-500"
                      }
                    >
                      Corrupt: {node.corrupt_allocations} · Missing:{" "}
                      {node.missing_allocations}
                    </p>
                    <p className="dark:text-dark-300 text-gray-500">
                      Cleanup pending: {node.cleanup_pending_allocations}
                    </p>
                  </td>
                  <td className="px-3 py-3 text-xs">
                    <time dateTime={node.health_observed_at ?? undefined}>
                      {formatTimestampVi(node.health_observed_at)}
                    </time>
                    <p className="dark:text-dark-300 mt-1 text-gray-500">
                      Lỗi liên tiếp: {node.consecutive_failures} · OK:{" "}
                      {node.consecutive_successes}
                    </p>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
          {query.data.nodes.length === 0 && (
            <p className="py-4 text-sm text-gray-500">
              Chưa có storage node nào trong registry V2.
            </p>
          )}
        </div>
      )}
      <p className="dark:text-dark-300 mt-3 text-xs text-gray-500">
        Thông tin gRPC endpoint nội bộ được ẩn khỏi public API. Trừ charge trên
        ngân sách chỉ xảy ra sau durable Delete ACK.
      </p>
    </section>
  );
}
