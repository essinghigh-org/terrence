import type { InsightTableRow } from "../insights/InsightUI";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Button } from "../ui/button";
import { Disclosure } from "../ui/disclosure";
import { Input } from "../ui/input";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { useJobRefresh } from "./useJobRefresh";
import {
  record,
  records,
  resourceDocument,
  text,
  numberValue,
  useInsightAction,
  useInsightResource,
  type InsightLoad,
  type InsightRecord,
  type InsightResource,
} from "../../lib/insights-api";
import {
  InsightDate,
  InsightError,
  InsightLoading,
  InsightNotice,
  InsightSection,
  InsightStatus,
  InsightTable,
  JsonDetails,
} from "../insights/InsightUI";

type BackupAction = "manifests" | "integrity-checks" | "restore-rehearsals";
const LABELS: Readonly<Record<BackupAction, string>> = {
  manifests: "Create manifest",
  "integrity-checks": "Verify integrity",
  "restore-rehearsals": "Rehearse restore",
};

function databaseName(driver: unknown): string {
  return driver === "postgres" ? "PostgreSQL" : driver === "sqlite" ? "SQLite" : "Unknown";
}

function BackupFreshness({ load }: Readonly<{ load: InsightLoad<InsightResource> }>): React.JSX.Element {
  const action = useInsightAction("backup-freshness");
  const [days, setDays] = useState<string | null>(null);
  const backup = record(load.data?.attributes["backup"]);
  const configured = numberValue(load.data?.attributes["rehearsal-max-age-days"]);
  const input = days ?? (configured === null ? "" : String(configured));
  const threshold = Number(input);
  const canSave =
    Number.isInteger(threshold) && threshold >= 1 && threshold <= 3650 && threshold !== configured && !action.busy;
  return (
    <InsightSection
      title="Last verified restore"
      description="Choose how many days a verified restore stays current before Terrence marks it overdue."
    >
      <InsightError error={load.error} retry={load.reload} />
      <InsightError error={action.error} />
      {load.loading && <InsightLoading />}
      {load.data !== null && (
        <>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <InsightStatus value={backup["status"]} />
            <InsightDate value={backup["last-verified-restore-at"]} />
            <span>Verified backend: {databaseName(backup["last-verified-database-driver"])}</span>
          </div>
          {backup["status"] === "unknown" && (
            <InsightNotice>
              No successful restore rehearsal is recorded for this database. Rehearse a restore to verify your copy.
            </InsightNotice>
          )}
          {backup["status"] === "overdue" && (
            <InsightNotice>
              The last successful rehearsal is older than the configured threshold. Rehearse a recent backup before
              relying on it.
            </InsightNotice>
          )}
          <form
            className="flex flex-wrap items-end gap-3 border-t pt-4"
            onSubmit={(event): void => {
              event.preventDefault();
              if (!canSave) return;
              void action
                .execute("/admin/operations-center/settings", { "rehearsal-max-age-days": threshold }, "PATCH")
                .then((result): void => {
                  if (result !== null) {
                    setDays(null);
                    load.reload();
                  }
                });
            }}
          >
            <label className="flex flex-col gap-1.5 text-sm font-medium">
              Warn after (days)
              <Input
                type="number"
                min={1}
                max={3650}
                disabled={action.busy}
                value={input}
                onInput={(event): void => {
                  setDays(event.currentTarget.value);
                }}
                required
              />
            </label>
            <Button type="submit" variant="outline" disabled={!canSave}>
              Save threshold
            </Button>
          </form>
          {action.result !== null && days === null && (
            <p role="status" className="text-sm text-muted-foreground">
              Rehearsal threshold saved.
            </p>
          )}
        </>
      )}
    </InsightSection>
  );
}

