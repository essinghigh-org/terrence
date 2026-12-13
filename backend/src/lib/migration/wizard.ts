import { integerSetting } from "../runtime-config";
import { newResourceId } from "../resource-id";
// In-app SQLite → PostgreSQL migration wizard.
//
// Owns the full crash-safe migration flow:
//
//   compatibility → maintenance (drain gate) → drain → WAL checkpoint →
//   schema → copy → finalize → verify → switch (boot config) → restart
//
// Crash-safety contract (kanban t_d900c4e4):
//   - The source SQLite database is only ever READ; the wizard never writes
//     to it after the maintenance flag file (which is app state, not user
//     data). Every step failure leaves the source fully usable.
//   - The copy is idempotent (ON CONFLICT DO NOTHING + IF NOT EXISTS DDL),
//     so an interrupted run resumes safely and a partial target is harmless.
//   - Wizard state is persisted atomically before each step runs; a crash is
//     detected on the next status read (phase → interrupted) and the operator
//     resumes or aborts.
//   - The backend switch is one atomic boot-config write (storage/terrence.json)
//     and the restart is an in-place process exit — no Docker/env edits.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { count, eq, inArray } from "drizzle-orm";
import { envFlag } from "../env";
import { verifyArtifactReferences, type ArtifactReferenceCheck } from "./artifacts";
import { checkpointWal, db, setSqliteWritesPaused } from "../../db";
import { nodeDrainSnapshot } from "../node-drain";
import { readBundledMigrationJournalRows, type MigrationJournalRow } from "../../db/reconcile";
import { agentJobs, assessmentResults, runs } from "../../db/schema";
import { parseBootConfig, writeBootDatabaseConfig, writeDatabaseUrlSecret } from "../boot-config";
import { databaseUrl, isPostgres } from "../../db/driver";
import { encryptSecret, decryptSecretSync } from "../secrets";
import { enterMaintenance, exitMaintenance } from "../maintenance";
import {
  collectDrizzleModes,
  generateCreateIndexSql,
  generateCreateTableSql,
  generateForeignKeySql,
  inspectSourceSchema,
  METADATA_TABLES,
  orderTablesForCopy,
  type ColumnStorageMode,
  type DrizzleColumnMode,
  type IndexDef,
  type TableDef,
} from "./ddl";
import {
  copyTable,
  digestTableSource,
  digestTableTarget,
  syncIdentitySequences,
  validateForeignKeys,
  type CopyTable,
  type ForeignKeyViolation,
} from "./copy";
import type { DeepReadonly } from "../types";
import * as schemaModule from "../../db/schema";

export type WizardPhase =
  | "idle"
  | "draining"
  | "copying"
  | "verifying"
  | "ready_to_switch"
  | "switched"
  | "interrupted"
  | "failed"
  | "aborted";

export type StepStatus = "pending" | "running" | "passed" | "failed" | "skipped";

export type WizardStepKey = "compatibility" | "maintenance" | "drain" | "checkpoint" | "schema" | "copy" | "verify";

export type WizardStep = Readonly<{
  key: WizardStepKey;
  status: StepStatus;
  startedAt: string | null;
  finishedAt: string | null;
  detail: string | null;
  error: string | null;
}>;

export type TableVerifyResult = Readonly<{
  table: string;
  sourceCount: number;
  targetCount: number;
  countMatch: boolean;
  digestMatch: boolean | null;
  digestSkipped: string | null;
}>;

export type MigrationReport = Readonly<{
  artifactReferences: readonly ArtifactReferenceCheck[];
  triggersSkipped: number;
  defaultsDropped: readonly string[];
  checksSkipped: readonly string[];
  indexesSkipped: readonly string[];
  fkViolations: readonly ForeignKeyViolation[];
  journalMatch: boolean;
}>;

export type CopyProgress = Readonly<{
  table: string;
  rows: number;
  totalTables: number;
  doneTables: number;
}>;

type WizardState = Readonly<{
  id: string;
  phase: WizardPhase;
  createdAt: string;
  updatedAt: string;
  targetEncrypted: string;
  targetMasked: string;
  steps: readonly WizardStep[];
  verification: readonly TableVerifyResult[] | null;
  report: MigrationReport | null;
  error: string | null;
  copyProgress: CopyProgress | null;
}>;

export type CompatibilityResult = Readonly<{
  ok: boolean;
  version: string;
  versionSupported: boolean;
  empty: boolean;
  writable: boolean;
  checks: readonly Readonly<{ name: string; ok: boolean; detail: string }>[];
}>;

export type ConnectionTestResult = Readonly<{
  ok: boolean;
  version: string | null;
  database: string | null;
  latencyMs: number | null;
  error: string | null;
}>;

export class WizardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WizardError";
  }
}

class WizardAbortError extends Error {
  constructor() {
    super("Migration aborted");
    this.name = "WizardAbortError";
  }
}

const storageDir = resolve(process.env["STORAGE_DIR"] ?? join(import.meta.dir, "../../../storage"));

export function wizardFilePath(storageDirOverride?: string): string {
  return join(storageDirOverride ?? storageDir, "migration-wizard.json");
}

const MIN_POSTGRES_VERSION = 12;
const DRAIN_POLL_MS = 3_000;
const ACTIVE_RUN_STATUSES = new Set([
  "fetching",
  "fetching_completed",
  "pre_plan_running",
  "pre_plan_completed",
  "planning",
  "cost_estimating",
  "cost_estimated",
  "policy_checking",
  "policy_override",
  "policy_checked",
  "post_plan_running",
  "post_plan_completed",
  "applying",
]);

export function maskPostgresUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "(invalid URL)";
  }
}

function drainTimeoutMs(): number {
  return integerSetting("MIGRATION_DRAIN_TIMEOUT_MS");
}

export function restartDisabled(): boolean {
  return envFlag("TERRENCE_DISABLE_RESTART");
}

export function environmentDatabaseUrlWarning(): string | null {
  const envUrl = process.env["DATABASE_URL"];
  if (envUrl === undefined) return null;
  return "DATABASE_URL is set in the environment (image ENV or compose) and overrides the boot configuration file at startup. The switch step will refuse to run until the variable is removed.";
}

