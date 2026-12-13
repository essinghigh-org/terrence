import { useEffect, useReducer, useState } from "react";
import { ArrowRight, Check, Database, Power, X } from "lucide-react";
import { PageHeader, PageShell, SettingsSection } from "../components/PageHeader";
import { Button } from "../components/ui/button";
import { Callout } from "../components/ui/callout";
import { Input } from "../components/ui/input";
import { Spinner } from "../components/ui/spinner";
import { fetchApi } from "../lib/api";
import { cn, formatDateTime } from "../lib/utils";

const base = "/admin/db-migration";

const phases = {
  idle: "SQLite is active",
  draining: "Preparing the copy",
  copying: "Copying records",
  verifying: "Verifying PostgreSQL",
  ready_to_switch: "Ready to switch",
  switched: "Restart required",
  interrupted: "Migration interrupted",
  failed: "Migration failed",
  aborted: "Migration cancelled",
};

const steps = {
  compatibility: "Check compatibility",
  maintenance: "Enter maintenance mode",
  drain: "Finish active runs",
  checkpoint: "Checkpoint the SQLite log",
  schema: "Create the schema",
  copy: "Copy records",
  verify: "Verify the copy",
};

type Verification = {
  table: string;
  sourceCount: number;
  targetCount: number;
  countMatch: boolean;
  digestMatch: boolean | null;
  digestSkipped: string | null;
};

type Report = {
  artifactReferences: { table: string; column: string; checked: number; unavailable: number }[];
  triggersSkipped: number;
  defaultsDropped: string[];
  checksSkipped: string[];
  indexesSkipped: string[];
  fkViolations: { table: string; constraint: string; error: string }[];
  journalMatch: boolean;
};

type Wizard = {
  id: string;
  phase: keyof typeof phases;
  updatedAt: string;
  targetMasked: string;
  canResume: boolean;
  steps: {
    key: keyof typeof steps;
    status: "pending" | "running" | "passed" | "failed" | "skipped";
    detail: string | null;
    error: string | null;
  }[];
  verification: Verification[] | null;
  report: Report | null;
  error: string | null;
  copyProgress: { table: string; rows: number; totalTables: number; doneTables: number } | null;
};

type Status = {
  wizard: Wizard | null;
  running: boolean;
  "source-database": { path: string } | null;
  "restart-disabled": boolean;
  "environment-database-url": string | null;
};

type Action = "start" | "cancel" | "switch" | "restart";
type Controls = Readonly<{ disabled: boolean; submit: (path: Action, url?: string) => Promise<void> }>;

async function post<T>(path: string, url?: string): Promise<T> {
  const { data } = await fetchApi<{ data: T }>(`${base}/${path}`, {
    method: "POST",
    ...(url === undefined ? {} : { body: JSON.stringify({ data: { attributes: { url: url.trim() } } }) }),
  });
  return data;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function useMigration(): {
  status: Status | null;
  readError: string | null;
  actionError: string | null;
  pending: Action | null;
  restarting: boolean;
  refresh: () => void;
  controls: Controls;
} {
  const [status, setStatus] = useState<Status | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pending, setPending] = useState<Action | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [refreshing, setRefreshing] = useState(true);
  const [revision, refresh] = useReducer((value: number): number => value + 1, 0);

  // Stop polling during writes. A late status read must never re-enable an old action.
  useEffect((): (() => void) | undefined => {
    if (pending !== null) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async (): Promise<void> => {
      let delay = 5_000;
      try {
        const { data } = await fetchApi<{ data: Status }>(`${base}/status`, { signal });
        if (signal.aborted) return;
        setStatus(data);
        setReadError(null);
        delay = data["source-database"] === null ? 0 : data.running || restarting ? 2_000 : 15_000;
      } catch (error) {
        if (!signal.aborted) setReadError(message(error));
      } finally {
        if (!signal.aborted) {
          setRefreshing(false);
          if (delay > 0) timer = setTimeout((): void => void poll(), delay);
        }
      }
    };
    void poll();
    return (): void => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [pending, restarting, revision]);

  const submit = async (path: Action, url?: string): Promise<void> => {
    setPending(path);
    setActionError(null);
    try {
      if (path === "restart") {
        const result = await post<{ restartScheduled: boolean; note: string }>(path);
        if (result.restartScheduled) setRestarting(true);
        else setActionError(result.note);
      } else {
        await post(path, url);
      }
    } catch (error) {
      setActionError(message(error));
    } finally {
      setPending(null);
      setRefreshing(true);
      refresh();
    }
  };
  const disabled = pending !== null || refreshing || readError !== null || restarting;
  return { status, readError, actionError, pending, restarting, refresh, controls: { disabled, submit } };
}

type Check = { name: string; ok: boolean; detail: string };
type Checks = { ok: boolean; checks: Check[] };

function destinationName(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host + parsed.pathname;
  } catch {
    return "the selected database";
  }
}