function BackupReport({ attributes }: Readonly<{ attributes: InsightRecord }>): React.JSX.Element {
  const report = record(attributes["result"]);
  const checks = records(attributes["checks"] ?? report["checks"]);
  const passed = attributes["passed"] ?? report["passed"];
  const failure = record(attributes["error"]);
  return (
    <div className="space-y-3" aria-live="polite">
      <p className="flex items-center gap-2 text-sm">
        Verification{" "}
        <InsightStatus
          value={passed === true ? "pass" : passed === false ? "failed" : (attributes["status"] ?? "evidence recorded")}
        />
      </p>
      {typeof failure["detail"] === "string" && <InsightError error={failure["detail"]} />}
      <InsightTable
        headings={["Check", "Result", "Details"]}
        empty="No verification checks in this response."
        rows={checks.map(
          (check, index): InsightTableRow => ({
            id: `${text(check["code"], "check")}-${index}`,
            cells: [
              text(check["code"] ?? check["name"]),
              <InsightStatus key="status" value={check["status"]} />,
              text(check["detail"] ?? check["message"], "—"),
            ],
          }),
        )}
      />
      <JsonDetails value={attributes} label="View verification evidence" />
    </div>
  );
}

function RehearsalProgress({
  id,
  submitted,
  onFinished,
}: Readonly<{ id: string; submitted: boolean; onFinished: () => void }>): React.JSX.Element {
  const load = useInsightResource(`/admin/backups/restore-rehearsals/${encodeURIComponent(id)}`, resourceDocument);
  const status = load.data?.attributes["status"];
  // Opening a link to a finished job already fetches the latest verification
  // summary. Only a rehearsal that completes here can change that summary.
  const pending = useRef(submitted);
  useJobRefresh(status === "running", load.checkedAt, load.reload, 2000);
  useEffect((): void => {
    if (status === "running") pending.current = true;
    if (status === "done" && pending.current) {
      pending.current = false;
      onFinished();
    }
  }, [status, onFinished]);
  return (
    <InsightSection title="Restore rehearsal" description={`Rehearsal ${id}`}>
      <InsightError error={load.error} retry={load.reload} />
      {load.loading && <InsightLoading />}
      {status === "running" && (
        <p role="status" className="text-sm">
          The disposable restore is running. This page will refresh its result.
        </p>
      )}
      {load.data !== null && <BackupReport attributes={load.data.attributes} />}
      <InsightNotice>Only a successful rehearsal updates the last verified restore.</InsightNotice>
    </InsightSection>
  );
}