// Keep a single encrypted connection inside the private job record. Legacy
// jobs carry a plaintext targetUrl, which is replaced when the job resumes.
export type PublicWizardState = Omit<WizardState, "targetEncrypted"> & Readonly<{ canResume: boolean }>;

function visibleState(state: WizardState): PublicWizardState {
  const { targetEncrypted, ...status } = state;
  const canResume = targetEncrypted !== "" && ["aborted", "failed", "interrupted"].includes(state.phase);
  return { ...status, canResume };
}

function readReport(raw: unknown): MigrationReport | null {
  if (raw === null || typeof raw !== "object") return null;
  const report = raw as Partial<MigrationReport>;
  return {
    artifactReferences: Array.isArray(report.artifactReferences) ? report.artifactReferences : [],
    triggersSkipped: typeof report.triggersSkipped === "number" ? report.triggersSkipped : 0,
    defaultsDropped: Array.isArray(report.defaultsDropped) ? report.defaultsDropped : [],
    checksSkipped: Array.isArray(report.checksSkipped) ? report.checksSkipped : [],
    indexesSkipped: Array.isArray(report.indexesSkipped) ? report.indexesSkipped : [],
    fkViolations: Array.isArray(report.fkViolations) ? report.fkViolations : [],
    journalMatch: report.journalMatch === true,
  };
}

function readProgress(value: unknown): CopyProgress | null {
  if (value === null || typeof value !== "object") return null;
  const p = value as Partial<CopyProgress>;
  if (
    typeof p.table !== "string" ||
    typeof p.rows !== "number" ||
    typeof p.totalTables !== "number" ||
    typeof p.doneTables !== "number"
  )
    return null;
  return { table: p.table, rows: p.rows, totalTables: p.totalTables, doneTables: p.doneTables };
}

function parseWizardState(raw: unknown): WizardState | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record["id"] !== "string" || typeof record["phase"] !== "string") return null;
  const connection = record["targetEncrypted"] ?? record["targetUrl"];
  const steps = Array.isArray(record["steps"])
    ? (record["steps"] as readonly unknown[])
        .filter((step): boolean => step !== null && typeof step === "object")
        .map((step): WizardStep => {
          const s = step as Record<string, unknown>;
          return {
            key: s["key"] as WizardStepKey,
            status: s["status"] as StepStatus,
            startedAt: typeof s["startedAt"] === "string" ? s["startedAt"] : null,
            finishedAt: typeof s["finishedAt"] === "string" ? s["finishedAt"] : null,
            detail: typeof s["detail"] === "string" ? s["detail"] : null,
            error: typeof s["error"] === "string" ? s["error"] : null,
          };
        })
    : [];
  return {
    id: record["id"],
    phase: record["phase"] as WizardPhase,
    createdAt: typeof record["createdAt"] === "string" ? record["createdAt"] : new Date().toISOString(),
    updatedAt: typeof record["updatedAt"] === "string" ? record["updatedAt"] : new Date().toISOString(),
    targetEncrypted: typeof connection === "string" ? connection : "",
    targetMasked: typeof record["targetMasked"] === "string" ? maskPostgresUrl(record["targetMasked"]) : "",
    steps,
    verification: Array.isArray(record["verification"]) ? (record["verification"] as TableVerifyResult[]) : null,
    report: readReport(record["report"]),
    error: typeof record["error"] === "string" ? record["error"] : null,
    copyProgress: readProgress(record["copyProgress"]),
  };
}

