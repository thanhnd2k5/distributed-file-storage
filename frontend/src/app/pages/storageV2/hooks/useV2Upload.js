import { useEffect, useRef, useState } from "react";
import { createUploadApi } from "api/storageV2";
import { UploadController } from "../upload";

export function useV2Upload({ onCompleted } = {}) {
  const [controller] = useState(() => new UploadController(createUploadApi()));
  const [view, setView] = useState(() => controller.snapshot());
  const [file, setFile] = useState(null);
  const onCompletedRef = useRef(onCompleted);

  useEffect(() => {
    onCompletedRef.current = onCompleted;
  }, [onCompleted]);

  useEffect(() => {
    const unsubscribe = controller.subscribe(setView);
    return () => {
      unsubscribe();
      controller.pause();
    };
  }, [controller]);

  useEffect(() => {
    if (view.phase === "completed" && view.session?.file_id) {
      onCompletedRef.current?.(view.session.file_id);
    }
  }, [view.phase, view.session?.file_id]);

  const act = (task) =>
    Promise.resolve()
      .then(task)
      .catch((error) => {
        // Errors before admission (another local action, corrupt receipt, missing
        // browser capability) also need visible feedback.
        if (!controller.view.error && error.name !== "AbortError") {
          controller.show({ error: error.message });
        }
      });
  return {
    view,
    file,
    setFile,
    resume: (overrideFile) =>
      act(() => {
        const isDomEvent =
          overrideFile &&
          (typeof overrideFile.preventDefault === "function" ||
            "nativeEvent" in overrideFile);
        return controller.resume(
          overrideFile === undefined || isDomEvent ? file : overrideFile,
        );
      }),
    pause: () => controller.pause(),
    abort: () => act(() => controller.abort()),
    refresh: () => act(() => controller.refresh()),
    newUpload: (onCleared) =>
      act(async () => {
        await controller.newUpload();
        setFile(null);
        if (typeof onCleared === "function") onCleared();
      }),
  };
}
