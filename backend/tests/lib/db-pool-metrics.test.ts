import { afterEach, expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";
import {
  fingerprintQuery,
  poolMetrics,
  poolQueryEnd,
  poolQueryStart,
  recordSlowQuery,
  resetPoolMetrics,
  slowQueryFingerprints,
  slowThresholdMs,
} from "../../src/lib/db-pool-metrics";

afterEach((): void => {
  resetPoolMetrics();
});

// Regression: 8904923
test("query fingerprints group escaped values, list lengths and bind positions without exposing them", () => {
  fc.assert(
    fc.property(fc.string(), fc.array(fc.nat(), { minLength: 1, maxLength: 20 }), fc.nat(), (value, ids, bind) => {
      const literal = `'private''${value.replaceAll("'", "''")}'`;
      const text = `select * from jobs where kind = ${literal} and id in (${ids.join(", ")}) limit $${bind + 1}`;
      expect(fingerprintQuery(text)).toBe("select * from jobs where kind = ? and id in (?) limit ?");
    }),
    { numRuns: 200, seed: 0x8904923 },
  );
});

// Regression: 8904923
test("pool pressure counts excess admissions and keeps a bounded latency window after draining", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 30 }), fc.integer({ min: 1, max: 300 }), (capacity, size) => {
      resetPoolMetrics();
      const starts = Array.from({ length: size }, () => poolQueryStart(capacity));
      expect(poolMetrics("postgres", capacity).pendingQueries).toBe(size);
      for (const start of starts.reverse()) poolQueryEnd(start);
      const metrics = poolMetrics("postgres", capacity);
      expect(metrics.pendingQueries).toBe(0);
      expect(metrics.queriesExhausted).toBe(Math.max(0, size - capacity));
      expect(metrics.totalQueries).toBe(size);
      expect(metrics.sampleCount).toBe(Math.min(256, size));
      expect(metrics.p50Ms).toBeLessThanOrEqual(metrics.p95Ms ?? -1);
      expect(metrics.p95Ms).toBeLessThanOrEqual(metrics.maxMs ?? -1);
    }),
    { numRuns: 48, seed: 0x8904923 },
  );
});

test("slow-query fingerprint metrics describe the bounded diagnostic window, not a lifetime counter", () => {
  const warn = spyOn(console, "warn").mockImplementation((): void => undefined);
  try {
    for (let index = 0; index < 40; index += 1) {
      recordSlowQuery("select * from durable_jobs where kind = 'background'", slowThresholdMs + 1);
    }
    for (let index = 0; index < 40; index += 1) {
      recordSlowQuery("select * from durable_jobs where kind = 'critical' and attempts = 7", slowThresholdMs + 1);
    }
  } finally {
    warn.mockRestore();
  }

  const counts = Object.values(slowQueryFingerprints()).sort((left, right): number => left - right);
  expect(counts).toEqual([24, 40]);
  expect(counts.reduce((sum, count): number => sum + count, 0)).toBe(64);
});
