import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { eq } from "drizzle-orm";
import fc from "fast-check";
import { app } from "../../src/app";
import { db, getQueryCount, resetQueryCount } from "../../src/db";
import {
  apiTokens,
  configurationVersions,
  organizationMemberships,
  organizations,
  runs,
  users,
  workspaces,
} from "../../src/db/schema";

describe("run include workspace sideload (audit finding 8)", () => {
  const suffix = crypto.randomUUID();
  const userId = `user-${suffix}`;
  const orgId = `org-${suffix}`;
  const orgName = `sideload-org-${suffix}`;
  const workspaceId = `workspace-${suffix}`;
  const historyIds = Array.from({ length: 6 }, (_, i) => `run-${i}-${suffix}`);
  const runId = historyIds[0]!;
  const statuses = ["planned", "applied", "planned", "applied", "planned", "applied"];
  const secret = `private-${suffix}`;
  const configurationId = `cv-${suffix}`;
  const token = `token-${suffix}`;

  const request = (path: string) =>
    app.handle(
      new Request(`http://terrence.test${path}`, {
        headers: { Authorization: "Bearer " + token },
      }),
    );

  beforeAll(async () => {
    await db.insert(users).values({ id: userId, username: `sideload-${suffix}`, passwordHash: "unused" });
    await db.insert(organizations).values({ id: orgId, name: orgName });
    await db.insert(organizationMemberships).values({
      id: `membership-${suffix}`,
      userId,
      orgId,
      role: "owner",
    });
    await db.insert(apiTokens).values({
      id: `token-${suffix}`,
      token: hashAuthenticationToken(token),
      userId,
      scopes: JSON.stringify({
        version: 1,
        orgs: [orgId],
        workspaces: [workspaceId],
        permissions: { "workspaces:read": true, "runs:read": true },
      }),
    });
    const hidden = `hidden-${suffix}`;
    await db.insert(workspaces).values([
      { id: workspaceId, name: "Sideload", orgId },
      { id: hidden, name: "Outside token scope", orgId },
    ]);
    await db.insert(configurationVersions).values({
      id: configurationId,
      workspaceId,
      status: "pending",
      source: "github",
      ingressAttributes: { branch: "main" },
    });
    await db.insert(runs).values([
      ...historyIds.map((id, i) => ({
        id,
        workspaceId,
        configurationVersionId: configurationId,
        status: statuses[i]!,
        message: i < 3 ? "Deploy kitchen" : "Deploy loft",
        createdAt: [100, 100, 100, 200, 300, 300][i]!,
        variables: [{ key: "auth", value: secret, sensitive: true }],
      })),
      { id: `run-hidden-${suffix}`, workspaceId: hidden, status: "planned", createdAt: 400 },
    ]);
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db.delete(users).where(eq(users.id, userId));
  });

  it("carries structured-run-output-enabled matching the full workspace resource", async () => {
    const res = await request(`/api/v2/runs/${runId}?include=workspace`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      included: { id: string; type: string; attributes: Record<string, unknown> }[];
    };
    expect(Array.isArray(body.included)).toBe(true);
    const sideload = body.included.find((item): boolean => item.type === "workspaces");
    expect(sideload?.id).toBe(workspaceId);
    expect(sideload?.attributes["name"]).toBe("Sideload");
    expect(sideload?.attributes["locked"]).toBe(false);
    expect(sideload?.attributes["structured-run-output-enabled"]).toBe(true);
  });

  it("includes configuration metadata without issuing upload capabilities", async () => {
    for (const path of [
      `/api/v2/runs/${runId}`,
      `/api/v2/organizations/${orgName}/runs`,
      `/api/v2/workspaces/${workspaceId}/runs`,
    ]) {
      const response = await request(`${path}?include=configuration_version`);
      expect(response.status).toBe(200);
      const document = (await response.json()) as {
        included: { id: string; type: string; attributes: Record<string, unknown> }[];
      };
      const configuration = document.included.find((resource): boolean => resource.id === configurationId);
      expect(configuration?.type).toBe("configuration-versions");
      expect(configuration?.attributes["status"]).toBe("pending");
      expect(configuration?.attributes["upload-url"]).toBeUndefined();
    }
  });

  it("honors disabled structured output on run detail and both run collections", async () => {
    await db.update(workspaces).set({ structuredRunOutputEnabled: false }).where(eq(workspaces.id, workspaceId));
    try {
      const detail = await request(`/api/v2/runs/${runId}`);
      expect((await detail.json()).data.attributes["structured-run-output-enabled"]).toBe(false);
      for (const path of [
        `/api/v2/runs/${runId}`,
        `/api/v2/organizations/${orgName}/runs`,
        `/api/v2/workspaces/${workspaceId}/runs`,
      ]) {
        const response = await request(`${path}?include=workspace`);
        expect(response.status).toBe(200);
        const document = (await response.json()) as {
          included: { id: string; attributes: Record<string, unknown> }[];
        };
        const workspace = document.included.find((resource) => resource.id === workspaceId);
        expect(workspace?.attributes["structured-run-output-enabled"]).toBe(false);
      }
    } finally {
      await db.update(workspaces).set({ structuredRunOutputEnabled: true }).where(eq(workspaces.id, workspaceId));
    }
  });

  it("reuses linkage rows for includes without adding SQL round trips", async () => {
    const previous = process.env["TERRENCE_QUERY_COUNT"];
    process.env["TERRENCE_QUERY_COUNT"] = "1";
    const measure = async (include: string): Promise<number> => {
      resetQueryCount();
      const response = await request(`/api/v2/workspaces/${workspaceId}/runs?include=${include}`);
      expect(response.status).toBe(200);
      await response.arrayBuffer();
      return getQueryCount();
    };
    try {
      await measure(""); // warm authorization and route caches
      const plain = await measure("");
      expect(plain).toBeGreaterThan(0);
      expect(
        await measure("workspace,configuration_version.ingress_attributes,task_stages,tf_policy_evaluations"),
      ).toBeLessThanOrEqual(plain);
    } finally {
      if (previous === undefined) delete process.env["TERRENCE_QUERY_COUNT"];
      else process.env["TERRENCE_QUERY_COUNT"] = previous;
    }
  });

  // Regression: 6d62bc4 b192b16 9bfd50f 1273510 691973a
  it("filters before pagination and includes each visible resource once without granting uploads", async () => {
    // Explicit orders put page boundaries inside ties in both timestamps and statuses.
    const orders = {
      "-created-at": [5, 4, 3, 2, 1, 0],
      "created-at": [2, 1, 0, 3, 5, 4],
      status: [5, 3, 1, 4, 2, 0],
      "-status": [4, 2, 0, 5, 3, 1],
    };
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("-created-at", "created-at", "status", "-status"),
        fc.constantFrom("", "planned", "applied", "errored"),
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 1, max: 3 }),
        fc.constantFrom("", "kitCHen", "github", "loft"),
        async (sort, status, size, page, search) => {
          const visible = orders[sort].filter(
            (i) =>
              (!status || statuses[i] === status) && (search === "kitCHen" ? i < 3 : search === "loft" ? i >= 3 : true),
          );
          const expected = visible.slice((page - 1) * size, page * size).map((i) => historyIds[i]!);
          const query = new URLSearchParams({
            sort,
            "filter[status]": status,
            "search[basic]": search,
            "page[size]": String(size),
            "page[number]": String(page),
            include: "plan,workspace,configuration_version,configuration_version.ingress_attributes",
          });
          for (const scope of [`organizations/${orgName}`, `workspaces/${workspaceId}`]) {
            const response = await request(`/api/v2/${scope}/runs?${query.toString()}`);
            expect(response.status).toBe(200);
            const text = await response.text();
            expect(text).not.toContain(secret);
            expect(text).not.toContain('"upload-url"');
            const body = JSON.parse(text) as {
              data: { id: string; attributes: { variables: unknown[] } }[];
              included?: { type: string; id: string; attributes: Record<string, unknown> }[];
              meta: { pagination: { "total-count": number } };
            };
            expect(body.meta.pagination["total-count"]).toBe(visible.length);
            expect(body.data.map((run) => run.id)).toEqual(expected);
            for (const run of body.data) {
              expect(run.attributes.variables).toMatchObject([{ key: "auth", value: "******", sensitive: true }]);
            }
            const included = body.included ?? [];
            expect(included.filter((row) => row.type === "plans").map((row) => row.id)).toEqual(
              expected.map((id) => `plan-${id}`),
            );
            if (expected.length > 0) {
              expect(
                included.find((row) => row.type === "workspaces")?.attributes["structured-run-output-enabled"],
              ).toBe(true);
            }
            expect(
              included
                .filter((row) => row.type !== "plans")
                .map(({ type, id }) => [type, id])
                .sort(),
            ).toEqual(
              expected.length === 0
                ? []
                : [
                    ["configuration-versions", configurationId],
                    ["ingress-attributes", configurationId],
                    ["workspaces", workspaceId],
                  ],
            );
          }
        },
      ),
      {
        seed: 148,
        numRuns: 16,
        examples: [
          ["-created-at", "", 6, 1, ""],
          ["created-at", "", 2, 2, ""],
          ["status", "", 2, 2, "github"],
          ["-status", "", 2, 2, ""],
          ["-created-at", "planned", 2, 2, ""],
          ["-created-at", "errored", 1, 1, ""],
          ["-created-at", "", 2, 1, "kitCHen"],
        ],
      },
    );
  });
});
