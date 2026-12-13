import "./lib/font";
import { StrictMode } from "react";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import { createRoot } from "react-dom/client";
import "./index.css";
import Root from "./Root";
import { AuthenticatedApp } from "./lib/app-views";
import { preloadView } from "./lib/lazy-view";
import { applyTheme } from "./lib/theme";
import { bootstrapAuth } from "./lib/api";

applyTheme();

const rootElement = document.getElementById("root");
if (rootElement !== null) {
  // Don't fetch the signed-in UI on expired sessions. Bound both the cookie
  // refresh and route warmup so a slow request cannot prevent first render.
  let timeout: number | undefined;
  const bootstrap = Promise.race([
    bootstrapAuth().then(async (token): Promise<void> => {
      const { pathname } = window.location;
      if (token !== null && (pathname === "/" || pathname === "/app" || pathname.startsWith("/app/"))) {
        await preloadView(AuthenticatedApp);
      }
    }),
    new Promise<void>((resolve): void => {
      timeout = window.setTimeout(resolve, 4000);
    }),
  ]);
  void bootstrap.finally((): void => {
    window.clearTimeout(timeout);
    const router = createBrowserRouter([{ path: "*", element: <Root /> }]);
    createRoot(rootElement).render(
      <StrictMode>
        <RouterProvider router={router} />
      </StrictMode>,
    );
  });
}
