import clsx from "clsx";
import { ArrowPathIcon } from "@heroicons/react/24/outline";
import { Page } from "components/shared/Page";
import { Button } from "components/ui/Button";
import { formatTimestampVi } from "utils/formatStorage";
import ClusterPanel from "./components/ClusterPanel";
import JobsPanel from "./components/JobsPanel";
import NodesPanel from "./components/NodesPanel";
import { useClusterPage } from "./hooks/useClusterPage";

export default function StorageClusterPage() {
  const page = useClusterPage();
  const updatedAt = page.connection.cluster.dataUpdatedAt;

  return (
    <Page title="Cụm lưu trữ — DFS Storage">
      <div className="flex flex-wrap items-baseline justify-between gap-4">
        <div className="flex flex-wrap items-baseline gap-3">
          <h1 className="dark:text-slate-50 text-2xl font-semibold tracking-tight text-slate-900">
            Cụm lưu trữ
          </h1>
          {updatedAt > 0 && (
            <span className="dark:text-slate-400 text-xs tabular-nums text-slate-500">
              Cập nhật {formatTimestampVi(updatedAt)}
            </span>
          )}
        </div>

        <Button
          type="button"
          variant="flat"
          isIcon
          className="size-9"
          aria-label="Làm mới trạng thái cụm"
          title="Làm mới"
          disabled={page.manualRefreshing}
          onClick={() => void page.refresh()}
        >
          <ArrowPathIcon
            className={clsx("size-4", page.manualRefreshing && "animate-spin")}
          />
        </Button>
      </div>

      <ClusterPanel query={page.connection.cluster} />
      <NodesPanel query={page.connection.nodes} />
      <JobsPanel
        query={page.connection.jobs}
        filters={page.jobFilters}
        setFilter={page.setJobFilter}
      />
    </Page>
  );
}