function BackupTools({ onFinished }: Readonly<{ onFinished: () => void }>): React.JSX.Element {
  const [params, setParams] = useSearchParams();
  const [path, setPath] = useState("");
  const [databasePath, setDatabasePath] = useState("");
  const [storagePath, setStoragePath] = useState("");
  const [postgresTargetUrl, setPostgresTargetUrl] = useState("");
  const [confirmation, setConfirmation] = useState<Readonly<{ kind: BackupAction; attributes: InsightRecord }> | null>(
    null,
  );
  const action = useInsightAction("backup-tools");
  const rehearsal = params.get("rehearsal") ?? "";
  const prepare = (kind: BackupAction): void => {
    if (path.trim() === "" || action.busy) return;
    setConfirmation({
      kind,
      attributes: {
        "backup-path": path.trim(),
        ...(databasePath.trim() === "" ? {} : { "database-path": databasePath.trim() }),
        ...(storagePath.trim() === "" ? {} : { "storage-path": storagePath.trim() }),
        ...(postgresTargetUrl.trim() === "" ? {} : { "postgres-target-url": postgresTargetUrl.trim() }),
      },
    });
  };
  const confirm = async (): Promise<void> => {
    if (confirmation === null) return;
    const result = await action.execute(`/admin/backups/${confirmation.kind}`, confirmation.attributes);
    setConfirmation(null);
    if (result !== null && confirmation.kind === "restore-rehearsals")
      setParams((current): URLSearchParams => {
        const next = new URLSearchParams(current);
        next.set("rehearsal", result.id);
        return next;
      });
  };
  return (
    <>
      <InsightSection
        title="Verify a backup"
        description="Use a consistent SQLite copy or a separate PostgreSQL restore with its own database name. Enter paths on the Terrence host."
      >
        <label className="flex flex-col gap-1.5 text-sm font-medium">
          Backup path
          <Input
            value={path}
            onInput={(event): void => {
              setPath(event.currentTarget.value);
            }}
            placeholder="/backups/terrence/weekly"
            spellCheck={false}
            disabled={action.busy}
          />
        </label>
        <Disclosure label="Advanced source paths">
          <div className="grid gap-4 p-4 @xl/verification:grid-cols-2">
            <label className="flex flex-col gap-1.5">
              SQLite database path (optional)
              <Input
                value={databasePath}
                onInput={(event): void => {
                  setDatabasePath(event.currentTarget.value);
                }}
                disabled={action.busy}
              />
            </label>
            <label className="flex flex-col gap-1.5">
              Storage path (optional)
              <Input
                value={storagePath}
                onInput={(event): void => {
                  setStoragePath(event.currentTarget.value);
                }}
                disabled={action.busy}
              />
            </label>
            <label className="flex flex-col gap-1.5 @xl/verification:col-span-2">
              Isolated PostgreSQL target URL (optional)
              <Input
                type="password"
                autoComplete="off"
                value={postgresTargetUrl}
                onInput={(event): void => {
                  setPostgresTargetUrl(event.currentTarget.value);
                }}
                disabled={action.busy}
                placeholder="postgresql://user:password@restore-host/terrence_rehearsal"
              />
              <span className="text-xs leading-relaxed text-muted-foreground">
                Restore the database separately. Verification uses read-only queries and requires a different database
                name from production.
              </span>
            </label>
          </div>
        </Disclosure>
        <p className="text-sm text-muted-foreground">
          These checks use an existing backup. They leave the live database and storage untouched.
        </p>
        <div className="grid gap-2 @xl/verification:flex @xl/verification:flex-wrap">
          {(Object.keys(LABELS) as BackupAction[]).map(
            (kind): React.JSX.Element => (
              <Button
                key={kind}
                variant={kind === "integrity-checks" ? "default" : "outline"}
                disabled={action.busy || path.trim() === ""}
                onClick={(): void => {
                  prepare(kind);
                }}
              >
                {LABELS[kind]}
              </Button>
            ),
          )}
        </div>
        <InsightError error={action.error} />
        {action.result !== null && action.result.type !== "backup-restore-rehearsals" && (
          <BackupReport attributes={action.result.attributes} />
        )}
        <ConfirmDialog
          open={confirmation !== null}
          onOpenChange={(open): void => {
            if (!open && !action.busy) setConfirmation(null);
          }}
          title={confirmation === null ? "Confirm backup operation" : LABELS[confirmation.kind]}
          description={
            <>
              <span className="block">
                Source: <code className="break-all">{text(confirmation?.attributes["backup-path"])}</code>
              </span>
              <span className="mt-2 block">
                This may read and hash the entire backup. A rehearsal copies storage into a private temporary directory.
                PostgreSQL checks read the isolated target without applying migrations. No live restore is performed.
              </span>
            </>
          }
          confirmText="Continue"
          confirmVariant="default"
          requireCheckbox="This is an operator-created, consistent backup copy, not the active database or storage directory."
          loading={action.busy}
          onConfirm={confirm}
        />
      </InsightSection>
      {rehearsal !== "" && (
        <RehearsalProgress
          key={rehearsal}
          id={rehearsal}
          submitted={action.result?.id === rehearsal}
          onFinished={onFinished}
        />
      )}
    </>
  );
}

export function OperationsBackups(): React.JSX.Element {
  const load = useInsightResource("/admin/operations-center", resourceDocument);
  return (
    <div className="@container/verification space-y-6">
      <BackupFreshness load={load} />
      <BackupTools onFinished={load.reload} />
    </div>
  );
}
