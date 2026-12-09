import { createContext, useContext } from "react";

export const TERMINAL_STATES = ["COMPLETED", "ABORTED", "EXPIRED", "FAILED"];

export const UploadContext = createContext(null);

export function isRecordTerminalAndClean(record) {
  return Boolean(
    record &&
      TERMINAL_STATES.includes(record.server_state) &&
      !record.cleanup_pending,
  );
}

export function useGlobalUpload() {
  const ctx = useContext(UploadContext);
  if (!ctx) {
    throw new Error("useGlobalUpload must be used within UploadProvider");
  }
  return ctx;
}
