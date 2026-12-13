import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { conservativeLeaseRemainingMs } from "../../src/lib/lease-deadline";

describe("conservativeLeaseRemainingMs", () => {
  // Regression: 48dc73a
  test("a slower reply cannot extend the deadline or restore an expired lease", () => {
    const duration = fc.integer({ min: 0, max: 60_000 });
    fc.assert(
      fc.property(duration, duration, duration, (ttl, elapsed, extra) => {
        const now = 1_750_000_000_000;
        const start = 1_024.5;
        const remaining = (delay: number): number => conservativeLeaseRemainingMs(now + ttl, now, start, start + delay);
        const early = remaining(elapsed);
        const late = remaining(elapsed + extra);
        expect(late).toBeGreaterThanOrEqual(0);
        expect(late).toBeLessThanOrEqual(early);
        expect(remaining(ttl)).toBe(0);
        expect(remaining(-extra)).toBe(ttl);
        if (late > 0) expect(elapsed + extra + late).toBe(ttl);
      }),
      { seed: 0x48dc73a },
    );
  });

  test("subtracts database response latency from local lease authority", () => {
    expect(conservativeLeaseRemainingMs(31_000, 1_000, 100, 350)).toBe(29_750);
  });

  test("never resurrects a lease whose response arrives after its conservative deadline", () => {
    expect(conservativeLeaseRemainingMs(1_100, 1_000, 100, 250)).toBe(0);
  });

  test("ignores a backwards monotonic observation instead of extending authority", () => {
    expect(conservativeLeaseRemainingMs(2_000, 1_000, 200, 150)).toBe(1_000);
  });
});
