import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import {
  apiTokens,
  organizations,
  policies,
  policyChecks,
  policySetPolicies,
  policySets,
  policySetVersions,
  runs,
  workspaces,
} from "../../src/db/schema";
import { deleteOrganization } from "../../src/lib/lifecycle";
import { policiesForSets } from "../../src/lib/policy-membership";
import { hashAuthenticationToken } from "../../src/lib/token-service";

const orgIds: string[] = [];
afterEach(async () => {
  for (const orgId of orgIds.splice(0)) await deleteOrganization(orgId);
});

const ref = (id: string) => ({ id, type: "policies" });
const setRef = (id: string) => ({ id, type: "policy-sets" });
const setPath = (id: string) => `/policy-sets/${id}`;
const links = (id: string) => `${setPath(id)}/relationships/policies`;

async function fixture() {
  const id = crypto.randomUUID();
  const name = `sharing-${id}`;
  const token = `key-${id}`;
  const org = `/organizations/${name}`;
  const first = `first-${id}`;
  const second = `second-${id}`;
  orgIds.push(id);
  await db.insert(organizations).values({ id, name });
  await db.insert(apiTokens).values({ id, orgId: id, token: hashAuthenticationToken(token) });
  await db.insert(policySets).values([
    { id: first, name: "First", orgId: id, global: true, overridable: true },
    { id: second, name: "Second", orgId: id, global: true },
  ]);
  const request = async (path: string, method = "GET", data?: unknown, key = token): Promise<Response> =>
    app.handle(
      new Request(`http://terrence.test/api/v2${path}`, {
        method,
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/vnd.api+json" },
        ...(data === undefined ? {} : { body: JSON.stringify({ data }) }),
      }),
    );
  const read = async (path: string) => {
    const response = await request(path);
    expect(response.status).toBe(200);
    return response.json();
  };
  return { id, org, first, second, request, read };
}

test("manual policy creation, lists, repeated attachment, targeted removal and deletion preserve independent source", async () => {
  const { id, org, first, second, request, read } = await fixture();
  await db.insert(workspaces).values({ id, orgId: id, name: "shared" });
  const created = await request(`${org}/policies`, "POST", {
    type: "policies",
    attributes: { name: "Audit", policy: "main = rule { true }" },
    relationships: { "policy-sets": { data: [setRef(second), setRef(first), setRef(first)] } },
  });
  expect(created.status).toBe(201);
  const policy = (await created.json()).data;
  const path = `/policies/${policy.id}`;
  expect(policy.attributes).toMatchObject({ "policy-set-count": 2, "source-managed": false });
  expect(policy.relationships["policy-sets"].data).toEqual([setRef(first), setRef(second)]);
  const repeated = await Promise.all(
    [1, 2].map(async () => request(links(second), "POST", [ref(policy.id), ref(policy.id)])),
  );
  expect(repeated.map((r) => r.status)).toEqual([204, 204]);
  const sets = (await read(`${org}/policy-sets`)).data;
  expect(sets).toHaveLength(2);
  for (const set of sets) {
    expect(set.attributes["allows-managed-policies"]).toBe(true);
    expect(set.relationships.policies.data).toEqual([ref(policy.id)]);
  }
  const workspace = (await read(`/workspaces/${id}/policy-sets`)).data;
  expect(workspace.map((row: { attributes: Record<string, unknown> }) => row.attributes["policy-count"])).toEqual([
    1, 1,
  ]);
  const updated = await request(path, "PATCH", { type: "policies", attributes: { description: "Updated" } });
  expect((await updated.json()).data.attributes["policy-set-count"]).toBe(2);
  expect((await request(path, "PATCH", { type: "policies", attributes: { kind: "opa" } })).status).toBe(422);
  expect((await request(setPath(first), "PATCH", { attributes: { kind: "opa" } })).status).toBe(422);
  expect((await request(`${setPath(first)}/versions`, "POST")).status).toBe(422);
  expect((await request(links(second), "DELETE", [ref(policy.id)])).status).toBe(204);
  expect((await read(setPath(second))).data.relationships.policies.data).toEqual([]);
  expect((await read(path)).data.relationships["policy-sets"].data).toEqual([setRef(first)]);
  expect((await request(setPath(first), "DELETE")).status).toBe(204);
  expect((await read(path)).data.attributes["policy-set-count"]).toBe(0);
  expect(await (await request(`${path}/download`)).text()).toBe("main = rule { true }");
  const set = await request(`${org}/policy-sets`, "POST", {
    type: "policy-sets",
    attributes: { name: "Reattached" },
    relationships: { policies: { data: [ref(policy.id)] } },
  });
  const newSet = (await set.json()).data;
  expect(newSet.relationships.policies.data).toEqual([ref(policy.id)]);
  expect((await request(path, "DELETE")).status).toBe(204);
  expect((await read(setPath(newSet.id))).data.relationships.policies.data).toEqual([]);
});

