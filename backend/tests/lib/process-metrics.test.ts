import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  processHistory,
  processSnapshot,
  recordFailure,
  recordRequestLatency,
  resetJourneyMetricsForTests,
  requestFinished,
  requestStarted,
  sampleProcess,
  startProcessSampler,
  stopProcessSampler,
  workerPollerFinished,
  workerPollFinished,
  workerPollStarted,
  type ProcessSample,
} from "../../src/lib/process-metrics";

// Synthetic sample base: deterministic times/values so trend assertions do
// not depend on wall-clock timing.
const BASE: ProcessSample = {
  at: 1_000_000,
  rss: 100_000_000,
  heapTotal: 60_000_000,
  heapUsed: 50_000_000,
  external: 5_000_000,
  arrayBuffers: 1_000_000,
  requestsInFlight: 0,
  workerPolls: 0,
};

afterEach((): void => {
  stopProcessSampler();
});

describe("request counters", () => {
  test("tracks in-flight and 5xx totals as deltas", () => {
    const before = processSnapshot().requests;
    requestStarted();
    requestStarted();
    requestFinished(200);
    const mid = processSnapshot().requests;
    expect(mid.total - before.total).toBe(2);
    expect(mid.inFlight - before.inFlight).toBe(1);
    expect(mid.errors5xx).toBe(before.errors5xx);
    requestFinished(503);
    const after = processSnapshot().requests;
    expect(after.inFlight - before.inFlight).toBe(0);
    expect(after.errors5xx - before.errors5xx).toBe(1);
  });

  test("keeps separate failure counts and preserves earlier snapshots", () => {
    const before = processSnapshot().failures;
    const audit = before["auditWrites"]!;
    const logs = before["runLogWrites"]!;
    const webhooks = before["webhookDeliveries"]!;
    expect(audit).toBeNumber();
    expect(logs).toBeNumber();
    expect(webhooks).toBeNumber();
    recordFailure("auditWrites");
    recordFailure("runLogWrites");
    recordFailure("runLogWrites");
    expect(processSnapshot().failures).toMatchObject({
      auditWrites: audit + 1,
      runLogWrites: logs + 2,
      webhookDeliveries: webhooks,
    });
    expect(before).toMatchObject({ auditWrites: audit, runLogWrites: logs });
  });
});

describe("worker poll tracking", () => {
  test("records individual poller errors and their durations separately from cycle health", () => {
    const before = processSnapshot().worker;
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      workerPollStarted();
      clock.mockReturnValue(start + 12);
      workerPollerFinished("pollWorkerQueue", true, start);
      clock.mockReturnValue(start + 42);
      workerPollerFinished("enqueueDueAssessments", false, start + 12);
      clock.mockReturnValue(start + 50);
      workerPollFinished(true, start);
      expect(processSnapshot().worker).toMatchObject({
        polls: before.polls + 1,
        lastPollAt: start,
        lastPollOk: true,
        lastPollDurationMs: 50,
        pollers: {
          pollWorkerQueue: {
            runs: (before.pollers["pollWorkerQueue"]?.runs ?? 0) + 1,
            errors: before.pollers["pollWorkerQueue"]?.errors ?? 0,
            lastDurationMs: 12,
            lastOk: true,
          },
          enqueueDueAssessments: {
            errors: (before.pollers["enqueueDueAssessments"]?.errors ?? 0) + 1,
            lastDurationMs: 30,
            lastOk: false,
          },
        },
      });
    } finally {
      clock.mockRestore();
    }
  });
});

