import { useState } from "react";
import { useStorageConnection } from "./useStorageConnection";

export function useClusterPage() {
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

  return {
    connection,
    jobFilters,
    setJobFilter: (patch) =>
      setJobFilters((prev) => ({ ...prev, ...patch })),
    refresh: () => connection.refresh(),
    fetching:
      connection.cluster.isFetching ||
      connection.nodes.isFetching ||
      connection.jobs.isFetching,
  };
}
