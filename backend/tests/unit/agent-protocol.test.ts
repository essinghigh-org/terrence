import { describe, expect, test } from "bun:test";
import { throws } from "node:assert/strict";
import {
  AGENT_PROTOCOL_VERSION,
  NATIVE_AGENT_CAPABILITY,
  LEGACY_AGENT_CAPABILITIES,
  AgentProtocolNegotiationError,
  agentSupportsPhase,
  negotiateAgentProtocol,
  parseAgentProtocolOffer,
} from "../../src/lib/agent-protocol";

const headers = (values: Record<string, string>): { get(name: string): string | null } => ({
  get(name: string): string | null {
    return values[name.toLowerCase()] ?? null;
  },
});

describe("agent protocol compatibility contract", () => {
  test("keeps an old agent on the legacy v1 capability set", () => {
    const offer = parseAgentProtocolOffer({ name: "old-agent" }, headers({}));
    const negotiated = negotiateAgentProtocol(offer);
    expect(negotiated.version).toBe(AGENT_PROTOCOL_VERSION);
    expect(negotiated.legacy).toBe(true);
    expect(negotiated.capabilities).toEqual(LEGACY_AGENT_CAPABILITIES);
    expect(negotiated.unsupportedCapabilities).toEqual([]);
    expect(negotiated.capabilities).not.toContain(NATIVE_AGENT_CAPABILITY);
  });

  test("pins the immutable pre-negotiation baseline independently of future features", () => {
    expect(LEGACY_AGENT_CAPABILITIES).toEqual([
      "operation.plan",
      "operation.apply",
      "operation.policy",
      "operation.assessment",
      "operation.stack",
      "operation.source-bundle",
      "operation.test",
      "artifact.configuration",
      "artifact.filesystem",
      "artifact.log",
      "artifact.plan-json",
      "artifact.state-json",
      "artifact.atomic-upload",
      "lease.heartbeat",
      "lease.fencing",
      "cancellation",
      "state.publication",
    ]);
    expect(Object.isFrozen(LEGACY_AGENT_CAPABILITIES)).toBe(true);
    const offer = parseAgentProtocolOffer({ protocol_version: "1" }, headers({}));
    expect(offer.capabilities).toEqual(LEGACY_AGENT_CAPABILITIES);
    expect(offer.capabilities).not.toBe(LEGACY_AGENT_CAPABILITIES);
  });

  test("selects v1 from a multi-version offer and ignores an unknown future capability", () => {
    const offer = parseAgentProtocolOffer(
      {
        protocol_versions: ["2", "1"],
        capabilities: ["operation.plan", "future.artifact.v2"],
      },
      headers({}),
    );
    const negotiated = negotiateAgentProtocol(offer);
    expect(negotiated.version).toBe("1");
    expect(negotiated.capabilities).toEqual(["operation.plan"]);
    expect(negotiated.unsupportedCapabilities).toEqual(["future.artifact.v2"]);
  });

  test("negotiates native policy execution only with an explicit offer", () => {
    const offered = parseAgentProtocolOffer(
      {
        protocol_version: "1",
        capabilities: [NATIVE_AGENT_CAPABILITY],
        required_capabilities: [NATIVE_AGENT_CAPABILITY],
      },
      headers({}),
    );
    expect(negotiateAgentProtocol(offered).capabilities).toEqual([NATIVE_AGENT_CAPABILITY]);
  });

  test("rejects an unknown required capability with a typed protocol error", () => {
    const offer = parseAgentProtocolOffer(
      {
        protocol_version: "1",
        capabilities: ["operation.plan"],
        required_capabilities: ["future.artifact.v2"],
      },
      headers({}),
    );
    throws(
      () => negotiateAgentProtocol(offer),
      (error: unknown) => {
        expect(error).toBeInstanceOf(AgentProtocolNegotiationError);
        expect(error).toMatchObject({
          status: 422,
          code: "unsupported-capability",
          capabilities: ["future.artifact.v2"],
        });
        return true;
      },
    );
  });

  test("rejects an old server-incompatible future-only version", () => {
    const offer = parseAgentProtocolOffer({ protocol_version: "2" }, headers({}));
    expect(() => negotiateAgentProtocol(offer)).toThrow(/No compatible agent protocol version/);
  });

  test("requires the negotiated lease and artifact contract before dispatch", () => {
    expect(agentSupportsPhase({ capabilities: ["operation.plan"] }, "plan")).toBe(false);
    expect(agentSupportsPhase({ capabilities: [...LEGACY_AGENT_CAPABILITIES] }, "plan")).toBe(true);
    expect(agentSupportsPhase({ capabilities: ["operation.apply", "artifact.configuration"] }, "apply")).toBe(false);
  });
});
