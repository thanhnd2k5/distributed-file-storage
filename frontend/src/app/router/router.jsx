import { createBrowserRouter } from "react-router";

import { SplashScreen } from "components/template/SplashScreen";
import Root from "app/layouts/Root";
import RootErrorBoundary from "app/pages/errors/RootErrorBoundary";
import { publicRoutes } from "./public";

const router = createBrowserRouter([
  {
    id: "root",
    Component: Root,
    hydrateFallbackElement: <SplashScreen />,
    ErrorBoundary: RootErrorBoundary,
    children: [publicRoutes],
  },
]);

export default router;
