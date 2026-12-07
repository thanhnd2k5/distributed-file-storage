import { ArrowPathIcon } from "@heroicons/react/24/outline";
import { Page } from "components/shared/Page";
import { Button } from "components/ui/Button";
import ClusterPanel from "./components/ClusterPanel";
import JobsPanel from "./components/JobsPanel";
import NodesPanel from "./components/NodesPanel";
import { useClusterPage } from "./hooks/useClusterPage";

export default function StorageClusterPage() {
  const page = useClusterPage();

  return (
    <Page title="Quan sát cụm V2">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Cụm &amp; Sức khỏe V2</h1>
          <p className="dark:text-dark-300 mt-1 text-sm text-gray-500">
            Snapshot chỉ đọc (zero-lock): ngân sách node, replica từng chunk và
            hàng đợi Worker nền.
          </p>
        </div>
        <Button
          variant="outlined"
          className="gap-2"
          disabled={page.fetching}
          onClick={() => void page.refresh()}
        >
          <ArrowPathIcon className="size-4" />
          {page.fetching ? "Đang làm mới…" : "Làm mới"}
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