function loadWizardState(): WizardState | null {
  try {
    const text = readFileSync(wizardFilePath(), "utf8");
    return parseWizardState(JSON.parse(text));
  } catch (error: unknown) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

function saveWizardState(state: WizardState): WizardState {
  const next: WizardState = { ...state, updatedAt: new Date().toISOString() };
  const path = wizardFilePath();
  const tmp = `${path}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  return next;
}

export function freshSteps(): WizardStep[] {
  return [
    { key: "compatibility", status: "pending", startedAt: null, finishedAt: null, detail: null, error: null },
    { key: "maintenance", status: "pending", startedAt: null, finishedAt: null, detail: null, error: null },
    { key: "drain", status: "pending", startedAt: null, finishedAt: null, detail: null, error: null },
    { key: "checkpoint", status: "pending", startedAt: null, finishedAt: null, detail: null, error: null },
    { key: "schema", status: "pending", startedAt: null, finishedAt: null, detail: null, error: null },
    { key: "copy", status: "pending", startedAt: null, finishedAt: null, detail: null, error: null },
    { key: "verify", status: "pending", startedAt: null, finishedAt: null, detail: null, error: null },
  ];
}

/** Open a Bun.sql connection to the target PostgreSQL database.
 * max: 1 — the migration is a single-operator, sequential maintenance
 * operation, and Bun.SQL only permits manual transaction control (BEGIN /
 * ROLLBACK, used by the schema-writable probe) on single-connection pools. */
type MigrationSql = {
  readonly unsafe: <T = unknown>(query: string, values?: readonly unknown[]) => Promise<T[]>;
  readonly end: (options?: { readonly timeout?: number }) => Promise<void>;
};

function validateTarget(url: string): void {
  try {
    parseBootConfig({ database: { driver: "postgres", url } }, "migration target");
  } catch {
    throw new WizardError("Enter a valid PostgreSQL connection URL with a host.");
  }
}
async function openPostgres(url: string): Promise<MigrationSql> {
  validateTarget(url);
  return new Bun.SQL({ url, max: 1 });
}

/** Test a PostgreSQL connection and report server/database/latency. */
export async function testConnection(url: string): Promise<ConnectionTestResult> {
  const started = performance.now();
  let sql: MigrationSql | null = null;
  try {
    sql = await openPostgres(url);
    const rows = await sql.unsafe<PostgresVersionRow>("SELECT version() AS version, current_database() AS database");
    const version = typeof rows[0]?.version === "string" ? rows[0].version : null;
    const database = typeof rows[0]?.database === "string" ? rows[0].database : null;
    return { ok: true, version, database, latencyMs: Math.round(performance.now() - started), error: null };
  } catch (error: unknown) {
    return {
      ok: false,
      version: null,
      database: null,
      latencyMs: Math.round(performance.now() - started),
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (sql !== null) {
      try {
        await sql.end();
      } catch {
        /* best effort */
      }
    }
  }
}

function parsePostgresVersion(version: string): number {
  const match = /PostgreSQL\s+(\d+)/i.exec(version);
  if (match === null) return 0;
  return Number(match[1]);
}

type CompatibilityCheck = { name: string; ok: boolean; detail: string };
type PostgresVersionRow = Readonly<{ version?: unknown; database?: unknown }>;
type PostgresCountRow = Readonly<{ n?: string | number }>;

async function checkTemporaryTableWritable(sql: MigrationSql): Promise<CompatibilityCheck> {
  try {
    await sql.unsafe("CREATE TEMP TABLE _terrence_probe (id integer)");
    await sql.unsafe("DROP TABLE _terrence_probe");
    return { name: "temp-writable", ok: true, detail: "Temporary tables can be created" };
  } catch (error: unknown) {
    return {
      name: "temp-writable",
      ok: false,
      detail: `Cannot create temporary tables: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function checkSchemaWritable(sql: MigrationSql): Promise<CompatibilityCheck> {
  try {
    await sql.unsafe("BEGIN; CREATE TABLE _terrence_schema_probe (id integer); ROLLBACK");
    return { name: "schema-writable", ok: true, detail: "Schema creation works in this database" };
  } catch (error: unknown) {
    return {
      name: "schema-writable",
      ok: false,
      detail: `Cannot create tables in this database: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function checkReplicaRoleWritable(sql: MigrationSql): Promise<CompatibilityCheck> {
  try {
    // The copy disables FK enforcement with session_replication_role, which
    // requires superuser (or the SET privilege); the check mirrors the copy
    // so the operator learns about it before the migration starts.
    await sql.unsafe("SET session_replication_role = replica");
    await sql.unsafe("SET session_replication_role = origin");
    return { name: "replica-role", ok: true, detail: "FK enforcement can be suspended during the copy" };
  } catch (error: unknown) {
    return {
      name: "replica-role",
      ok: false,
      detail: `Cannot suspend FK enforcement: ${error instanceof Error ? error.message : String(error)}. The target role needs superuser or SET privileges.`,
    };
  }
}

/** Check the target is empty, recent enough, and writable. */
export async function checkCompatibility(url: string): Promise<CompatibilityResult> {
  const checks: CompatibilityCheck[] = [];
  let sql: MigrationSql | null = null;
  try {
    sql = await openPostgres(url);
    const versionRow = await sql.unsafe<PostgresVersionRow>("SELECT version() AS version");
    const version = typeof versionRow[0]?.version === "string" ? versionRow[0].version : "unknown";
    const major = parsePostgresVersion(version);
    const versionSupported = major >= MIN_POSTGRES_VERSION;
    checks.push({
      name: "version",
      ok: versionSupported,
      detail: versionSupported
        ? `PostgreSQL ${major} (requires ${MIN_POSTGRES_VERSION}+)`
        : `PostgreSQL ${major} is older than the supported minimum (${MIN_POSTGRES_VERSION})`,
    });

    const tableRow = await sql.unsafe<PostgresCountRow>(
      "SELECT count(*)::bigint AS n FROM information_schema.tables WHERE table_schema = 'public'",
    );
    const tableCount = Number(tableRow[0]?.n ?? 0);
    const journalRow = await sql.unsafe<PostgresCountRow>(
      "SELECT count(*)::bigint AS n FROM information_schema.tables WHERE table_schema = 'drizzle'",
    );
    const journalTables = Number(journalRow[0]?.n ?? 0);
    const empty = tableCount === 0 && journalTables === 0;
    checks.push({
      name: "empty",
      ok: empty,
      detail: empty
        ? "Target database has no existing schema"
        : `Target database already has ${tableCount} table(s) in public and ${journalTables} in drizzle; refusing to migrate into a non-empty database`,
    });

    checks.push(await checkTemporaryTableWritable(sql));
    checks.push(await checkSchemaWritable(sql));
    checks.push(await checkReplicaRoleWritable(sql));
    return {
      ok: checks.every((check): boolean => check.ok),
      version,
      versionSupported,
      empty,
      writable: checks.every((check): boolean => check.name !== "schema-writable" || check.ok),
      checks,
    };
  } catch (error: unknown) {
    checks.push({
      name: "connection",
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    });
    return {
      ok: false,
      version: "unknown",
      versionSupported: false,
      empty: false,
      writable: false,
      checks,
    };
  } finally {
    if (sql !== null) {
      try {
        await sql.end();
      } catch {
        /* best effort */
      }
    }
  }
}

/** Resolve the live SQLite source path (the wizard only runs from SQLite). */
export function sourceSqlitePath(): { path: string; memory: boolean } {
  if (isPostgres) {
    throw new WizardError("The wizard migrates SQLite → PostgreSQL; the current backend is already PostgreSQL.");
  }
  if (databaseUrl === ":memory:") return { path: ":memory:", memory: true };
  const path = databaseUrl.replace(/^file:/, "");
  return { path, memory: false };
}

type TablePlan = Readonly<{
  def: TableDef;
  modes: ReadonlyMap<string, DrizzleColumnMode>;
  copy: CopyTable;
  fkNames: readonly string[];
}>;

type ReadonlySourceSchema = Readonly<{
  tables: readonly TableDef[];
  indexes: readonly IndexDef[];
  triggers: readonly Readonly<{ name: string; sql: string }>[];
}>;

function copyMode(declaredType: string, drizzleMode: DrizzleColumnMode | undefined): ColumnStorageMode {
  if (drizzleMode === "boolean") return "boolean";
  if (drizzleMode === "json") return "json";
  switch (declaredType) {
    case "SERIAL":
    case "INTEGER":
      return "integer";
    case "REAL":
      return "real";
    case "NUMERIC":
      return "numeric";
    case "BLOB":
      return "blob";
    case "BOOLEAN":
      return "boolean";
    case "DATETIME":
      return "datetime";
    default:
      return "text";
  }
}

function buildTablePlan(
  table: TableDef,
  modes: Readonly<ReadonlyMap<string, DrizzleColumnMode>>,
  indexes: readonly IndexDef[],
): TablePlan {
  const pkColumns =
    table.compositePk !== null && table.compositePk.length > 0
      ? table.compositePk
      : table.columns.filter((column): boolean => column.primaryKey).map((column): string => column.name);
  // A role assignment has a compound unique index but no primary key.
  // A partial or nullable unique index cannot order every row unambiguously.
  const orderKey =
    pkColumns.length > 0
      ? pkColumns
      : (indexes
          .find(
            (index): boolean =>
              index.table === table.name &&
              index.unique &&
              index.where === null &&
              index.skipped === null &&
              index.columns.every((name): boolean =>
                table.columns.some((column): boolean => `"${column.name}"` === name && column.notNull),
              ),
          )
          ?.columns.map((name): string => name.slice(1, -1)) ?? []);
  const copy: CopyTable = {
    name: table.name,
    columns: table.columns.map((column): { name: string; mode: ColumnStorageMode } => ({
      name: column.name,
      mode: copyMode(column.declaredType, modes.get(column.name)),
    })),
    pkColumns: orderKey,
  };
  const fkCount =
    table.columns.reduce((acc, column): number => acc + (column.references === null ? 0 : 1), 0) +
    table.tableForeignKeys.length;
  const fkNames = Array.from({ length: fkCount }, (_, index): string => `fk_${table.name}_${index}`);
  return { def: table, modes, copy, fkNames };
}

function planTables(schema: ReadonlySourceSchema): TablePlan[] {
  const modes = collectDrizzleModes(schemaModule);
  return schema.tables
    .filter((table): boolean => !METADATA_TABLES.has(table.name))
    .map((table): TablePlan => buildTablePlan(table, modes.get(table.name) ?? new Map(), schema.indexes));
}

function booleanColumns(plans: DeepReadonly<TablePlan[]>): ReadonlyMap<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const { def, modes } of plans) {
    const names = def.columns
      .filter((column): boolean => modes.get(column.name) === "boolean")
      .map((column): string => column.name);
    if (names.length > 0) result.set(def.name, new Set(names));
  }
  return result;
}

function assertNoUnparsedColumns(table: TableDef): void {
  for (const column of table.columns) {
    if (column.name.startsWith("__unparsed_")) {
      throw new WizardError(
        `Cannot migrate table "${table.name}": its CREATE TABLE statement contains a column definition the wizard could not parse. ` +
          "The source database was not modified; report this table's schema to the maintainers.",
      );
    }
  }
}

let runningJob: Promise<void> | null = null;
let cancelRequested = false;
let changingTarget = false;

export function wizardJobRunning(): boolean {
  return changingTarget || runningJob !== null;
}

async function changeTarget(action: () => Promise<WizardState>): Promise<PublicWizardState> {
  if (wizardJobRunning()) throw new WizardError("A migration is already running.");
  changingTarget = true;
  try {
    return visibleState(await action());
  } finally {
    changingTarget = false;
  }
}

export function requestCancel(): void {
  if (changingTarget) throw new WizardError("The database selection is changing. Wait for the request to finish.");
  if (runningJob !== null) cancelRequested = true;
  else abortMigration();
}

/** Read current wizard state; a crash mid-flight surfaces as `interrupted`. */
export function wizardStatus(): PublicWizardState | null {
  const state = loadWizardState();
  if (state === null) return null;
  const midFlight = state.phase === "draining" || state.phase === "copying" || state.phase === "verifying";
  if (midFlight && runningJob === null) {
    const steps = state.steps.map(
      (step): WizardStep =>
        step.status === "running"
          ? { ...step, status: "failed" as const, error: "Interrupted by process restart" }
          : step,
    );
    return visibleState(
      saveWizardState({
        ...state,
        phase: "interrupted",
        steps,
        error: "The migration was interrupted by a process restart.",
      }),
    );
  }
  return visibleState(state);
}

function migrationTarget(url: string): Readonly<{ target: string; existing: WizardState | null }> {
  const previous = loadWizardState();
  if (previous?.phase === "switched") throw new WizardError("Restart to use the selected database.");
  const saved = previous === null ? "" : decryptSecretSync(previous.targetEncrypted, storageDir);
  if (url === "" && (!previous || !visibleState(previous).canResume))
    throw new WizardError("There is no saved migration to resume.");
  const target = url || saved;
  validateTarget(target);
  if (previous !== null && saved !== target && previous.phase !== "aborted") {
    throw new WizardError("Cancel the previous attempt before choosing a different database.");
  }
  return { target, existing: saved === target ? previous : null };
}

/** Starting a different target requires abandoning the previous attempt. */
export async function startMigration(url: string): Promise<PublicWizardState> {
  return changeTarget(async () => {
    sourceSqlitePath();
    const { target, existing } = migrationTarget(url);
    const state = saveWizardState({
      id: existing?.id ?? newResourceId("mig"),
      phase: "draining",
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      targetEncrypted: await encryptSecret(target, { force: true }),
      targetMasked: maskPostgresUrl(target),
      steps: existing?.steps ?? freshSteps(),
      verification: null,
      report: null,
      error: null,
      copyProgress: null,
    });
    cancelRequested = false;
    runningJob = runMigrationJob(state, target);
    void runningJob.catch((): void => {
      console.error("[terrence] Migration job failed unexpectedly. Check the wizard status.");
    });
    return state;
  });
}

function stepIndex(state: WizardState, key: WizardStepKey): number {
  return state.steps.findIndex((step): boolean => step.key === key);
}

type JobContext = Readonly<{
  state: WizardState;
  target: MigrationSql;
  source: Readonly<Database> | null;
  setState: (next: WizardState) => void;
}>;

async function runMigrationJob(initial: WizardState, url: string): Promise<void> {
  let client: MigrationSql | null = null;
  let source: Database | null = null;
  let cachedIndexes: readonly IndexDef[] = [];
  let lastProgressPersist = 0;
  try {
    const target = await openPostgres(url);
    client = target;
    let state = initial;
    const run = async (stepKey: WizardStepKey, fn: (ctx: Readonly<JobContext>) => Promise<void>): Promise<void> => {
      if (cancelRequested) throw new WizardAbortError();
      const index = stepIndex(state, stepKey);
      const startedAt = new Date().toISOString();
      state = saveWizardState({
        ...state,
        phase: stepKey === "copy" ? "copying" : stepKey === "verify" ? "verifying" : "draining",
        steps: state.steps.map(
          (step, i): WizardStep => (i === index ? { ...step, status: "running", startedAt, error: null } : step),
        ),
      });
      try {
        await fn({
          get state() {
            return state;
          },
          target,
          source,
          setState: (next): void => {
            state = next;
          },
        });
        if (cancelRequested) throw new WizardAbortError();
        state = saveWizardState({
          ...state,
          steps: state.steps.map(
            (step, i): WizardStep =>
              i === index ? { ...step, status: "passed", finishedAt: new Date().toISOString() } : step,
          ),
        });
      } catch (error: unknown) {
        if (error instanceof WizardAbortError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        state = saveWizardState({
          ...state,
          phase: "failed",
          error: message,
          steps: state.steps.map(
            (step, i): WizardStep =>
              i === index ? { ...step, status: "failed", finishedAt: new Date().toISOString(), error: message } : step,
          ),
        });
        throw error;
      }
    };

    await run("compatibility", async (): Promise<void> => {
      // Resume: when an interrupted run already built the target schema for
      // the SAME target, the target is no longer empty and the empty-target
      // check would wrongly block resumption. Every other compatibility check
      // still runs; only the emptiness requirement is lifted.
      const resuming = initial.steps.some((step): boolean => step.key === "schema" && step.status === "passed");
      const compat = await checkCompatibility(url);
      const failed = compat.checks.filter((check): boolean => !check.ok && !(resuming && check.name === "empty"));
      if (failed.length > 0)
        throw new WizardError(`Target compatibility check failed: ${failed.map((check) => check.detail).join("; ")}`);
    });
    await run("maintenance", async (): Promise<void> => {
      enterMaintenance("Database migration in progress (SQLite → PostgreSQL)", "migration-wizard");
    });
    await run("drain", async (ctx): Promise<void> => {
      await waitForDrain(ctx);
    });
    await run("checkpoint", async (): Promise<void> => {
      await checkpointWithRetries();
    });
    const sourceSnapshot = openSourceSnapshot();
    source = sourceSnapshot;
    let plans: TablePlan[] = [];
    let report = emptyReport();
    await run("schema", async (ctx): Promise<void> => {
      const schema = inspectSourceSchema(sourceSnapshot);
      for (const table of schema.tables) assertNoUnparsedColumns(table);
      cachedIndexes = schema.indexes;
      plans = planTables(schema);
      const ordered = orderTablesForCopy(schema.tables);
      // FK cycles are fine: constraints are added NOT VALID in a second pass
      // after all tables exist, and the copy runs with FK enforcement off
      // (session_replication_role = replica), so insertion order is free.
      // VALIDATE CONSTRAINT in the verify step is the integrity gate.
      report = {
        artifactReferences: [],
        triggersSkipped: schema.triggers.length,
        defaultsDropped: schema.tables.flatMap((table): string[] =>
          table.columns
            .filter((column): boolean => column.defaultDropped)
            .map((column): string => `${table.name}.${column.name}`),
        ),
        checksSkipped: schema.tables
          .filter((table): boolean => table.tableChecksSkipped > 0)
          .map((table): string => table.name),
        indexesSkipped: [],
        fkViolations: [],
        journalMatch: false,
      };
      // Every table is created (ordered + cycle members); the NOT VALID FK
      // statements are added in a SECOND pass once all tables exist. The
      // schema has genuine FK cycles (e.g. users <-> teams), so the strict
      // order only matters for the two-pass separation, not within a pass.
      const orderedPlans = [...ordered.ordered, ...ordered.cycle]
        .map((name): TablePlan | undefined => plans.find((plan): boolean => plan.def.name === name))
        .filter((plan): plan is TablePlan => plan !== undefined);
      for (const plan of orderedPlans) {
        await target.unsafe(generateCreateTableSql(plan.def, plan.modes));
      }
      const booleanColumnsByTable = booleanColumns(plans);
      for (const index of cachedIndexes) {
        if (!index.unique || index.skipped !== null) continue;
        if (index.table === "" || !plans.some((plan): boolean => plan.def.name === index.table)) continue;
        const indexSql = generateCreateIndexSql(index, booleanColumnsByTable.get(index.table));
        await target.unsafe(indexSql).catch((error: unknown): never => {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`Unique index "${index.name}" on "${index.table}" failed (${indexSql}): ${message}`);
        });
      }
      for (const plan of orderedPlans) {
        const fkStatements = generateForeignKeySql(plan.def);
        if (fkStatements.length > 0) await target.unsafe(fkStatements.join("\n"));
      }
      await seedMigrationJournal(target);
      ctx.setState({ ...ctx.state, report });
    });
    await run("copy", async (ctx): Promise<void> => {
      const ordered = orderTablesForCopy(plans.map((plan): TableDef => plan.def));
      // Cyclic tables are appended: with FK enforcement off during the copy
      // (replica role), insertion order is irrelevant.
      const copyOrder = [...ordered.ordered, ...ordered.cycle];
      // FK checks (and other triggers) are disabled for the duration of the
      // copy; NOT VALID constraints otherwise reject inserts that reference
      // rows copied later in the cycle. Requires superuser or SET privilege.
      await target.unsafe("SET session_replication_role = replica");
      try {
        let done = 0;
        for (const tableName of copyOrder) {
          if (cancelRequested) throw new WizardAbortError();
          const plan = plans.find((p): boolean => p.def.name === tableName);
          if (plan === undefined) continue;
          const startedAt = Date.now();
          try {
            await copyTable(sourceSnapshot, target, plan.copy, {
              isCancelled: (): boolean => cancelRequested,
              onBatch: (batch): void => {
                const now = Date.now();
                if (now - lastProgressPersist >= 2_000) {
                  lastProgressPersist = now;
                  ctx.setState(
                    saveWizardState({
                      ...ctx.state,
                      copyProgress: {
                        table: tableName,
                        rows: batch.rowsCopied,
                        totalTables: plans.length,
                        doneTables: done,
                      },
                    }),
                  );
                }
              },
            });
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`Copy of table "${tableName}" failed: ${message}`);
          }
          done += 1;
          ctx.setState({
            ...ctx.state,
            copyProgress: { table: tableName, rows: 0, totalTables: plans.length, doneTables: done },
            steps: ctx.state.steps.map(
              (step): WizardStep =>
                step.key === "copy"
                  ? {
                      ...step,
                      detail: `Copied ${done}/${plans.length} tables (${Math.round((Date.now() - startedAt) / 1000)}s on ${tableName})`,
                    }
                  : step,
            ),
          });
        }
      } finally {
        await target.unsafe("SET session_replication_role = origin");
      }
      await syncIdentitySequences(
        target,
        plans.map((plan): CopyTable => plan.copy),
      ).catch((error: unknown): never => {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Identity sequence sync failed: ${message}`);
      });
      const skippedIndexes: string[] = [];
      // Boolean columns (drizzle `boolean` mode) store 0/1 in SQLite; the
      // partial-index WHERE clauses need those literals rewritten for PG.
      // Scoped per table so an identically named non-boolean column in another
      // table is never rewritten.
      const booleanColumnsByTable = booleanColumns(plans);
      for (const index of cachedIndexes) {
        if (index.skipped !== null) {
          skippedIndexes.push(index.name);
          continue;
        }
        if (index.table === "" || !plans.some((plan): boolean => plan.def.name === index.table)) continue;
        const indexSql = generateCreateIndexSql(index, booleanColumnsByTable.get(index.table));
        await target.unsafe(indexSql).catch((error: unknown): never => {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`Index "${index.name}" on "${index.table}" failed (${indexSql}): ${message}`);
        });
      }
      report = { ...report, indexesSkipped: skippedIndexes };
      ctx.setState({ ...ctx.state, report });
    });
    await run("verify", async (ctx): Promise<void> => {
      const priorCopy = initial.steps.some((step) => step.key === "schema" && step.status === "passed");
      await target.unsafe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const verification = await verifyTables(sourceSnapshot, target, plans, priorCopy);
      await target.unsafe("COMMIT");
      const fkNames = new Map(plans.map((plan): [string, readonly string[]] => [plan.def.name, plan.fkNames]));
      const violations = await validateForeignKeys(
        target,
        plans.map((plan): CopyTable => plan.copy),
        fkNames,
      );
      const journalMatch = await verifyJournal(target);
      const artifactReferences = await verifyArtifactReferences(sourceSnapshot);
      report = { ...report, fkViolations: violations, journalMatch, artifactReferences };
      ctx.setState({ ...ctx.state, report, verification, copyProgress: null });
      if (artifactReferences.some((check) => check.unavailable > 0)) {
        throw new WizardError(
          "Artifact verification failed: restore the referenced files in shared storage before resuming migration. The database was not switched.",
        );
      }
      const mismatches = verification.filter((row): boolean => !row.countMatch || row.digestMatch === false);
      if (mismatches.length > 0 || violations.length > 0 || !journalMatch) {
        const mismatchDetails = mismatches
          .map((m): string => `${m.table} (src=${m.sourceCount}, dst=${m.targetCount}, digest=${m.digestMatch})`)
          .join("; ");
        throw new WizardError(
          `Verification failed: ${mismatches.length} table(s) with count/digest mismatch (${mismatchDetails}), ${violations.length} FK violation(s), journal ${journalMatch ? "ok" : "mismatch"}. ` +
            "The source database was not modified; the target can be wiped and the migration resumed.",
        );
      }
      // Durable migration manifest (per the wizard spec): one JSON file per
      // completed migration with per-table row counts, so an operator can
      // audit what moved without opening the databases. The source SQLite
      // database is never modified and remains the rollback image.
      writeMigrationManifest(ctx.state, verification, artifactReferences);
      // The copy is done and verified; normal operation can resume on the
      // source until the operator decides to switch.
      exitMaintenance();
      ctx.setState({
        ...ctx.state,
        phase: "ready_to_switch",
        verification,
        report,
        copyProgress: null,
        error: null,
      });
    });
  } catch (error: unknown) {
    if (error instanceof WizardAbortError) {
      const current = loadWizardState();
      if (current !== null) {
        exitMaintenance();
        saveWizardState({ ...current, phase: "aborted", error: "Migration aborted by the operator." });
      }
      return;
    }
    // Step failures are persisted by `run`; make sure the phase reflects it.
    exitMaintenance();
    const current = loadWizardState();
    const midFlight =
      current !== null &&
      (current.phase === "draining" || current.phase === "copying" || current.phase === "verifying");
    if (midFlight) {
      saveWizardState({
        ...current,
        phase: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  } finally {
    exitMaintenance();
    if (source !== null) closeSourceSnapshot(source);
    try {
      await client?.end();
    } catch {
      /* best effort */
    }
    runningJob = null;
    cancelRequested = false;
  }
}

// Polling the wizard refreshes the operator's last-use time and the
// controller continues to report liveness during review. The initial copy
// includes both timestamps. Rechecks still hash every credential and grant.
function durableColumns(table: CopyTable): CopyTable {
  const activity =
    table.name === "api_tokens"
      ? "last_used_at"
      : table.name === "control_plane_nodes"
        ? "last_heartbeat_at"
        : undefined;
  return activity === undefined
    ? table
    : { ...table, columns: table.columns.filter((column) => column.name !== activity) };
}

/** Ordered digests already count every row. Only keyless legacy tables
 * need separate count queries. */
async function verifyTables(
  snapshot: Readonly<Database>,
  target: MigrationSql,
  plans: DeepReadonly<TablePlan[]>,
  rechecking: boolean,
): Promise<TableVerifyResult[]> {
  const results: TableVerifyResult[] = [];
  for (const { copy } of plans) {
    const table = rechecking ? durableColumns(copy) : copy;
    if (cancelRequested) throw new WizardAbortError();
    if (table.pkColumns.length > 0) {
      const source = digestTableSource(snapshot, table);
      const destination = await digestTableTarget(target, table);
      results.push({
        table: table.name,
        sourceCount: source.rows,
        targetCount: destination.rows,
        countMatch: source.rows === destination.rows,
        digestMatch: source.digest === destination.digest,
        digestSkipped: null,
      });
    } else {
      const query = `SELECT count(*) AS n FROM "${table.name.replaceAll('"', '""')}"`;
      const sourceCount = (snapshot.query(query).get() as { n: number }).n;
      const targetCount = Number((await target.unsafe<PostgresCountRow>(query))[0]?.n ?? 0);
      results.push({
        table: table.name,
        sourceCount,
        targetCount,
        countMatch: sourceCount === targetCount,
        digestMatch: null,
        digestSkipped: "No non-null unique key. Verified count and foreign keys.",
      });
    }
  }
  return results;
}

function openSourceSnapshot(reserve = false): Database {
  const { path, memory } = sourceSqlitePath();
  if (memory) throw new WizardError("Cannot migrate an in-memory source database.");
  const client = new Database(path, { readonly: !reserve, create: false });
  try {
    // The copy is an ordinary WAL reader. At cutover, reserve the writer
    // slot until the boot file is published so another connection cannot
    // commit between the final snapshot and the switch. Never write data.
    client.run(reserve ? "BEGIN IMMEDIATE" : "BEGIN");
    if (reserve) client.run("PRAGMA query_only = ON");
    client.query("SELECT 1 FROM sqlite_master").get();
    return client;
  } catch (error) {
    closeSourceSnapshot(client);
    if (reserve) throw new WizardError("Could not reserve SQLite for the switch. Pause writes and retry.");
    throw error;
  }
}

function closeSourceSnapshot(client: Readonly<Database>): void {
  try {
    client.run("ROLLBACK");
  } catch {
    /* best effort */
  }
  try {
    client.close();
  } catch {
    /* best effort */
  }
}

async function checkpointWithRetries(): Promise<void> {
  const attempts = integerSetting("MIGRATION_CHECKPOINT_RETRIES");
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      checkpointWal();
      return;
    } catch (error: unknown) {
      if (attempt === attempts) throw error;
      await new Promise((resolvePromise): void => {
        setTimeout(resolvePromise, 2_000);
      });
    }
  }
}

