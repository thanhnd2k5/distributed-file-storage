import { useCallback, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { deleteV2File, listV2Files } from "api/storageV2/catalog";
import { storageV2Keys } from "api/storageV2/queryKeys";
import { useSnapshotQuery } from "./useSnapshotQuery";
import { useStorageConnection } from "./useStorageConnection";

export function useFilesPage() {
  const queryClient = useQueryClient();
  const [limit, setLimitState] = useState(25);
  const [cursorStack, setCursorStack] = useState([null]);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const currentCursor = cursorStack[cursorStack.length - 1];

  const files = useSnapshotQuery({
    queryKey: storageV2Keys.list({ cursor: currentCursor, limit }),
    queryFn: ({ signal }) =>
      listV2Files({ cursor: currentCursor, limit }, { signal }),
  });

  const connection = useStorageConnection({
    includeNodes: false,
    includeJobs: false,
  });

  const deleteMutation = useMutation({
    mutationFn: (file) => deleteV2File(file.file_id),
    onSuccess: (result, file) => {
      void queryClient.invalidateQueries({ queryKey: storageV2Keys.all });
      toast.success(`Đã xóa “${file.original_name}”`, {
        description:
          result?.state === "DELETED" && !result?.cleanup_pending
            ? "Đã thu hồi toàn bộ bản sao trên cụm."
            : "Tệp đã bị ẩn; hệ thống đang dọn bản sao nền.",
      });
    },
    onError: (error, file) => {
      toast.error(`Không thể xóa “${file.original_name}”`, {
        description: error?.message || "Vui lòng thử lại.",
      });
    },
  });

  const onUploadCompleted = useCallback(() => {
    setCursorStack([null]);
    void queryClient.invalidateQueries({ queryKey: storageV2Keys.all });
  }, [queryClient]);

  const refresh = useCallback(async () => {
    setManualRefreshing(true);
    try {
      await Promise.all([files.refetch(), connection.refresh()]);
    } finally {
      setManualRefreshing(false);
    }
  }, [files, connection]);

  const hasNext = Boolean(files.data?.next_cursor);
  const hasPrev = cursorStack.length > 1;

  return {
    files,
    connection,
    limit,
    pageNumber: cursorStack.length,
    hasNext,
    hasPrev,
    onUploadCompleted,
    deleteMutation,
    setLimit: (nextLimit) => {
      setLimitState(nextLimit);
      setCursorStack([null]);
    },
    nextPage: () => {
      if (!files.data?.next_cursor) return;
      setCursorStack((prev) => [...prev, files.data.next_cursor]);
    },
    prevPage: () => {
      setCursorStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
    },
    firstPage: () => setCursorStack([null]),
    refresh,
    manualRefreshing,
    fetching: files.isFetching || connection.cluster.isFetching,
  };
}
