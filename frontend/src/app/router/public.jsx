import StorageLayout from "app/layouts/StorageLayout";

const publicRoutes = {
  id: "public",
  Component: StorageLayout,
  children: [
    {
      index: true,
      lazy: async () => ({
        Component: (await import("app/pages/storage")).default,
      }),
    },
    {
      path: "cluster",
      lazy: async () => ({
        Component: (await import("app/pages/storage/cluster")).default,
      }),
    },
    {
      path: "files/:fileId",
      lazy: async () => ({
        Component: (await import("app/pages/storage/detail")).default,
      }),
    },
    {
      path: "uploads-v2",
      lazy: async () => ({
        Component: (await import("app/pages/storageV2")).default,
      }),
    },
    {
      path: "*",
      lazy: async () => ({
        Component: (await import("app/pages/errors/404")).default,
      }),
    },
  ],
};

export { publicRoutes };
