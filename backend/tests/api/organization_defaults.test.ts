import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { eq } from "drizzle-orm";
import { app } from "../../src/app";
import { db } from "../../src/db";
import { apiTokens, organizationMemberships, organizations, users } from "../../src/db/schema";

/**
 * ORG-010: Organization creation/update validation & defaults — field-by-field.
 *
 * Pins the substantive reference-format-compatible defaults that Terrence applies on create
 * (src/routes/organizations.ts:148) and the update-preservation behavior on
 * PATCH (organizations.ts:534). A refactor that silently flips a default or
 * forgets to preserve a field on update will be caught here.
 */
describe("Organization create/update defaults (ORG-010)", () => {
  const suffix = crypto.randomUUID();
  const userId = `usr-${suffix}`;
  const token = `token-${suffix}`;
  const user = `owner-${suffix}`;

  const request = (path: string, method = "GET", body?: unknown) =>
    app.handle(
      new Request(`http://terrence.test${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  beforeAll(async () => {
    await db.insert(users).values({ id: userId, username: user, passwordHash: "unused" });
    await db.insert(apiTokens).values({ id: `tok-${suffix}`, token: hashAuthenticationToken(token), userId });
  });

  const prefix = `${user}-`;

  afterAll(async () => {
    await db.delete(organizationMemberships).where(eq(organizationMemberships.userId, userId));
    // Clean up all orgs created in this run by name.
    for (const name of ["defaults", "update", "badbin", "badmode", "agent", "badpool", "foreign"]) {
      await db.delete(organizations).where(eq(organizations.name, `${prefix}${name}`));
    }
    await db.delete(apiTokens).where(eq(apiTokens.token, token));
    await db.delete(users).where(eq(users.id, userId));
  });

  it("applies reference-format-compatible defaults on creation with a minimal body", async () => {
    const res = await request("/api/v2/organizations", "POST", {
      data: { type: "organizations", attributes: { name: `${prefix}defaults` } },
    });
    expect(res.status).toBe(201);
    const attrs = (await res.json()).data.attributes;

    // Defaults that must be present on a bare create.
    expect(attrs["default-iac-binary"]).toBe("terraform");
    expect(attrs["default-terraform-version"]).toBe("latest");
    expect(attrs["default-execution-mode"]).toBe("remote");
    expect(attrs["collaborator-auth-policy"]).toBe("password");
    expect(attrs["user-tokens-enabled"]).toBe(true);
    expect(attrs["allow-force-delete-workspaces"]).toBe(true);
    expect(attrs["cost-estimation-enabled"]).toBe(false);
    expect(attrs["stacks-enabled"]).toBe(false);
    expect(attrs["show-pre-releases"]).toBe(false);
    expect(attrs["session-timeout"]).toBe(null);
    expect(attrs["session-remember"]).toBe(null);
    expect(attrs["assessments-enforced"]).toBe(false);
    expect(attrs["aggregated-commit-status-enabled"]).toBe(true);
    expect(attrs["send-passing-statuses-for-untriggered-speculative-plans"]).toBe(false);
    expect(attrs["speculative-plan-management-enabled"]).toBe(true);
  });

  it("preserves unset fields on PATCH (no data loss / no silent flips)", async () => {
    const orgName = `${prefix}update`;
    // Create with known values.
    const created = await request("/api/v2/organizations", "POST", {
      data: {
        type: "organizations",
        attributes: {
          name: orgName,
          email: "before@homelab.local",
          "default-iac-binary": "tofu",
          "default-terraform-version": "1.9.0",
          "default-execution-mode": "local",
        },
      },
    });
    expect(created.status).toBe(201);

    const projects = await request(`/api/v2/organizations/${orgName}/projects`);
    expect((await projects.json()).data[0].attributes).toMatchObject({
      "is-default": true,
      "default-execution-mode": "local",
    });
    // PATCH only the email — everything else must be preserved.
    const patched = await request(`/api/v2/organizations/${orgName}`, "PATCH", {
      data: {
        type: "organizations",
        attributes: { email: "after@homelab.local" },
      },
    });
    expect(patched.status).toBe(200);
    const attrs = (await patched.json()).data.attributes;
    expect(attrs.email).toBe("after@homelab.local");
    // Preserved, not reset to defaults.
    expect(attrs["default-iac-binary"]).toBe("tofu");
    expect(attrs["default-terraform-version"]).toBe("1.9.0");
    expect(attrs["default-execution-mode"]).toBe("local");
    expect(attrs["collaborator-auth-policy"]).toBe("password");
    expect(attrs["user-tokens-enabled"]).toBe(true);
    expect(attrs["allow-force-delete-workspaces"]).toBe(true);
    expect(attrs["aggregated-commit-status-enabled"]).toBe(true);
  });

  async function organizationWithPool(name: string) {
    const endpoint = `/api/v2/organizations/${name}`;
    const created = await request("/api/v2/organizations", "POST", {
      data: { type: "organizations", attributes: { name } },
    });
    expect(created.status).toBe(201);
    const pool = await request(`${endpoint}/agent-pools`, "POST", {
      data: { type: "agent-pools", attributes: { name: "default-pool" } },
    });
    expect(pool.status).toBe(201);
    return { endpoint, id: (await pool.json()).data.id as string };
  }

  async function expectDefaults(response: Response, mode: string, poolId: string | null) {
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.attributes["default-execution-mode"]).toBe(mode);
    expect(data.relationships["default-agent-pool"].data).toEqual(
      poolId === null ? null : { type: "agent-pools", id: poolId },
    );
  }

  it("assigns the provider's default agent pool and clears it on a mode-only reset", async () => {
    const { endpoint, id } = await organizationWithPool(`${prefix}agent`);
    const assigned = await request(endpoint, "PATCH", {
      data: {
        type: "organizations",
        attributes: { "default-execution-mode": "agent" },
        relationships: { "default-agent-pool": { data: { type: "agent-pools", id } } },
      },
    });
    await expectDefaults(assigned, "agent", id);
    await expectDefaults(await request(endpoint), "agent", id);
    const unrelated = await request(endpoint, "PATCH", {
      data: { type: "organizations", attributes: { email: "agent@homelab.local" } },
    });
    await expectDefaults(unrelated, "agent", id);
    const reset = await request(endpoint, "PATCH", {
      data: { type: "organizations", attributes: { "default-execution-mode": "remote" } },
    });
    await expectDefaults(reset, "remote", null);
    await expectDefaults(await request(endpoint), "remote", null);

    const legacy = await request(endpoint, "PATCH", {
      data: { type: "organizations", attributes: { "default-execution-mode": "agent", "default-agent-pool-id": id } },
    });
    await expectDefaults(legacy, "agent", id);
    const local = await request(endpoint, "PATCH", {
      data: { type: "organizations", attributes: { "default-execution-mode": "local" } },
    });
    await expectDefaults(local, "local", null);
  });

  it("rejects malformed, foreign or incompatible pool assignments without changing the organization", async () => {
    const { endpoint, id } = await organizationWithPool(`${prefix}badpool`);
    const foreign = await organizationWithPool(`${prefix}foreign`);
    for (const [mode, linkage] of [
      ["agent", { type: "workspaces", id }],
      ["agent", { type: "agent-pools" }],
      ["agent", { type: "agent-pools", id: foreign.id }],
      ["remote", { type: "agent-pools", id }],
    ]) {
      const rejected = await request(endpoint, "PATCH", {
        data: {
          type: "organizations",
          attributes: { "default-execution-mode": mode },
          relationships: { "default-agent-pool": { data: linkage } },
        },
      });
      expect(rejected.status).toBe(422);
    }
    await expectDefaults(await request(endpoint), "remote", null);
  });

  it("rejects an invalid default-iac-binary on create (strict allowlist)", async () => {
    const badBinary = await request("/api/v2/organizations", "POST", {
      data: { type: "organizations", attributes: { name: `${prefix}badbin`, "default-iac-binary": "opentofu" } },
    });
    expect(badBinary.status).toBe(422);
  });

  it("rejects an explicitly-supplied invalid default-execution-mode (the reference format parity)", async () => {
    // the reference format returns 422 for unsupported execution modes. Terrence now validates
    // the mode before applying the "remote" default, so "serverless" is rejected
    // rather than silently coerced.
    const badMode = await request("/api/v2/organizations", "POST", {
      data: { type: "organizations", attributes: { name: `${prefix}badmode`, "default-execution-mode": "serverless" } },
    });
    expect(badMode.status).toBe(422);
  });
});
