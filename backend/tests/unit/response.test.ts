import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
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
  it("serializes a full user", () => {
    const result = userResource({
      id: "user-abc",
      username: "alice",
      email: "alice@example.com",
      isSiteAdmin: true,
    });
    expect(result.id).toBe("user-abc");
    expect(result.type).toBe("users");
    expect(result.attributes.username).toBe("alice");
    expect(result.attributes.email).toBe("alice@example.com");
    expect(result.attributes["is-site-admin"]).toBeTrue();
    expect(result.attributes["must-change-password"]).toBeFalse();
    expect(result.attributes["auth-method"]).toBe("password");
    expect(result.attributes["v2-only"]).toBeFalse();
    expect(result.attributes["is-service-account"]).toBeFalse();
  });

  it("defaults isSiteAdmin to false when not set", () => {
    const result = userResource({ id: "user-1", username: "bob" });
    expect(result.attributes["is-site-admin"]).toBeFalse();
  });

  it("defaults mustChangePassword to false when not set", () => {
    const result = userResource({ id: "user-1", username: "bob" });
    expect(result.attributes["must-change-password"]).toBeFalse();
  });

  it("sets mustChangePassword when truthy", () => {
    const result = userResource({ id: "user-1", username: "bob", mustChangePassword: true });
    expect(result.attributes["must-change-password"]).toBeTrue();
  });

  it("sets email to null when missing", () => {
    const result = userResource({ id: "user-1", username: "charlie" });
    expect(result.attributes.email).toBeNull();
  });

  it("marks as service account when authenticatedResource is not users", () => {
    const result = userResource({ id: "agent-1", username: "agent" }, { id: "agent-1", type: "agent-pools" });
    expect(result.attributes["is-service-account"]).toBeTrue();
    expect(result.relationships["authenticated-resource"].data).toEqual({
      id: "agent-1",
      type: "agent-pools",
    });
  });

  it("generates a same-origin proxied avatar URL from an email hash", () => {
    const result = userResource({ id: "u-1", username: "x", email: "test@test.com" });
    const avatarUrl = result.attributes["avatar-url"];
    expect(avatarUrl).toMatch(/^\/api\/v2\/avatars\/[0-9a-f]{64}$/);
    expect(avatarUrl).not.toContain("gravatar.com");
  });

  it("falls back to default avatar when email is empty", () => {
    const result = userResource({ id: "user-fallback", username: "y", email: "" });
    const avatarUrl = result.attributes["avatar-url"];
    expect(avatarUrl).toMatch(/^\/api\/v2\/avatars\/[0-9a-f]{64}$/);
    // The default-avatar branch must produce a DIFFERENT key than a
    // populated-email avatar (different upstream URL), so a regression that
    // drops the fallback branch fails this test.
    const populated = userResource({ id: "u-2", username: "z", email: "someone@example.com" });
    expect(avatarUrl).not.toBe(populated.attributes["avatar-url"]);
  });

  it("sets permissions for user type", () => {
    const result = userResource({ id: "u-1", username: "alice", email: null });
    const perms = result.attributes.permissions as Record<string, boolean>;
    expect(perms["can-create-organizations"]).toBeTrue();
    expect(perms["can-change-email"]).toBeTrue();
    expect(perms["can-change-username"]).toBeTrue();
  });

  it("restricts permissions for non-user types", () => {
    const result = userResource({ id: "api-1", username: "api-token" }, { id: "api-1", type: "api-tokens" });
    const perms = result.attributes.permissions as Record<string, boolean>;
    expect(perms["can-create-organizations"]).toBeFalse();
    expect(perms["can-change-email"]).toBeFalse();
    expect(perms["can-change-username"]).toBeFalse();
  });

  it("includes self link", () => {
    const result = userResource({ id: "user-link", username: "link" });
    expect(result.links).toEqual({ self: "/api/v2/users/user-link" });
  });

  it("includes authentication-tokens relationship link", () => {
    const result = userResource({ id: "user-rel", username: "rel" });
    const rel = result.relationships["authentication-tokens"] as Record<string, unknown>;
    expect((rel["links"] as Record<string, string>)["related"]).toBe("/api/v2/users/user-rel/authentication-tokens");
  });
});

describe("JSON:API resource identity", () => {
  // Regression: 6d4a9d4
  it("token links identify only the record and list reads never disclose its secret", () => {
    fc.assert(
      fc.property(fc.uuid(), fc.boolean(), (id, hasCreator) => {
        const token = {
          id,
          userId: hasCreator ? "user-1" : null,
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
        for (const issue of [false, true]) {
          const result = tokenResource(token, issue);
          expect(result).toMatchObject({
            id,
            type: "authentication-tokens",
            links: { self: `/api/v2/authentication-tokens/${id}` },
            attributes: { token: issue ? token._rawToken : null },
          });
          expect(JSON.stringify(result)).not.toContain(token.token);
          if (!issue) expect(JSON.stringify(result)).not.toContain(token._rawToken);
        }
      }),
      { seed: 0x490, numRuns: 24 },
    );
  });

  // Regression: a9ec8da
  it("membership usernames follow the joined user independently of email and team count", async () => {
    const membership = { id: "m-1", userId: "user-1", orgId: "org-1", role: "member" };
    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1 }),
        fc.array(fc.uuid()),
        fc.boolean(),
        async (username, teams, hasEmail) => {
          const user = { id: membership.userId, username, email: hasEmail ? "owner@example.test" : null };
          const resource = await orgMembershipResource(membership, user, teams);
          expect(resource).toMatchObject({
            attributes: { username, email: user.email },
            relationships: { user: { data: { id: user.id, type: "users" } } },
          });
        },
      ),
      { seed: 0x93, numRuns: 16 },
    );
  });

  // Regression: eb8c58a
  it("direct and effective bindings differ only in type for the same project tag", () => {
    fc.assert(
      fc.property(fc.uuid(), fc.uuid(), fc.string(), fc.option(fc.string()), (id, projectId, key, value) => {
        const tag = { id, projectId, key, value };
        const direct = projectTagBindingResource(tag);
        expect(direct).toMatchObject({ id, type: "tag-bindings", attributes: { key, value: value ?? "" } });
        expect(projectTagBindingResource(tag, true)).toEqual({ ...direct, type: "effective-tag-bindings" });
      }),
      { seed: 0x493, numRuns: 48 },
    );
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
    fc.assert(
      fc.property(fc.uuid(), fc.uuid(), fc.boolean(), fc.string(), (id, owner, sensitive, value) => {
        const fields = { id, key: "REGION", value, sensitive, hcl: false, category: "terraform", description: null };
        const shared = { id, type: "vars", attributes: { value: sensitive ? null : value } };
        expect(variableSetVariableResource({ ...fields, variableSetId: owner })).toMatchObject({
          ...shared,
          links: { self: `/api/v2/varsets/${owner}/relationships/vars/${id}` },
        });
        expect(workspaceVariableResource({ ...fields, workspaceId: owner, valueEncrypted: null })).toMatchObject({
          ...shared,
          links: { self: `/api/v2/workspaces/${owner}/vars/${id}` },
        });
      }),
      { seed: 0x446, numRuns: 48 },
    );
  });
});
