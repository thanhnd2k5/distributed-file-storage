import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { createUploadApi } from "api/storageV2";
import { storageV2Keys } from "api/storageV2/queryKeys";
import { UploadController } from "../upload";
import { UploadContext, isRecordTerminalAndClean } from "./uploadContext";

export function UploadProvider({ children }) {
  const queryClient = useQueryClient();
  const [controller] = useState(() => new UploadController(createUploadApi()));
  const [view, setView] = useState(() => controller.snapshot());
  const [file, setFile] = useState(null);

  const [dockVisible, setDockVisible] = useState(() => {
    const snap = controller.snapshot();
    if (!snap.record) return false;
    return !isRecordTerminalAndClean(snap.record);
  });
  const [dockMinimized, setDockMinimized] = useState(false);

  const [speedBps, setSpeedBps] = useState(0);
  const progressSampleRef = useRef({ bytes: 0, ts: 0 });
  const highWaterRef = useRef({ sessionKey: null, bytes: 0 });
  const completedToastFileIdRef = useRef(null);
  const fileInputRef = useRef(null);

  useEffect(() => {
    const unsubscribe = controller.subscribe((next) => {
      setView(next);
    });
    return () => {
      unsubscribe();
      controller.pause();
    };
  }, [controller]);

  const sessionKey = view.record?.key || view.record?.upload_id || null;
  const confirmedBytes = view.session?.confirmed_bytes ?? 0;
  const inflightSent =
    view.phase === "uploading" && view.currentPart !== null
      ? (view.sent ?? 0)
      : 0;
  const expectedSize =
    view.session?.size_bytes ?? view.record?.request?.size_bytes ?? 0;

  const rawUploadedBytes =
    view.phase === "completed" || view.phase === "verifying"
      ? expectedSize
      : expectedSize > 0
        ? Math.min(expectedSize, confirmedBytes + inflightSent)
        : confirmedBytes + inflightSent;

  // Monotonic clamp within the same upload session so transient part retries
  // or micro-timing gaps never make the upload bar jump backward.
  if (highWaterRef.current.sessionKey !== sessionKey) {
    highWaterRef.current = { sessionKey, bytes: rawUploadedBytes };
  } else if (rawUploadedBytes > highWaterRef.current.bytes) {
    highWaterRef.current.bytes = rawUploadedBytes;
  } else if (
    confirmedBytes > 0 &&
    highWaterRef.current.bytes === 0
  ) {
    highWaterRef.current.bytes = rawUploadedBytes;
  }

  const totalUploadedBytes =
    view.phase === "preparing" || view.phase === "creating"
      ? confirmedBytes
      : Math.max(confirmedBytes, highWaterRef.current.bytes);

  useEffect(() => {
    if (view.phase !== "uploading" || !view.busy) {
      progressSampleRef.current = { bytes: 0, ts: 0 };
      setSpeedBps(0);
      return;
    }
    const now = performance.now();
    const prev = progressSampleRef.current;
    if (prev.ts === 0 || totalUploadedBytes < prev.bytes) {
      progressSampleRef.current = { bytes: totalUploadedBytes, ts: now };
      return;
    }
    const dtSec = (now - prev.ts) / 1000;
    const deltaBytes = totalUploadedBytes - prev.bytes;
    if (dtSec >= 0.6 && deltaBytes > 0) {
      const instant = deltaBytes / dtSec;
      setSpeedBps((old) => (old > 0 ? old * 0.65 + instant * 0.35 : instant));
      progressSampleRef.current = { bytes: totalUploadedBytes, ts: now };
    }
  }, [totalUploadedBytes, view.phase, view.busy]);

  useEffect(() => {
    if (
      view.phase === "completed" &&
      view.session?.file_id &&
      completedToastFileIdRef.current !== view.session.file_id
    ) {
      completedToastFileIdRef.current = view.session.file_id;
      void queryClient.invalidateQueries({ queryKey: storageV2Keys.all });
      const fileName = view.record?.request?.original_name || "Tệp mới";
      toast.success(`Đã tải lên “${fileName}”`, {
        description: "Đã xác minh SHA-256 và lưu trữ phân tán.",
      });
    }
  }, [
    view.phase,
    view.session?.file_id,
    view.record?.request?.original_name,
    queryClient,
  ]);

  const act = useCallback(
    (task) =>
      Promise.resolve()
        .then(task)
        .catch((error) => {
          if (!controller.view.error && error?.name !== "AbortError") {
            controller.show({ error: error?.message || "Thao tác thất bại." });
          }
        }),
    [controller],
  );

  const resume = useCallback(
    (overrideFile) => {
      setDockVisible(true);
      setDockMinimized(false);
      return act(() => {
        const isDomEvent =
          overrideFile &&
          (typeof overrideFile.preventDefault === "function" ||
            "nativeEvent" in overrideFile);
        const targetFile =
          overrideFile === undefined || isDomEvent ? file : overrideFile;
        if (targetFile) setFile(targetFile);
        return controller.resume(targetFile);
      });
    },
    [act, controller, file],
  );

  const startOrResumeFile = useCallback(
    (chosenFile) => {
      if (!chosenFile) return Promise.resolve();
      setDockVisible(true);
      setDockMinimized(false);
      setFile(chosenFile);
      const current = controller.snapshot();
      if (current.busy) {
        toast.info("Đang có phiên tải lên khác đang chạy.");
        return Promise.resolve();
      }
      return act(async () => {
        if (current.record && isRecordTerminalAndClean(current.record)) {
          highWaterRef.current = { sessionKey: null, bytes: 0 };
          await controller.newUpload();
        }
        return controller.resume(chosenFile);
      });
    },
    [act, controller],
  );

  const pause = useCallback(() => {
    controller.pause();
  }, [controller]);

  const abort = useCallback(() => {
    setDockVisible(true);
    setDockMinimized(false);
    return act(async () => {
      await controller.abort();
      highWaterRef.current = { sessionKey: null, bytes: 0 };
      void queryClient.invalidateQueries({ queryKey: storageV2Keys.all });
    });
  }, [act, controller, queryClient]);

  const refresh = useCallback(() => {
    return act(() => controller.refresh());
  }, [act, controller]);

  const newUpload = useCallback(
    (onCleared) =>
      act(async () => {
        await controller.newUpload();
        highWaterRef.current = { sessionKey: null, bytes: 0 };
        setFile(null);
        setSpeedBps(0);
        completedToastFileIdRef.current = null;
        if (typeof onCleared === "function") onCleared();
      }),
    [act, controller],
  );

  const dismissDock = useCallback(() => {
    const snap = controller.snapshot();
    if (snap.record && isRecordTerminalAndClean(snap.record) && !snap.busy) {
      void newUpload(() => {
        setDockVisible(false);
        setDockMinimized(false);
      });
    } else {
      setDockMinimized(true);
    }
  }, [controller, newUpload]);

  const openFilePicker = useCallback(() => {
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
      fileInputRef.current.click();
    }
  }, []);

  const handleGlobalFilePicked = useCallback(
    (event) => {
      const picked = event.target.files?.[0];
      if (picked) {
        void startOrResumeFile(picked);
      }
    },
    [startOrResumeFile],
  );

  const value = useMemo(
    () => ({
      view,
      file,
      setFile,
      resume,
      startOrResumeFile,
      pause,
      abort,
      refresh,
      newUpload,
      openFilePicker,
      dockVisible,
      setDockVisible,
      dockMinimized,
      setDockMinimized,
      dismissDock,
      speedBps,
      totalUploadedBytes,
    }),
    [
      view,
      file,
      resume,
      startOrResumeFile,
      pause,
      abort,
      refresh,
      newUpload,
      openFilePicker,
      dockVisible,
      dockMinimized,
      dismissDock,
      speedBps,
      totalUploadedBytes,
    ],
  );

  return (
    <UploadContext value={value}>
      <input
        ref={fileInputRef}
        type="file"
        className="sr-only"
        aria-label="Chọn tệp tải lên"
        onChange={handleGlobalFilePicked}
      />
      {children}
    </UploadContext>
  );
}