test("legacy and linked rows deduplicate before filtering, pagination, reverse reads and detach", async () => {
  const { id, org, first, second, request, read } = await fixture();
  const legacy = `legacy-${id}`;
  const other = `other-${id}`;
  await db.insert(policies).values([
    { id: legacy, policySetId: first, name: "A", source: "source A" },
    { id: other, policySetId: first, name: "B", source: "source B" },
    { id: `opa-${id}`, name: "OPA", orgId: id, kind: "opa" },
  ]);
  expect((await request(links(first), "POST", [ref(legacy)])).status).toBe(204);
  expect(await db.query.policySetPolicies.findMany({ where: eq(policySetPolicies.policyId, legacy) })).toHaveLength(0);
  await db.insert(policySetPolicies).values({ id, policyId: legacy, policySetId: first });
  expect((await request(links(second), "POST", [ref(legacy)])).status).toBe(204);
  const page = await read(`${setPath(first)}/policies?page[size]=1&page[number]=2`);
  expect(page.meta.pagination["total-count"]).toBe(2);
  expect(page.data.map((row: { id: string }) => row.id)).toEqual([other]);
  const listed = await read(`${org}/policies?search[name]=A&filter[kind]=sentinel`);
  expect(listed.data[0].attributes).toMatchObject({
    "policy-set-count": 2,
    policy: "source A",
    "source-managed": false,
  });
  const picker = await read(`${org}/policies?filter[available-for-policy-set]=${second}&page[size]=1`);
  expect(picker.meta.pagination["total-count"]).toBe(1);
  expect(picker.data[0].id).toBe(other);
  expect(picker.data[0].attributes).not.toHaveProperty("policy");
  expect(picker.data[0].relationships["policy-sets"].data).toEqual([setRef(first)]);
  expect((await request(links(first), "DELETE", [ref(legacy)])).status).toBe(204);
  expect((await read(`/policies/${legacy}`)).data.relationships["policy-sets"].data).toEqual([setRef(second)]);
  expect((await request(setPath(first), "DELETE")).status).toBe(204);
  for (const policyId of [legacy, other]) {
    const row = await db.query.policies.findFirst({ where: eq(policies.id, policyId) });
    expect(row).toMatchObject({ orgId: id, policySetId: null });
  }
});

test("invalid or unauthorized multi-set requests never partly create, attach or detach", async () => {
  const { id, org, first, second, request, read } = await fixture();
  const foreign = await fixture();
  await db.insert(policySets).values([
    { id: `opa-${id}`, orgId: id, name: "opa", kind: "opa" },
    { id: `vcs-${id}`, orgId: id, name: "vcs", vcsRepo: { identifier: "demo/repo" } },
    { id: `tf-${id}`, orgId: id, name: "native", kind: "tfpolicy" },
  ]);
  await db.insert(policySetVersions).values({ id, policySetId: second, status: "pending" });
  for (const invalid of [
    setRef(foreign.first),
    setRef(second),
    setRef(`opa-${id}`),
    setRef(`vcs-${id}`),
    setRef(`tf-${id}`),
    ref(first),
    null,
  ]) {
    const res = await request(`${org}/policies`, "POST", {
      type: "policies",
      attributes: { name: "Should not exist" },
      relationships: { "policy-sets": { data: [setRef(first), invalid] } },
    });
    expect(res.status).toBe(422);
  }
  expect((await read(`${org}/policies`)).data).toEqual([]);
  const generated = await request(`${setPath(first)}/policies`, "POST", {
    type: "policies",
    attributes: { name: "nested" },
  });
  const policyId = (await generated.json()).data.id;
  expect((await request(links(second), "POST", [ref(policyId)])).status).toBe(422);
  expect(
    (await request(`${setPath(second)}/policies`, "POST", { type: "policies", attributes: { name: "bad" } })).status,
  ).toBe(422);
  expect((await request(`${org}/policies?filter[available-for-policy-set]=${foreign.first}`)).status).toBe(404);
  expect((await request(links(first), "DELETE", [ref(policyId), ref("missing")])).status).toBe(422);
  const reader = `reader-${id}`;
  await db.insert(apiTokens).values({
    id: reader,
    orgId: id,
    token: hashAuthenticationToken(reader),
    scopes: JSON.stringify({ version: 1, orgs: [id], permissions: { "policies:read": true } }),
  });
  expect((await request(links(first), "DELETE", [ref(policyId)], reader)).status).toBe(404);
  expect((await read(setPath(first))).data.relationships.policies.data).toEqual([ref(policyId)]);
  expect((await request(setPath(first), "DELETE")).status).toBe(204);
  expect((await read(`/policies/${policyId}`)).data.attributes["policy-set-count"]).toBe(0);
});

