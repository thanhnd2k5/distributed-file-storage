import { Table } from "components/ui/Table/Table";
import { formatTimestampVi } from "utils/formatStorage";
import SnapshotStatus from "./SnapshotStatus";
import StatusBadge from "./StatusBadge";

const KINDS = ["", "FINALIZE", "RECONCILE", "CLEANUP", "REPAIR", "SCRUB", "HEALTH"];
const STATES = ["", "READY", "RUNNING", "RETRY", "DEAD", "DONE"];

export default function JobsPanel({ query, filters, setFilter }) {
  const inputClass =
    "dark:border-dark-500 dark:bg-dark-800 rounded-md border border-gray-200 bg-transparent px-2.5 py-1 text-sm";

  return (
    <section
      aria-label="Hàng đợi background jobs V2"
      className="dark:border-dark-600 dark:bg-dark-800 mt-6 rounded-xl border border-gray-200 bg-white p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Background Jobs</h2>
          <p className="dark:text-dark-300 text-xs text-gray-500">
            Mặc định hiển thị các job chưa hoàn tất (READY, RUNNING, RETRY, DEAD).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm">
            Kind
            <select
              className={inputClass}
              value={filters.kind}
              onChange={(event) => setFilter({ kind: event.target.value })}
            >
              <option value="">Tất cả</option>
              {KINDS.filter(Boolean).map((kind) => (
                <option key={kind} value={kind}>
                  {kind}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 text-sm">
            State
            <select
              className={inputClass}
              value={filters.state}
              onChange={(event) => setFilter({ state: event.target.value })}
            >
              <option value="">Đang xử lý / chờ / dead</option>
              {STATES.filter(Boolean).map((state) => (
                <option key={state} value={state}>
                  {state}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      <SnapshotStatus query={query} />

      {query.data && (
        <div className="mt-4 overflow-x-auto">
          <Table className="w-full text-left text-sm">
            <caption className="sr-only">
              Danh sách background jobs của Worker V2
            </caption>
            <thead>
              <tr>
                {[
                  "Job ID / Target",
                  "Loại",
                  "Trạng thái",
                  "Lượt thử",
                  "Tạo / Run after",
                  "Lỗi gần nhất",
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
              {query.data.items.map((job) => (
                <tr key={job.job_id}>
                  <td className="px-3 py-2.5 font-mono text-xs">
                    <p>{job.job_id}</p>
                    <p className="dark:text-dark-300 text-gray-500">
                      Target: {job.target_id}
                    </p>
                  </td>
                  <td className="px-3 py-2.5">
                    <StatusBadge status={job.kind} />
                  </td>
                  <td className="px-3 py-2.5">
                    <StatusBadge status={job.state} />
                  </td>
                  <td className="px-3 py-2.5 text-xs">{job.attempts}</td>
                  <td className="px-3 py-2.5 text-xs">
                    <p>{formatTimestampVi(job.created_at)}</p>
                    <p className="dark:text-dark-300 text-gray-500">
                      Chạy từ: {formatTimestampVi(job.run_after)}
                    </p>
                  </td>
                  <td className="px-3 py-2.5 font-mono text-xs text-red-600 dark:text-red-400">
                    {job.last_error || "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
          {query.data.items.length === 0 && (
            <p className="dark:text-dark-300 py-4 text-sm text-gray-500">
              Không có job phù hợp bộ lọc hiện tại.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
