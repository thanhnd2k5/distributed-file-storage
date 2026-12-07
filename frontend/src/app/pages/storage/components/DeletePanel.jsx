import { useRef, useState } from "react";
import {
  Dialog,
  DialogDescription,
  DialogPanel,
  DialogTitle,
} from "@headlessui/react";
import { TrashIcon } from "@heroicons/react/24/outline";
import { Button } from "components/ui/Button";

export default function DeletePanel({ file, notFound, deleteMutation }) {
  const [open, setOpen] = useState(false);
  const cancelRef = useRef(null);
  const canDelete = !notFound && ["AVAILABLE", "FAILED"].includes(file?.state);
  const result = deleteMutation.data;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        {canDelete && (
          <Button
            color="error"
            variant="outlined"
            className="gap-2"
            disabled={deleteMutation.isPending}
            onClick={() => setOpen(true)}
          >
            <TrashIcon className="size-4" />
            {deleteMutation.isPending ? "Đang gửi lệnh xóa…" : "Xóa file"}
          </Button>
        )}
      </div>

      {result && (
        <p role="status" className="text-sm text-amber-700 dark:text-amber-400">
          {result.state === "DELETED" && !result.cleanup_pending
            ? "Đã xóa file và thu hồi toàn bộ bản sao."
            : "Đã ẩn file (202 DELETING); Worker đang chờ thu hồi replica nền."}
        </p>
      )}
      {deleteMutation.error && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {deleteMutation.error.message} ({deleteMutation.error.code})
        </p>
      )}

      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        initialFocus={cancelRef}
        className="relative z-50"
      >
        <div className="fixed inset-0 bg-black/50" aria-hidden="true" />
        <div className="fixed inset-0 flex items-center justify-center overflow-y-auto p-4">
          <DialogPanel className="dark:bg-dark-800 dark:text-dark-100 w-full max-w-md rounded-xl bg-white p-6 text-gray-800">
            <DialogTitle className="text-lg font-semibold">
              Xóa file V2?
            </DialogTitle>
            <DialogDescription className="mt-3 break-all">
              Xác nhận xóa “{file?.original_name}”. File sẽ bị ẩn ngay khỏi
              danh sách và các bản sao trên Storage sẽ được thu hồi an toàn.
            </DialogDescription>
            <p className="dark:text-dark-300 mt-2 font-mono text-xs break-all text-gray-500">
              ID: {file?.file_id}
            </p>
            <div className="mt-5 flex flex-wrap justify-end gap-3">
              <Button
                ref={cancelRef}
                variant="outlined"
                onClick={() => setOpen(false)}
              >
                Hủy
              </Button>
              <Button
                color="error"
                disabled={deleteMutation.isPending}
                onClick={() => {
                  setOpen(false);
                  deleteMutation.mutate();
                }}
              >
                Xác nhận xóa
              </Button>
            </div>
          </DialogPanel>
        </div>
      </Dialog>
    </div>
  );
}
