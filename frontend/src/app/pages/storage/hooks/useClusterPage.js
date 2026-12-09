import { useCallback, useState } from "react";
import { useStorageConnection } from "./useStorageConnection";

export function useClusterPage() {
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [jobFilters, setJobFilters] = useState({
    kind: "",
    state: "",
    limit: 50,
  });
  const connection = useStorageConnection({
    includeNodes: true,
    includeJobs: true,
    jobFilters,
  });

  const refresh = useCallback(async () => {
    setManualRefreshing(true);
    try {
      await connection.refresh();
    } finally {
      setManualRefreshing(false);
    }
  }, [connection]);

  return {
    connection,
    jobFilters,
    setJobFilter: (patch) =>
      setJobFilters((prev) => ({ ...prev, ...patch })),
    refresh,
    manualRefreshing,
    fetching:
      connection.cluster.isFetching ||
      connection.nodes.isFetching ||
      connection.jobs.isFetching,
  };
}