async function waitForDrain(ctx: Readonly<JobContext>): Promise<void> {
  if (envFlag("MIGRATION_SKIP_DRAIN")) {
    ctx.setState({
      ...ctx.state,
      steps: ctx.state.steps.map(
        (step): WizardStep => (step.key === "drain" ? { ...step, detail: "No active runs remain" } : step),
      ),
    });
    return;
  }
  const timeoutMs = drainTimeoutMs();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (cancelRequested) throw new WizardAbortError();
    const [activeRuns, claimedAgentJobs, runningAssessments] = await Promise.all([
      db
        .select({ n: count() })
        .from(runs)
        .where(inArray(runs.status, [...ACTIVE_RUN_STATUSES])),
      db.select({ n: count() }).from(agentJobs).where(eq(agentJobs.status, "claimed")),
      db.select({ n: count() }).from(assessmentResults).where(eq(assessmentResults.status, "running")),
    ]);
    const active = activeRuns[0]?.n ?? 0;
    const claimed = claimedAgentJobs[0]?.n ?? 0;
    const assessments = runningAssessments[0]?.n ?? 0;
    const jobs = nodeDrainSnapshot().activeDurableJobs;
    if (active === 0 && claimed === 0 && assessments === 0 && jobs === 0) {
      ctx.setState({
        ...ctx.state,
        steps: ctx.state.steps.map(
          (step): WizardStep => (step.key === "drain" ? { ...step, detail: "No active runs remain" } : step),
        ),
      });
      return;
    }
    ctx.setState({
      ...ctx.state,
      steps: ctx.state.steps.map(
        (step): WizardStep =>
          step.key === "drain"
            ? {
                ...step,
                detail: `Waiting: ${active} run(s), ${claimed} agent job(s), ${assessments} assessment(s), ${jobs} background job(s) in progress`,
              }
            : step,
      ),
    });
    if (Date.now() > deadline) {
      throw new WizardError(
        `Drain timed out after ${Math.round(timeoutMs / 60_000)} minutes: ${active} run(s), ${claimed} agent job(s), ${assessments} assessment(s), ${jobs} background job(s) still active. ` +
          "The source database was not modified. Cancel the runs, then resume the migration.",
      );
    }
    await new Promise((resolvePromise): void => {
      setTimeout(resolvePromise, DRAIN_POLL_MS);
    });
  }
}

