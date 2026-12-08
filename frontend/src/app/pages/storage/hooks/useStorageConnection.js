import { getV2Cluster, getV2Jobs, getV2Nodes } from "api/storageV2/catalog";
import { storageV2Keys } from "api/storageV2/queryKeys";
import { useSnapshotQuery } from "./useSnapshotQuery";

export function useStorageConnection({
  includeNodes = true,
  includeJobs = false,
  jobFilters = { kind: "", state: "", limit: 50 },
} = {}) {
  const cluster = useSnapshotQuery({
    queryKey: storageV2Keys.cluster,
    queryFn: ({ signal }) => getV2Cluster({ signal }),
  });
  const nodes = useSnapshotQuery({
    queryKey: storageV2Keys.nodes,
    queryFn: ({ signal }) => getV2Nodes({ signal }),
    enabled: includeNodes,
  });
  const jobs = useSnapshotQuery({
    queryKey: storageV2Keys.jobs(jobFilters),
    queryFn: ({ signal }) => getV2Jobs(jobFilters, { signal }),
    enabled: includeJobs,
  });

  const isClusterActive =
    cluster.isSuccess && cluster.data?.cluster_mode === "ACTIVE";

  return {
    cluster,
    nodes,
    jobs,
    isClusterActive,
    refresh: () =>
      Promise.all([
        cluster.refetch(),
        ...(includeNodes ? [nodes.refetch()] : []),
        ...(includeJobs ? [jobs.refetch()] : []),
      ]),
  };
}
