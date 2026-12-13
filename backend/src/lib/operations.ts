import { eq, inArray, and } from "drizzle-orm";
import { db } from "../db";
import { runs, workspaces } from "../db/schema";
import { getSettings, type Settings } from "./settings";
import { insertAgentApplyJobTx, type AgentJob } from "./agent-jobs";
import { auditLog } from "./utils";
import { reportRunVcsStatus } from "./webhooks";
import { storageDegradedReason } from "./storage-health";
import { queueRunNotification } from "./notifications";
import { log } from "./log";
import type { DeepReadonly } from "./types";

// --- Maintenance windows (kanban 21.6) -------------------------------
// Global site setting `maintenance-windows`:
//   { enabled: boolean, windows: [{ days: number[] (0=Sun..6=Sat),
//       "start-time": "HH:MM", "end-time": "HH:MM", timezone: "UTC" }] }
// Applies are blocked OUTSIDE the configured windows; plans are never
// affected. Overnight windows (end <= start) span midnight.

export type MaintenanceWindow = Readonly<{
  days?: unknown;
  "start-time"?: unknown;
  "end-time"?: unknown;
  timezone?: unknown;
}>;

const DAY_MINUTES = 24 * 60;
const WEEK_MINUTES = 7 * DAY_MINUTES;
const MINUTE_MS = 60_000;

type WindowTiming = Readonly<{ days: readonly number[]; start: number; duration: number }>;

function windowMinutes(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (match === null) return undefined;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return undefined;
  return hours * 60 + minutes;
}

function windowTiming(window: MaintenanceWindow | null | undefined): WindowTiming | undefined {
  if (!Array.isArray(window?.days)) return undefined;
  const days = window.days.filter(
    (day): day is number => typeof day === "number" && Number.isInteger(day) && day >= 0 && day <= 6,
  );
  const start = windowMinutes(window["start-time"]);
  const end = windowMinutes(window["end-time"]);
  if (days.length === 0 || start === undefined || end === undefined) return undefined;
  // An equal start/end denotes a full day, beginning on the listed day.
  return { days, start, duration: (end > start ? end : end + DAY_MINUTES) - start };
}