// ---------------------------------------------------------------------------
// Journal handling: seed and verify against the target dialect's bundled
// migration journal. The source SQLite journal has different SQL hashes and
// cannot be used to satisfy the PostgreSQL migrator.
// ---------------------------------------------------------------------------
function postgresMigrationJournalRows(): readonly MigrationJournalRow[] {
  return readBundledMigrationJournalRows(join(import.meta.dir, "../../../drizzle/pg"));
}

async function seedMigrationJournal(target: MigrationSql): Promise<void> {
  const rows = postgresMigrationJournalRows();
  await target.unsafe("CREATE SCHEMA IF NOT EXISTS drizzle");
  await target.unsafe(
    `CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
       id serial PRIMARY KEY,
       hash text NOT NULL,
       created_at bigint NOT NULL
     )`,
  );
  await target.unsafe("DELETE FROM drizzle.__drizzle_migrations");
  if (rows.length > 0) {
    const params: unknown[] = [];
    const groups: string[] = [];
    for (const row of rows) {
      params.push(row.hash, row.createdAt);
      groups.push(`($${params.length - 1}, $${params.length})`);
    }
    await target.unsafe(
      `INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ${groups.join(", ")}`,
      params,
    );
  }
}

async function verifyJournal(target: MigrationSql): Promise<boolean> {
  const expectedRows = postgresMigrationJournalRows();
  const targetRows = await target.unsafe<Readonly<{ hash: string; createdAt: number | string | bigint }>>(
    'SELECT hash, created_at::bigint AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id',
  );
  if (expectedRows.length !== targetRows.length) return false;
  return expectedRows.every(
    (row, index): boolean =>
      row.hash === targetRows[index]?.hash && row.createdAt === Number(targetRows[index]?.createdAt ?? 0),
  );
}

