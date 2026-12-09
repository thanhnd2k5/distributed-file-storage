import clsx from "clsx";
import { NavLink, Outlet, useLocation } from "react-router";
import { useDropzone } from "react-dropzone";
import {
  ArrowUpTrayIcon,
  CircleStackIcon,
  CloudArrowUpIcon,
  FolderIcon,
  MoonIcon,
  SunIcon,
} from "@heroicons/react/24/outline";
import { useThemeContext } from "app/contexts/theme/context";
import { UploadProvider } from "app/pages/storageV2/context/UploadProvider";
import { useGlobalUpload } from "app/pages/storageV2/context/uploadContext";
import { useStorageConnection } from "app/pages/storage/hooks/useStorageConnection";
import TransferDock from "app/pages/storage/components/TransferDock";
import { formatBinaryBytes } from "utils/formatStorage";

function WorkspaceShell() {
  const { pathname } = useLocation();
  const { isDark, setThemeMode } = useThemeContext();
  const upload = useGlobalUpload();
  const connection = useStorageConnection({
    includeNodes: false,
    includeJobs: false,
  });

  const { getRootProps, isDragActive } = useDropzone({
    multiple: false,
    noClick: true,
    noKeyboard: true,
    onDrop: (accepted) => {
      if (accepted[0]) {
        void upload.startOrResumeFile(accepted[0]);
      }
    },
  });

  const cluster = connection.cluster.data;
  const clusterMode = cluster?.cluster_mode;
  const isError = connection.cluster.isError;
  const hasAnomalies = Boolean(
    cluster &&
      (cluster.nodes.down > 0 ||
        cluster.nodes.quarantined > 0 ||
        cluster.chunks.unavailable_chunks > 0 ||
        cluster.chunks.corrupt_allocations > 0),
  );
  const isDegraded = Boolean(
    cluster &&
      (clusterMode === "RECOVERING" ||
        cluster.nodes.suspected > 0 ||
        cluster.chunks.under_replicated_chunks > 0 ||
        cluster.chunks.domain_degraded_chunks > 0),
  );

  const healthTone = isError || hasAnomalies
    ? "error"
    : isDegraded
      ? "warning"
      : clusterMode === "ACTIVE"
        ? "healthy"
        : "loading";

  const healthDotClass =
    healthTone === "healthy"
      ? "bg-emerald-500"
      : healthTone === "warning"
        ? "bg-amber-500"
        : healthTone === "error"
          ? "bg-red-500"
          : "bg-slate-400 animate-pulse";

  const healthLabel =
    healthTone === "healthy"
      ? "Cụm khỏe mạnh"
      : healthTone === "warning"
        ? clusterMode === "RECOVERING"
          ? "Đang phục hồi"
          : "Cụm cần chú ý"
        : healthTone === "error"
          ? isError
            ? "Mất kết nối"
            : "Có sự cố"
          : "Đang kết nối…";

  const allocatable = cluster?.capacity?.allocatable_bytes ?? 0;
  const charged = cluster?.capacity?.charged_bytes ?? 0;
  const available = cluster?.capacity?.available_budget_bytes ?? 0;
  const usedPct =
    allocatable > 0
      ? Math.min(100, Math.round((charged / allocatable) * 1000) / 10)
      : 0;

  const filesActive =
    pathname === "/" ||
    pathname.startsWith("/files/") ||
    pathname === "/uploads-v2";
  const clusterActive = pathname === "/cluster";
  const availableFilesCount = cluster?.files?.available;

  const toggleTheme = () => setThemeMode(isDark ? "light" : "dark");

  const navLinkClass = (active) =>
    clsx(
      "flex items-center justify-between gap-2.5 rounded-lg px-3 py-2 text-sm font-medium",
      active
        ? "bg-[#dde2ea] text-slate-900 dark:bg-white/10 dark:text-white"
        : "text-slate-600 hover:bg-[#e2e6ee] hover:text-slate-900 dark:text-slate-400 dark:hover:bg-white/[0.05] dark:hover:text-slate-100",
    );

  return (
    <div
      {...getRootProps()}
      className="dark:bg-[#11151e] dark:text-slate-100 flex min-h-screen min-w-0 bg-[#f4f5f7] text-slate-700 outline-none"
    >
      {/* Full-window drag-and-drop overlay */}
      {isDragActive && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-slate-950/35 p-6 backdrop-blur-xs">
          <div className="border-primary-500 dark:bg-[#161b26] flex w-full max-w-md flex-col items-center rounded-2xl border-2 border-dashed bg-[#fafbfc] px-8 py-12 text-center shadow-2xl">
            <CloudArrowUpIcon className="text-primary-600 dark:text-primary-400 size-10" />
            <p className="dark:text-slate-50 mt-3 text-base font-semibold text-slate-900">
              Thả tệp để tải lên
            </p>
            <p className="dark:text-slate-300 mt-1 text-xs text-slate-600">
              Kiểm tra SHA-256 và nhân bản tự động trên cụm
            </p>
          </div>
        </div>
      )}

      {/* Desktop Left Workspace Rail */}
      <aside className="dark:border-white/[0.08] dark:bg-[#0c0f16] sticky top-0 hidden h-screen w-60 shrink-0 flex-col border-r border-slate-300/75 bg-[#eaedf2] lg:flex">
        {/* Brand */}
        <div className="px-4 pt-5 pb-4">
          <NavLink to="/" end className="flex items-center gap-2.5 px-1">
            <span className="bg-primary-600 flex size-8 items-center justify-center rounded-lg text-white">
              <CircleStackIcon className="size-4.5" />
            </span>
            <div className="leading-tight">
              <span className="dark:text-slate-50 block text-sm font-semibold tracking-tight text-slate-900">
                DFS Storage
              </span>
              <span className="dark:text-slate-400 block text-[11px] text-slate-500">
                Lưu trữ phân tán
              </span>
            </div>
          </NavLink>
        </div>

        {/* Primary Upload Action */}
        <div className="px-4 pb-4">
          <button
            type="button"
            disabled={upload.view.busy}
            onClick={() => upload.openFilePicker()}
            className="bg-primary-600 hover:bg-primary-700 flex w-full items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-sm font-medium text-white shadow-xs active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60"
          >
            <ArrowUpTrayIcon className="size-4 stroke-2" />
            {upload.view.busy ? "Đang tải lên…" : "Tải tệp lên"}
          </button>
        </div>

        {/* Navigation */}
        <nav
          aria-label="Điều hướng chính"
          className="flex-1 space-y-0.5 px-3 py-1"
        >
          <NavLink
            to="/"
            end
            className={() => navLinkClass(filesActive)}
            aria-current={filesActive ? "page" : undefined}
          >
            <span className="flex items-center gap-2.5">
              <FolderIcon className="size-4" />
              <span>Kho tệp</span>
            </span>
            {typeof availableFilesCount === "number" && (
              <span className="dark:text-slate-400 text-xs tabular-nums text-slate-500">
                {availableFilesCount}
              </span>
            )}
          </NavLink>

          <NavLink
            to="/cluster"
            className={() => navLinkClass(clusterActive)}
            aria-current={clusterActive ? "page" : undefined}
          >
            <span className="flex items-center gap-2.5">
              <CircleStackIcon className="size-4" />
              <span>Cụm lưu trữ</span>
            </span>
            <span
              className={clsx("size-2 rounded-full", healthDotClass)}
              title={healthLabel}
            />
          </NavLink>
        </nav>

        {/* Bottom Quiet Cluster Pulse & Theme Switcher (no nested boxes) */}
        <div className="dark:border-white/[0.08] space-y-3 border-t border-slate-300/75 px-4 py-4">
          <NavLink to="/cluster" className="group block">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-2 text-xs font-medium">
                <span
                  className={clsx(
                    "inline-flex size-1.5 rounded-full",
                    healthDotClass,
                  )}
                />
                <span className="dark:text-slate-200 dark:group-hover:text-white text-slate-700 group-hover:text-slate-900">
                  {healthLabel}
                </span>
              </span>
              {cluster && (
                <span className="dark:text-slate-400 text-[11px] tabular-nums text-slate-600">
                  {cluster.nodes.active}/{cluster.nodes.total} node
                </span>
              )}
            </div>

            {cluster && (
              <div className="mt-2 space-y-1.5">
                <div className="dark:bg-white/10 h-1 w-full overflow-hidden rounded-full bg-slate-300/80">
                  <div
                    className={clsx(
                      "h-full rounded-full transition-[width] duration-300",
                      usedPct >= 85
                        ? "bg-red-500"
                        : usedPct >= 65
                          ? "bg-amber-500"
                          : "bg-primary-600",
                    )}
                    style={{ width: `${Math.max(usedPct > 0 ? 3 : 0, usedPct)}%` }}
                  />
                </div>
                <div className="dark:text-slate-400 flex items-center justify-between text-[11px] tabular-nums text-slate-600">
                  <span>Đã dùng {formatBinaryBytes(charged)}</span>
                  <span>Còn {formatBinaryBytes(available)}</span>
                </div>
              </div>
            )}
          </NavLink>

          <div className="dark:border-white/[0.06] flex items-center justify-between border-t border-slate-300/60 pt-3">
            <span className="dark:text-slate-400 text-xs text-slate-600">
              Giao diện
            </span>
            <button
              type="button"
              onClick={toggleTheme}
              className="dark:text-slate-200 dark:hover:bg-white/[0.07] inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-slate-700 hover:bg-[#dde2ea]"
            >
              {isDark ? (
                <>
                  <SunIcon className="size-3.5 text-amber-400" />
                  Sáng
                </>
              ) : (
                <>
                  <MoonIcon className="size-3.5 text-slate-600" />
                  Tối
                </>
              )}
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Canvas */}
      <div className="flex min-h-screen min-w-0 flex-1 flex-col">
        {/* Mobile Top Navigation Bar */}
        <header className="dark:border-white/[0.08] dark:bg-[#0c0f16]/95 sticky top-0 z-20 flex items-center justify-between gap-2 border-b border-slate-300/75 bg-[#eaedf2]/95 px-4 py-2.5 backdrop-blur lg:hidden">
          <NavLink to="/" end className="flex items-center gap-2">
            <span className="bg-primary-600 flex size-7 items-center justify-center rounded-lg text-white">
              <CircleStackIcon className="size-4" />
            </span>
            <span className="dark:text-slate-50 text-sm font-semibold text-slate-900">
              DFS Storage
            </span>
          </NavLink>

          <nav
            aria-label="Điều hướng di động"
            className="flex items-center gap-1"
          >
            <NavLink
              to="/"
              end
              className={() =>
                clsx(
                  "rounded-lg px-2.5 py-1 text-xs font-medium",
                  filesActive
                    ? "dark:bg-white/10 dark:text-white bg-slate-200 text-slate-950"
                    : "dark:text-slate-400 text-slate-600",
                )
              }
            >
              Kho tệp
            </NavLink>
            <NavLink
              to="/cluster"
              className={() =>
                clsx(
                  "flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium",
                  clusterActive
                    ? "dark:bg-white/10 dark:text-white bg-slate-200 text-slate-950"
                    : "dark:text-slate-400 text-slate-600",
                )
              }
            >
              <span className={clsx("size-1.5 rounded-full", healthDotClass)} />
              Cụm
            </NavLink>
          </nav>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={upload.view.busy}
              onClick={() => upload.openFilePicker()}
              aria-label="Tải tệp lên"
              className="bg-primary-600 hover:bg-primary-700 inline-flex size-8 items-center justify-center rounded-lg text-white disabled:opacity-60"
            >
              <ArrowUpTrayIcon className="size-4" />
            </button>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={isDark ? "Chuyển sang giao diện sáng" : "Chuyển sang giao diện tối"}
              className="dark:text-slate-200 dark:hover:bg-white/10 inline-flex size-8 items-center justify-center rounded-lg text-slate-700 hover:bg-slate-200/70"
            >
              {isDark ? (
                <SunIcon className="size-4 text-amber-400" />
              ) : (
                <MoonIcon className="size-4" />
              )}
            </button>
          </div>
        </header>

        {/* Main Workspace */}
        <main
          id="storage-content"
          className="mx-auto w-full max-w-6xl flex-1 px-5 py-7 sm:px-8 lg:px-10 lg:py-9"
        >
          <Outlet />
        </main>
      </div>

      {/* Persistent Floating Transfer Dock */}
      <TransferDock />
    </div>
  );
}

export default function StorageLayout() {
  return (
    <UploadProvider>
      <WorkspaceShell />
    </UploadProvider>
  );
}
