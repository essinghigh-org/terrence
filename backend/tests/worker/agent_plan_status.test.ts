import { describe, expect, it } from "bun:test";
import { resolvePlanStatus } from "../../src/lib/agent-jobs";
import { canTransitionRunStatus } from "../../src/lib/run-status";

describe("resolvePlanStatus (#587)", () => {
  // Regression: 4641ab6
  // Exhaust all 64 combinations of the six policy and plan flags.
  // Even contradictory inputs must fail closed to automatic application.
  it("keeps policy, plan mode and explicit apply consent in order for every verdict", () => {
    const modes = [
      // savePlan, planOnly, manual result, automatic result
      [false, false, "planned", "apply_queued"],
      [false, true, "planned_and_finished", "planned_and_finished"],
      [true, false, "planned_and_saved", "planned_and_saved"],
      [true, true, "planned_and_saved", "planned_and_saved"],
    ] as const;
    for (const [savePlan, planOnly, manual, automatic] of modes) {
      for (const autoApply of [false, true]) {
        // allow-empty-apply permits an empty apply. It never authorizes one.
        for (const allowEmptyApply of [false, true]) {
          const flags = { savePlan, planOnly, autoApply, allowEmptyApply };
          for (const [hardFailed, softFailed, expected] of [
            [false, false, autoApply ? automatic : manual],
            [false, true, "policy_soft_failed"],
            [true, false, "errored"],
            [true, true, "errored"],
          ] as const) {
            const outcome = resolvePlanStatus({ hardFailed, softFailed }, flags);
            expect(outcome, JSON.stringify({ ...flags, hardFailed, softFailed })).toBe(expected);
            expect(canTransitionRunStatus("planning", outcome), `planning -> ${outcome}`).toBe(true);
          }
        }
      }
    }
  });
});