function windowZone(window: MaintenanceWindow): string {
  const timeZone = window.timezone;
  if (typeof timeZone !== "string" || timeZone === "" || timeZone === "UTC") return "UTC";
  try {
    // Validate with Intl as before. Temporal would also accept entire ISO
    // timestamps as zone identifiers, changing the fallback for stored settings.
    return new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
}

/** Wall-clock distance, ignoring offset changes. Zero exactly while the gate is open. */
function minutesUntilWindow(
  timing: WindowTiming,
  local: Pick<Temporal.ZonedDateTime, "dayOfWeek" | "hour" | "minute">,
): number {
  // ISO weekdays start on Monday (1), with Sunday (7) wrapping to site day 0.
  const now = (local.dayOfWeek % 7) * DAY_MINUTES + local.hour * 60 + local.minute;
  let wait = WEEK_MINUTES;
  for (const day of timing.days) {
    const start = day * DAY_MINUTES + timing.start;
    const elapsed = (now - start + WEEK_MINUTES) % WEEK_MINUTES;
    if (elapsed < timing.duration) return 0;
    wait = Math.min(wait, WEEK_MINUTES - elapsed);
  }
  return wait;
}

export function inMaintenanceWindow(window: MaintenanceWindow, now: DeepReadonly<Date>): boolean {
  const timing = windowTiming(window);
  if (timing === undefined || !Number.isFinite(now.getTime())) return false;
  const local = Temporal.Instant.fromEpochMilliseconds(now.getTime()).toZonedDateTimeISO(windowZone(window));
  return minutesUntilWindow(timing, local) === 0;
}

/** True when the window entry is structurally usable (has days and a
 * parseable start/end clock). Used to warn about misconfigured windows. */
export function isValidMaintenanceWindow(window: MaintenanceWindow): boolean {
  return windowTiming(window) !== undefined;
}

/** True when an apply must be blocked because the site has maintenance
 * windows configured and `now` is outside every one of them. */
export function maintenanceWindowsBlockApply(settings: Readonly<Settings>, now: DeepReadonly<Date>): boolean {
  if (settings["enabled"] !== true) return false;
  const windows = Array.isArray(settings["windows"]) ? (settings["windows"] as MaintenanceWindow[]) : [];
  if (windows.length === 0) return false;
  if (windows.every((window: MaintenanceWindow): boolean => !isValidMaintenanceWindow(window))) {
    // A malformed window never matches, so with only malformed windows the
    // site would stay blocked forever. Log loudly so operators fix the
    // config; the blocking result is still returned (invalid windows simply
    // never match), which is the documented maintenance-window contract.
    log.warn(
      "Maintenance windows are enabled but every configured window is malformed; applies will remain blocked until fixed",
      {
        windows,
      },
    );
  }
  return !windows.some((window: MaintenanceWindow): boolean => inMaintenanceWindow(window, now));
}

export type MaintenanceSchedule = Readonly<{
  active: boolean;
  nextEligibleAt: string | null;
  timezone: string | null;
}>;

/**
 * Between two offset transitions, local minutes advance exactly with UTC.
 * Only a listed start or the transition itself can open a closed window.
 * Re-evaluate at the transition to handle skipped and repeated wall times.
 */
export function nextMaintenanceWindowStart(settings: Readonly<Settings>, now = new Date()): Date | null {
  if (settings["enabled"] !== true || !Array.isArray(settings["windows"]) || !Number.isFinite(now.getTime()))
    return null;
  const instant = Temporal.Instant.fromEpochMilliseconds(now.getTime());
  const first = (Math.floor(now.getTime() / MINUTE_MS) + 1) * MINUTE_MS;
  // Preserve the eight-day preview bound, including its final minute.
  const limit = Math.min(first + 8 * DAY_MINUTES * MINUTE_MS, 8.64e15);
  let earliest = Infinity;
  for (const window of settings["windows"] as MaintenanceWindow[]) {
    const timing = windowTiming(window);
    if (timing === undefined) continue;
    const zone = windowZone(window);
    if (minutesUntilWindow(timing, instant.toZonedDateTimeISO(zone)) === 0) return now;
    let cursor = first;
    while (cursor <= limit && cursor < earliest) {
      const local = Temporal.Instant.fromEpochMilliseconds(cursor).toZonedDateTimeISO(zone);
      const start = cursor + minutesUntilWindow(timing, local) * MINUTE_MS;
      const transition = local.getTimeZoneTransition("next");
      if (transition === null || start < transition.epochMilliseconds) {
        if (start <= limit) earliest = Math.min(earliest, start);
        break;
      }
      cursor = Math.ceil(transition.epochMilliseconds / MINUTE_MS) * MINUTE_MS;
    }
  }
  return earliest === Infinity ? null : new Date(earliest);
}

/** Return a safe operator-facing schedule snapshot for admin previews. */
export function maintenanceSchedule(settings: Readonly<Settings>, now = new Date()): MaintenanceSchedule {
  const windows = Array.isArray(settings["windows"]) ? (settings["windows"] as MaintenanceWindow[]) : [];
  const next = nextMaintenanceWindowStart(settings, now);
  const active = next?.getTime() === now.getTime();
  const timezone = windows.find(
    (window: MaintenanceWindow | null | undefined): boolean =>
      typeof window?.timezone === "string" && window.timezone !== "",
  )?.timezone;
  return {
    active,
    nextEligibleAt: next?.toISOString() ?? null,
    timezone: typeof timezone === "string" ? timezone : null,
  };
}

/** True when the site requires external approval before applies (21.8). */
export function approvalWebhookBlocksApply(settings: Readonly<Settings>): boolean {
  return settings["enabled"] === true;
}

/** Reason an apply must be blocked right now, or null when applies are
 * allowed. Shared by the interactive route, the approval webhook, and the
 * worker's auto-apply path so no confirmation path can bypass the gates.
 * `skipApprovalGate` is set by the approval webhook itself: the webhook IS
 * the approval, so it must not block on the gate it exists to satisfy. */
export async function applyGateBlockReason(now: DeepReadonly<Date>, skipApprovalGate = false): Promise<string | null> {
  const [approvalSettings, maintenanceSettings] = await Promise.all([
    getSettings("approval-webhook"),
    getSettings("maintenance-windows"),
  ]);
  const degraded = storageDegradedReason();
  if (degraded !== null) {
    return `Applies paused: ${degraded}`;
  }
  if (!skipApprovalGate && approvalWebhookBlocksApply(approvalSettings)) {
    return "Apply blocked: this instance requires approval through an external workflow (see admin approval-webhook settings)";
  }
  if (maintenanceWindowsBlockApply(maintenanceSettings, now)) {
    return "Applies are only allowed during maintenance windows (see admin maintenance-windows settings)";
  }
  return null;
}

// --- Apply confirmation (shared by API action + approval webhook) ----
// Mirrors the tail of POST /api/v2/runs/:run_id/actions/apply without
// the user/permission layer: the webhook path is machine-to-machine and
// authenticated by HMAC instead. The run must have a completed saved
// plan and must still be `planned`/`planned_and_saved`.

export type ConfirmRunResult = Readonly<{
  ok: boolean;
  status?: string;
  reason?: string;
}>;

export async function confirmRunForApply(
  runId: string,
  options: Readonly<{ isWebhookApproval?: boolean }> = {},
): Promise<ConfirmRunResult> {
  const before = await db.query.runs.findFirst({
    where: and(eq(runs.id, runId), inArray(runs.status, ["planned", "planned_and_saved"])),
  });
  if (before === undefined) {
    return { ok: false, reason: "Run must have a completed saved plan before apply" };
  }
  // The maintenance gate applies to every confirmation path, not only the
  // interactive route (otherwise a confirmation could start an apply outside
  // the allowed schedule). The approval gate applies everywhere except the
  // webhook itself, which is the approval.
  const blockReason = await applyGateBlockReason(new Date(), options.isWebhookApproval === true);
  if (blockReason !== null) {
    return { ok: false, reason: blockReason };
  }
  const workspace = await db.query.workspaces.findFirst({ where: eq(workspaces.id, before.workspaceId) });
  if (workspace === undefined) {
    return { ok: false, reason: "Run workspace no longer exists" };
  }
  if (workspace.executionMode === "agent") {
    const poolId = workspace.agentPoolId;
    if (poolId === null) return { ok: false, reason: "The workspace does not have an agent pool" };
    // Confirmation CAS and apply-job creation are ONE transaction (kanban
    // t_c5f59537): a crash between the two previously left the run confirmed
    // with no job, permanently desynced. A failure rolls back the confirm.
    let queued: AgentJob | undefined;
    let queueError: string | null = null;
    try {
      queued = await db.transaction(async (transaction): Promise<AgentJob | undefined> => {
        const tx = transaction as unknown as typeof db;
        const confirmedTimestamps = {
          ...(before.statusTimestamps ?? {}),
          "confirmed-at": new Date().toISOString(),
        };
        const confirmed = await tx
          .update(runs)
          .set({
            status: "confirmed",
            statusTimestamps: confirmedTimestamps,
          })
          .where(and(eq(runs.id, runId), eq(runs.status, before.status)))
          .returning({ id: runs.id });
        if (confirmed.length === 0) return undefined;
        return insertAgentApplyJobTx(tx, runId, poolId, confirmedTimestamps);
      });
    } catch (error: unknown) {
      queueError = error instanceof Error ? error.message : String(error);
    }
    if (queued === undefined) {
      return {
        ok: false,
        reason:
          queueError === null ? "Run apply is already queued" : `Agent apply job could not be queued: ${queueError}`,
      };
    }
    await auditLog("apply", "runs", runId, null, workspace.orgId, {
      workspaceId: workspace.id,
      fromStatus: before.status,
      toStatus: "apply_queued",
      source: "approval-webhook",
    });
    queueRunNotification(runId, "run:confirmed", "apply_queued");
    void reportRunVcsStatus(runId, "apply_queued");
    return { ok: true, status: "apply_queued" };
  }
  const confirmed = await db
    .update(runs)
    .set({
      status: "confirmed",
      statusTimestamps: {
        ...(before.statusTimestamps ?? {}),
        "confirmed-at": new Date().toISOString(),
      },
    })
    .where(and(eq(runs.id, runId), eq(runs.status, before.status)))
    .returning({ id: runs.id });
  if (confirmed.length === 0) {
    return { ok: false, reason: "Run apply is already queued" };
  }
  await auditLog("apply", "runs", runId, null, workspace.orgId, {
    workspaceId: workspace.id,
    fromStatus: before.status,
    toStatus: "confirmed",
    source: "approval-webhook",
  });
  queueRunNotification(runId, "run:confirmed", "confirmed");
  const { executeApply } = await import("../worker");
  executeApply(runId).catch((error: unknown): void => {
    if (error !== null && error !== undefined) console.error(error);
  });
  return { ok: true, status: "applying" };
}