function emptyReport(): MigrationReport {
  return {
    artifactReferences: [],
    triggersSkipped: 0,
    defaultsDropped: [],
    checksSkipped: [],
    indexesSkipped: [],
    fkViolations: [],
    journalMatch: false,
  };
}

/** Write the durable migration manifest: migration-<yyyy-mm-dd>.json. */
function writeMigrationManifest(
  state: WizardState,
  verification: readonly TableVerifyResult[],
  artifactReferences: readonly ArtifactReferenceCheck[],
): void {
  const manifest = {
    source: "sqlite",
    destination: "postgres",
    started_at: state.createdAt,
    completed_at: new Date().toISOString(),
    tables: Object.fromEntries(verification.map((row): [string, number] => [row.table, row.sourceCount])),
    artifact_references: artifactReferences,
  };
  const name = `migration-${new Date().toISOString().slice(0, 10)}.json`;
  const path = join(storageDir, name);
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  console.log(`[terrence] Migration manifest written to ${path}`);
}

/** Abort a running or stalled migration; maintenance turns off immediately. */
function abortMigration(): WizardState {
  const state = loadWizardState();
  if (state === null) throw new WizardError("No migration is in progress.");
  if (state.phase === "switched") {
    throw new WizardError(
      "The backend has already been switched to PostgreSQL. Roll back by editing or removing the boot configuration file (storage/terrence.json).",
    );
  }
  exitMaintenance();
  return saveWizardState({ ...state, phase: "aborted", error: "Migration aborted by the operator." });
}

