import { useState } from "react";
import clsx from "clsx";
import { Link, useParams } from "react-router";
import {
  ArrowDownTrayIcon,
  ArrowLeftIcon,
  ArrowPathIcon,
  CheckCircleIcon,
  ChevronRightIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { Page } from "components/shared/Page";
import { Button } from "components/ui/Button";
import { formatBinaryBytes } from "utils/formatStorage";
import DeleteConfirmDialog from "./components/DeleteConfirmDialog";
import FileGlyph from "./components/FileGlyph";
import FileMetadata from "./components/FileMetadata";
import FilePreview from "./components/FilePreview";
import PlacementPanel from "./components/PlacementPanel";
import StatusBadge from "./components/StatusBadge";
import { useFileDetailPage } from "./hooks/useFileDetailPage";

function StorageFileDetailContent({ fileId }) {
  const page = useFileDetailPage(fileId);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const file = page.file.data;
  const available = !page.notFound && file?.state === "AVAILABLE";
  const canDelete =
    !page.notFound && ["AVAILABLE", "FAILED"].includes(file?.state);

  return (
    <Page title={file?.original_name || "Chi tiết tệp — DFS Storage"}>
      {/* Breadcrumb */}
      <nav
        aria-label="Đường dẫn"
        className="dark:text-slate-400 flex items-center gap-1.5 text-xs text-slate-500"
      >
        <Link
          to="/"
          className="dark:hover:text-white inline-flex items-center gap-1 font-medium hover:text-slate-900"
        >
          <ArrowLeftIcon className="size-3.5" />
          Kho tệp
        </Link>
        <ChevronRightIcon className="size-3.5 opacity-60" />
        <span className="dark:text-slate-200 max-w-xs truncate font-medium text-slate-800 sm:max-w-md">
          {file?.original_name || fileId}
        </span>
      </nav>

      {!page.valid ? (
        <div role="alert" className="mt-10 py-10 text-center">
          <p className="dark:text-slate-50 text-base font-semibold text-slate-900">
            Định danh tệp không hợp lệ
          </p>
          <p className="dark:text-slate-400 mt-1 text-sm text-slate-500">
            Đường dẫn tệp phải chứa UUID chuẩn dạng chữ thường.
          </p>
          <Link
            to="/"
            className="bg-primary-600 hover:bg-primary-700 mt-5 inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium text-white"
          >
            Quay lại Kho tệp
          </Link>
        </div>
      ) : page.deleteMutation.isSuccess ? (
        <div role="status" className="mt-10 py-10 text-center">
          <CheckCircleIcon className="mx-auto size-11 text-emerald-500" />
          <h1 className="dark:text-slate-50 mt-3 text-lg font-semibold text-slate-900">
            {page.deleteMutation.data?.state === "DELETED" &&
            !page.deleteMutation.data?.cleanup_pending
              ? "Đã xóa tệp và thu hồi toàn bộ bản sao"
              : "Đã ẩn tệp khỏi kho lưu trữ"}
          </h1>
          <p className="dark:text-slate-400 mt-1.5 text-sm text-slate-500">
            {page.deleteMutation.data?.cleanup_pending
              ? "Hệ thống đang thu hồi các bản sao vật lý trên Storage Node."
              : "Toàn bộ dung lượng của tệp đã được giải phóng."}
          </p>
          <Link
            to="/"
            className="bg-primary-600 hover:bg-primary-700 mt-6 inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium text-white"
          >
            Quay lại Kho tệp
          </Link>
        </div>
      ) : page.notFound ? (
        <div role="alert" className="mt-10 py-10 text-center">
          <p className="dark:text-slate-50 text-base font-semibold text-slate-900">
            Không tìm thấy tệp
          </p>
          <p className="dark:text-slate-400 mt-1 text-sm text-slate-500">
            Tệp không tồn tại hoặc đã bị xóa khỏi kho lưu trữ.
          </p>
          <Link
            to="/"
            className="bg-primary-600 hover:bg-primary-700 mt-5 inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium text-white"
          >
            Quay lại Kho tệp
          </Link>
        </div>
      ) : (
        <>
          {/* Hero Header separated by clean hairline */}
          <div className="dark:border-white/[0.08] mt-4 flex flex-wrap items-start justify-between gap-4 border-b border-slate-300/75 pb-6">
            <div className="flex min-w-0 items-center gap-3.5">
              <FileGlyph
                name={file?.original_name || ""}
                className="size-11 rounded-xl"
              />
              <div className="min-w-0">
                <h1 className="dark:text-slate-50 text-xl font-semibold tracking-tight break-all text-slate-900 sm:text-2xl">
                  {file?.original_name || "Đang tải thông tin tệp…"}
                </h1>
                {file && (
                  <div className="dark:text-slate-300 mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-600">
                    <span className="font-medium tabular-nums">
                      {formatBinaryBytes(file.size_bytes)}
                    </span>
                    <span>·</span>
                    <StatusBadge status={file.state} dot />
                  </div>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                color="primary"
                className="gap-2"
                disabled={!available || page.downloadState.checking}
                onClick={() => void page.startDownload()}
              >
                <ArrowDownTrayIcon className="size-4" />
                {page.downloadState.checking ? "Đang chuẩn bị…" : "Tải xuống"}
              </Button>
              {canDelete && (
                <Button
                  type="button"
                  color="error"
                  variant="outlined"
                  className="gap-1.5"
                  disabled={page.deleteMutation.isPending}
                  onClick={() => setDeleteOpen(true)}
                >
                  <TrashIcon className="size-4" />
                  Xóa
                </Button>
              )}
              <Button
                type="button"
                variant="flat"
                isIcon
                className="size-9"
                aria-label="Làm mới thông tin tệp"
                title="Làm mới"
                disabled={page.manualRefreshing}
                onClick={() => void page.refresh()}
              >
                <ArrowPathIcon
                  className={clsx(
                    "size-4",
                    page.manualRefreshing && "animate-spin",
                  )}
                />
              </Button>
            </div>
          </div>

          {/* Editorial 2-column Split directly on canvas (no outer wrapper boxes) */}
          <div className="mt-7 grid items-start gap-8 lg:grid-cols-12">
            <div className="space-y-8 lg:col-span-8">
              {file && <FilePreview file={file} />}
              <PlacementPanel
                query={page.chunks}
                file={file}
                chunkPage={page.chunkPage}
                hasNextChunks={page.hasNextChunks}
                hasPrevChunks={page.hasPrevChunks}
                nextChunksPage={page.nextChunksPage}
                prevChunksPage={page.prevChunksPage}
              />
            </div>

            <aside className="dark:border-white/[0.08] border-t border-slate-300/75 pt-6 lg:col-span-4 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-8">
              <FileMetadata query={page.file} />
            </aside>
          </div>

          <DeleteConfirmDialog
            open={deleteOpen}
            file={file}
            pending={page.deleteMutation.isPending}
            onClose={() => setDeleteOpen(false)}
            onConfirm={() => {
              setDeleteOpen(false);
              page.deleteMutation.mutate();
            }}
          />
        </>
      )}
    </Page>
  );
}

export default function StorageFileDetailPage() {
  const { fileId } = useParams();
  return <StorageFileDetailContent key={fileId} fileId={fileId} />;
}
