import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useAutoAnimate } from "@formkit/auto-animate/react";
import {
  ArrowDownTrayIcon,
  ArrowUpTrayIcon,
  Bars3BottomLeftIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloudArrowUpIcon,
  EyeIcon,
  MagnifyingGlassIcon,
  ShieldCheckIcon,
  Squares2X2Icon,
  TrashIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { toast } from "sonner";
import { preflightAndDownloadV2File } from "api/storageV2/catalog";
import { Button } from "components/ui/Button";
import { formatBinaryBytes, formatTimestampVi } from "utils/formatStorage";
import FileGlyph from "./FileGlyph";
import {
  formatRelativeTimeVi,
  getFileCategory,
  getFileExtension,
} from "../utils/statusMeta";

const CATEGORIES = [
  { id: "all", label: "Tất cả" },
  { id: "document", label: "Tài liệu" },
  { id: "image", label: "Hình ảnh" },
  { id: "media", label: "Video & Âm thanh" },
  { id: "other", label: "Khác" },
];

const SORT_OPTIONS = [
  { id: "newest", label: "Mới nhất" },
  { id: "name", label: "Tên A–Z" },
  { id: "size_desc", label: "Lớn nhất" },
];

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
  selectedFileId,
  onSelectFile,
  onRequestDelete,
  onOpenPicker,
}) {
  const data = query.data;
  const items = useMemo(() => data?.items || [], [data?.items]);
  const [listRef] = useAutoAnimate();
  const searchInputRef = useRef(null);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("all");
  const [sortBy, setSortBy] = useState("newest");
  const [viewMode, setViewMode] = useState("list");
  const [downloadingId, setDownloadingId] = useState(null);

  useEffect(() => {
    const onKeyDown = (event) => {
      if (
        event.key === "/" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !["INPUT", "TEXTAREA", "SELECT"].includes(
          document.activeElement?.tagName || "",
        )
      ) {
        event.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const filteredItems = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    const list = items.filter((file) => {
      if (
        category !== "all" &&
        getFileCategory(file.original_name) !== category
      ) {
        return false;
      }
      if (
        keyword &&
        !file.original_name.toLowerCase().includes(keyword) &&
        !(file.checksum_sha256 || "").toLowerCase().includes(keyword)
      ) {
        return false;
      }
      return true;
    });

    if (sortBy === "name") {
      return [...list].sort((a, b) =>
        a.original_name.localeCompare(b.original_name, "vi"),
      );
    }
    if (sortBy === "size_desc") {
      return [...list].sort(
        (a, b) => Number(b.size_bytes ?? 0) - Number(a.size_bytes ?? 0),
      );
    }
    return list;
  }, [items, search, category, sortBy]);

  const handleDownload = async (event, file) => {
    event.stopPropagation();
    setDownloadingId(file.file_id);
    try {
      await preflightAndDownloadV2File(file.file_id, file.original_name);
      toast.success(`Đang tải xuống “${file.original_name}”`);
    } catch (error) {
      toast.error(`Không thể tải “${file.original_name}”`, {
        description: error?.message || "Vui lòng thử lại.",
      });
    } finally {
      setDownloadingId(null);
    }
  };

  if (query.isPending && !data) {
    return (
      <div className="dark:divide-white/[0.07] mt-6 divide-y divide-slate-100">
        {Array.from({ length: 5 }).map((_, idx) => (
          <div key={idx} className="flex animate-pulse items-center gap-4 py-4">
            <div className="dark:bg-white/10 size-9 rounded-lg bg-slate-200" />
            <div className="flex-1 space-y-2">
              <div className="dark:bg-white/10 h-3.5 w-48 rounded bg-slate-200" />
              <div className="dark:bg-white/5 h-2.5 w-28 rounded bg-slate-100" />
            </div>
            <div className="dark:bg-white/10 h-3 w-16 rounded bg-slate-100" />
          </div>
        ))}
      </div>
    );
  }

  if (query.isError && !data) {
    return (
      <div role="alert" className="mt-10 py-10 text-center">
        <p className="font-semibold text-red-600 dark:text-red-400">
          Không thể tải danh sách tệp
        </p>
        <p className="dark:text-slate-300 mt-1 text-sm text-slate-600">
          {query.error?.message || "Mất kết nối tạm thời với dịch vụ lưu trữ."}
        </p>
        <Button
          variant="outlined"
          className="mt-4"
          onClick={() => void query.refetch()}
        >
          Thử lại
        </Button>
      </div>
    );
  }

  if (items.length === 0 && !hasPrev) {
    return (
      <section aria-label="Kho tệp trống" className="mt-12 py-16 text-center">
        <div className="mx-auto flex max-w-sm flex-col items-center">
          <CloudArrowUpIcon className="dark:text-slate-500 size-11 text-slate-400" />
          <h2 className="dark:text-slate-100 mt-4 text-base font-semibold text-slate-900">
            Kho tệp đang trống
          </h2>
          <p className="dark:text-slate-400 mt-1 text-sm text-slate-500">
            Kéo thả tệp vào cửa sổ này hoặc chọn từ máy để tải lên.
          </p>
          <Button
            type="button"
            color="primary"
            className="mt-5 gap-2 px-5 py-2 text-sm font-medium"
            onClick={onOpenPicker}
          >
            <ArrowUpTrayIcon className="size-4 stroke-2" />
            Chọn tệp tải lên
          </Button>
        </div>
      </section>
    );
  }

  return (
    <section aria-label="Danh sách tệp" className="mt-6 space-y-5">
      {query.isError && data && (
        <div
          role="alert"
          className="dark:bg-amber-500/12 flex items-center justify-between gap-3 rounded-lg bg-amber-50 px-3.5 py-2 text-xs text-amber-900 dark:text-amber-200"
        >
          <span>
            Đang hiển thị dữ liệu gần nhất ({query.error?.message}).
          </span>
          <button
            type="button"
            className="font-semibold underline"
            onClick={() => void query.refetch()}
          >
            Tải lại
          </button>
        </div>
      )}

      {/* Clean Toolbar: Filter Tabs + Recessed Search & View Controls (no extra bottom rule above table header) */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        {/* Underline Category Tabs */}
        <div
          role="tablist"
          aria-label="Lọc loại tệp"
          className="flex items-center gap-1 overflow-x-auto"
        >
          {CATEGORIES.map((cat) => {
            const active = category === cat.id;
            return (
              <button
                key={cat.id}
                role="tab"
                aria-selected={active}
                type="button"
                onClick={() => setCategory(cat.id)}
                className={clsx(
                  "rounded-lg px-2.5 py-1.5 text-xs font-medium whitespace-nowrap",
                  active
                    ? "bg-[#dde2eb] text-slate-900 dark:bg-white/12 dark:text-white"
                    : "dark:text-slate-400 dark:hover:text-slate-100 text-slate-600 hover:bg-[#e8ecf2] hover:text-slate-900 dark:hover:bg-white/[0.05]",
                )}
              >
                {cat.label}
              </button>
            );
          })}
        </div>

        {/* Search, Sort & View Switcher */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[14rem] flex-1 sm:w-60 sm:flex-initial">
            <MagnifyingGlassIcon className="dark:text-slate-400 pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-slate-500" />
            <input
              ref={searchInputRef}
              type="text"
              role="searchbox"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && search) setSearch("");
              }}
              placeholder="Tìm tên hoặc SHA-256… (/)"
              aria-label="Tìm kiếm tệp"
              className="dark:bg-white/[0.06] dark:text-slate-100 dark:placeholder:text-slate-400 focus:ring-primary-500/30 w-full rounded-lg bg-[#e8ecf2] py-1.5 pr-8 pl-9 text-xs text-slate-800 outline-none placeholder:text-slate-500 focus:ring-2"
            />
            {search && (
              <button
                type="button"
                onClick={() => {
                  setSearch("");
                  searchInputRef.current?.focus();
                }}
                aria-label="Xóa từ khóa tìm kiếm"
                className="dark:text-slate-400 dark:hover:text-white absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-slate-500 hover:text-slate-800"
              >
                <XMarkIcon className="size-3.5" />
              </button>
            )}
          </div>

          <select
            aria-label="Sắp xếp danh sách"
            value={sortBy}
            onChange={(event) => setSortBy(event.target.value)}
            className="dark:bg-white/[0.06] dark:text-slate-200 rounded-lg bg-[#e8ecf2] px-2.5 py-1.5 text-xs font-medium text-slate-700 outline-none focus:ring-2 focus:ring-primary-500/30"
          >
            {SORT_OPTIONS.map((opt) => (
              <option
                key={opt.id}
                value={opt.id}
                className="dark:bg-[#161b26] dark:text-slate-100"
              >
                {opt.label}
              </option>
            ))}
          </select>

          <div
            role="group"
            aria-label="Chế độ hiển thị"
            className="dark:bg-white/[0.06] inline-flex items-center rounded-lg bg-[#e8ecf2] p-0.5"
          >
            <button
              type="button"
              onClick={() => setViewMode("list")}
              aria-label="Hiển thị dạng danh sách"
              aria-pressed={viewMode === "list"}
              className={clsx(
                "rounded-md p-1.5",
                viewMode === "list"
                  ? "dark:bg-white/15 dark:text-white bg-[#fafbfc] text-slate-900 shadow-2xs"
                  : "dark:text-slate-400 text-slate-500 hover:text-slate-900 dark:hover:text-white",
              )}
            >
              <Bars3BottomLeftIcon className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setViewMode("grid")}
              aria-label="Hiển thị dạng lưới"
              aria-pressed={viewMode === "grid"}
              className={clsx(
                "rounded-md p-1.5",
                viewMode === "grid"
                  ? "dark:bg-white/15 dark:text-white bg-[#fafbfc] text-slate-900 shadow-2xs"
                  : "dark:text-slate-400 text-slate-500 hover:text-slate-900 dark:hover:text-white",
              )}
            >
              <Squares2X2Icon className="size-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Empty Search Result or Empty Subsequent Page */}
      {filteredItems.length === 0 ? (
        <div className="py-12 text-center">
          <p className="dark:text-slate-200 text-sm font-medium text-slate-700">
            {items.length === 0
              ? "Trang này không còn tệp nào"
              : "Không có tệp phù hợp bộ lọc"}
          </p>
          <div className="mt-3 flex justify-center gap-2">
            {(search || category !== "all") && (
              <Button
                variant="outlined"
                className="text-xs"
                onClick={() => {
                  setSearch("");
                  setCategory("all");
                }}
              >
                Xóa bộ lọc
              </Button>
            )}
            {items.length === 0 && hasPrev && (
              <Button variant="outlined" className="text-xs" onClick={firstPage}>
                Về trang đầu
              </Button>
            )}
          </div>
        </div>
      ) : viewMode === "list" ? (
        /* BORDERLESS LIST VIEW DIRECTLY ON CANVAS */
        <div className="overflow-x-auto">
          <table className="w-full min-w-[36rem] text-left text-sm">
            <caption className="sr-only">
              Danh sách tệp trong kho lưu trữ
            </caption>
            <thead>
              <tr className="dark:border-white/[0.08] dark:text-slate-400 border-b border-slate-300/70 text-xs font-medium text-slate-600">
                <th scope="col" className="py-2.5 pr-3 font-medium">
                  Tên tệp
                </th>
                <th scope="col" className="px-3 py-2.5 font-medium">
                  Kích thước
                </th>
                <th scope="col" className="px-3 py-2.5 font-medium">
                  Cập nhật
                </th>
                <th scope="col" className="py-2.5 pl-3 text-right font-medium">
                  Thao tác
                </th>
              </tr>
            </thead>
            <tbody
              ref={listRef}
              className="dark:divide-white/[0.06] divide-y divide-slate-200/75"
            >
              {filteredItems.map((file) => {
                const selected = selectedFileId === file.file_id;
                const ext = getFileExtension(file.original_name);
                const isDownloading = downloadingId === file.file_id;
                return (
                  <tr
                    key={file.file_id}
                    onClick={() => onSelectFile(file)}
                    className={clsx(
                      "group cursor-pointer",
                      selected
                        ? "bg-primary-500/10 dark:bg-primary-500/12"
                        : "dark:hover:bg-white/[0.03] hover:bg-[#eaedf2]/80",
                    )}
                  >
                    <td className="py-3 pr-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <FileGlyph name={file.original_name} />
                        <div className="min-w-0">
                          <p className="dark:text-slate-100 max-w-xs truncate font-medium text-slate-900 sm:max-w-md">
                            {file.original_name}
                          </p>
                          <div className="dark:text-slate-400 mt-0.5 flex items-center gap-2 text-xs text-slate-500">
                            {ext && (
                              <span className="font-medium uppercase">
                                {ext}
                              </span>
                            )}
                            <span
                              className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400"
                              title="Đã xác minh toàn vẹn SHA-256"
                            >
                              <ShieldCheckIcon className="size-3.5" />
                              Đã xác minh
                            </span>
                          </div>
                        </div>
                      </div>
                    </td>
                    <td
                      className="dark:text-slate-200 px-3 py-3 text-xs font-medium whitespace-nowrap tabular-nums text-slate-700"
                      title={`${file.size_bytes} byte`}
                    >
                      {formatBinaryBytes(file.size_bytes)}
                    </td>
                    <td
                      className="dark:text-slate-400 px-3 py-3 text-xs whitespace-nowrap tabular-nums text-slate-500"
                      title={formatTimestampVi(
                        file.available_at ?? file.created_at,
                      )}
                    >
                      {formatRelativeTimeVi(
                        file.available_at ?? file.created_at,
                      )}
                    </td>
                    <td className="py-3 pl-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-0.5">
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation();
                            onSelectFile(file);
                          }}
                          title="Xem nhanh"
                          aria-label={`Xem nhanh ${file.original_name}`}
                          className="dark:text-slate-400 dark:hover:bg-white/10 rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:hover:text-white"
                        >
                          <EyeIcon className="size-4" />
                        </button>
                        <button
                          type="button"
                          disabled={isDownloading}
                          onClick={(event) => void handleDownload(event, file)}
                          title="Tải xuống"
                          aria-label={`Tải xuống ${file.original_name}`}
                          className="dark:text-slate-400 dark:hover:bg-white/10 hover:text-primary-600 dark:hover:text-primary-300 rounded-lg p-2 text-slate-500 hover:bg-slate-100 disabled:opacity-50"
                        >
                          <ArrowDownTrayIcon className="size-4" />
                        </button>
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation();
                            onRequestDelete(file);
                          }}
                          title="Xóa tệp"
                          aria-label={`Xóa ${file.original_name}`}
                          className="dark:text-slate-400 dark:hover:bg-red-500/15 rounded-lg p-2 text-slate-500 hover:bg-red-50 hover:text-red-600 dark:hover:text-red-400"
                        >
                          <TrashIcon className="size-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        /* FLAT 1-LEVEL GRID VIEW */
        <div
          ref={listRef}
          className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3"
        >
          {filteredItems.map((file) => {
            const selected = selectedFileId === file.file_id;
            const ext = getFileExtension(file.original_name);
            const isDownloading = downloadingId === file.file_id;
            return (
              <article
                key={file.file_id}
                onClick={() => onSelectFile(file)}
                className={clsx(
                  "flex cursor-pointer flex-col justify-between rounded-xl border p-4",
                  selected
                    ? "border-primary-500 bg-primary-500/10 dark:bg-primary-500/12"
                    : "dark:border-white/[0.08] dark:bg-white/[0.03] dark:hover:bg-white/[0.05] border-slate-300/75 bg-[#fafbfc] hover:border-slate-300 hover:bg-white",
                )}
              >
                <div className="flex items-start justify-between gap-3">
                  <FileGlyph
                    name={file.original_name}
                    className="size-10 rounded-lg"
                  />
                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      disabled={isDownloading}
                      onClick={(event) => void handleDownload(event, file)}
                      title="Tải xuống"
                      aria-label={`Tải xuống ${file.original_name}`}
                      className="dark:text-slate-300 dark:hover:bg-white/10 hover:text-primary-600 dark:hover:text-primary-300 rounded-lg p-1.5 text-slate-600 hover:bg-white disabled:opacity-50"
                    >
                      <ArrowDownTrayIcon className="size-4" />
                    </button>
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onRequestDelete(file);
                      }}
                      title="Xóa tệp"
                      aria-label={`Xóa ${file.original_name}`}
                      className="dark:text-slate-300 dark:hover:bg-red-500/15 rounded-lg p-1.5 text-slate-500 hover:bg-white hover:text-red-600 dark:hover:text-red-400"
                    >
                      <TrashIcon className="size-4" />
                    </button>
                  </div>
                </div>

                <div className="mt-3 min-w-0">
                  <p className="dark:text-slate-100 truncate text-sm font-medium text-slate-900">
                    {file.original_name}
                  </p>
                  <div className="dark:text-slate-400 mt-1.5 flex items-center justify-between gap-2 text-xs text-slate-500">
                    <span className="inline-flex items-center gap-1.5 tabular-nums">
                      <span>{formatBinaryBytes(file.size_bytes)}</span>
                      {ext && <span>· {ext}</span>}
                      <ShieldCheckIcon
                        className="size-3.5 text-emerald-600 dark:text-emerald-400"
                        title="Đã xác minh SHA-256"
                      />
                    </span>
                    <span className="tabular-nums">
                      {formatRelativeTimeVi(
                        file.available_at ?? file.created_at,
                      )}
                    </span>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Compact Pagination Footer */}
      {(hasPrev || hasNext || items.length > 10) && (
        <div className="dark:border-white/[0.08] dark:text-slate-400 flex flex-wrap items-center justify-between gap-3 border-t border-slate-300/70 pt-4 text-xs text-slate-600">
          <div className="flex items-center gap-3">
            <span className="tabular-nums">
              Trang {pageNumber} · {filteredItems.length}
              {filteredItems.length !== items.length
                ? ` / ${items.length}`
                : ""}{" "}
              tệp
            </span>
            <label className="inline-flex items-center gap-1.5">
              <span>Hiển thị</span>
              <select
                className="dark:bg-white/[0.06] dark:text-slate-200 rounded-md bg-[#e8ecf2] px-2 py-1 text-xs"
                value={limit}
                onChange={(event) => setLimit(Number(event.target.value))}
              >
                {[10, 25, 50, 100].map((value) => (
                  <option
                    key={value}
                    value={value}
                    className="dark:bg-[#161b26]"
                  >
                    {value}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="flex items-center gap-1.5">
            {hasPrev && pageNumber > 2 && (
              <Button
                variant="outlined"
                className="px-2.5 py-1.5 text-xs"
                onClick={firstPage}
              >
                Trang đầu
              </Button>
            )}
            <Button
              variant="outlined"
              className="gap-1 px-2.5 py-1.5 text-xs"
              disabled={!hasPrev}
              onClick={prevPage}
            >
              <ChevronLeftIcon className="size-3.5" />
              Trước
            </Button>
            <Button
              variant="outlined"
              className="gap-1 px-2.5 py-1.5 text-xs"
              disabled={!hasNext}
              onClick={nextPage}
            >
              Sau
              <ChevronRightIcon className="size-3.5" />
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
