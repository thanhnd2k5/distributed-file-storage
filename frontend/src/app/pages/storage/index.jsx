import { useState } from "react";
import clsx from "clsx";
import { ArrowPathIcon, CloudArrowUpIcon } from "@heroicons/react/24/outline";
import { Page } from "components/shared/Page";
import { Button } from "components/ui/Button";
import { formatBinaryBytes } from "utils/formatStorage";
import { useGlobalUpload } from "app/pages/storageV2/context/uploadContext";
import DeleteConfirmDialog from "./components/DeleteConfirmDialog";
import FileInspectorDrawer from "./components/FileInspectorDrawer";
import FilesPanel from "./components/FilesPanel";
import { useFilesPage } from "./hooks/useFilesPage";

export default function StorageFilesPage() {
  const page = useFilesPage();
  const upload = useGlobalUpload();
  const [selectedFile, setSelectedFile] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);

  const cluster = page.connection.cluster.data;
  const totalFiles = cluster?.files?.available;
  const totalBytes = cluster?.files?.total_available_bytes;

  const activeSelectedFile =
    selectedFile &&
    (page.files.data?.items?.find((f) => f.file_id === selectedFile.file_id) ||
      selectedFile);

  const handleConfirmDelete = () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    page.deleteMutation.mutate(target, {
      onSuccess: () => {
        if (selectedFile?.file_id === target.file_id) {
          setSelectedFile(null);
        }
        setDeleteTarget(null);
      },
    });
  };

  const hasHiddenUpload =
    upload.view.record && (!upload.dockVisible || upload.dockMinimized);

  return (
    <Page title="Kho tệp — DFS Storage">
      {/* Clean Workspace Header */}
      <div className="flex flex-wrap items-baseline justify-between gap-4">
        <div className="flex flex-wrap items-baseline gap-3">
          <h1 className="dark:text-slate-50 text-2xl font-semibold tracking-tight text-slate-900">
            Kho tệp
          </h1>
          {typeof totalFiles === "number" && (
            <span className="dark:text-slate-400 text-sm tabular-nums text-slate-500">
              {totalFiles} tệp
              {totalBytes > 0 ? ` · ${formatBinaryBytes(totalBytes)}` : ""}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {hasHiddenUpload && (
            <Button
              type="button"
              variant="soft"
              color="primary"
              className="gap-1.5 text-xs"
              onClick={() => {
                upload.setDockVisible(true);
                upload.setDockMinimized(false);
              }}
            >
              <CloudArrowUpIcon className="size-4" />
              Phiên tải lên
            </Button>
          )}
          <Button
            type="button"
            variant="flat"
            isIcon
            className="size-9"
            aria-label="Làm mới danh sách"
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

      {/* Main File Library */}
      <FilesPanel
        query={page.files}
        limit={page.limit}
        pageNumber={page.pageNumber}
        hasNext={page.hasNext}
        hasPrev={page.hasPrev}
        setLimit={page.setLimit}
        nextPage={page.nextPage}
        prevPage={page.prevPage}
        firstPage={page.firstPage}
        selectedFileId={activeSelectedFile?.file_id}
        onSelectFile={(file) => setSelectedFile(file)}
        onRequestDelete={(file) => setDeleteTarget(file)}
        onOpenPicker={() => upload.openFilePicker()}
      />

      {/* Slide-over Inspector Drawer */}
      <FileInspectorDrawer
        file={activeSelectedFile}
        open={Boolean(activeSelectedFile)}
        onClose={() => setSelectedFile(null)}
        onRequestDelete={(file) => setDeleteTarget(file)}
      />

      {/* Delete Confirmation Modal */}
      <DeleteConfirmDialog
        open={Boolean(deleteTarget)}
        file={deleteTarget}
        pending={page.deleteMutation.isPending}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleConfirmDelete}
      />
    </Page>
  );
}
