import { afterEach, expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";
import {
  cancelRunExecution,
  hasActiveRunExecution,
  cancellationEscalationTimerCountForTests,
  cancellationEscalationTimerForTests,
  cancellationEscalationTimerReferencedForTests,
  clearCancellationEscalationTimersForTests,
  clearRunWorkDirCleanupTimersForTests,
  clearTrackedRunProcessesForTests,
  runWorkDirCleanupTimerCountForTests,
  scheduleRunWorkDirCleanup,
  terminateActiveRunExecutions,
  trackRunProcessForTests,
} from "../../src/worker";

const runId = `cancellation-timer-${crypto.randomUUID()}`;

afterEach((): void => {
  clearCancellationEscalationTimersForTests();
  clearRunWorkDirCleanupTimersForTests();
  clearTrackedRunProcessesForTests();
});

test("unrefs and deduplicates escalation timers, then clears them on shutdown", (): void => {
  let killCalls = 0;
  trackRunProcessForTests(runId, {
    pid: null,
    kill: (): void => {
      killCalls += 1;
    },
    exited: new Promise<number>(() => undefined),
  });

  cancelRunExecution(runId);
  const firstTimer = cancellationEscalationTimerForTests(runId);
  expect(firstTimer).toBeDefined();
  expect(cancellationEscalationTimerCountForTests(runId)).toBe(1);
  expect(cancellationEscalationTimerReferencedForTests(runId)).toBe(false);

  cancelRunExecution(runId);
  expect(cancellationEscalationTimerCountForTests(runId)).toBe(1);
  expect(cancellationEscalationTimerForTests(runId)).toBe(firstTimer);

  terminateActiveRunExecutions();
  expect(cancellationEscalationTimerCountForTests(runId)).toBe(0);
  expect(killCalls).toBe(3);
});

test("force cancellation clears the escalation timer", (): void => {
  let killCalls = 0;
  trackRunProcessForTests(runId, {
    pid: null,
    kill: (): void => {
      killCalls += 1;
    },
    exited: new Promise<number>(() => undefined),
  });

  cancelRunExecution(runId);
  expect(cancellationEscalationTimerCountForTests(runId)).toBe(1);

  cancelRunExecution(runId, true);
  expect(cancellationEscalationTimerCountForTests(runId)).toBe(0);
  expect(killCalls).toBe(2);
});

test("deduplicates delayed workdir cleanup retries", (): void => {
  const cleanupRunId = `${runId}-workdir`;
  scheduleRunWorkDirCleanup(cleanupRunId, 60_000);
  scheduleRunWorkDirCleanup(cleanupRunId, 60_000);
  expect(runWorkDirCleanupTimerCountForTests(cleanupRunId)).toBe(1);
});

// Regression: 20ea03a 80aa17b
test("force cancellation and shutdown terminate every pending group after its leader exits", async () => {
  const signals: unknown[][] = [];
  const signalSpy = spyOn(process, "kill").mockImplementation((...args): true => {
    signals.push(args);
    return true;
  });
  try {
    await fc.assert(
      fc
        .asyncProperty(
          fc.uniqueArray(fc.integer({ min: 8_000_000, max: 8_000_100 }), { minLength: 1, maxLength: 5 }),
          fc.integer({ min: 1, max: 6 }),
          fc.boolean(),
          async (pids: readonly number[], retries, shutdown) => {
            const { promise: exited, resolve: finish } = Promise.withResolvers<number>();
            let leaderSignals = 0;
            for (const pid of pids) {
              trackRunProcessForTests(runId, {
                pid,
                kill: (): void => {
                  leaderSignals += 1;
                },
                exited,
              });
            }
            for (let i = 0; i < retries; i++) cancelRunExecution(runId);
            finish(0);
            await exited;
            expect(hasActiveRunExecution(runId)).toBe(true);
            expect(cancellationEscalationTimerCountForTests(runId)).toBe(pids.length);
            signals.length = 0;
            if (shutdown) terminateActiveRunExecutions();
            else cancelRunExecution(runId, true);
            expect(signals).toEqual(pids.map((pid) => [-pid, "SIGKILL"]));
            expect(leaderSignals).toBe(retries * pids.length);
            expect(hasActiveRunExecution(runId)).toBe(false);
            expect(cancellationEscalationTimerCountForTests(runId)).toBe(0);
          },
        )
        .afterEach(clearCancellationEscalationTimersForTests),
      { seed: 1012, numRuns: 32 },
    );
  } finally {
    signalSpy.mockRestore();
  }
});