/** The operator can spend time reviewing a completed copy. Recheck the
 * live databases and files before changing the next boot, including when a
 * previous controller wrote an incomplete report. */
async function verifyAndSwitch(url: string, urlSecret: string): Promise<void> {
  const target = await openPostgres(url);
  let snapshot: Database | null = null;
  try {
    snapshot = openSourceSnapshot(true);
    const plans = planTables(inspectSourceSchema(snapshot));
    await target.unsafe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const verification = await verifyTables(snapshot, target, plans, true);
    const changed = verification.filter((row) => !row.countMatch || row.digestMatch === false);
    if (changed.length > 0)
      throw new WizardError(
        `The copy no longer matches ${changed.map((row) => row.table).join(", ")}. Cancel and copy into an empty database before switching.`,
      );
    if (!(await verifyJournal(target)))
      throw new WizardError("The target migration journal changed. Copy again before switching.");
    const references = await verifyArtifactReferences(snapshot);
    if (references.some((check) => check.unavailable > 0))
      throw new WizardError("Restore the missing archive files before switching.");
    await target.unsafe("COMMIT");
    try {
      await writeDatabaseUrlSecret(storageDir, urlSecret, url);
      writeBootDatabaseConfig(storageDir, { driver: "postgres", urlSecret });
    } catch {
      throw new WizardError("Could not save the PostgreSQL connection. Check the storage directory and retry.");
    }
  } catch (error) {
    if (error instanceof WizardError) throw error;
    throw new WizardError("Could not verify the copy. Check the target connection and schema before retrying.");
  } finally {
    if (snapshot !== null) closeSourceSnapshot(snapshot);
    // A disconnect error must not undo a successful publication.
    await target.end().catch(() => undefined);
  }
}

