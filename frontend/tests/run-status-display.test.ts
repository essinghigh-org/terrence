import { expect, test } from "bun:test";
import { formatRunStatus, formatRunStatusForUi } from "../src/lib/run-labels";
import { resolveRunDisplay } from "../src/lib/run-status";

test("an interrupted apply retains its stage and execution timestamps after the worker disconnects", () => {
  const stamps = {
    "planning-at": "2026-09-05T10:00:00Z",
    "planned-at": "2026-09-05T10:05:00Z",
    "confirmed-at": "2026-09-05T10:30:00Z",
    "applying-at": "2026-09-05T10:31:00Z",
    "unreachable-at": "2026-09-05T10:36:00Z",
  };
  expect(resolveRunDisplay({ status: "unreachable", "status-timestamps": stamps })).toMatchObject({
    stage: "apply",
    outcome: "failed",
    outcomeLabel: "Worker unavailable",
    startedAt: stamps["confirmed-at"],
    finishedAt: stamps["unreachable-at"],
    waitingReason: null,
  });
});

test("queue display names workspace, agent and scheduled blockers", () => {
  expect(resolveRunDisplay({ status: "pending" }).waitingLabel).toBe("Waiting for workspace capacity");
  expect(resolveRunDisplay({ status: "fetching" }).outcome).toBe("running");
  expect(resolveRunDisplay({ status: "fetching" }).waitingReason).toBeNull();
  expect(
    resolveRunDisplay({ status: "plan_queued", "execution-mode": "remote", "position-in-queue": 3 }).waitingLabel,
  ).toBe("Waiting for workspace capacity · position 3");
  expect(resolveRunDisplay({ status: "plan_queued", "execution-mode": "agent" }).waitingLabel).toBe(
    "Waiting for an available agent",
  );
  expect(
    resolveRunDisplay({
      status: "confirmed",
      "status-timestamps": { "scheduled-at": "2030-01-01T12:00:00.000Z" },
    }).waitingLabel,
  ).toBe("Scheduled to start");
});

test("policy rejection and execution failure remain distinct", () => {
  const rejected = resolveRunDisplay({ status: "policy_hard_failed", "status-timestamps": {} });
  expect(rejected.outcome).toBe("failed");
  expect(rejected.outcomeLabel).toBe("Rejected by policy");
  expect(rejected.stageLabel).toBe("Checks");

  const failed = resolveRunDisplay({ status: "errored", "status-timestamps": {} });
  expect(failed.outcome).toBe("failed");
  expect(failed.outcomeLabel).toBe("Execution failed");
});

// Regression: 6e649b4 0bf6a73
test("approval aliases share a label across views and plan-only runs never require approval", () => {
  for (const status of ["planned", "needs_confirmation"]) {
    const approval = resolveRunDisplay({ status });
    expect(approval.waitingLabel).toBe("Needs confirmation");
    expect(approval.waitingLabel).toBe(formatRunStatus(status));
    expect(approval.waitingLabel).toBe(formatRunStatusForUi(status));
    expect(approval.responsible).toContain("authorized reviewer");
    const speculative = resolveRunDisplay({ status, "plan-only": true });
    expect(speculative.waitingLabel).toBeNull();
    expect(speculative.outcome).toBe("succeeded");
  }
  for (const status of ["policy_soft_failed", "policy_override"]) {
    const policy = resolveRunDisplay({ status });
    expect(policy.waitingLabel).toBe("Waiting for a policy decision");
    expect(policy.responsible).toBe("A policy reviewer");
  }
});
