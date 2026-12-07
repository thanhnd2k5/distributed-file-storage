import { UploadApiError, V2_BASE_URL } from "./index";

const FRIENDLY_CODES = {
  FILE_NOT_FOUND: "Không tìm thấy file trong kho V2.",
  FILE_NOT_READY: "File chưa sẵn sàng để tải xuống.",
  FILE_BUSY: "File đang có luồng đọc hoặc thao tác khác.",
  RECOVERY_REQUIRED: "Cụm đang phục hồi hoặc lệch recovery epoch.",
  RESOURCE_LIMIT: "Hệ thống đang giới hạn tải đồng thời. Vui lòng thử lại sau.",
  STORAGE_UNAVAILABLE: "Storage node tạm thời không sẵn sàng.",
  METADATA_UNAVAILABLE: "Dịch vụ Metadata tạm thời không sẵn sàng.",
  VALIDATION_ERROR: "Tham số yêu cầu không hợp lệ.",
};

function parseRetryAfter(header) {
  if (!header) return null;
  const seconds = Number(header);
  return Number.isInteger(seconds) && seconds > 0 ? seconds * 1000 : null;
}

async function parseErrorBody(response) {
  try {
    const data = await response.json();
    const err = data?.error;
    if (err && typeof err.code === "string") {
      return {
        code: err.code,
        message: FRIENDLY_CODES[err.code] || err.message || err.code,
      };
    }
  } catch {
    // Response without JSON envelope (HEAD or ingress HTML error).
  }
  return {
    code: `HTTP_${response.status}`,
    message: `Hệ thống trả về HTTP ${response.status}.`,
  };
}

async function requestJson(path, { method = "GET", signal } = {}) {
  let response;
  try {
    response = await fetch(`${V2_BASE_URL}${path}`, {
      method,
      credentials: "omit",
      headers: { Accept: "application/json" },
      signal,
    });
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    const unknown = method !== "GET" && method !== "HEAD";
    throw new UploadApiError(
      unknown
        ? "Mất kết nối khi gửi thao tác; hãy làm mới trạng thái trước khi thử lại."
        : "Không kết nối được API V2.",
      {
        code: "NETWORK_ERROR",
        outcomeUnknown: unknown,
      },
    );
  }

  if (!response.ok) {
    const parsed = await parseErrorBody(response);
    throw new UploadApiError(parsed.message, {
      status: response.status,
      code: parsed.code,
      retryAfterMs: parseRetryAfter(response.headers.get("Retry-After")),
    });
  }
  return { data: await response.json(), status: response.status };
}

export async function getV2Config({ signal } = {}) {
  const { data } = await requestJson("/config", { signal });
  return data;
}

export async function getV2Cluster({ signal } = {}) {
  const { data } = await requestJson("/cluster", { signal });
  return data;
}

export async function getV2Nodes({ signal } = {}) {
  const { data } = await requestJson("/nodes", { signal });
  return data;
}

export async function getV2Jobs({ kind = "", state = "", limit = 50 } = {}, { signal } = {}) {
  const query = new URLSearchParams();
  if (kind) query.set("kind", kind);
  if (state) query.set("state", state);
  query.set("limit", String(limit));
  const { data } = await requestJson(`/jobs?${query.toString()}`, { signal });
  return data;
}

export async function listV2Files({ cursor = null, limit = 25 } = {}, { signal } = {}) {
  const query = new URLSearchParams({ limit: String(limit) });
  if (cursor) query.set("cursor", cursor);
  const { data } = await requestJson(`/files?${query.toString()}`, { signal });
  return data;
}

export async function getV2File(fileId, { signal } = {}) {
  const { data } = await requestJson(`/files/${encodeURIComponent(fileId)}`, {
    signal,
  });
  return data;
}

export async function getV2FileChunks(
  fileId,
  { afterIndex = null, limit = 50 } = {},
  { signal } = {},
) {
  const query = new URLSearchParams({ limit: String(limit) });
  if (afterIndex !== null && afterIndex !== undefined) {
    query.set("after_index", String(afterIndex));
  }
  const { data } = await requestJson(
    `/files/${encodeURIComponent(fileId)}/chunks?${query.toString()}`,
    { signal },
  );
  return data;
}

export async function deleteV2File(fileId) {
  const { data, status } = await requestJson(`/files/${encodeURIComponent(fileId)}`, {
    method: "DELETE",
  });
  return { ...data, httpStatus: status };
}

export async function headV2Download(fileId, { signal } = {}) {
  let response;
  try {
    response = await fetch(`${V2_BASE_URL}/files/${encodeURIComponent(fileId)}/download`, {
      method: "HEAD",
      credentials: "omit",
      signal,
    });
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new UploadApiError("Không kết nối được Transfer để kiểm tra file.", {
      code: "NETWORK_ERROR",
    });
  }
  if (!response.ok) {
    const code =
      response.status === 404
        ? "FILE_NOT_FOUND"
        : response.status === 409
          ? "FILE_NOT_READY"
          : response.status === 429
            ? "RESOURCE_LIMIT"
            : response.status === 503
              ? "STORAGE_UNAVAILABLE"
              : `HTTP_${response.status}`;
    throw new UploadApiError(
      FRIENDLY_CODES[code] || `Không thể tải xuống file (HTTP ${response.status}).`,
      {
        status: response.status,
        code,
        retryAfterMs: parseRetryAfter(response.headers.get("Retry-After")),
      },
    );
  }
  return {
    contentLength: response.headers.get("Content-Length"),
    etag: response.headers.get("ETag"),
  };
}

export function v2DownloadUrl(fileId) {
  return `${V2_BASE_URL}/files/${encodeURIComponent(fileId)}/download`;
}

export async function preflightAndDownloadV2File(fileId, fileName, { signal } = {}) {
  await headV2Download(fileId, { signal });
  const link = document.createElement("a");
  link.href = v2DownloadUrl(fileId);
  link.download = fileName || "download.bin";
  link.hidden = true;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
  }
}
