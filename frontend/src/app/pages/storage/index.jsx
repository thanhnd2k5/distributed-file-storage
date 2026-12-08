import { useState } from "react";
import { ArrowPathIcon } from "@heroicons/react/24/outline";
import { useDropzone } from "react-dropzone";
import { Page } from "components/shared/Page";
import { Button } from "components/ui/Button";
import FilesPanel from "./components/FilesPanel";
import MetadataStatus from "./components/MetadataStatus";
import UploadPanel from "./components/UploadPanel";
import { useFilesPage } from "./hooks/useFilesPage";

export default function StorageFilesPage() {
  const [selectedFile, setSelectedFile] = useState(null);
  const page = useFilesPage();

  const { getRootProps, getInputProps, open, isDragActive } = useDropzone({
    multiple: false,
    noClick: true,
    onDrop: (accepted) => {
      if (accepted[0]) setSelectedFile(accepted[0]);
    },
  });

  return (
    <Page title="Kho lưu trữ phân tán V2">
      <div {...getRootProps()} className="relative">
        <input {...getInputProps()} aria-label="Chọn file tải lên V2" />
        {isDragActive && (
          <div className="bg-primary-50/90 dark:bg-dark-900/90 border-primary-500 pointer-events-none fixed inset-0 z-40 flex items-center justify-center border-2 border-dashed">
            <p className="dark:text-dark-50 text-lg font-medium text-gray-800">
              Thả file để chuẩn bị tải lên V2
            </p>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold">Kho file V2</h1>
            <p className="dark:text-dark-300 mt-1 text-sm text-gray-500">
              Kho dùng chung không cần đăng nhập · Upload streaming có tiếp tục
              &amp; download streaming theo chunk đã kiểm chứng.
            </p>
          </div>
          <Button
            variant="outlined"
            className="gap-2"
            disabled={page.fetching}
            onClick={() => void page.refresh()}
          >
            <ArrowPathIcon className="size-4" />
            {page.fetching ? "Đang làm mới…" : "Làm mới"}
          </Button>
        </div>

        <MetadataStatus cluster={page.connection.cluster} />

        <UploadPanel
          selectedFile={selectedFile}
          onClearSelected={() => setSelectedFile(null)}
          openPicker={open}
          onCompleted={page.onUploadCompleted}
        />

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
        />
      </div>
    </Page>
  );
}
