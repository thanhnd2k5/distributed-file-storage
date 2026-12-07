import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";

export const V2_SNAPSHOT_INTERVAL_MS = 4_000;

const subscribe = (callback) => {
  document.addEventListener("visibilitychange", callback);
  return () => document.removeEventListener("visibilitychange", callback);
};

const getVisible = () => document.visibilityState === "visible";

function shouldRetryV2(failureCount, error) {
  return ![400, 404, 409, 412, 422].includes(error?.status) && failureCount < 1;
}

export function useSnapshotQuery({ enabled = true, poll = true, ...options }) {
  const visible = useSyncExternalStore(subscribe, getVisible);
  const canRead = (query) =>
    enabled && visible && query.state.error?.status !== 404;

  return useQuery({
    ...options,
    enabled: canRead,
    retry: shouldRetryV2,
    refetchInterval: (query) =>
      poll && canRead(query) ? V2_SNAPSHOT_INTERVAL_MS : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: canRead,
    refetchOnReconnect: canRead,
  });
}
