import type * as RunDetailModule from "../views/RunDetail";
import type * as RunListModule from "../views/RunList";
import { lazyView } from "./lazy-view";

// Direct run links can load these chunks in parallel with the workspace shell.
export const RunDetail = lazyView(
  async (): Promise<typeof RunDetailModule> => import("../views/RunDetail"),
  "RunDetail",
);
export const RunList = lazyView(async (): Promise<typeof RunListModule> => import("../views/RunList"), "RunList");
