import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { rejects } from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import {
  organizations,
  projects,
  variableSetProjects,
  variableSets,
  variableSetVariables,
  variableSetWorkspaces,
  workspaceVariables,
  workspaces,
} from "../../src/db/schema";
import { agentEnvironment } from "../../src/lib/agent-api";
import { effectiveWorkspaceVariables, executionVariables } from "../../src/lib/effective-variables";
import { isUniqueConstraintError } from "../../src/lib/validation";
import { variableValueForWrite } from "../../src/lib/variable-crypto";

const suffix = crypto.randomUUID();
const orgId = `org-${suffix}`;
const wsId = `ws-${suffix}`;
const projectA = `project-a-${suffix}`;
const projectB = `project-b-${suffix}`;

async function createSet(
  name: string,
  value: string,
  options: {
    global?: boolean;
    priority?: boolean;
    parentProjectId?: string;
    implicitProjectAssignment?: boolean;
    sensitive?: boolean;
    id?: string;
  } = {},
): Promise<string> {
  const { id = crypto.randomUUID(), sensitive = false, ...settings } = options;
  await db.insert(variableSets).values({ id, orgId, name, ...settings });
  await db.insert(variableSetVariables).values({
    id: `var-${id}`,
    variableSetId: id,
    key: "region",
    sensitive,
    ...(await variableValueForWrite(sensitive, value)),
  });
  return id;
}

async function linkWorkspace(variableSetId: string) {
  await db.insert(variableSetWorkspaces).values({ id: crypto.randomUUID(), variableSetId, workspaceId: wsId });
}

async function linkProject(variableSetId: string, projectId: string) {
  await db.insert(variableSetProjects).values({ id: crypto.randomUUID(), variableSetId, projectId });
}

async function moveTo(projectId: string | null) {
  await db.update(workspaces).set({ projectId }).where(eq(workspaces.id, wsId));
}

// Read the workspace as the worker does, including its current project after a move.
async function resolveVariables() {
  const workspace = await db.query.workspaces.findFirst({ where: eq(workspaces.id, wsId) });
  if (workspace === undefined) throw new Error("Missing precedence workspace");
  const { id, orgId, projectId } = workspace;
  const [display, local, agent] = await Promise.all([
    effectiveWorkspaceVariables(id, orgId, projectId),
    executionVariables(id, orgId, projectId),
    agentEnvironment(id, orgId, projectId),
  ]);
  return { display, local, agent };
}

