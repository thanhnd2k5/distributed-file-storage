import { useState } from "react";
import {
  CheckIcon,
  ClipboardDocumentIcon,
} from "@heroicons/react/24/outline";
import { toast } from "sonner";
import {
  formatBinaryBytes,
  formatTimestampVi,
  shortSha256,
} from "utils/formatStorage";

function CopyRow({ label, value, display }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toast.success(`Đã sao chép ${label}`);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("Trình duyệt không hỗ trợ sao chép tự động.");
    }
  };

  return (
    <div className="flex items-start justify-between gap-3 py-2.5">
      <dt className="dark:text-slate-400 shrink-0 text-xs text-slate-500">
        {label}
      </dt>
      <dd className="flex min-w-0 items-center justify-end gap-1.5 text-right">
        <span
          className="dark:text-slate-200 truncate font-mono text-xs text-slate-800"
          title={value || undefined}
        >
          {display || value || "Chưa có"}
        </span>
        {value && (
          <button
            type="button"
            onClick={() => void handleCopy()}
            aria-label={`Sao chép ${label}`}
            className="dark:text-slate-400 dark:hover:bg-white/10 shrink-0 rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:hover:text-white"
          >
            {copied ? (
              <CheckIcon className="size-3.5 text-emerald-500" />
            ) : (
              <ClipboardDocumentIcon className="size-3.5" />
            )}
          </button>
        )}
      </dd>
    </div>
  );
}

export default function FileMetadata({ query }) {
  const file = query.data;

  return (
    <section aria-label="Thông tin tệp">
      <h2 className="dark:text-slate-400 text-xs font-semibold tracking-wider text-slate-500 uppercase">
        Thuộc tính &amp; Toàn vẹn
      </h2>

      {query.isPending && !file && (
        <div className="mt-4 space-y-3">
          {Array.from({ length: 5 }).map((_, i) => (
            <div
              key={i}
              className="dark:bg-white/[0.06] h-4 w-full animate-pulse rounded bg-slate-100"
            />
          ))}
        </div>
      )}

      {file && (
        <>
          <dl className="dark:divide-white/[0.07] mt-3 divide-y divide-slate-200/75">
            <div className="flex items-center justify-between gap-3 py-2.5">
              <dt className="dark:text-slate-400 text-xs text-slate-500">
                Kích thước
              </dt>
              <dd
                className="dark:text-slate-100 text-xs font-medium tabular-nums text-slate-900"
                title={`${file.size_bytes} byte`}
              >
                {formatBinaryBytes(file.size_bytes)}
              </dd>
            </div>

            <div className="flex items-center justify-between gap-3 py-2.5">
              <dt className="dark:text-slate-400 text-xs text-slate-500">
                Định dạng
              </dt>
              <dd className="dark:text-slate-200 max-w-[13rem] truncate text-xs text-slate-800">
                {file.content_type || "application/octet-stream"}
              </dd>
            </div>

            <div className="flex items-center justify-between gap-3 py-2.5">
              <dt className="dark:text-slate-400 text-xs text-slate-500">
                Tạo lúc
              </dt>
              <dd className="dark:text-slate-200 text-xs tabular-nums text-slate-800">
                {formatTimestampVi(file.created_at)}
              </dd>
            </div>

            <div className="flex items-center justify-between gap-3 py-2.5">
              <dt className="dark:text-slate-400 text-xs text-slate-500">
                Sẵn sàng lúc
              </dt>
              <dd className="dark:text-slate-200 text-xs tabular-nums text-slate-800">
                {formatTimestampVi(file.available_at)}
              </dd>
            </div>

            <CopyRow
              label="SHA-256"
              value={file.checksum_sha256}
              display={shortSha256(file.checksum_sha256)}
            />
            <CopyRow
              label="File ID"
              value={file.file_id}
              display={`${file.file_id.slice(0, 8)}…${file.file_id.slice(-4)}`}
            />
            <CopyRow
              label="Version ID"
              value={file.version_id}
              display={
                file.version_id
                  ? `${file.version_id.slice(0, 8)}…${file.version_id.slice(-4)}`
                  : "Chưa có"
              }
            />
          </dl>

          {file.state === "UPLOADING" && (
            <p className="dark:bg-sky-500/15 mt-4 rounded-lg bg-sky-50 px-3 py-2 text-xs text-sky-900 dark:text-sky-200">
              Tệp đang tải lên và chưa sẵn sàng tải xuống.
            </p>
          )}
          {file.state === "VERIFYING" && (
            <p className="dark:bg-sky-500/15 mt-4 rounded-lg bg-sky-50 px-3 py-2 text-xs text-sky-900 dark:text-sky-200">
              Đang xác minh SHA-256 toàn tệp.
            </p>
          )}
        </>
      )}
    </section>
  );
}
