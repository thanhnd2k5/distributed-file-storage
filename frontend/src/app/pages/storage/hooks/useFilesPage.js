import { useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { listV2Files } from "api/storageV2/catalog";
import { storageV2Keys } from "api/storageV2/queryKeys";
import { useSnapshotQuery } from "./useSnapshotQuery";
import { useStorageConnection } from "./useStorageConnection";

export function useFilesPage() {
  const queryClient = useQueryClient();
  const [limit, setLimitState] = useState(25);
  const [cursorStack, setCursorStack] = useState([null]);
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

  const onUploadCompleted = useCallback(() => {
    setCursorStack([null]);
    void queryClient.invalidateQueries({ queryKey: storageV2Keys.all });
  }, [queryClient]);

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
    refresh: () => Promise.all([files.refetch(), connection.refresh()]),
    fetching: files.isFetching || connection.cluster.isFetching,
  };
}