describe("variable precedence matrix", () => {
  beforeAll(async () => {
    await db.insert(organizations).values({ id: orgId, name: orgId });
    await db.insert(projects).values([
      { id: projectA, orgId, name: "Project A" },
      { id: projectB, orgId, name: "Project B" },
    ]);
    await db.insert(workspaces).values({ id: wsId, name: "network", orgId });
  });

  afterEach(async () => {
    await db.delete(workspaceVariables).where(eq(workspaceVariables.workspaceId, wsId));
    // Both database schemas cascade set deletion to its variables and assignments.
    await db.delete(variableSets).where(eq(variableSets.orgId, orgId));
    await moveTo(null);
  });

  afterAll(async () => {
    await db.delete(workspaces).where(eq(workspaces.id, wsId));
    await db.delete(projects).where(eq(projects.orgId, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
  });

  it("workspace values override ordinary sets and priority sets override workspace and run values", async () => {
    const ordinary = await createSet("defaults", "ordinary");
    await linkWorkspace(ordinary);
    await db.insert(workspaceVariables).values([
      { id: crypto.randomUUID(), workspaceId: wsId, key: "region", value: "workspace" },
      { id: crypto.randomUUID(), workspaceId: wsId, key: "region", category: "env", value: "environment" },
    ]);

    const initial = await resolveVariables();
    expect(initial.display).toMatchObject([{ source: "workspace" }, { source: "workspace" }]);
    expect(initial.local).toHaveLength(2);
    expect(initial.local).toContainEqual({
      key: "region",
      category: "terraform",
      value: "workspace",
      priority: false,
      sensitive: false,
      hcl: false,
    });
    expect(initial.agent).toEqual({ TF_VAR_region: "workspace", region: "environment" });

    const overrides = (sensitive: boolean) => [
      { key: "region", value: "run-override", sensitive },
      { key: "region", value: "run-env", category: "env", sensitive },
      { key: "run_only", value: "new", sensitive },
    ];
    for (const sensitive of [false, true]) {
      expect(await agentEnvironment(wsId, orgId, null, overrides(sensitive))).toEqual({
        TF_VAR_region: "run-override",
        region: "run-env",
        TF_VAR_run_only: "new",
      });
    }

    const priority = await createSet("enforced", "priority", { priority: true });
    await linkWorkspace(priority);
    const enforced = await resolveVariables();
    expect(enforced.display.find((entry) => entry.variable.category === "terraform")).toMatchObject({
      source: "varset",
      setId: priority,
      setName: "enforced",
      priority: true,
      variable: { value: "priority" },
    });
    expect(enforced.local).toHaveLength(2);
    expect(enforced.local).toContainEqual({
      key: "region",
      category: "terraform",
      value: "priority",
      priority: true,
      sensitive: false,
      hcl: false,
    });
    expect(enforced.agent).toEqual({ TF_VAR_region: "priority", region: "environment" });

    for (const sensitive of [false, true]) {
      const env = await agentEnvironment(wsId, orgId, null, overrides(sensitive));
      expect(env).toEqual({ TF_VAR_region: "priority", region: "run-env", TF_VAR_run_only: "new" });
    }
  });

  it("a global set loses to a workspace assignment until both sets become priority", async () => {
    const global = await createSet("zzz-global", "from-global", { global: true });
    expect((await resolveVariables()).local).toMatchObject([{ value: "from-global", priority: false }]);
    const assigned = await createSet("aaa-assigned", "from-assigned");
    await linkWorkspace(assigned);
    const initial = await resolveVariables();
    expect(initial.display).toMatchObject([{ source: "varset", setId: assigned, setName: "aaa-assigned" }]);
    expect(initial.local).toMatchObject([{ value: "from-assigned", priority: false }]);
    expect(initial.agent).toEqual({ TF_VAR_region: "from-assigned" });

    await db.update(variableSets).set({ priority: true }).where(eq(variableSets.orgId, orgId));
    const enforced = await resolveVariables();
    expect(enforced.display).toMatchObject([{ source: "varset", setId: global, setName: "zzz-global" }]);
    expect(enforced.local).toMatchObject([{ value: "from-global", priority: true }]);
    expect(enforced.agent).toEqual({ TF_VAR_region: "from-global" });
  });

  it("lexically earliest non-priority set wins ties within the same tier", async () => {
    // Insert the later name first and give it the earlier ID. Renaming the set
    // must change the winner without changing any ID or assignment.
    const later = await createSet("zzz-later", "later", { id: `a-${suffix}` });
    const earlier = await createSet("aaa-earlier", "earlier", { id: `z-${suffix}` });
    await linkWorkspace(later);
    await linkWorkspace(earlier);
    const before = await resolveVariables();
    expect(before.local).toMatchObject([{ key: "region", value: "earlier", priority: false }]);
    expect(before.display).toMatchObject([{ source: "varset", setId: earlier, setName: "aaa-earlier" }]);
    expect(before.agent).toEqual({ TF_VAR_region: "earlier" });

    await db.update(variableSets).set({ name: "000-renamed" }).where(eq(variableSets.id, later));
    const after = await resolveVariables();
    expect(after.local).toMatchObject([{ key: "region", value: "later", priority: false }]);
    expect(after.display).toMatchObject([
      { source: "varset", setId: later, setName: "000-renamed", variable: { value: "later" } },
    ]);
    expect(after.agent).toEqual({ TF_VAR_region: "later" });
  });

  it("a workspace move replaces project assignments and removes them when the project is cleared", async () => {
    await linkProject(await createSet("A", "from-a"), projectA);
    await linkProject(await createSet("B", "from-b"), projectB);
    await moveTo(projectA);
    expect((await resolveVariables()).local).toMatchObject([{ key: "region", value: "from-a" }]);
    await moveTo(projectB);
    expect((await resolveVariables()).local).toMatchObject([{ key: "region", value: "from-b" }]);
    await moveTo(null);
    expect(await resolveVariables()).toEqual({ display: [], local: [], agent: {} });
  });

  it("keeps project-owned secrets inside their assignment scope through moves and link removal", async () => {
    const secret = `private-${suffix}`;
    const owned = await createSet("Selective", secret, {
      parentProjectId: projectA,
      implicitProjectAssignment: false,
      sensitive: true,
    });
    const hidden = async () => {
      expect(await resolveVariables()).toEqual({ display: [], local: [], agent: {} });
    };
    const visible = async () => {
      const { display, local, agent } = await resolveVariables();
      expect(display).toHaveLength(1);
      expect(display).toMatchObject([{ source: "varset", setId: owned, variable: { sensitive: true, value: "" } }]);
      expect(JSON.stringify(display)).not.toContain(secret);
      expect(local.map((row) => row.value)).toEqual([secret]);
      expect(agent).toEqual({ TF_VAR_region: secret });
    };

    await moveTo(projectA);
    await hidden();
    await linkWorkspace(owned);
    await visible();
    await moveTo(null);
    await hidden();
    await moveTo(projectB);
    await hidden();
    await moveTo(projectA);
    await linkProject(owned, projectA);
    await visible(); // Both links must still yield one variable.
    await db.delete(variableSetWorkspaces).where(eq(variableSetWorkspaces.variableSetId, owned));
    await visible();
    await db.delete(variableSetProjects).where(eq(variableSetProjects.variableSetId, owned));
    await hidden();
  });

  // Regression: ffb3afd 99db265 9e81dc2
  it("implicit project assignment uses Unicode order and decrypts only for execution", async () => {
    const options = { parentProjectId: projectA, priority: true, sensitive: true };
    await createSet("region-😀", "supplementary", options);
    const winner = await createSet("region-\uE000", "private-use", options);
    expect(await resolveVariables()).toEqual({ display: [], local: [], agent: {} });
    await moveTo(projectA);
    const { display, local, agent } = await resolveVariables();
    expect(display).toMatchObject([{ source: "varset", setId: winner, variable: { value: "", sensitive: true } }]);
    expect(local).toEqual([
      { key: "region", category: "terraform", value: "private-use", hcl: false, sensitive: true, priority: true },
    ]);
    expect(agent).toEqual({ TF_VAR_region: "private-use" });
  });

  it("reads the workspace override even if a shadowed global secret cannot be decrypted", async () => {
    const set = await createSet("shared", "secret", { global: true, sensitive: true });
    await db
      .update(variableSetVariables)
      .set({ valueEncrypted: "enc:v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:AA==" })
      .where(eq(variableSetVariables.variableSetId, set));
    const replacement = { key: "region", value: "replacement", category: "terraform", sensitive: true, hcl: false };
    expect(await executionVariables(wsId, orgId, null, [replacement])).toEqual([{ ...replacement, priority: false }]);
    await rejects(executionVariables(wsId, orgId, null), /authenticat|decrypt/i);
  });

  it("sorts display keys by code point across letter case", async () => {
    await db.insert(workspaceVariables).values([
      { id: crypto.randomUUID(), workspaceId: wsId, key: "apple", value: "lower" },
      { id: crypto.randomUUID(), workspaceId: wsId, key: "Banana", value: "upper" },
    ]);
    const displayed = await effectiveWorkspaceVariables(wsId, orgId, null);
    expect(displayed.map((row) => row.variable.key)).toEqual(["Banana", "apple"]);
  });

  it("rejects duplicate keys within a single variable set", async () => {
    const variableSetId = await createSet("shared", "first");
    await rejects(async () => {
      await db
        .insert(variableSetVariables)
        .values({ id: crypto.randomUUID(), variableSetId, key: "region", value: "second" });
    }, isUniqueConstraintError);
  });
});
