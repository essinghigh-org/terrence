import type * as RunListModule from "../views/RunList";
import { lazyView } from "./lazy-view";

export const RunList = lazyView(async (): Promise<typeof RunListModule> => import("../views/RunList"), "RunList");
