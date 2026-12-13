import "./lib/font";
import { StrictMode } from "react";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import { createRoot } from "react-dom/client";
import "./index.css";
import App, { preloadInitialRoute } from "./App";
import { applyTheme } from "./lib/theme";
import { bootstrapAuth } from "./lib/api";

applyTheme();

const rootElement = document.getElementById("root");
if (rootElement !== null) {
  // Bootstrap the access token from the HttpOnly refresh cookie before first
  // render so ProtectedRoute sees an authenticated session on reload. A
  // missing/expired session resolves fast (single 401); a hung refresh must
  // not block first paint, so the attempt is bounded. The app renders on
  // success AND failure alike (finally).
  let timeout: number | undefined;
  const bootstrap = Promise.race([
    bootstrapAuth(),
    new Promise<null>((resolve): void => {
      timeout = window.setTimeout((): void => {
        resolve(null);
      }, 4000);
    }),
  ]);
  // Let the cookie queue start its request before competing for browser
  // connection slots. Only code is warmed, never authenticated data.
  queueMicrotask((): void => {
    preloadInitialRoute(window.location.pathname);
  });
  void bootstrap.finally((): void => {
    window.clearTimeout(timeout);
    const router = createBrowserRouter([{ path: "*", element: <App /> }]);
    createRoot(rootElement).render(
      <StrictMode>
        <RouterProvider router={router} />
      </StrictMode>,
    );
  });
}