function Destination({ disabled, submit }: Controls): React.JSX.Element {
  const [url, setUrl] = useState("");
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<Checks | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const blocked = disabled || checking || url.trim() === "";

  const check = async (connectionOnly: boolean): Promise<void> => {
    setChecking(true);
    setResult(null);
    setFeedback(null);
    try {
      if (connectionOnly) {
        const probe = await post<{ ok: boolean; database: string | null; latencyMs: number; error: string | null }>(
          "test-connection",
          url,
        );
        setFeedback(
          probe.ok
            ? `Connected to ${probe.database ?? "PostgreSQL"} in ${probe.latencyMs} ms.`
            : (probe.error ?? "Connection failed."),
        );
      } else {
        setResult(await post<Checks>("compatibility", url));
      }
    } catch (error) {
      setFeedback(message(error));
    } finally {
      setChecking(false);
    }
  };

  return (
    <SettingsSection
      title="PostgreSQL destination"
      description="Choose an empty database. Check the connection and permissions before copying any records."
    >
      <div className="space-y-3">
        <label className="block font-medium">
          PostgreSQL connection URL
          <Input
            autoComplete="off"
            className="mt-2 font-mono"
            disabled={checking || disabled}
            onInput={(event): void => {
              setUrl(event.currentTarget.value);
              setResult(null);
              setFeedback(null);
            }}
            placeholder="postgres://user:password@host:5432/database"
            spellCheck={false}
            type="password"
            value={url}
          />
        </label>
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={blocked}
            onClick={(): void => void check(false)}
            variant={result?.ok === true ? "outline" : "default"}
          >
            Check compatibility
          </Button>
          <Button variant="outline" disabled={blocked} onClick={(): void => void check(true)}>
            Test connection
          </Button>
        </div>
        <div role="status">
          {checking && (
            <span className="flex items-center gap-2">
              <Spinner />
              Checking PostgreSQL…
            </span>
          )}
          {feedback}
          {result !== null && (
            <ul className="space-y-1.5">
              {result.checks.map(
                ({ name, ok, detail }): React.JSX.Element => (
                  <li key={name} className={cn("flex items-start gap-2", !ok && "text-destructive")}>
                    {ok ? (
                      <Check className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
                    ) : (
                      <X className="mt-0.5 size-4 shrink-0" aria-hidden />
                    )}
                    <span>
                      <span className="sr-only">{ok ? "Passed" : "Failed"} </span>
                      {detail !== "" ? detail : name}
                    </span>
                  </li>
                ),
              )}
            </ul>
          )}
        </div>
        {result?.ok === true && (
          <Callout
            tone="warning"
            title={`Copy to ${destinationName(url)}?`}
            actions={
              <Button disabled={blocked} onClick={(): void => void submit("start", url)}>
                Start migration
              </Button>
            }
          >
            Back up SQLite first. Terrence pauses new runs and waits for active runs to finish. Keep writes paused until
            you switch and restart.
          </Callout>
        )}
      </div>
    </SettingsSection>
  );
}

