import { stopRun } from "../../lib/run-actions";
import { Elysia } from "elysia";
import { authPlugin } from "../../auth";
import { db } from "../../db";
import { databaseMetrics } from "../../db";
import { runs, workspaces } from "../../db/schema";
import { eq, desc, notInArray } from "drizzle-orm";
import { runResource } from "../../lib/response";
import { linkageForRuns } from "../runs";
import { FINAL_RUN_STATUSES } from "../../lib/utils";
import { inspectRunQueues } from "../../lib/queue-inspector";
import providerSurface from "../../data/provider_surface.json";
import providerLifecycleContract from "../../data/provider_lifecycle_contract.json" with { type: "json" };
import { getLatestTfeProviderVersion } from "../../lib/provider-version";
import type { ParamCtx } from "./types";
const adminAccess = {
  apply: true,
  cancel: true,
  discard: true,
  comment: true,
  admin: true,
  overridePolicy: false,
} as const;

async function adminRun({ params, user, set }: ParamCtx, action?: "cancel" | "force-cancel"): Promise<unknown> {
  const runId = params["run_id"] ?? "";
  const missing = (): unknown => {
    (set as { status: number }).status = 404;
    return { errors: [{ status: "404", title: "Not Found" }] };
  };
  if (user?.isSiteAdmin !== true) return missing();
  let run = await db.query.runs.findFirst({ where: eq(runs.id, runId) });
  if (run === undefined) return missing();
  if (action !== undefined) {
    const workspace = await db.query.workspaces.findFirst({
      where: eq(workspaces.id, run.workspaceId),
      columns: { id: true, orgId: true },
    });
    if (workspace === undefined) return missing();
    if (!(await stopRun(run, workspace, action, { source: "site-admin-queue-inspector", userId: user.id }))) {
      (set as { status: number }).status = 409;
      return { errors: [{ status: "409", title: "Conflict", detail: `Run is not ${action}able` }] };
    }
    run = await db.query.runs.findFirst({ where: eq(runs.id, runId) });
    if (run === undefined) return missing();
  }
  const linkage = await linkageForRuns([run]);
  return { data: runResource(run, adminAccess, undefined, undefined, linkage.get(run.id)) };
}

export const runsRoutes = new Elysia({ name: "admin-runs" })
  .use(authPlugin)
  .get("/api/v2/admin/runs", async ({ user, set }: ParamCtx): Promise<unknown> => {
    if (user?.isSiteAdmin !== true) {
      (set as { status: number }).status = 404;
      return { errors: [{ status: "404", title: "Not Found" }] };
    }
    const activeRuns = await db.query.runs.findMany({
      // The queue needs no input variables, addresses, status history or execution material.
      columns: {
        id: true,
        workspaceId: true,
        status: true,
        createdAt: true,
        message: true,
        scheduledAt: true,
        planOnly: true,
        savePlan: true,
      },
      where: notInArray(runs.status, FINAL_RUN_STATUSES),
      orderBy: [desc(runs.createdAt), desc(runs.id)],
      limit: 200,
    });
    const snapshotAt = Date.now();
    let workerDraining = false;
    let localConcurrencyLimit: number | undefined;
    let localExecuting: number | undefined;
    try {
      const worker = await import("../../worker");
      workerDraining = worker.workerQueueDraining();
      localConcurrencyLimit = worker.localRunConcurrencyLimit();
      localExecuting = worker.activeLocalRunExecutionCount();
    } catch {
      // Diagnostics remain useful when the optional worker module is not
      // available during a degraded startup or an isolated API test.
    }
    const queueContext = {
      now: snapshotAt,
      workerDraining,
      ...(localConcurrencyLimit === undefined ? {} : { localConcurrencyLimit }),
      ...(localExecuting === undefined ? {} : { localExecuting }),
    };
    const { capacity, inspections } = await inspectRunQueues(activeRuns, queueContext);
    return {
      data: activeRuns.map(
        (r, index): Record<string, unknown> => ({
          id: r.id,
          type: "runs",
          attributes: {
            status: r.status,
            message: r.message,
            "created-at": new Date(r.createdAt).toISOString(),
            "queue-inspection": inspections[index] ?? null,
            actions: {
              "is-cancelable": true,
              "is-force-cancelable": true,
            },
          },
        }),
      ),
      meta: {
        "queue-inspector": {
          "snapshot-at": new Date(snapshotAt).toISOString(),
          "position-note":
            "Queue positions are qualified snapshot estimates. Worker claims, cancellations, locks and heartbeats can change them.",
          capacity,
          controls: {
            "cancel-supported": true,
            "reprioritize-supported": false,
            "reprioritize-reason":
              "Queued runs do not have a persisted priority field; cancellation preserves scheduler gates and serialization.",
          },
          "truncated-at": 200,
        },
      },
    };
  })
  .get("/api/v2/admin/provider-surface", async ({ user, set }: ParamCtx): Promise<unknown> => {
    if (user?.isSiteAdmin !== true) {
      (set as { status: number }).status = 404;
      return { errors: [{ status: "404", title: "Not Found" }] };
    }
    return {
      data: {
        ...providerSurface,
        // Schema coverage and lifecycle evidence are separate contracts. The
        // checked-in contract tells the dashboard which named fixtures must
        // pass before a family can be called fully exercised.
        lifecycle_contract: providerLifecycleContract,
        // Latest stable hashicorp/tfe release (cached, 24h TTL). Null when
        // the upstream lookup fails; the dashboard hides the chip then.
        "latest-available": await getLatestTfeProviderVersion(),
      },
    };
  })
  .get("/api/v2/admin/database-metrics", async ({ user, set }: ParamCtx): Promise<unknown> => {
    if (user?.isSiteAdmin !== true) {
      (set as { status: number }).status = 404;
      return { errors: [{ status: "404", title: "Not Found" }] };
    }
    return { data: await databaseMetrics() };
  })
  .get("/api/v2/admin/runs/:run_id", async (ctx: ParamCtx): Promise<unknown> => adminRun(ctx))
  .post("/api/v2/admin/runs/:run_id/actions/cancel", async (ctx: ParamCtx): Promise<unknown> => adminRun(ctx, "cancel"))
  .post(
    "/api/v2/admin/runs/:run_id/actions/force-cancel",
    async (ctx: ParamCtx): Promise<unknown> => adminRun(ctx, "force-cancel"),
  );
