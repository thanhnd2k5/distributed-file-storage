import { QueryClient } from "@tanstack/react-query";
import { storageV2Keys } from "api/storageV2/queryKeys";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

queryClient.setMutationDefaults(storageV2Keys.all, { retry: false });
