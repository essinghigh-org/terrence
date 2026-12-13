import { describe, expect, it } from "bun:test";
import {
  applyResource,
  orgMembershipResource,
  planResource,
  projectTagBindingResource,
  stateVersionResource,
  tokenResource,
  userResource,
  variableSetVariableResource,
  workspaceVariableResource,
} from "../../src/lib/response";
import { authorizedRunCapability, authorizedStateAccess } from "../../src/lib/authorized-resources";

describe("userResource", () => {
  it("links the user to their tokens and exposes user permissions and account flags", () => {
    const profile = userResource({ id: "user-1", username: "alice", email: "alice@example.com", isSiteAdmin: true });
    expect(profile).toMatchObject({
      id: "user-1",
      type: "users",
      attributes: {
        username: "alice",
        email: "alice@example.com",
        "is-site-admin": true,
        "must-change-password": false,
        "auth-method": "password",
        "v2-only": false,
        "is-service-account": false,
        permissions: {
          "can-create-organizations": true,
          "can-change-email": true,
          "can-change-username": true,
        },
      },
      links: { self: "/api/v2/users/user-1" },
      relationships: {
        "authentication-tokens": { links: { related: "/api/v2/users/user-1/authentication-tokens" } },
        "authenticated-resource": { data: { id: "user-1", type: "users" } },
      },
    });
  });

  it("defaults to a non-admin account and honors a required password change", () => {
    const user = { id: "user-2", username: "bob" };
    expect(userResource(user).attributes).toMatchObject({
      "is-site-admin": false,
      "must-change-password": false,
      email: null,
    });
    expect(userResource({ ...user, mustChangePassword: true }).attributes["must-change-password"]).toBe(true);
  });

  it("identifies team and organization service accounts and denies personal permissions", () => {
    for (const [id, resource] of [
      ["service-user-team-1", { id: "team-1", type: "teams" }],
      ["service-user-org-1", { id: "acme", type: "organizations" }],
    ] as const) {
      const profile = userResource({ id, username: "acme-service-user" }, resource);
      expect(profile.id).toBe(id);
      expect(profile.relationships["authenticated-resource"].data).toEqual(resource);
      expect(profile.attributes["is-service-account"]).toBe(true);
      expect(profile.attributes.permissions).toEqual({
        "can-create-organizations": false,
        "can-change-email": false,
        "can-change-username": false,
      });
    }
  });

  it("proxies normalized email avatars and shares a fallback for empty or missing emails", () => {
    const avatar = (email: string | null) =>
      userResource({ id: "user-1", username: "alice", email }).attributes["avatar-url"];
    const populated = avatar("alice@example.com");
    const fallback = avatar(null);
    expect(populated).toMatch(/^\/api\/v2\/avatars\/[0-9a-f]{64}$/);
    expect(fallback).toMatch(/^\/api\/v2\/avatars\/[0-9a-f]{64}$/);
    expect(avatar(" ALICE@EXAMPLE.COM ")).toBe(populated);
    expect(avatar("")).toBe(fallback);
    expect(avatar("  ")).toBe(fallback);
    expect(fallback).not.toBe(populated);
  });
});

