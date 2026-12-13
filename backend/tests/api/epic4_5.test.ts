import { afterEach, beforeEach, expect, test } from "bun:test";
import { db } from "../../src/db";
import { configurationVersions, runs, stateVersions, workspaces } from "../../src/db/schema";
import { mintRunToken } from "../../src/lib/run-token";
import {
  cleanupSeed,
  expectCollection,
  expectErrorResponse,
  expectNoContent,
  expectSuccessResponse,
  jsonHeaders,
  persistSeed,
  request,
  seedOrg,
} from "./compat_contract_helpers";

const seed = seedOrg("workspace-links");
const headers = jsonHeaders(seed.token);
const workspaceId = `ws-${seed.suffix}`;
const workspace = `/api/v2/workspaces/${workspaceId}`;
const state = (serial: number, ageInDays = 0) => ({
  id: `sv-${serial}-${seed.suffix}`,
  workspaceId,
  serial,
  status: "finalized",
  createdAt: Date.now() - ageInDays * 86_400_000,
  statePayload: JSON.stringify({ version: 4, serial, lineage: seed.suffix, outputs: {}, resources: [] }),
});

beforeEach(async () => {
  await persistSeed(seed);
  await db.insert(workspaces).values({ id: workspaceId, name: "network", orgId: seed.orgId, globalRemoteState: false });
});
afterEach(() => cleanupSeed(seed));

test("changing the consumer list grants and revokes an active run's access to remote state", async () => {
  const app = { id: `ws-app-${seed.suffix}`, type: "workspaces" };
  const logs = { id: `ws-logs-${seed.suffix}`, type: "workspaces" };
  await db.insert(workspaces).values([
    { id: app.id, name: "app", orgId: seed.orgId },
    { id: logs.id, name: "logs", orgId: seed.orgId },
  ]);
  await db.insert(stateVersions).values(state(1));
  const run = `run-${seed.suffix}`;
  await db.insert(runs).values({ id: run, workspaceId: app.id, status: "planning", createdAt: Date.now() });
  const token = await mintRunToken(run, app.id, seed.orgId);
  const read = () => request(`${workspace}/current-state-version`, { headers: jsonHeaders(token) });
  const path = `${workspace}/relationships/remote-state-consumers`;
  const change = async (method: string, data: readonly (typeof app)[]) =>
    expectNoContent(await request(path, { method, headers, body: JSON.stringify({ data }) }));
  const consumers = async () => {
    const response = await request(path, { headers });
    expect(response.status).toBe(200);
    return (await response.json()).data;
  };

  await expectErrorResponse(await read(), 404);
  await change("POST", [app]);
  expect((await expectSuccessResponse(await read(), 200, "state-versions")).attributes["serial"]).toBe(1);
  await change("PATCH", [logs]);
  expect(await consumers()).toEqual([logs]);
  await expectErrorResponse(await read(), 404);
  await change("POST", [app]);
  expect(await consumers()).toEqual(expect.arrayContaining([app, logs]));
  await change("DELETE", [logs]);
  expect(await consumers()).toEqual([app]);
  await change("PATCH", []);
  expect(await consumers()).toEqual([]);
  await expectErrorResponse(await read(), 404);
});

test("switching between count and age retention preserves the right state history", async () => {
  const path = `${workspace}/relationships/data-retention-policy`;
  const age = "data-retention-policy-delete-olders";
  const noAge = "data-retention-policy-dont-deletes";
  const save = async (type: string, attributes: object, status = 200) =>
    expectSuccessResponse(
      await request(path, { method: "POST", headers, body: JSON.stringify({ data: { type, attributes } }) }),
      status,
      type,
    );
  const retained = async () => {
    const response = await request(`${workspace}/state-versions`, { headers });
    expect(response.status).toBe(200);
    return expectCollection(await response.json(), "state-versions")
      .filter(({ attributes }) => attributes["status"] === "finalized")
      .map(({ attributes }) => attributes["serial"]);
  };
  await save(age, { "state-versions-count": 2, "delete-older-than-n-days": 30 }, 201);
  await db.insert(stateVersions).values([state(1, 15), state(2, 13), state(3, 7), state(4)]);
  // Both null and zero clear the count limit. Omitting the field preserves it.
  await save(age, { "state-versions-count": null, "delete-older-than-n-days": 14 });
  expect(await retained()).toEqual([4, 3, 2]);
  const countOnly = await save(noAge, { "state-versions-count": 2, "delete-older-than-n-days": null });
  expect(countOnly.attributes["delete-older-than-n-days"]).toBeNull();
  expect(await retained()).toEqual([4, 3]);
  await db.insert(stateVersions).values(state(5));
  await save(age, { "delete-older-than-n-days": 14 });
  expect(await retained()).toEqual([5, 4]);
  await db.insert(stateVersions).values(state(6));
  await save(noAge, { "state-versions-count": 0, "delete-older-than-n-days": null });
  // An unlimited override must still shield the workspace from organization cleanup.
  const org = `/api/v2/organizations/${seed.orgName}/relationships/data-retention-policy`;
  const body = JSON.stringify({ data: { type: noAge, attributes: { "state-versions-count": 1 } } });
  await expectSuccessResponse(await request(org, { method: "POST", headers, body }), 201, noAge);
  expect(await retained()).toEqual([6, 5, 4]);
  await expectNoContent(await request(path, { method: "DELETE", headers }));
  await expectErrorResponse(await request(path, { headers }), 404);
  expect((await request(`${workspace}/actions/gc`, { method: "POST", headers })).status).toBe(200);
  expect(await retained()).toEqual([6]);
});

test("a VCS configuration links to its commit and pull request metadata", async () => {
  const id = `cv-${seed.suffix}`;
  const commitSha = "243df047f5637cf77c6cc32698c75cc0615b2264";
  await db.insert(configurationVersions).values({
    id,
    workspaceId,
    status: "uploaded",
    source: "github",
    speculative: true,
    ingressAttributes: { commitSha, branch: "feature/dns", senderUsername: "octocat", pullRequestNumber: 42 },
  });
  const path = `/api/v2/configuration-versions/${id}`;
  const version = await expectSuccessResponse(await request(path, { headers }), 200, "configuration-versions");
  const related = `${path}/ingress-attributes`;
  const type = "ingress-attributes";
  expect(version.relationships?.[type]).toEqual({ data: { id, type }, links: { related } });
  expect(await expectSuccessResponse(await request(related, { headers }), 200, type)).toMatchObject({
    id,
    attributes: {
      "commit-sha": commitSha,
      branch: "feature/dns",
      "sender-username": "octocat",
      "pull-request-number": 42,
    },
  });
});
