import { formatBinaryBytes, formatTimestampVi } from "utils/formatStorage";
import SnapshotStatus from "./SnapshotStatus";
import StatusBadge from "./StatusBadge";

export default function FileMetadata({ query }) {
  const file = query.data;
  const rows = file
    ? [
        ["File ID", file.file_id],
        ["Version ID", file.version_id],
        ["Tên file", file.original_name],
        ["Content type", file.content_type],
        ["Kích thước", `${formatBinaryBytes(file.size_bytes)} (${file.size_bytes} byte)`],
        ["SHA-256 toàn file", file.checksum_sha256 ?? "Chưa xác thực"],
        ["Tạo lúc", formatTimestampVi(file.created_at)],
        ["Hoàn tất (AVAILABLE)", formatTimestampVi(file.available_at)],
      ]
    : [];

  return (
    <section aria-label="Metadata file V2" className="mt-8">
      <div className="dark:border-dark-600 flex flex-wrap items-center justify-between gap-3 border-b border-gray-200 pb-3">
        <h2 className="dark:text-dark-100 text-sm font-medium text-gray-700">
          Metadata V2
        </h2>
        {file?.state && <StatusBadge status={file.state} />}
      </div>
      <div className="mt-1">
        <SnapshotStatus query={query} />
      </div>
      {file && (
        <>
          <dl className="mt-4 grid gap-x-6 gap-y-3 sm:grid-cols-2">
            {rows.map(([label, value]) => (
              <div key={label}>
                <dt className="dark:text-dark-300 text-xs text-gray-500">
                  {label}
                </dt>
                <dd className="dark:text-dark-50 mt-0.5 text-sm break-all text-gray-900">
                  {value}
                </dd>
              </div>
            ))}
          </dl>
          {file.state === "UPLOADING" && (
            <p className="dark:text-dark-200 mt-3 text-sm text-gray-600">
              File đang trong phiên upload; chưa công bố manifest tải xuống.
            </p>
          )}
          {file.state === "VERIFYING" && (
            <p className="dark:text-dark-200 mt-3 text-sm text-gray-600">
              Worker đang kiểm chứng SHA-256 toàn phần trước khi mở AVAILABLE.
            </p>
          )}
        </>
      )}
    </section>
  );
}