describe("JSON:API resource identity", () => {
  // Regression: 6d4a9d4
  it("links to the token record and returns its raw secret only on issuance", () => {
    const token = {
      id: "token-1",
      userId: "user-1",
      orgId: null,
      teamId: null,
      legacy: false,
      description: null,
      scopes: null,
      tokenType: "",
      createdAt: 0,
      expiresAt: null,
      lastUsedAt: null,
      token: "stored-marker",
      _rawToken: "issued-marker",
    };
    const issued = tokenResource(token, true);
    expect(issued).toMatchObject({
      id: "token-1",
      type: "authentication-tokens",
      links: { self: "/api/v2/authentication-tokens/token-1" },
      attributes: { token: token._rawToken },
      relationships: { "created-by": { data: { id: "user-1", type: "users" } } },
    });
    expect(JSON.stringify(issued)).not.toContain(token.token);
    for (const [owner, creator] of [
      [
        { userId: "user-1", teamId: null },
        { id: "user-1", type: "users" },
      ],
      [{ userId: null, teamId: "team-1" }, null],
    ] as const) {
      const listed = tokenResource({ ...token, ...owner });
      expect(listed).toMatchObject({
        links: { self: "/api/v2/authentication-tokens/token-1" },
        attributes: { token: null },
        relationships: { "created-by": { data: creator } },
      });
      expect(JSON.stringify(listed)).not.toContain(token.token);
      expect(JSON.stringify(listed)).not.toContain(token._rawToken);
    }
  });

  // Regression: a9ec8da
  it("keeps the joined username independent of optional email and team memberships", async () => {
    const membership = { id: "m-1", userId: "user-1", orgId: "org-1", role: "member" };
    for (const email of ["owner@example.test", null]) {
      const user = { id: membership.userId, username: "alice", email };
      for (const [teams, data] of [
        [[], []],
        [
          ["team-1", "team-2"],
          [
            { id: "team-1", type: "teams" },
            { id: "team-2", type: "teams" },
          ],
        ],
      ] as const) {
        expect(await orgMembershipResource(membership, user, teams)).toMatchObject({
          attributes: { username: "alice", email },
          relationships: {
            user: { data: { id: "user-1", type: "users" } },
            teams: { data },
          },
        });
      }
    }
  });

  // Regression: eb8c58a
  it("links direct and effective bindings to the same project, including valueless tags", () => {
    for (const value of ["production", null]) {
      const tag = { id: "tag-1", projectId: "prj-2", key: "environment", value };
      const direct = projectTagBindingResource(tag);
      expect(direct).toMatchObject({
        id: "tag-1",
        type: "tag-bindings",
        attributes: { key: "environment", value: value ?? "" },
        relationships: { project: { data: { id: "prj-2", type: "projects" } } },
        links: { self: "/api/v2/projects/prj-2/tag-bindings/tag-1" },
      });
      expect(projectTagBindingResource(tag, true)).toEqual({ ...direct, type: "effective-tag-bindings" });
    }
  });
});

