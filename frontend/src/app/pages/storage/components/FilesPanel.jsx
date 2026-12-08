import { useState } from "react";
import { Link } from "react-router";
import { useAutoAnimate } from "@formkit/auto-animate/react";
import {
  ArrowDownTrayIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
} from "@heroicons/react/24/outline";
import { preflightAndDownloadV2File, v2DownloadUrl } from "api/storageV2/catalog";
import { Button } from "components/ui/Button";
import {
  formatBinaryBytes,
  formatTimestampVi,
  shortSha256,
} from "utils/formatStorage";
import FileGlyph from "./FileGlyph";
import SnapshotStatus from "./SnapshotStatus";
import StatusBadge from "./StatusBadge";

export default function FilesPanel({
  query,
  limit,
  pageNumber,
  hasNext,
  hasPrev,
  setLimit,
  nextPage,
  prevPage,
  firstPage,
}) {
  const data = query.data;
  const [listRef] = useAutoAnimate();
  const [downloadError, setDownloadError] = useState(null);

  const handleDownload = async (event, file) => {
    if (
      event.defaultPrevented ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      event.button !== 0
    ) {
      return;
    }
    event.preventDefault();
    setDownloadError(null);
    try {
      await preflightAndDownloadV2File(file.file_id, file.original_name);
    } catch (error) {
      setDownloadError({
        name: file.original_name,
        message: error?.message || "Không thể tải xuống file.",
        code: error?.code,
      });
    }
  };

  return (
    <section aria-label="Danh sách file V2" className="mt-8">
      <div className="dark:border-dark-600 flex flex-wrap items-center justify-between gap-3 border-b border-gray-200 pb-3">
        <div>
          <h2 className="dark:text-dark-100 text-sm font-medium text-gray-700">
            Kho file đã xác thực (AVAILABLE)
          </h2>
          <p className="dark:text-dark-400 text-xs text-gray-500">
            Chỉ hiển thị file đã qua FINALIZE kiểm chứng SHA-256 toàn file.
          </p>
        </div>
        <label className="dark:text-dark-300 flex items-center gap-2 text-sm text-gray-500">
          Mỗi trang
          <select
            className="dark:border-dark-500 dark:bg-dark-800 rounded-md border border-gray-200 bg-transparent px-2 py-1"
            value={limit}
            onChange={(event) => setLimit(Number(event.target.value))}
          >
            {[10, 25, 50, 100].map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="mt-1">
        <SnapshotStatus query={query} />
      </div>

      {downloadError && (
        <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">
          Không thể tải “{downloadError.name}”: {downloadError.message}
          {downloadError.code ? ` (${downloadError.code})` : ""}
        </p>
      )}

      {data && (
        <>
          {data.items.length === 0 ? (
            <div className="px-2 py-16 text-center">
              <p className="dark:text-dark-50 text-base font-medium text-gray-800">
                Chưa có file AVAILABLE nào trong trang này
              </p>
              <p className="dark:text-dark-300 mx-auto mt-2 max-w-md text-sm text-gray-500">
                Chọn hoặc kéo thả file ở khung tải lên V2 phía trên; file sẽ
                xuất hiện tại đây sau khi Worker hoàn tất bước xác minh toàn
                vẹn.
              </p>
              {hasPrev && (
                <Button variant="outlined" className="mt-4" onClick={firstPage}>
                  Về trang đầu
                </Button>
              )}
            </div>
          ) : (
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[44rem] text-left text-sm">
                <caption className="sr-only">
                  Danh sách file V2 sắp xếp theo thời gian tạo mới nhất
                </caption>
                <thead>
                  <tr className="dark:text-dark-300 text-xs font-medium text-gray-500">
                    <th scope="col" className="px-2 py-2 font-medium">
                      Tên file
                    </th>
                    <th scope="col" className="px-2 py-2 font-medium">
                      Kích thước
                    </th>
                    <th scope="col" className="px-2 py-2 font-medium">
                      SHA-256
                    </th>
                    <th scope="col" className="px-2 py-2 font-medium">
                      Trạng thái
                    </th>
                    <th scope="col" className="px-2 py-2 font-medium">
                      Hoàn tất lúc
                    </th>
                    <th scope="col" className="px-2 py-2 text-right font-medium">
                      Tải xuống
                    </th>
                  </tr>
                </thead>
                <tbody
                  ref={listRef}
                  className="dark:divide-dark-700 divide-y divide-gray-100"
                >
                  {data.items.map((file) => (
                    <tr
                      key={file.file_id}
                      className="dark:hover:bg-dark-800/80 group transition-colors hover:bg-gray-50"
                    >
                      <td className="px-2 py-3">
                        <Link
                          className="flex items-center gap-3 font-medium text-gray-900 hover:underline dark:text-dark-50"
                          to={`/files/${file.file_id}`}
                        >
                          <FileGlyph name={file.original_name} />
                          <span className="max-w-xs truncate">
                            {file.original_name}
                          </span>
                        </Link>
                      </td>
                      <td
                        className="dark:text-dark-200 px-2 py-3 text-gray-700"
                        title={`${file.size_bytes} byte`}
                      >
                        {formatBinaryBytes(file.size_bytes)}
                      </td>
                      <td
                        className="dark:text-dark-300 px-2 py-3 font-mono text-xs text-gray-500"
                        title={file.checksum_sha256 ?? undefined}
                      >
                        {shortSha256(file.checksum_sha256)}
                      </td>
                      <td className="px-2 py-3">
                        <StatusBadge status={file.state} />
                      </td>
                      <td className="dark:text-dark-300 px-2 py-3 text-gray-600">
                        <time
                          dateTime={
                            file.available_at ?? file.created_at ?? undefined
                          }
                        >
                          {formatTimestampVi(
                            file.available_at ?? file.created_at,
                          )}
                        </time>
                      </td>
                      <td className="px-2 py-3 text-right">
                        <a
                          href={v2DownloadUrl(file.file_id)}
                          download={file.original_name}
                          onClick={(event) => void handleDownload(event, file)}
                          className="dark:border-dark-500 dark:hover:bg-dark-700 inline-flex items-center gap-1.5 rounded-lg border border-gray-200 px-2.5 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-100 dark:text-dark-100"
                        >
                          <ArrowDownTrayIcon className="size-3.5" />
                          Tải xuống
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="dark:text-dark-300 text-gray-500">
              Trang {pageNumber} · Hiển thị {data.items.length} file
            </span>
            <div className="flex gap-2">
              {hasPrev && pageNumber > 2 && (
                <Button variant="outlined" onClick={firstPage}>
                  Trang đầu
                </Button>
              )}
              <Button
                variant="outlined"
                className="gap-1"
                disabled={!hasPrev}
                onClick={prevPage}
              >
                <ChevronLeftIcon className="size-4" />
                Trước
              </Button>
              <Button
                variant="outlined"
                className="gap-1"
                disabled={!hasNext}
                onClick={nextPage}
              >
                Sau
                <ChevronRightIcon className="size-4" />
              </Button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