describe("snapshot", () => {
  test("exposes rss, rusage-derived fields and uptime", () => {
    const snapshot = processSnapshot();
    expect(snapshot.rss).toBeGreaterThan(0);
    expect(snapshot.maxRss).toBeGreaterThan(0);
    expect(snapshot.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(snapshot.userCpuSeconds).toBeGreaterThanOrEqual(0);
    expect(snapshot.systemCpuSeconds).toBeGreaterThanOrEqual(0);
    expect(snapshot.at).toBeGreaterThan(0);
  });
});

describe("bounded journey latency", () => {
  test("uses fixed journey labels instead of resource identifiers", () => {
    resetJourneyMetricsForTests();
    recordRequestLatency("/api/v2/organizations/acme/workspaces", 12);
    recordRequestLatency("/api/v2/runs/run-secret/plan", 20);
    recordRequestLatency("/api/v2/runs/run-secret/plan/log/log-secret", 21);
    recordRequestLatency("/api/v2/workspaces/ws-secret/state-versions", 30);
    recordRequestLatency("/api/v2/runs/run-secret/actions/queue", 31);
    recordRequestLatency("/api/v2/workspaces/ws-secret/resources/aws_instance.foo", 40);

    const journeys = processSnapshot().journeys;
    expect(Object.keys(journeys).sort()).toEqual([
      "log-retrieval",
      "other",
      "plan-interaction",
      "queue-start",
      "state-listing",
      "workspace-list",
    ]);
    expect(journeys["workspace-list"].p95Ms).toBe(12);
    expect(journeys["plan-interaction"].p95Ms).toBe(20);
    expect(journeys["log-retrieval"].p95Ms).toBe(21);
    expect(journeys["state-listing"].p95Ms).toBe(30);
    expect(journeys["queue-start"].p95Ms).toBe(31);
    expect(journeys.other.p95Ms).toBe(40);
  });

  test("keeps cumulative request counts after the bounded latency window fills", () => {
    resetJourneyMetricsForTests();
    for (let index = 0; index < 300; index += 1) {
      recordRequestLatency("/api/v2/organizations/acme/workspaces", index);
    }
    const journey = processSnapshot().journeys["workspace-list"];
    expect(journey.requests).toBe(300);
    expect(journey.sampleCount).toBe(256);
  });
});

describe("event-loop delay", () => {
  test("reports samples only while the sampler is running", async () => {
    expect(processSnapshot().eventLoopDelay.sampleCount).toBe(0);
    startProcessSampler(10, 4);
    await Bun.sleep(70);
    const sampled = processSnapshot().eventLoopDelay;
    expect(sampled.sampleCount).toBeGreaterThan(0);
    expect(sampled.p50Ms).not.toBeNull();
    expect(sampled.p95Ms).not.toBeNull();
    if (sampled.p50Ms !== null && sampled.p95Ms !== null) expect(sampled.p50Ms).toBeLessThanOrEqual(sampled.p95Ms);
    stopProcessSampler();
    expect(processSnapshot().eventLoopDelay.sampleCount).toBe(0);
  });
});

describe("memory history", () => {
  test("ring buffer truncates to the configured max", () => {
    startProcessSampler(60_000, 2);
    sampleProcess({ ...BASE, at: 1 });
    sampleProcess({ ...BASE, at: 2 });
    sampleProcess({ ...BASE, at: 3 });
    const history = processHistory();
    expect(history.intervalMs).toBe(60_000); // custom interval is reported back
    expect(history.samples.length).toBe(2);
    expect(history.samples[0]?.at).toBe(2);
    expect(history.samples[1]?.at).toBe(3);
  });

  test("growth rate matches a known linear climb", () => {
    startProcessSampler(60_000, 8);
    // +1 MB per hour over a 2-hour window -> slope = 1_000_000 bytes/hour.
    sampleProcess({ ...BASE, at: 1_000_000, rss: 100_000_000 });
    sampleProcess({ ...BASE, at: 4_600_000, rss: 101_000_000 });
    sampleProcess({ ...BASE, at: 8_200_000, rss: 102_000_000 });
    const history = processHistory();
    expect(history.stats.rss.min).toBe(100_000_000);
    expect(history.stats.rss.max).toBe(102_000_000);
    expect(history.stats.rss.latest).toBe(102_000_000);
    expect(history.stats.rss.growthPerHour).toBeCloseTo(1_000_000, -1);
    // Identical heapUsed values across the window regress to a flat line:
    // growth is exactly 0 bytes/hour (not null — only < 2 samples is null).
    expect(history.stats.heapUsed.growthPerHour).toBe(0);
  });

  test("growth rate is null with fewer than two samples", () => {
    startProcessSampler(60_000, 8);
    sampleProcess({ ...BASE, at: 1_000_000 });
    const history = processHistory();
    expect(history.stats.rss.growthPerHour).toBeNull();
    expect(history.stats.rss.latest).toBe(100_000_000);
  });
});
