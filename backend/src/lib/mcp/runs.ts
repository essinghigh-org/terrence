import { confirmRunForApply, stopRun } from "../run-actions";
import { desc, eq } from "drizzle-orm";
import { db } from "../../db";
import { runs } from "../../db/schema";
import type { users } from "../../db/schema";
import { checkWorkspacePermission } from "../authorization";
import { findAuthorizedRun, findAuthorizedWorkspace } from "../authorized-resources";
import { createRun } from "../../routes/runs";
import { planStatusForRun } from "../response";
import { readPlanJsonArtifact, readPlanJsonSideArtifact, sanitizePlanJson } from "../plan-json";
import {
  READ_ONLY_TOOL,
  OPEN_WORLD_ADDITIVE_TOOL,
  OPEN_WORLD_DESTRUCTIVE_TOOL,
  DESTRUCTIVE_TOOL,
  toolBadRequest,
  toolError,
  type McpSession,
  type McpTool,
} from "./types";

function runCreationAttributes(args: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  for (const key of [
    "message",
    "terraform-version",
    "is-destroy",
    "auto-apply",
    "plan-only",
    "save-plan",
    "refresh",
    "refresh-only",
  ]) {
    const value = args[key];
    if (value !== null && value !== undefined) attributes[key] = value;
  }
  if (Array.isArray(args["target-addrs"])) attributes["target-addrs"] = args["target-addrs"];
  return attributes;
}

function requestedRunIncludes(
  args: Readonly<Record<string, unknown>>,
): Readonly<{ plan: boolean; workspace: boolean }> {
  const include = args["include"];
  const names = (typeof include === "string" ? include : Array.isArray(include) ? include.join(",") : "")
    .split(",")
    .map((part): string => part.trim())
    .filter((part): boolean => part !== "");
  return { plan: names.includes("plan"), workspace: names.includes("workspace") };
}

async function performRunAction(
  session: McpSession,
  args: Readonly<Record<string, unknown>>,
  action: "apply" | "discard" | "cancel",
): Promise<unknown> {
  const id = String(args["run_id"]);
  const { userId, orgId, teamId } = session;
  const authorized = await findAuthorizedRun(id, userId ?? undefined, orgId, teamId);
  if (authorized === undefined) return toolError("Run not found or not authorized");
  const { run, workspace } = authorized;
  if (!(await checkWorkspacePermission(workspace, userId ?? undefined, orgId, teamId, action))) {
    return toolError(`Not authorized to ${action} this run`);
  }
  const comment = typeof args["comment"] === "string" ? args["comment"].trim() : "";
  const actor = { source: "mcp", userId, teamId, comment } as const;
  if (action === "apply") {
    const result = await confirmRunForApply(id, { ...actor, workspaceId: workspace.id });
    return result.ok ? { id, status: result.status } : toolBadRequest(result.reason);
  }
  if (!(await stopRun(run, workspace, action, actor))) return toolBadRequest(`Run is not ${action}able`);
  return { id, status: action === "discard" ? "discarded" : "canceled" };
}

/**
 * Run tools. Reads require the `runs:read` grant (the `run-read` workspace
 * permission maps to it). Targets are always re-authorized via
 * findAuthorizedWorkspace so fine-grained scopes are enforced.
 */