test("a concurrent attachment cannot mix policy kinds or versioned source", async () => {
  const { id, first, second, request } = await fixture();
  await db.insert(policies).values({ id, orgId: id, name: "concurrent" });
  for (const [target, method] of [
    [first, "PATCH"],
    [second, "POST"],
  ] as const) {
    const [attached, changed] = await Promise.all([
      request(links(target), "POST", [ref(id)]),
      method === "PATCH"
        ? request(setPath(target), "PATCH", { attributes: { kind: "opa" } })
        : request(`${setPath(target)}/versions`, "POST"),
    ]);
    expect([attached.status, changed.status]).toEqual(
      attached.status === 204 ? [204, 422] : [422, method === "PATCH" ? 200 : 201],
    );
    const linked = await db.query.policySetPolicies.findMany({ where: eq(policySetPolicies.policySetId, target) });
    expect(linked.length).toBe(attached.status === 204 ? 1 : 0);
  }
});

test("corrupt cross-organization links do not expose source or silently skip checks", async () => {
  const { id, first, read } = await fixture();
  const foreign = await fixture();
  await db.insert(policies).values({ id: foreign.id, orgId: foreign.id, name: "private", source: "secret" });
  await db.insert(policySetPolicies).values({ id, policySetId: first, policyId: foreign.id });
  expect((await read(setPath(first))).data.relationships.policies.data).toEqual([]);
  expect((await read(`${setPath(first)}/policies`)).data).toEqual([]);
  expect((await foreign.read(`/policies/${foreign.id}`)).data.relationships["policy-sets"].data).toEqual([]);
  expect(policiesForSets(db, [first], id)).rejects.toThrow("Invalid policy set membership");
});

test("historical policy checks never infer the most permissive set for a shared policy", async () => {
  const { id, first, second, read, request } = await fixture();
  await db.insert(workspaces).values({ id, orgId: id, name: "history" });
  await db.insert(runs).values({ id, workspaceId: id, status: "policy_soft_failed", createdAt: Date.now() });
  await db.insert(policies).values({ id, policySetId: first, name: "legacy", enforcementLevel: "hard-mandatory" });
  await db.insert(policySetPolicies).values({ id, policySetId: second, policyId: id });
  await db.insert(policyChecks).values([
    { id, runId: id, policyId: id, status: "failed" },
    { id: `explicit-${id}`, runId: id, policyId: id, policySetId: first, status: "failed" },
  ]);
  const checks = (await read(`/runs/${id}/policy-checks`)).data;
  expect(checks).toHaveLength(2);
  for (const check of checks) {
    const detail = (await read(`/policy-checks/${check.id}`)).data;
    expect(detail.attributes.actions["is-overridable"]).toBe(check.id !== id);
    expect(check.attributes.actions).toEqual(detail.attributes.actions);
  }
  const deleted = `deleted-${id}`;
  await db.insert(policyChecks).values({
    id: deleted,
    runId: id,
    policyId: id,
    policySetId: second,
    status: "failed",
    result: { policyEvaluationId: "completed" },
  });
  expect((await request(setPath(second), "DELETE")).status).toBe(204);
  expect((await read(`/policy-checks/${deleted}`)).data.attributes.actions["is-overridable"]).toBe(false);
  expect((await read(`/policy-checks/${id}`)).data.attributes.actions["is-overridable"]).toBe(true);
});
