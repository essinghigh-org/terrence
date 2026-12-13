import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { agentPoolTokens, agentPools, agents, organizations } from "../../src/db/schema";
import { deleteOrganization } from "../../src/lib/lifecycle";
import { hashAuthenticationToken } from "../../src/lib/token-service";
import { request } from "./compat_contract_helpers";

test("registration stores negotiated capabilities and rejects incompatible offers before creating an agent", async () => {
  const discovery = await request("/api/agent/protocol");
  expect(discovery.status).toBe(200);
  expect(discovery.headers.get("tfc-agent-protocol-version")).toBe("1");
  const description = await discovery.json();
  expect(description.protocol_version).toBe("1");
  expect(description.capabilities).toContain("artifact.atomic-upload");
  expect(description.capabilities).toContain("lease.fencing");

  const id = crypto.randomUUID();
  const token = `agent-protocol-${id}`;
  const register = (offer: Record<string, unknown>) =>
    request("/api/agent/register", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "tfc-agent-version": "0.9.0" },
      body: JSON.stringify(offer),
    });

  await db.insert(organizations).values({ id, name: id });
  try {
    await db.insert(agentPools).values({ id, orgId: id, name: "pool" });
    await db.insert(agentPoolTokens).values({ id, agentPoolId: id, token: hashAuthenticationToken(token) });
    const capabilities = ["operation.plan", "artifact.plan-json"];
    const response = await register({
      name: "negotiated-agent",
      protocol_versions: ["2", "1"],
      capabilities: [...capabilities, "future.artifact.v2"],
    });
    expect(response.status).toBe(200);
    const registration = await response.json();
    expect(registration.protocol_version).toBe("1");
    expect(registration.unsupported_capabilities).toEqual(["future.artifact.v2"]);

    for (const [offer, status, code] of [
      [
        { name: "required-future", protocol_version: "1", required_capabilities: ["future.artifact.v2"] },
        422,
        "unsupported-capability",
      ],
      [{ name: "future-only", protocol_version: "2" }, 406, "unsupported-version"],
    ] as const) {
      const rejected = await register(offer);
      expect(rejected.status).toBe(status);
      expect((await rejected.json()).errors[0].code).toBe(code);
    }

    const registered = await db.query.agents.findMany({
      where: eq(agents.agentPoolId, id),
      columns: { id: true, version: true, capabilities: true },
    });
    expect(registered).toEqual([{ id: registration.id, version: "0.9.0", capabilities }]);
  } finally {
    await deleteOrganization(id);
  }
});
