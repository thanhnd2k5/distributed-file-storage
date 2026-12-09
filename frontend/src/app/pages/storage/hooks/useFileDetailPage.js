import { useCallback, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  deleteV2File,
  getV2File,
  getV2FileChunks,
  preflightAndDownloadV2File,
} from "api/storageV2/catalog";
import { storageV2Keys } from "api/storageV2/queryKeys";
import { isUuid } from "utils/formatStorage";
import { useSnapshotQuery } from "./useSnapshotQuery";

export function useFileDetailPage(fileId) {
  const queryClient = useQueryClient();
  const valid = isUuid(fileId);
  const [deleted, setDeleted] = useState(false);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [chunkAfterStack, setChunkAfterStack] = useState([null]);
  const [downloadState, setDownloadState] = useState({
    checking: false,
    started: false,
    error: null,
  });
  const afterIndex = chunkAfterStack[chunkAfterStack.length - 1];

  const file = useSnapshotQuery({
    queryKey: storageV2Keys.detail(fileId),
    queryFn: ({ signal }) => getV2File(fileId, { signal }),
    enabled: valid && !deleted,
  });

  const isAvailable = file.data?.state === "AVAILABLE";

  const chunks = useSnapshotQuery({
    queryKey: storageV2Keys.chunks(fileId, { afterIndex, limit: 50 }),
    queryFn: ({ signal }) =>
      getV2FileChunks(fileId, { afterIndex, limit: 50 }, { signal }),
    enabled: valid && !deleted && isAvailable && file.error?.status !== 404,
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteV2File(fileId),
    onSuccess: (result) => {
      setDeleted(true);
      void queryClient.cancelQueries({ queryKey: storageV2Keys.detail(fileId) });
      void queryClient.cancelQueries({ queryKey: ["storageV2", "chunks", fileId] });
      queryClient.removeQueries({ queryKey: storageV2Keys.detail(fileId) });
      queryClient.removeQueries({ queryKey: ["storageV2", "chunks", fileId] });
      void queryClient.invalidateQueries({ queryKey: storageV2Keys.all });
      toast.success("Đã xóa tệp khỏi kho lưu trữ", {
        description:
          result?.state === "DELETED" && !result?.cleanup_pending
            ? "Toàn bộ bản sao đã được thu hồi."
            : "Tệp đã bị ẩn; hệ thống đang dọn bản sao nền.",
      });
    },
    onError: (error) => {
      toast.error("Không thể xóa tệp", {
        description: error?.message || "Vui lòng thử lại.",
      });
    },
  });

  const startDownload = useCallback(async () => {
    setDownloadState({ checking: true, started: false, error: null });
    try {
      await preflightAndDownloadV2File(fileId, file.data?.original_name);
      setDownloadState({ checking: false, started: true, error: null });
      toast.success(`Đang tải xuống “${file.data?.original_name || "tệp"}”`);
    } catch (error) {
      setDownloadState({ checking: false, started: false, error });
      toast.error("Không thể tải xuống tệp", {
        description: error?.message || "Vui lòng thử lại.",
      });
    }
  }, [fileId, file.data?.original_name]);

  const refresh = useCallback(async () => {
    setManualRefreshing(true);
    try {
      await Promise.all([
        ...(valid && !deleted ? [file.refetch()] : []),
        ...(valid && !deleted && isAvailable ? [chunks.refetch()] : []),
      ]);
    } finally {
      setManualRefreshing(false);
    }
  }, [valid, deleted, isAvailable, file, chunks]);

  return {
    valid,
    file,
    chunks,
    notFound: file.error?.status === 404 || chunks.error?.status === 404,
    chunkPage: chunkAfterStack.length,
    hasNextChunks: Boolean(chunks.data?.has_more),
    hasPrevChunks: chunkAfterStack.length > 1,
    nextChunksPage: () => {
      if (
        chunks.data?.has_more &&
        chunks.data?.next_after_index !== null &&
        chunks.data?.next_after_index !== undefined
      ) {
        setChunkAfterStack((prev) => [...prev, chunks.data.next_after_index]);
      }
    },
    prevChunksPage: () => {
      setChunkAfterStack((prev) =>
        prev.length > 1 ? prev.slice(0, -1) : prev,
      );
    },
    downloadState,
    startDownload,
    deleteMutation,
    refresh,
    manualRefreshing,
    fetching: file.isFetching || chunks.isFetching,
  };
}
