import { ArrowPathIcon } from "@heroicons/react/24/outline";
import { Link, useParams } from "react-router";
import { Page } from "components/shared/Page";
import { Button } from "components/ui/Button";
import DeletePanel from "./components/DeletePanel";
import DownloadPanel from "./components/DownloadPanel";
import FileMetadata from "./components/FileMetadata";
import MetadataStatus from "./components/MetadataStatus";
import PlacementPanel from "./components/PlacementPanel";
import { useFileDetailPage } from "./hooks/useFileDetailPage";

function StorageFileDetailContent({ fileId }) {
  const page = useFileDetailPage(fileId);

  return (
    <Page title={page.file.data?.original_name || "Chi tiết file V2"}>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <Link
            className="text-primary-600 dark:text-primary-400 text-sm hover:underline"
            to="/"
          >
            ← Về kho file V2
          </Link>
          <h1 className="mt-1 text-2xl font-semibold break-all">
            {page.file.data?.original_name || `File ${fileId}`}
          </h1>
        </div>
        {page.valid && (
          <Button
            variant="outlined"
            className="gap-2"
            disabled={page.fetching}
            onClick={() => void page.refresh()}
          >
            <ArrowPathIcon className="size-4" />
            {page.fetching ? "Đang làm mới…" : "Làm mới"}
          </Button>
        )}
      </div>

      <MetadataStatus cluster={page.connection.cluster} />

      {!page.valid ? (
        <div
          role="alert"
          className="dark:border-dark-600 dark:bg-dark-800 mt-6 rounded-xl border border-gray-200 bg-white p-5"
        >
          <p className="font-semibold">File ID không hợp lệ</p>
          <p className="mt-2 text-sm">
            Định danh file V2 phải là UUID dạng chữ thường chuẩn.
          </p>
          <Link
            className="text-primary-600 dark:text-primary-400 mt-3 inline-block text-sm hover:underline"
            to="/"
          >
            Quay lại kho file
          </Link>
        </div>
      ) : page.deleteMutation.isSuccess ? (
        <div
          role="status"
          className="dark:border-dark-600 dark:bg-dark-800 mt-6 rounded-xl border border-gray-200 bg-white p-5"
        >
          <p className="font-semibold text-emerald-700 dark:text-emerald-400">
            {page.deleteMutation.data?.state === "DELETED" &&
            !page.deleteMutation.data?.cleanup_pending
              ? "Đã xóa file và thu hồi toàn bộ bản sao (200 DELETED)"
              : "Đã ẩn file khỏi kho V2 (202 DELETING); Worker đang thu hồi replica nền"}
          </p>
          <p className="mt-2 text-sm">
            File ID: <span className="font-mono">{fileId}</span>
          </p>
          <Link
            className="text-primary-600 dark:text-primary-400 mt-3 inline-block text-sm hover:underline"
            to="/"
          >
            Quay lại kho file V2
          </Link>
        </div>
      ) : page.notFound ? (
        <div
          role="alert"
          className="dark:border-dark-600 dark:bg-dark-800 mt-6 rounded-xl border border-gray-200 bg-white p-5"
        >
          <p className="font-semibold">Không tìm thấy file (404)</p>
          <p className="mt-2 text-sm">
            File không tồn tại hoặc đã bị xóa khỏi kho V2.
          </p>
          <Link
            className="text-primary-600 dark:text-primary-400 mt-3 inline-block text-sm hover:underline"
            to="/"
          >
            Quay lại kho file
          </Link>
        </div>
      ) : (
        <>
          <section
            aria-label="Tác vụ trên file"
            className="dark:border-dark-600 dark:bg-dark-800 mt-6 space-y-4 rounded-xl border border-gray-200 bg-white p-5"
          >
            <DownloadPanel
              file={page.file.data}
              notFound={page.notFound}
              downloadState={page.downloadState}
              onDownload={page.startDownload}
            />
            <DeletePanel
              file={page.file.data}
              notFound={page.notFound}
              deleteMutation={page.deleteMutation}
            />
          </section>

          <FileMetadata query={page.file} />
          <PlacementPanel
            query={page.chunks}
            file={page.file.data}
            chunkPage={page.chunkPage}
            hasNextChunks={page.hasNextChunks}
            hasPrevChunks={page.hasPrevChunks}
            nextChunksPage={page.nextChunksPage}
            prevChunksPage={page.prevChunksPage}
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
