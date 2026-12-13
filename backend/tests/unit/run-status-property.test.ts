import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import {
  RUN_STATUSES,
  RUN_TERMINAL_STATUSES,
  canTransitionRunStatus,
  isPlanIncompleteRunStatus,
  isTerminalRunStatus,
  nextRunStatuses,
  type RunStatus,
} from "../../src/lib/run-status";

// Deliberately duplicated as a small review model. This must not call
// nextRunStatuses(), otherwise a table edit could make both the implementation
// and its purported oracle agree on the same mistake.
const REFERENCE_EDGES: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  pending: ["fetching", "errored", "canceled", "discarded", "force_canceled", "unreachable"],
  fetching: ["fetching_completed", "errored", "canceled", "discarded", "force_canceled"],
  fetching_completed: ["pre_plan_running", "errored", "canceled", "discarded", "force_canceled"],
  pre_plan_running: ["pre_plan_completed", "errored", "canceled", "discarded", "force_canceled"],
  pre_plan_completed: ["queuing", "errored", "canceled", "discarded", "force_canceled"],
  queuing: ["plan_queued", "errored", "canceled", "discarded", "force_canceled"],
  plan_queued: ["planning", "pending", "errored", "canceled", "discarded", "force_canceled"],
  planning: [
    "planned",
    "planned_and_saved",
    "planned_and_finished",
    "policy_soft_failed",
    "apply_queued",
    "errored",
    "canceled",
    "discarded",
    "force_canceled",
  ],
  planned: ["cost_estimating", "confirmed", "apply_queued", "errored", "canceled", "discarded", "force_canceled"],
  cost_estimating: ["cost_estimated", "errored", "canceled", "discarded", "force_canceled"],
  cost_estimated: ["policy_checking", "errored", "canceled", "discarded", "force_canceled"],
  policy_checking: [
    "policy_checked",
    "policy_override",
    "policy_soft_failed",
    "errored",
    "canceled",
    "discarded",
    "force_canceled",
  ],
  policy_override: ["policy_soft_failed", "errored", "canceled", "discarded", "force_canceled"],
  policy_soft_failed: ["planned", "errored", "canceled", "discarded", "force_canceled"],
  policy_checked: ["post_plan_running", "errored", "canceled", "discarded", "force_canceled"],
  post_plan_running: ["post_plan_completed", "errored", "canceled", "discarded", "force_canceled"],
  post_plan_completed: [
    "confirmed",
    "planned_and_saved",
    "planned_and_finished",
    "planned",
    "errored",
    "canceled",
    "discarded",
    "force_canceled",
  ],
  planned_and_saved: ["confirmed", "apply_queued", "errored", "canceled", "discarded", "force_canceled"],
  planned_and_finished: [],
  confirmed: ["apply_queued", "errored", "canceled", "discarded", "force_canceled"],
  apply_queued: ["applying", "pending", "errored", "canceled", "discarded", "force_canceled"],
  applying: ["applied", "errored", "canceled", "discarded", "force_canceled"],
  applied: [],
  errored: [],
  canceled: ["pending"],
  discarded: [],
  force_canceled: [],
  unreachable: [],
};

describe("run status state machine", () => {
  // Regression: 4641ab6
  // Exact equality of all outgoing edges (including self-edges) implies
  // equality of all finite paths, by induction on path length.
  it("matches the independent lifecycle model for every state and ordered pair", () => {
    expect(Object.keys(REFERENCE_EDGES).sort()).toEqual([...RUN_STATUSES].sort());
    const terminal = RUN_STATUSES.filter((status) => REFERENCE_EDGES[status].length === 0);
    expect([...RUN_TERMINAL_STATUSES].sort()).toEqual(terminal.sort());
    for (const from of RUN_STATUSES) {
      const expected = REFERENCE_EDGES[from];
      expect(isTerminalRunStatus(from), from).toBe(expected.length === 0);
      expect([...nextRunStatuses(from)].sort(), from).toEqual([...expected].sort());
      for (const to of RUN_STATUSES) {
        expect(canTransitionRunStatus(from, to), `${from} -> ${to}`).toBe(expected.includes(to));
      }
    }
  });

  it("can reach every state from pending and a terminal state from every state", () => {
    // Operator actions permit cycles (canceled -> pending), so this is
    // reachability, not a claim that every possible execution terminates.
    const reachable = new Set(["pending"]);
    for (const from of reachable) {
      for (const to of nextRunStatuses(from)) reachable.add(to);
    }
    const finishable = new Set<string>(RUN_TERMINAL_STATUSES);
    for (const to of finishable) {
      for (const from of RUN_STATUSES) {
        if (canTransitionRunStatus(from, to)) finishable.add(from);
      }
    }
    expect(reachable).toEqual(new Set<string>(RUN_STATUSES));
    expect(finishable).toEqual(reachable);
  });

  it("rejects unknown statuses, including inherited property names, in both directions", () => {
    const requested = Number(process.env["TERRENCE_PROPERTY_CASES"]);
    fc.assert(
      fc.property(
        fc.string().filter((status) => !Object.hasOwn(REFERENCE_EDGES, status)),
        fc.constantFrom(...RUN_STATUSES),
        (unknown, known) => {
          expect(nextRunStatuses(unknown)).toEqual([]);
          expect(canTransitionRunStatus(unknown, known)).toBe(false);
          expect(canTransitionRunStatus(known, unknown)).toBe(false);
          expect(isTerminalRunStatus(unknown)).toBe(false);
          expect(isPlanIncompleteRunStatus(unknown)).toBe(false);
        },
      ),
      {
        seed: 0x22082208,
        numRuns: Number.isInteger(requested) && requested > 0 && requested <= 10_000 ? requested : 256,
        examples: Object.getOwnPropertyNames(Object.prototype).map((name) => [name, "pending"]),
      },
    );
  });
});
