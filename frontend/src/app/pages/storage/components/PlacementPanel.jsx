import { ChevronLeftIcon, ChevronRightIcon } from "@heroicons/react/24/outline";
import { Button } from "components/ui/Button";
import { formatBinaryBytes, formatTimestampVi } from "utils/formatStorage";
import SnapshotStatus from "./SnapshotStatus";
import StatusBadge from "./StatusBadge";

export default function PlacementPanel({
  query,
  file,
  chunkPage,
  hasNextChunks,
  hasPrevChunks,
  nextChunksPage,
  prevChunksPage,
}) {
  return (
    <section aria-label="Chunk placement V2" className="mt-8">
      <div className="dark:border-dark-600 flex flex-wrap items-center justify-between gap-3 border-b border-gray-200 pb-3">
        <h2 className="dark:text-dark-100 text-sm font-medium text-gray-700">
          Chi tiết Chunks &amp; Replicas
        </h2>
        {(hasPrevChunks || hasNextChunks) && (
          <div className="flex items-center gap-2 text-xs">
            <span className="dark:text-dark-300 text-gray-500">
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
      <div className="mt-1">
        <SnapshotStatus query={query} />
      </div>
      {query.data && (
        <>
          {query.data.items.length === 0 && (
            <p className="dark:text-dark-200 mt-4 text-sm text-gray-600">
              {file?.state === "AVAILABLE" && file.size_bytes === 0
                ? "File rỗng (0 byte): không có chunk."
                : "Chưa có dữ liệu chunk."}
            </p>
          )}
          <div className="dark:divide-dark-700 mt-2 divide-y divide-gray-100">
            {query.data.items.map((chunk) => (
              <article key={chunk.chunk_id} className="py-4">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="dark:text-dark-50 text-sm font-medium text-gray-900">
                    Part #{chunk.index}
                  </h3>
                  <span className="dark:text-dark-300 text-sm text-gray-500">
                    {formatBinaryBytes(chunk.size_bytes)} ·{" "}
                    {chunk.replicas.length} replica ghi nhận
                  </span>
                </div>
                <p className="dark:text-dark-400 mt-1 font-mono text-xs break-all text-gray-400">
                  Chunk: {chunk.chunk_id} · SHA-256: {chunk.checksum_sha256}
                </p>
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full min-w-[30rem] text-left text-sm">
                    <caption className="sr-only">
                      Danh sách replica của part {chunk.index}
                    </caption>
                    <thead>
                      <tr className="dark:text-dark-300 text-xs font-medium text-gray-500">
                        {[
                          "Node / Domain",
                          "Health node",
                          "Replica health",
                          "Quan sát gần nhất",
                        ].map((label) => (
                          <th
                            scope="col"
                            key={label}
                            className="px-2 py-2 font-medium"
                          >
                            {label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="dark:divide-dark-700 divide-y divide-gray-100">
                      {chunk.replicas.map((replica) => (
                        <tr
                          key={`${chunk.chunk_id}-${replica.node_id}`}
                          className="dark:hover:bg-dark-800/80 transition-colors hover:bg-gray-50"
                        >
                          <td className="px-2 py-2.5">
                            <p className="dark:text-dark-50 text-gray-900">
                              {replica.node_id}
                            </p>
                            <p className="dark:text-dark-300 text-xs text-gray-500">
                              {replica.failure_domain}
                            </p>
                          </td>
                          <td className="px-2 py-2.5">
                            <StatusBadge status={replica.node_health} />
                          </td>
                          <td className="px-2 py-2.5">
                            <StatusBadge status={replica.replica_health} />
                          </td>
                          <td className="dark:text-dark-300 px-2 py-2.5 text-xs text-gray-500">
                            {formatTimestampVi(replica.observed_at)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </article>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
