import type * as Application from "../App";
import type * as NotFoundPage from "../views/NotFound";
import { lazyView } from "./lazy-view";

// Keep signed-in navigation, dialogs and route definitions out of the public
// entry point. On a deep link, warm the matched page before React mounts the
// shell so it doesn't have to suspend a second time.
export const AuthenticatedApp = lazyView(async (): Promise<typeof Application> => {
  const app = await import("../App");
  await app.preloadRoute(window.location.pathname);
  return app;
}, "App");

export const NotFound = lazyView(async (): Promise<typeof NotFoundPage> => import("../views/NotFound"), "NotFound");