export const runTools: readonly McpTool[] = [
  {
    name: "get_run",
    description: "Get details for a specific run, or list recent runs for a workspace.",
    annotations: READ_ONLY_TOOL,
    inputSchema: {
      type: "object",
      properties: {
        workspace_id: { type: "string", description: "Workspace ID" },
        run_id: { type: "string", description: "Specific run ID (if absent, returns list)" },
        summary: { type: "boolean", description: "Omit free-form run messages", default: false },
        limit: { type: "number", description: "Max results (default 20)", default: 20 },
        offset: { type: "number", description: "Pagination offset", default: 0 },
        include: { type: "string", description: "Comma-separated related resources for a single run: plan,workspace" },
      },
      required: ["workspace_id"],
    },
    requires: ["runs:read"],
    handler: async (session: McpSession, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
      const wsId = String(args["workspace_id"]);
      const ws = await findAuthorizedWorkspace(
        wsId,
        session.userId ?? undefined,
        session.orgId,
        session.teamId,
        "run-read",
      );
      if (ws === undefined) return toolError("Workspace not found or not authorized");
      const runId = typeof args["run_id"] === "string" ? args["run_id"] : undefined;
      const columns = {
        id: true,
        workspaceId: true,
        status: true,
        message: args["summary"] !== true,
        createdAt: true,
      } as const;
      if (runId !== undefined) {
        const run = await db.query.runs.findFirst({
          where: eq(runs.id, runId),
          columns: { ...columns, statusTimestamps: true },
        });
        if (run === undefined) return toolBadRequest(`Run "${runId}" not found`);
        if (run.workspaceId !== wsId) return toolError("Run does not belong to the specified workspace");
        const { statusTimestamps, ...result } = run;
        const includes = requestedRunIncludes(args);
        if (includes.plan || includes.workspace) {
          const included: Record<string, unknown> = {};
          if (includes.plan)
            included["plan"] = {
              id: `plan-${run.id}`,
              status: planStatusForRun({ status: run.status, statusTimestamps }),
            };
          if (includes.workspace) included["workspace"] = { id: ws.id, name: ws.name, locked: ws.locked };
          return { ...result, included };
        }
        return result;
      }
      const limit = Math.min(Math.max(Number(args["limit"] ?? 20), 1), 100);
      const offset = Math.max(Number(args["offset"] ?? 0), 0);
      const rows = await db.query.runs.findMany({
        where: eq(runs.workspaceId, wsId),
        orderBy: [desc(runs.createdAt)],
        limit,
        offset,
        columns,
      });
      return rows;
    },
  },
  {
    name: "create_run",
    description: "Create (plan) a new run on a workspace. Requires the runs:plan grant.",
    annotations: OPEN_WORLD_ADDITIVE_TOOL,
    inputSchema: {
      type: "object",
      properties: {
        workspace_id: { type: "string", description: "Workspace ID" },
        message: { type: "string", description: "Run message" },
        "is-destroy": { type: "boolean", description: "Destroy plan" },
        "auto-apply": { type: "boolean", description: "Auto-apply when the plan succeeds (needs runs:apply)" },
        "plan-only": { type: "boolean", description: "Skip the apply" },
        "save-plan": { type: "boolean", description: "Save the plan for later apply (terraform plan -out support)" },
        refresh: { type: "boolean", description: "Refresh state before planning (default true)" },
        "refresh-only": { type: "boolean", description: "Only refresh state, no changes" },
        "target-addrs": {
          type: "array",
          items: { type: "string" },
          description: "Addresses to target for the plan",
        },
        "terraform-version": { type: "string", description: "Terraform/OpenTofu version to use" },
      },
      required: ["workspace_id"],
    },
    requires: ["runs:plan"],
    handler: async (session: McpSession, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
      const workspaceId = String(args["workspace_id"]);
      const attributes = runCreationAttributes(args);
      const set: { status?: number | string; headers: Record<string, string | number> } = { headers: {} };
      const result = await createRun(
        workspaceId,
        attributes,
        undefined,
        session.userId === null ? null : ({ id: session.userId } as typeof users.$inferSelect),
        session.orgId ?? undefined,
        session.teamId ?? undefined,
        set,
      );
      if ("errors" in result) {
        const first = (result as { errors?: { detail?: string; title?: string }[] }).errors?.[0];
        const detail = first?.detail ?? first?.title ?? "Run creation failed";
        const status = set.status;
        if (status === 403 || status === 404) return toolError(detail);
        return toolBadRequest(detail);
      }
      return result["data"];
    },
  },
  {
    name: "apply_run",
    description: "Apply a completed plan on a run. Requires the runs:apply grant.",
    annotations: OPEN_WORLD_DESTRUCTIVE_TOOL,
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "Run ID" },
        comment: { type: "string", description: "Optional comment recorded on the run" },
      },
      required: ["run_id"],
    },
    requires: ["runs:apply"],
    handler: async (session, args) => performRunAction(session, args, "apply"),
  },
  {
    name: "discard_run",
    description: "Discard a run (mark it discarded). Requires the runs:discard grant.",
    annotations: DESTRUCTIVE_TOOL,
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "Run ID" },
        comment: { type: "string", description: "Optional comment recorded on the run" },
      },
      required: ["run_id"],
    },
    requires: ["runs:discard"],
    handler: async (session, args) => performRunAction(session, args, "discard"),
  },
  {
    name: "cancel_run",
    description: "Cancel a run (mark it canceled). Requires the runs:cancel grant.",
    annotations: OPEN_WORLD_DESTRUCTIVE_TOOL,
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "Run ID" },
        comment: { type: "string", description: "Optional comment recorded on the run" },
      },
      required: ["run_id"],
    },
    requires: ["runs:cancel"],
    handler: async (session, args) => performRunAction(session, args, "cancel"),
  },
  {
    name: "get_plan_json",
    description: "Return the sanitized JSON plan for a run (sensitive values redacted). Requires the runs:read grant.",
    annotations: READ_ONLY_TOOL,
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "string", description: "Run ID" } },
      required: ["run_id"],
    },
    requires: ["runs:read"],
    handler: async (session: McpSession, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
      const runId = String(args["run_id"]);
      const authorized = await findAuthorizedRun(runId, session.userId ?? undefined, session.orgId, session.teamId);
      if (authorized === undefined) return toolError("Run not found or not authorized");
      if (
        !(await checkWorkspacePermission(
          authorized.workspace,
          session.userId ?? undefined,
          session.orgId,
          session.teamId,
          "run-read",
        ))
      ) {
        return toolError("Not authorized to read this run");
      }
      const planJson = (await readPlanJsonSideArtifact(runId, "sanitized")) ?? (await readPlanJsonArtifact(runId));
      if (planJson === undefined) return toolBadRequest("Plan JSON output is unavailable for this run");
      return { run_id: runId, plan: sanitizePlanJson(planJson) };
    },
  },
];
