import { useRef } from "react";
import {
  Dialog,
  DialogDescription,
  DialogPanel,
  DialogTitle,
} from "@headlessui/react";
import { ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import { Button } from "components/ui/Button";
import { formatBinaryBytes } from "utils/formatStorage";
import FileGlyph from "./FileGlyph";

export default function DeleteConfirmDialog({
  open,
  file,
  pending = false,
  onClose,
  onConfirm,
}) {
  const cancelRef = useRef(null);

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!pending) onClose();
      }}
      initialFocus={cancelRef}
      className="relative z-50"
    >
      <div
        className="fixed inset-0 bg-slate-950/50 backdrop-blur-[2px]"
        aria-hidden="true"
      />
      <div className="fixed inset-0 flex items-center justify-center overflow-y-auto p-4">
        <DialogPanel className="dark:border-white/15 dark:bg-[#141821] dark:text-slate-100 w-full max-w-md rounded-2xl border border-slate-300/80 bg-[#fafbfc] p-6 text-slate-800 shadow-2xl">
          <div className="flex items-start gap-3.5">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-red-50 text-red-600 dark:bg-red-500/15 dark:text-red-400">
              <ExclamationTriangleIcon className="size-5" />
            </span>
            <div className="min-w-0 flex-1">
              <DialogTitle className="dark:text-slate-50 text-base font-semibold text-slate-900">
                Xóa tệp khỏi kho lưu trữ?
              </DialogTitle>
              <DialogDescription className="dark:text-slate-300 mt-1 text-sm text-slate-600">
                Tệp sẽ bị ẩn ngay khỏi danh sách và các bản sao trên Storage Node
                sẽ được thu hồi tự động.
              </DialogDescription>
            </div>
          </div>

          {file && (
            <div className="dark:border-white/12 dark:bg-[#1a1f2c] mt-4 flex items-center gap-3 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5">
              <FileGlyph name={file.original_name} />
              <div className="min-w-0 flex-1">
                <p className="dark:text-slate-50 truncate text-sm font-medium text-slate-900">
                  {file.original_name}
                </p>
                <p className="dark:text-slate-300 text-xs tabular-nums text-slate-600">
                  {formatBinaryBytes(file.size_bytes)}
                </p>
              </div>
            </div>
          )}

          <div className="mt-6 flex justify-end gap-2.5">
            <Button
              ref={cancelRef}
              variant="outlined"
              disabled={pending}
              onClick={onClose}
            >
              Hủy
            </Button>
            <Button
              color="error"
              disabled={pending}
              onClick={() => onConfirm?.()}
            >
              {pending ? "Đang xóa…" : "Xóa tệp"}
            </Button>
          </div>
        </DialogPanel>
      </div>
    </Dialog>
  );
}
