import { expect, jest, test } from "bun:test";
import { processSnapshot } from "../../src/lib/process-metrics";
import { discover, discoveryStats } from "../../src/lib/discovery-queue";
import {
  cacheOrganizationName,
  cachedOrganizationName,
  invalidateOrganizationName,
} from "../../src/lib/metadata-cache";

test("bounds total discovery work and reserves capacity for unrelated hosts", async () => {
  const before = discoveryStats();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests = Array.from({ length: 33 }, () =>
    discover("slow.example", async () => {
      await gate;
      return "slow";
    }),
  );
  try {
    expect(requests.filter((request) => request !== null)).toHaveLength(32);
    expect(discoveryStats()).toMatchObject({ active: 2, queued: 30, rejected: before.rejected + 1 });
    expect(await discover("fast.example", async () => "fast")).toBe("fast");
    await Bun.sleep(0);
    requests.push(
      ...Array.from({ length: 32 }, (_, i) =>
        discover(`other-${i}.example`, async () => {
          await gate;
          return "other";
        }),
      ),
    );
    expect(discoveryStats()).toMatchObject({ active: 8, queued: 56 });
    expect(processSnapshot().discovery).toEqual(discoveryStats());
    expect(discover("overflow.example", async () => "never")).toBeNull();
  } finally {
    release();
    await Promise.all(requests.filter((request): request is Promise<string | null> => request !== null));
  }
  await Bun.sleep(0);
  expect(discoveryStats()).toMatchObject({ active: 0, queued: 0 });
});

test("cancellation before dispatch skips the upstream request entirely", async () => {
  const controller = new AbortController();
  let started = false;
  const handle = discover(
    "avatar.example",
    async () => {
      started = true;
      return "image";
    },
    { signal: controller.signal },
  );
  expect(handle).not.toBeNull();
  controller.abort();
  expect(await handle).toBeNull();
  await Bun.sleep(0);
  expect(started).toBe(false);
  expect(discoveryStats()).toMatchObject({ active: 0, queued: 0 });
});

test.each(["deadline", "caller"])("%s stops queued work but keeps unresponsive operations counted", async (reason) => {
  const { promise: gate, resolve: release } = Promise.withResolvers<undefined>();
  const before = discoveryStats();
  const controller = new AbortController();
  const waiting = new AbortController();
  const signals: AbortSignal[] = [];
  const start = (host: string, caller = controller) =>
    discover(
      host,
      async (signal) => {
        signals.push(signal);
        await gate; // Simulate a transport that ignores cancellation.
        return "late";
      },
      { signal: caller.signal },
    );

  jest.useFakeTimers();
  try {
    const pending = [start("Slow.Example."), start("slow.example"), start("slow.example", waiting)];
    await Promise.resolve();
    expect(signals).toHaveLength(2);
    expect(discoveryStats()).toMatchObject({ active: 2, queued: 1 });
    jest.advanceTimersByTime(3999);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    if (reason === "deadline") jest.advanceTimersByTime(1);
    else {
      waiting.abort();
      expect(discoveryStats()).toMatchObject({ active: 2, queued: 0 });
      expect(signals.every((signal) => !signal.aborted)).toBe(true);
      controller.abort();
    }
    expect(discoveryStats()).toMatchObject({
      active: 2,
      queued: 0,
      canceled: before.canceled + (reason === "caller" ? 3 : 0),
      timedOut: before.timedOut + (reason === "deadline" ? 3 : 0),
    });
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(await Promise.all(pending.filter((p) => p !== null))).toEqual([null, null, null]);
  } finally {
    jest.useRealTimers();
    release(undefined);
    await Bun.sleep(0);
  }
  expect(signals).toHaveLength(2);
  expect(discoveryStats()).toMatchObject({ active: 0, queued: 0 });
});

test("recent organization lookups survive eviction and expire even when the result was missing", () => {
  const prefix = crypto.randomUUID();
  const id = (i: number) => prefix + "-" + i;
  jest.useFakeTimers();
  try {
    for (let i = 0; i <= 1024; i++) cacheOrganizationName(id(i), i === 1024 ? null : String(i));
    expect(cachedOrganizationName(id(0))).toBeUndefined();
    expect(cachedOrganizationName(id(1))).toBe("1");
    expect(cachedOrganizationName(id(1024))).toBeNull();
    jest.advanceTimersByTime(60_000);
    expect(cachedOrganizationName(id(1))).toBeUndefined();
    expect(cachedOrganizationName(id(1024))).toBeUndefined();
  } finally {
    jest.useRealTimers();
    for (let i = 0; i <= 1024; i++) invalidateOrganizationName(id(i));
  }
});
