import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { inArray } from "drizzle-orm";
import { db } from "../../src/db";
import { notificationDeliveryState } from "../../src/db/schema";
import {
  sharedBreakerRefuses,
  sharedBreakerRecordFailure,
  sharedBreakerRecordSuccess,
  sharedBreakerState,
  sharedDedupRecord,
  sharedDedupSuppressed,
} from "../../src/lib/notification-state";

const configuration = `cfg-${crypto.randomUUID()}`;
const delivery = `run-${crypto.randomUUID()}:run:completed`;
const ownRows = inArray(notificationDeliveryState.stateKey, [configuration, `run:${delivery}`]);

afterEach(async () => {
  await db.delete(notificationDeliveryState).where(ownRows);
});

describe("shared notification delivery state", () => {
  it("opens on the third consecutive failure and starts fresh after the one-minute cooldown", async () => {
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      expect(await sharedBreakerRefuses(configuration)).toBe(false);
      await sharedBreakerRecordFailure(configuration);
      await sharedBreakerRecordFailure(configuration);
      expect(await sharedBreakerState(configuration)).toEqual({ open: false, failures: 2, remainingMs: 0 });

      await sharedBreakerRecordFailure(configuration);
      expect(await sharedBreakerRefuses(configuration)).toBe(true);
      clock.mockReturnValue(start + 59_999);
      expect(await sharedBreakerState(configuration)).toEqual({ open: true, failures: 3, remainingMs: 1 });
      clock.mockReturnValue(start + 60_000);
      expect(await sharedBreakerRefuses(configuration)).toBe(false);
      await sharedBreakerRecordFailure(configuration);
      expect(await sharedBreakerState(configuration)).toEqual({ open: false, failures: 1, remainingMs: 0 });
    } finally {
      clock.mockRestore();
    }
  });

  it("persists breaker and delivery records independently and clears only failures on success", async () => {
    await sharedBreakerRecordFailure(configuration);
    await sharedDedupRecord("run", delivery);
    const records = () =>
      db
        .select({ kind: notificationDeliveryState.kind, key: notificationDeliveryState.stateKey })
        .from(notificationDeliveryState)
        .where(ownRows)
        .orderBy(notificationDeliveryState.kind);
    const dedup = { kind: "dedup", key: `run:${delivery}` };
    expect(await records()).toEqual([{ kind: "breaker", key: configuration }, dedup]);
    await sharedBreakerRecordSuccess(configuration);
    expect(await records()).toEqual([dedup]);
    expect(await sharedBreakerState(configuration)).toEqual({ open: false, failures: 0, remainingMs: 0 });
  });

  it("suppresses only the matching event and scope for five seconds", async () => {
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      await sharedDedupRecord("run", delivery);
      expect(await sharedDedupSuppressed("assessment", delivery)).toBe(false);
      expect(await sharedDedupSuppressed("run", delivery.replace("completed", "errored"))).toBe(false);
      clock.mockReturnValue(start + 4_999);
      expect(await sharedDedupSuppressed("run", delivery)).toBe(true);
      clock.mockReturnValue(start + 5_000);
      expect(await sharedDedupSuppressed("run", delivery)).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });
});
