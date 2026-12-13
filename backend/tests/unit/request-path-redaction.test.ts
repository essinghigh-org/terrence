import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { redactPathSecrets } from "../../src/app";

// Issue #609: replayable bearer material in URL paths must never reach log
// sinks verbatim — the never-expiring run log capability token (polled
// repeatedly by the UI) and the invitation accept token.
describe("request path secret redaction (#609)", () => {
  // Regression: e995605
  it("changing a capability or invitation token never changes its logged path", () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.string({ minLength: 1 }),
        fc.constantFrom("", "?tail=1", "#details", "/"),
        (id, raw, suffix) => {
          const token = encodeURIComponent(raw);
          for (const phase of ["plan", "apply"]) {
            const prefix = "/api/v2/runs/" + id + "/" + phase + "/log/";
            expect(redactPathSecrets(prefix + token + suffix)).toBe(prefix + "[REDACTED]" + suffix);
          }
          expect(redactPathSecrets("/api/v2/organization-invitations/" + token + "/accept" + suffix)).toBe(
            "/api/v2/organization-invitations/[REDACTED]/accept" + suffix,
          );
        },
      ),
      { seed: 0x662, numRuns: 128 },
    );
  });

  it("leaves ordinary paths and query strings alone", () => {
    expect(redactPathSecrets("/api/v2/workspaces/ws-1/runs")).toBe("/api/v2/workspaces/ws-1/runs");
    expect(redactPathSecrets("/api/v2/runs/abc123/plan/log")).toBe("/api/v2/runs/abc123/plan/log");
    expect(redactPathSecrets("/healthz")).toBe("/healthz");
    expect(redactPathSecrets("/api/v2/runs/abc123/apply/log/tok?token=abc")).toBe(
      "/api/v2/runs/abc123/apply/log/[REDACTED]?token=abc",
    );
  });
});