describe("run phase resources", () => {
  it("does not issue a log capability without an authorized run context", () => {
    const request = { url: "http://terrence.test/api/v2/runs/run-capability/plan" };
    const run = {
      id: "run-capability",
      status: "planned",
      logToken: "log-secret",
      softDeletedAt: null,
    } as unknown as Parameters<typeof planResource>[0];

    expect((planResource(run, request)["attributes"] as Record<string, unknown>)["log-read-url"]).toBeNull();
    expect(
      (planResource(run, request, authorizedRunCapability(run, "run-read"))["attributes"] as Record<string, unknown>)[
        "log-read-url"
      ],
    ).toMatch(/\/api\/v2\/runs\/run-capability\/plan\/log\/\d+\.[a-f0-9]{64}$/);
  });

  it("only issues state download URLs for matching state-read capability", () => {
    const request = { url: "http://terrence.test/api/v2/state-versions/state-capability" };
    const state = {
      id: "state-capability",
      workspaceId: "workspace-capability",
      serial: 1,
      status: "finalized",
      intermediate: false,
      statePayload: '{"version":4,"serial":1,"lineage":"lineage"}',
      jsonState: '{"version":4,"serial":1,"lineage":"lineage"}',
      jsonStateOutputs: null,
      createdAt: Date.now(),
      vcsCommitSha: null,
      vcsCommitUrl: null,
      createdBy: null,
      runId: null,
    } as unknown as Parameters<typeof stateVersionResource>[0];

    const withoutCapability = stateVersionResource(state, request)["attributes"] as Record<string, unknown>;
    const runRead = stateVersionResource(
      state,
      request,
      false,
      undefined,
      authorizedStateAccess("workspace-capability", "state-outputs"),
    )["attributes"] as Record<string, unknown>;
    const stateRead = stateVersionResource(
      state,
      request,
      false,
      undefined,
      authorizedStateAccess("workspace-capability", "state-read"),
    )["attributes"] as Record<string, unknown>;
    const wrongWorkspace = stateVersionResource(
      state,
      request,
      false,
      undefined,
      authorizedStateAccess("other-workspace", "state-read"),
    )["attributes"] as Record<string, unknown>;

    expect(withoutCapability["hosted-state-download-url"]).toBeNull();
    expect(runRead["hosted-state-download-url"]).toBeNull();
    expect(wrongWorkspace["hosted-state-download-url"]).toBeNull();
    expect(stateRead["hosted-state-download-url"]).toMatch(/\/api\/v2\/state-versions\/state-capability\/download\?/);
  });

  it("keeps resource counts unknown until a phase reports them", () => {
    const request = { url: "http://terrence.test/api/v2/runs/run-pending/plan" };
    const pending = {
      id: "run-pending",
      status: "pending",
      planResourceAdditions: null,
      planResourceChanges: null,
      planResourceDestructions: null,
      applyResourceAdditions: null,
      applyResourceChanges: null,
      applyResourceDestructions: null,
    } as unknown as Parameters<typeof planResource>[0];
    const finished = {
      ...pending,
      id: "run-finished",
      status: "applied",
      planResourceAdditions: 0,
      planResourceChanges: 0,
      planResourceDestructions: 0,
      applyResourceAdditions: 0,
      applyResourceChanges: 0,
      applyResourceDestructions: 0,
    } as unknown as Parameters<typeof planResource>[0];

    const pendingPlan = planResource(pending, request)["attributes"] as Record<string, unknown>;
    const pendingApply = applyResource(pending, request)["attributes"] as Record<string, unknown>;
    const finishedPlan = planResource(finished, request)["attributes"] as Record<string, unknown>;
    const finishedApply = applyResource(finished, request)["attributes"] as Record<string, unknown>;
    expect(pendingPlan["resource-additions"]).toBeNull();
    expect(pendingApply["resource-additions"]).toBeNull();
    expect(finishedPlan["resource-additions"]).toBe(0);
    expect(finishedApply["resource-additions"]).toBe(0);
  });

  it("attributes terminal failures to the phase that actually started", () => {
    const request = { url: "http://terrence.test/api/v2/runs/run-phase/plan" };
    const failedPlan = {
      id: "run-plan-failed",
      status: "errored",
      statusTimestamps: {
        "planning-at": "2026-07-29T09:00:00.000Z",
        "errored-at": "2026-07-29T09:00:01.000Z",
      },
    } as unknown as Parameters<typeof planResource>[0];
    const failedApply = {
      id: "run-apply-failed",
      status: "errored",
      statusTimestamps: {
        "planning-at": "2026-07-29T09:00:00.000Z",
        "planned-at": "2026-07-29T09:00:01.000Z",
        "applying-at": "2026-07-29T09:00:02.000Z",
        "errored-at": "2026-07-29T09:00:03.000Z",
      },
    } as unknown as Parameters<typeof planResource>[0];

    expect((planResource(failedPlan, request)["attributes"] as Record<string, unknown>)["status"]).toBe("errored");
    expect((applyResource(failedPlan, request)["attributes"] as Record<string, unknown>)["status"]).toBe("pending");
    expect((planResource(failedApply, request)["attributes"] as Record<string, unknown>)["status"]).toBe("finished");
    expect((applyResource(failedApply, request)["attributes"] as Record<string, unknown>)["status"]).toBe("errored");
  });
});

describe("variable resources", () => {
  // Regression: 1d2eda8
  it("binds each variable to its owning collection while preserving value masking", () => {
    for (const sensitive of [false, true]) {
      const value = "variable-value-marker";
      const fields = {
        id: "var-1",
        key: "REGION",
        value,
        sensitive,
        hcl: false,
        category: "terraform",
        description: null,
      };
      const shared = { id: "var-1", type: "vars", attributes: { sensitive, value: sensitive ? null : value } };
      const setVariable = variableSetVariableResource({ ...fields, variableSetId: "varset-2" });
      const workspaceVariable = workspaceVariableResource({ ...fields, workspaceId: "ws-3", valueEncrypted: null });
      expect(setVariable).toMatchObject({
        ...shared,
        relationships: { varset: { data: { id: "varset-2", type: "varsets" } } },
        links: { self: "/api/v2/varsets/varset-2/relationships/vars/var-1" },
      });
      expect(workspaceVariable).toMatchObject({
        ...shared,
        relationships: { workspace: { data: { id: "ws-3", type: "workspaces" } } },
        links: { self: "/api/v2/workspaces/ws-3/vars/var-1" },
      });
      if (sensitive) expect(JSON.stringify([setVariable, workspaceVariable])).not.toContain(value);
    }
  });
});