/** Switch the active backend by writing the boot configuration file. */
export async function switchBackend(): Promise<PublicWizardState> {
  return changeTarget(async () => {
    const state = loadWizardState();
    if (state === null) throw new WizardError("No migration is in progress.");
    if (state.phase !== "ready_to_switch") {
      throw new WizardError(`Cannot switch backends from phase "${state.phase}"; verification must pass first.`);
    }
    if (state.targetEncrypted === "") throw new WizardError("Missing target connection URL.");
    const envWarning = environmentDatabaseUrlWarning();
    if (envWarning !== null) {
      throw new WizardError(envWarning);
    }
    const url = decryptSecretSync(state.targetEncrypted, storageDir);
    const urlSecret = "database-" + state.id;
    sourceSqlitePath();
    const activity = nodeDrainSnapshot();
    if (
      activity.activeRunExecutions ||
      activity.activeAssessments ||
      activity.activeDurableJobs ||
      !setSqliteWritesPaused(true)
    )
      throw new WizardError("Work is still in progress. Wait for it to finish before switching.");
    try {
      await verifyAndSwitch(url, urlSecret);
    } catch (error) {
      setSqliteWritesPaused(false);
      throw error;
    }
    // The boot config is authoritative. Keep this process read-only even
    // if saving the last progress update fails after the atomic rename.
    return saveWizardState({ ...state, phase: "switched", error: null, targetEncrypted: "" });
  });
}

/** Restart the process in place so the new backend takes effect. */
export function restartProcess(): { restartScheduled: boolean; note: string } {
  const state = loadWizardState();
  if (state === null) throw new WizardError("No migration is in progress.");
  if (state.phase !== "switched") {
    throw new WizardError("The backend has not been switched yet.");
  }
  if (restartDisabled()) {
    return {
      restartScheduled: false,
      note: "Restart suppressed by TERRENCE_DISABLE_RESTART (test/benchmark mode). Restart the process manually to boot on PostgreSQL.",
    };
  }
  // Respond first, then exit: the supervisor (Docker restart policy,
  // systemd Restart=) brings the process back on the new backend.
  setTimeout((): void => {
    console.log("[terrence] Migration wizard: restarting process in place to boot on PostgreSQL");
    process.kill(process.pid, "SIGTERM");
  }, 400);
  return { restartScheduled: true, note: "Restart scheduled; the process will return on PostgreSQL." };
}
