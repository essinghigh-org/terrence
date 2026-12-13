import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { RUN_STATUSES } from "../../src/lib/run-status";
import { classifyCancellationPoll, MISSING_RUN_POLLS_BEFORE_CANCEL } from "../../src/worker";

describe("classifyCancellationPoll", () => {
  // Regression: 885ead8
  it("only acts on explicit cancellation when the run exists, regardless of prior misses", () => {
    const ordinary = RUN_STATUSES.filter((s) => s !== "canceled" && s !== "force_canceled");
    fc.assert(
      fc.property(fc.nat(), (streak) => {
        for (const status of ordinary) expect(classifyCancellationPoll(status, streak), status).toBe("none");
        expect(classifyCancellationPoll("canceled", streak)).toBe("cancel");
        expect(classifyCancellationPoll("force_canceled", streak)).toBe("force-cancel");
      }),
      { seed: 693, examples: [[0], [MISSING_RUN_POLLS_BEFORE_CANCEL]] },
    );
  });

  it("tolerates an isolated miss and only requests cooperative cancellation after deletion", () => {
    expect(classifyCancellationPoll(undefined, 1)).toBe("none");
    expect(classifyCancellationPoll(undefined, MISSING_RUN_POLLS_BEFORE_CANCEL - 1)).toBe("none");
    fc.assert(
      fc.property(fc.integer({ min: MISSING_RUN_POLLS_BEFORE_CANCEL }), (streak) => {
        expect(classifyCancellationPoll(undefined, streak)).toBe("cancel");
      }),
      { seed: 831, examples: [[MISSING_RUN_POLLS_BEFORE_CANCEL]] },
    );
  });
});
