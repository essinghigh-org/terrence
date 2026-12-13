/** Run from backend with bun run bench/maintenance.bench.ts [--json path]. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { report, suite } from "./harness";

// Importing the operations module initializes the database.
const dir = mkdtempSync(join(tmpdir(), "terrence-schedule-"));
process.env.DATABASE_URL = `file:${join(dir, "bench.db")}`;
process.env.STORAGE_DIR = join(dir, "storage");
process.env.NODE_ENV = "test";
process.env.TERRENCE_DISABLE_WORKER = "1";
process.on("exit", () => {
  rmSync(dir, { recursive: true, force: true });
});
const { maintenanceSchedule } = await import("../src/lib/operations");

for (const [name, zone, days, start, end, now, expected] of [
  ["open", "Europe/London", [1, 2, 3, 4, 5], "08:00", "17:00", "2026-05-15T10:32:45.312Z", "2026-05-15T10:32:45.312Z"],
  ["weekend", "Europe/London", [1, 2, 3, 4, 5], "08:00", "17:00", "2026-05-15T17:32:45Z", "2026-05-18T07:00:00.000Z"],
  ["weekly", "UTC", [0], "14:00", "16:00", "2026-05-17T16:00:45Z", "2026-05-24T14:00:00.000Z"],
  ["spring gap", "America/New_York", [0], "02:00", "02:50", "2026-03-08T06:05:15Z", "2026-03-15T06:00:00.000Z"],
  ["autumn fold", "Australia/Lord_Howe", [0], "01:35", "01:45", "2026-04-04T14:46:05Z", "2026-04-04T15:05:00.000Z"],
] as const) {
  const settings = { enabled: true, windows: [{ days, "start-time": start, "end-time": end, timezone: zone }] };
  const clock = new Date(now);
  const preview = () => maintenanceSchedule(settings, clock);
  if (preview().nextEligibleAt !== expected) throw new Error(`Incorrect preview for ${name}`);
  await suite("maintenance schedule", { [name]: preview }, 20);
}
report();