function Progress({ wizard }: Readonly<{ wizard: Wizard }>): React.JSX.Element {
  const progress = wizard.copyProgress;
  return (
    <>
      {progress !== null && (
        <div role="status" className="space-y-1">
          <p>
            {progress.doneTables} of {progress.totalTables} tables copied · <code>{progress.table}</code>
            {progress.rows > 0 && ` · ${progress.rows.toLocaleString()} rows`}
          </p>
          <progress
            aria-label="Tables copied"
            className="h-2 w-full accent-primary"
            max={progress.totalTables}
            value={progress.doneTables}
          />
        </div>
      )}
      <ol aria-label="Migration steps" className="divide-y">
        {wizard.steps.map(
          ({ key, status, detail, error }): React.JSX.Element => (
            <li key={key} className="py-2">
              <div className="flex flex-wrap justify-between gap-x-3">
                {steps[key]}
                <span
                  className={cn(
                    "flex items-center gap-1.5 capitalize text-muted-foreground",
                    status === "failed" && "text-destructive",
                    status === "passed" && "text-success",
                  )}
                >
                  {status === "running" && <Spinner />}
                  {status}
                </span>
              </div>
              {detail !== null && <p className="text-xs text-muted-foreground">{detail}</p>}
              {error !== null && error !== wizard.error && <p className="text-destructive">{error}</p>}
            </li>
          ),
        )}
      </ol>
    </>
  );
}

