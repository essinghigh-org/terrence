import { describe, test, expect, beforeEach } from "bun:test";
import {
  warnedRunLogFailuresSizeForTests,
  clearWarnedRunLogFailuresForTests,
  addWarnedRunLogFailureForTests,
  scheduledBlockReasonsForTests,
  clearScheduledBlockReasonsForTests,
  pruneScheduledBlockReasonsForTests,
} from "../../src/worker";

describe("resource bounds #351", (): void => {
  beforeEach((): void => {
    clearWarnedRunLogFailuresForTests();
    clearScheduledBlockReasonsForTests();
  });

  // Regression: 48ebb4a
  test("warning deduplication keeps the newest keys through repeated eviction", (): void => {
    for (let i = 0; i < 2500; i++) {
      const key = `run-${Math.floor(i / 2)}:${i % 2 === 0 ? "plan" : "apply"}`;
      const before = warnedRunLogFailuresSizeForTests();
      addWarnedRunLogFailureForTests(key);
      const after = warnedRunLogFailuresSizeForTests();
      expect(after).toBe(before === 1000 ? 500 : before + 1);
      addWarnedRunLogFailureForTests(key);
      expect(warnedRunLogFailuresSizeForTests()).toBe(after);
    }
  });

  // Regression: 48ebb4a
  test("pruning preserves exactly the due runs across all known gate reasons", (): void => {
    const map = scheduledBlockReasonsForTests() as Map<string, string>;
    const ids = ["run-1", "run-10", "run-2"];
    for (let mask = 0; mask < 1 << ids.length; mask++) {
      const due = new Set(ids.filter((_, i) => (mask & (1 << i)) !== 0));
      const expected = new Map<string, string>();
      map.clear();
      for (const prefix of ["workspace-lock", "scheduled", "agent-pool", "other"]) {
        for (const id of ids) {
          const key = `${prefix}:${id}`;
          map.set(key, prefix);
          if (prefix === "other" || due.has(id)) expected.set(key, prefix);
        }
      }
      pruneScheduledBlockReasonsForTests(due);
      expect(map).toEqual(expected);
      pruneScheduledBlockReasonsForTests(due);
      expect(map).toEqual(expected);
    }
  });
});
