import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  deleteV2File,
  getV2File,
  getV2FileChunks,
  preflightAndDownloadV2File,
} from "api/storageV2/catalog";
import { storageV2Keys } from "api/storageV2/queryKeys";
import { isUuid } from "utils/formatStorage";
import { useSnapshotQuery } from "./useSnapshotQuery";
import { useStorageConnection } from "./useStorageConnection";

export function useFileDetailPage(fileId) {
  const queryClient = useQueryClient();
  const valid = isUuid(fileId);
  const [deleted, setDeleted] = useState(false);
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

  const connection = useStorageConnection({
    includeNodes: false,
    includeJobs: false,
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteV2File(fileId),
    onSuccess: () => {
      setDeleted(true);
      void queryClient.cancelQueries({ queryKey: storageV2Keys.detail(fileId) });
      void queryClient.cancelQueries({ queryKey: ["storageV2", "chunks", fileId] });
      queryClient.removeQueries({ queryKey: storageV2Keys.detail(fileId) });
      queryClient.removeQueries({ queryKey: ["storageV2", "chunks", fileId] });
      void queryClient.invalidateQueries({ queryKey: ["storageV2", "list"] });
      void queryClient.invalidateQueries({ queryKey: storageV2Keys.cluster });
      void queryClient.invalidateQueries({ queryKey: storageV2Keys.nodes });
      void queryClient.invalidateQueries({ queryKey: ["storageV2", "jobs"] });
    },
  });

  const startDownload = async () => {
    setDownloadState({ checking: true, started: false, error: null });
    try {
      await preflightAndDownloadV2File(fileId, file.data?.original_name);
      setDownloadState({ checking: false, started: true, error: null });
    } catch (error) {
      setDownloadState({ checking: false, started: false, error });
    }
  };

  return {
    valid,
    file,
    chunks,
    connection,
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
      setChunkAfterStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
    },
    downloadState,
    startDownload,
    deleteMutation,
    refresh: () =>
      Promise.all([
        ...(valid && !deleted ? [file.refetch()] : []),
        ...(valid && !deleted && isAvailable ? [chunks.refetch()] : []),
        connection.refresh(),
      ]),
    fetching:
      file.isFetching ||
      chunks.isFetching ||
      connection.cluster.isFetching,
  };
}
