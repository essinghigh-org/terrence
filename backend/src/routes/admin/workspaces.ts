import { Elysia } from "elysia";
import { authPlugin } from "../../auth";
import { db } from "../../db";
import { organizations, workspaces } from "../../db/schema";
import { eq } from "drizzle-orm";
import type { ParamCtx } from "./types";
import { deleteWorkspace } from "../../lib/lifecycle";
export const workspacesRoutes = new Elysia({ name: "admin-workspaces" })
  .use(authPlugin)
  .get("/api/v2/admin/workspaces", async ({ user, set }: ParamCtx): Promise<unknown> => {
    if (user?.isSiteAdmin !== true) {
      (set as { status: number }).status = 404;
      return { errors: [{ status: "404", title: "Not Found" }] };
    }
    const allWs = await db
      .select({
        id: workspaces.id,
        name: workspaces.name,
        org: organizations.name,
        terraformVersion: workspaces.terraformVersion,
        autoApply: workspaces.autoApply,
        locked: workspaces.locked,
      })
      .from(workspaces)
      .innerJoin(organizations, eq(workspaces.orgId, organizations.id))
      .orderBy(organizations.name, workspaces.name);
    return {
      data: allWs.map(
        (w): Record<string, unknown> => ({
          id: w.id,
          type: "workspaces",
          attributes: {
            name: w.name,
            "organization-name": w.org,
            "terraform-version": w.terraformVersion,
            "auto-apply": w.autoApply === true,
            locked: w.locked,
          },
        }),
      ),
    };
  })
  .get("/api/v2/admin/workspaces/:ws_id", async ({ params, user, set }: ParamCtx): Promise<unknown> => {
    const wsId = params["ws_id"] ?? "";
    if (user?.isSiteAdmin !== true) {
      (set as { status: number }).status = 404;
      return { errors: [{ status: "404", title: "Not Found" }] };
    }
    const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.id, wsId) });
    if (ws === undefined) {
      (set as { status: number }).status = 404;
      return { errors: [{ status: "404", title: "Not Found" }] };
    }
    return {
      data: {
        id: ws.id,
        type: "workspaces",
        attributes: { name: ws.name, "terraform-version": ws.terraformVersion, locked: ws.locked },
      },
    };
  })
  .patch("/api/v2/admin/workspaces/:ws_id", async ({ params, body, user, set }: ParamCtx): Promise<unknown> => {
    const wsId = params["ws_id"] ?? "";
    if (user?.isSiteAdmin !== true) {
      (set as { status: number }).status = 404;
      return { errors: [{ status: "404", title: "Not Found" }] };
    }
    const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.id, wsId) });
    if (ws === undefined) {
      (set as { status: number }).status = 404;
      return { errors: [{ status: "404", title: "Not Found" }] };
    }
    const payload = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const data = payload["data"] as Record<string, unknown> | undefined;
    const attributes =
      typeof data?.["attributes"] === "object" && data["attributes"] !== null
        ? (data["attributes"] as Record<string, unknown>)
        : {};
    const updates: Partial<typeof workspaces.$inferInsert> = {};
    if (typeof attributes["name"] === "string") updates.name = attributes["name"];
    if (typeof attributes["terraform-version"] === "string") updates.terraformVersion = attributes["terraform-version"];
    if (typeof attributes["locked"] === "boolean") updates.locked = attributes["locked"];
    if (Object.keys(updates).length > 0) await db.update(workspaces).set(updates).where(eq(workspaces.id, wsId));
    const updated = await db.query.workspaces.findFirst({ where: eq(workspaces.id, wsId) });
    if (updated === undefined) {
      (set as { status: number }).status = 404;
      return { errors: [{ status: "404", title: "Not Found" }] };
    }
    return {
      data: {
        id: updated.id,
        type: "workspaces",
        attributes: { name: updated.name, "terraform-version": updated.terraformVersion, locked: updated.locked },
      },
    };
  })
  .delete(
    "/api/v2/admin/workspaces/:ws_id",
    async ({
      params,
      user,
      set,
    }: ParamCtx): Promise<Record<string, never> | { errors: { status: string; title: string }[] }> => {
      const wsId = params["ws_id"] ?? "";
      if (user?.isSiteAdmin !== true) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.id, wsId) });
      if (ws === undefined) {
        (set as { status: number }).status = 404;
        return { errors: [{ status: "404", title: "Not Found" }] };
      }
      await deleteWorkspace(wsId);
      (set as { status: number }).status = 204;
      return {};
    },
  );