function TableChecks({ rows }: Readonly<{ rows: readonly Verification[] }>): React.JSX.Element {
  const mismatches = rows.filter((row): boolean => !row.countMatch || row.digestMatch === false);
  const skipped = rows.filter((row): boolean => row.digestMatch === null).length;
  return (
    <details open={mismatches.length > 0}>
      <summary className="cursor-pointer py-2 font-medium">
        {rows.length} tables checked · {mismatches.length} mismatched · {skipped} digests skipped
      </summary>
      <div className="max-h-80 overflow-auto" role="region" aria-label="Table verification" tabIndex={0}>
        <table className="w-full min-w-96 text-left text-xs tabular-nums">
          <thead className="sticky top-0 bg-muted">
            <tr>
              <th className="p-2">Table</th>
              <th className="p-2">SQLite</th>
              <th className="p-2">PostgreSQL</th>
              <th className="p-2">Digest</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map(
              (row): React.JSX.Element => (
                <tr
                  key={row.table}
                  className={cn((!row.countMatch || row.digestMatch === false) && "text-destructive")}
                >
                  <th scope="row" className="p-2 font-mono font-normal">
                    {row.table}
                  </th>
                  <td className="p-2">{row.sourceCount.toLocaleString()}</td>
                  <td className="p-2">
                    {row.targetCount.toLocaleString()}
                    {!row.countMatch && " (mismatch)"}
                  </td>
                  <td className="p-2">
                    {row.digestMatch === true
                      ? "Match"
                      : (row.digestSkipped ?? (row.digestMatch === false ? "Mismatch" : "Skipped"))}
                  </td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function SchemaReport({ report }: Readonly<{ report: Report }>): React.JSX.Element {
  const changes = [
    ["Triggers skipped", report.triggersSkipped],
    ["Defaults dropped", report.defaultsDropped.join(", ")],
    ["Checks skipped", report.checksSkipped.join(", ")],
    ["Indexes skipped", report.indexesSkipped.join(", ")],
  ] as const;
  return (
    <div className="space-y-2">
      <p>
        {report.journalMatch ? "Migration journal matched" : "Migration journal match unconfirmed"} ·{" "}
        {report.fkViolations.length} foreign key violations
      </p>
      {report.fkViolations.map(
        ({ table, constraint, error }): React.JSX.Element => (
          <p className="text-destructive" key={`${table}.${constraint}`}>
            <code>
              {table}.{constraint}
            </code>{" "}
            — {error}
          </p>
        ),
      )}
      {report.artifactReferences.map(
        ({ table, column, checked, unavailable }): React.JSX.Element => (
          <p key={`${table}.${column}`} className={cn(unavailable > 0 && "text-destructive")}>
            <code>
              {table}.{column}
            </code>{" "}
            · {checked.toLocaleString()} artifact references checked · {unavailable.toLocaleString()} unavailable
          </p>
        ),
      )}
      {changes.map(([label, value]): React.JSX.Element | null =>
        value !== 0 && value !== "" ? (
          <p key={label} className="text-warning-text">
            {label} · {value}
          </p>
        ) : null,
      )}
    </div>
  );
}

function MigrationReport({ wizard }: Readonly<{ wizard: Wizard }>): React.JSX.Element | null {
  if (wizard.report === null && wizard.verification === null) return null;
  return (
    <SettingsSection
      title="Verification report"
      description="Row counts and content checks compare PostgreSQL with the SQLite snapshot."
    >
      {wizard.report !== null && <SchemaReport report={wizard.report} />}
      {wizard.verification !== null && <TableChecks rows={wizard.verification} />}
    </SettingsSection>
  );
}

function Recovery({ wizard, controls }: Readonly<{ wizard: Wizard; controls: Controls }>): React.JSX.Element {
  const { disabled, submit } = controls;
  const [changeTarget, setChangeTarget] = useState(false);
  const aborted = wizard.phase === "aborted";
  if (aborted && !wizard.canResume) return <Destination {...controls} />;
  return (
    <>
      <SettingsSection
        title="Continue on SQLite"
        description="Fix any errors before resuming. Cancelling leaves both databases intact."
      >
        <div className="flex flex-wrap gap-2">
          {wizard.canResume && !changeTarget && (
            <Button disabled={disabled} onClick={(): void => void submit("start")}>
              Resume migration
            </Button>
          )}
          {aborted ? (
            <Button
              variant="outline"
              aria-expanded={changeTarget}
              disabled={disabled}
              onClick={(): void => {
                setChangeTarget(!changeTarget);
              }}
            >
              {changeTarget ? "Hide destination" : "Use a different target"}
            </Button>
          ) : (
            <Button variant="outline" disabled={disabled} onClick={(): void => void submit("cancel")}>
              Cancel migration
            </Button>
          )}
        </div>
      </SettingsSection>
      {aborted && changeTarget && <Destination {...controls} />}
    </>
  );
}

function NextStep({
  status,
  controls,
  restarting,
}: Readonly<{ status: Status; controls: Controls; restarting: boolean }>): React.JSX.Element | null {
  const { disabled, submit } = controls;
  const { wizard } = status;
  if (status["source-database"] === null) return null;
  if (status.running) {
    if (wizard === null || !["draining", "copying", "verifying"].includes(wizard.phase)) return null;
    return (
      <Button variant="outline" disabled={disabled} onClick={(): void => void submit("cancel")}>
        Cancel migration
      </Button>
    );
  }
  if (wizard === null || wizard.phase === "idle") return <Destination {...controls} />;
  if (wizard.phase === "ready_to_switch") {
    const blocked = status["environment-database-url"] !== null;
    return (
      <SettingsSection
        title="Switch on restart"
        description="SQLite stays active until you restart. Cancelling leaves both databases intact."
      >
        <p>
          Pause writes to SQLite. Terrence checks the snapshot again before switching. If the source has changed, cancel
          and copy into a new empty database.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            disabled={disabled || blocked}
            aria-describedby={blocked ? "switch-blocked" : undefined}
            onClick={(): void => void submit("switch")}
          >
            <ArrowRight aria-hidden />
            Switch to PostgreSQL
          </Button>
          <Button variant="outline" disabled={disabled} onClick={(): void => void submit("cancel")}>
            Cancel migration
          </Button>
        </div>
      </SettingsSection>
    );
  }
  if (wizard.phase === "switched") {
    const manual = status["restart-disabled"];
    return (
      <SettingsSection
        title="Start using PostgreSQL"
        description="The new connection is saved. Keep writes paused until PostgreSQL is active."
      >
        {restarting ? (
          <p role="status">Restart requested. Waiting for PostgreSQL…</p>
        ) : (
          <>
            <p id="restart-note">
              {manual
                ? "Restart the process manually in this environment."
                : "Restart stops Terrence. Make sure your service manager will start it again."}
            </p>
            <Button
              className="mt-3"
              aria-describedby="restart-note"
              disabled={disabled || manual}
              onClick={(): void => void submit("restart")}
            >
              <Power aria-hidden />
              Restart process
            </Button>
          </>
        )}
      </SettingsSection>
    );
  }
  if (["interrupted", "failed", "aborted"].includes(wizard.phase))
    return <Recovery key={wizard.id} wizard={wizard} controls={controls} />;
  return null;
}

function MigrationStatus({ status }: Readonly<{ status: Status }>): React.JSX.Element {
  const { wizard } = status;
  const source = status["source-database"];
  const warning = status["environment-database-url"];
  const error = wizard?.error ?? null;
  const phase = wizard === null ? "idle" : wizard.phase;
  const open = status.running || ["failed", "interrupted"].includes(phase);
  const title = source === null ? "PostgreSQL is active" : phases[phase];
  return (
    <SettingsSection
      title={
        <span className="flex items-center gap-2" aria-live="polite">
          <Database className="size-4 shrink-0" aria-hidden />
          {title}
        </span>
      }
      description={
        wizard === null ? undefined : (
          <>
            Last update <time dateTime={wizard.updatedAt}>{formatDateTime(wizard.updatedAt, "Unknown")}</time>
          </>
        )
      }
    >
      <div className="space-y-3">
        {source === null ? (
          <p>There is no SQLite database to migrate.</p>
        ) : (
          <p>
            Source · <code>{source.path}</code>
          </p>
        )}
        {wizard !== null && wizard.targetMasked !== "" && (
          <p>
            Destination · <code>{wizard.targetMasked}</code>
          </p>
        )}
        {source !== null && warning !== null && (
          <Callout tone="warning">
            <span id="switch-blocked">{warning}</span>
          </Callout>
        )}
        {error !== null && (
          <Callout role="alert" tone="danger">
            {error}
          </Callout>
        )}
        {wizard !== null && wizard.steps.length > 0 && (
          <details open={open}>
            <summary className="cursor-pointer font-medium">Migration steps</summary>
            <Progress wizard={wizard} />
          </details>
        )}
      </div>
    </SettingsSection>
  );
}

export function AdminDatabaseMigration(): React.JSX.Element {
  const { status, readError, actionError, pending, restarting, refresh, controls } = useMigration();
  return (
    <PageShell variant="form" className="[overflow-wrap:anywhere]">
      <PageHeader
        breadcrumbs={[{ label: "Admin", to: "/app/admin" }, { label: "Database" }]}
        title="Database"
        description={
          status?.["source-database"] === null
            ? undefined
            : "Move Terrence from SQLite to PostgreSQL. Review the copy before you switch, then restart."
        }
      />
      {readError !== null && (
        <Callout
          tone="danger"
          role="alert"
          title="Could not refresh migration status"
          actions={
            <Button variant="outline" onClick={refresh}>
              Retry
            </Button>
          }
        >
          {readError}
        </Callout>
      )}
      {actionError !== null && (
        <Callout tone="danger" role="alert">
          {actionError}
        </Callout>
      )}
      {status === null && readError === null && (
        <p role="status" className="flex items-center gap-2 text-sm">
          <Spinner />
          Loading database status…
        </p>
      )}
      {status !== null && (
        <>
          <MigrationStatus status={status} />
          {!status.running && status.wizard !== null && <MigrationReport wizard={status.wizard} />}
          {pending !== null && (
            <p role="status" className="flex items-center gap-2 text-sm">
              <Spinner />
              {pending === "switch" ? "Rechecking the snapshot…" : "Updating migration…"}
            </p>
          )}
          <NextStep status={status} controls={controls} restarting={restarting} />
        </>
      )}
    </PageShell>
  );
}
