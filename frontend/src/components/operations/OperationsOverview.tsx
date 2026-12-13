import type { InsightRecord } from "../../lib/insights-api";
import type { InsightTableRow } from "../insights/InsightUI";
import { RefreshCw } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "../ui/button";
import {
  objectDocument,
  record,
  records,
  resourceDocument,
  numberValue,
  text,
  useInsightResource,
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

function enabledLabel(value: unknown): string {
  return value === true ? "Enabled" : value === false ? "Disabled" : "Unknown";
}

function countLabel(value: unknown): string {
  return numberValue(value)?.toLocaleString() ?? "Unknown";
}

function sandboxLabel(sandbox: InsightRecord): string {
  if (sandbox["enabled"] === false) return "disabled";
  if (sandbox["enabled"] !== true) return "unknown";
  return sandbox["available"] === true ? "available" : sandbox["available"] === false ? "unavailable" : "unknown";
}

function leaseStateLabel(value: unknown): string {
  if (value === true) return "Active";
  if (value === false) return "Expired";
  return "Unknown";
}

function Refresh({ label, reload }: Readonly<{ label: string; reload: () => void }>): React.JSX.Element {
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-label={label}
      title={label}
      className="max-sm:size-11 max-sm:p-0"
      onClick={reload}
    >
      <RefreshCw aria-hidden="true" className="size-4" />
      <span className="max-sm:sr-only">Refresh</span>
    </Button>
  );
}

function RuntimeSummary(): React.JSX.Element {
  const load = useInsightResource("/admin/system-info", objectDocument);
  const worker = record(load.data?.["worker"]);
  const storage = record(load.data?.["storage"]);
  const sandbox = record(load.data?.["sandbox"]);
  const free = numberValue(storage["free-bytes"]);
  return (
    <InsightSection
      title="Runtime and execution"
      action={load.data !== null && <Refresh label="Refresh runtime" reload={load.reload} />}
    >
      <InsightError error={load.error} retry={load.reload} />
      {load.loading && <InsightLoading />}
      {load.data !== null && (
        <>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-5 @3xl/overview:grid-cols-4">
            <Metric label="Worker" value={enabledLabel(worker["enabled"])} />
            <Metric label="Queued runs" value={countLabel(worker["runs-queued"])} />
            <Metric
              label="Executing / capacity"
              value={`${numberValue(worker["local-runs-executing"]) ?? "?"} / ${numberValue(worker["run-concurrency-limit"]) ?? "?"}`}
            />
            <Metric label="Free storage" value={free === null ? "Unknown" : `${(free / 1024 ** 3).toFixed(1)} GiB`} />
          </dl>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3 text-sm">
            <p className="text-muted-foreground">
              Version {text(load.data["version"])} · Sandbox {sandboxLabel(sandbox)}
            </p>
            <Link className="font-medium text-primary hover:underline" to="/app/admin/runs">
              Inspect the run queue
            </Link>
          </div>
          {sandbox["enabled"] === true && sandbox["available"] !== true && (
            <InsightNotice>{text(sandbox["reason"], "Sandbox readiness could not be confirmed.")}</InsightNotice>
          )}
        </>
      )}
    </InsightSection>
  );
}

function Metric({ label, value }: Readonly<{ label: string; value: string }>): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-col justify-between gap-1">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="wrap-anywhere text-lg font-semibold tracking-tight tabular-nums">{value}</dd>
    </div>
  );
}

function NodeSummary(): React.JSX.Element {
  const load = useInsightResource("/admin/operations-center", resourceDocument);
  const attrs = load.data?.attributes;
  const backup = record(attrs?.["backup"]);
  const coordinator = record(attrs?.["coordinator"]);
  const executionLeases = record(attrs?.["execution-leases"]);
  return (
    <InsightSection
      title="Control plane and recovery"
      action={attrs !== undefined && <Refresh label="Refresh recovery and nodes" reload={load.reload} />}
    >
      <InsightError error={load.error} retry={load.reload} />
      {load.loading && <InsightLoading />}
      {attrs !== undefined && (
        <>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-5 @xl/overview:grid-cols-3 @5xl/overview:grid-cols-6">
            <Metric label="HA mode" value={enabledLabel(attrs["ha-enabled"])} />
            <Metric
              label="Coordinator"
              value={attrs["coordinator"] === null ? "None" : text(coordinator["owner-node-id"], "Unknown")}
            />
            <Metric label="Coordinator epoch" value={countLabel(coordinator["epoch"])} />
            <Metric label="Lease" value={leaseStateLabel(coordinator["active"])} />
            <Metric label="Active executions" value={countLabel(executionLeases["active"])} />
            <Metric label="Expired execution leases" value={countLabel(executionLeases["expired"])} />
          </dl>
          <InsightTable
            headings={["Node", "Role", "Epoch", "Version", "Recorded status", "Heartbeat"]}
            empty="No node heartbeats recorded. Readiness is unknown."
            rows={records(attrs["nodes"]).map(
              (node): InsightTableRow => ({
                id: text(node["id"]),
                cells: [
                  text(node["id"]),
                  text(node["role"], "standalone"),
                  numberValue(node["coordinator-epoch"])?.toLocaleString() ?? "—",
                  text(node["version"]),
                  <InsightStatus key="status" value={node["stale"] === true ? "stale" : node["status"]} />,
                  <InsightDate key="date" value={node["last-heartbeat-at"]} />,
                ],
              }),
            )}
          />
          <p className="wrap-anywhere text-xs leading-relaxed text-muted-foreground">
            Snapshot: <InsightDate value={attrs["checked-at"]} /> · Local node: {text(attrs["local-node-id"])} ·
            Topology: {text(attrs["supported-topology"])}
            {coordinator["expires-at"] !== undefined && (
              <>
                {" "}
                · Lease expires: <InsightDate value={coordinator["expires-at"]} />
              </>
            )}
          </p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t pt-4 text-sm">
            <span className="font-medium">Restore rehearsal</span>
            <InsightStatus value={backup["status"]} />
            <span className="text-muted-foreground">
              Last verified <InsightDate value={backup["last-verified-restore-at"]} />
            </span>
            <Link className="font-medium text-primary hover:underline @xl/overview:ml-auto" to="?tab=backups">
              Review backup evidence
            </Link>
          </div>
        </>
      )}
    </InsightSection>
  );
}

function ApplyWindow({ schedule }: Readonly<{ schedule: InsightRecord }>): React.JSX.Element {
  const windows = schedule["windows"];
  if (schedule["enabled"] === false || (schedule["enabled"] === true && Array.isArray(windows) && windows.length === 0))
    return <p>No time restrictions on applies.</p>;
  if (schedule["enabled"] !== true || !Array.isArray(windows)) return <p>Apply window unknown.</p>;
  if (schedule["active"] === true) return <p>An apply window is open.</p>;
  if (schedule["active"] !== false) return <p>Apply window unknown.</p>;
  return (
    <p>
      The apply window is closed.{" "}
      {typeof schedule["nextEligibleAt"] === "string" ? (
        <>
          Next window opens <InsightDate value={schedule["nextEligibleAt"]} />.
        </>
      ) : (
        <span className="font-medium text-warning-text">Check the schedule. No upcoming window was found.</span>
      )}
    </p>
  );
}

function MaintenanceSummary(): React.JSX.Element {
  const load = useInsightResource("/admin/maintenance-windows/preview", resourceDocument);
  return (
    <InsightSection
      title="Maintenance schedule"
      action={load.data !== null && <Refresh label="Refresh schedule" reload={load.reload} />}
    >
      <InsightError error={load.error} retry={load.reload} />
      {load.loading && <InsightLoading />}
      {load.data !== null && (
        <>
          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">
              Apply windows · {enabledLabel(load.data.attributes["enabled"])}
            </p>
            <ApplyWindow schedule={load.data.attributes} />
          </div>
        </>
      )}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t pt-3 text-sm font-medium">
        {load.data !== null && <JsonDetails value={load.data.attributes} label="Schedule preview" />}
        <Link to="/app/admin/maintenance" className="text-primary hover:underline">
          Edit maintenance windows
        </Link>
      </div>
    </InsightSection>
  );
}

export function OperationsOverview(): React.JSX.Element {
  return (
    <div className="@container/overview space-y-6">
      <div className="grid gap-6 @5xl/overview:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
        <RuntimeSummary />
        <MaintenanceSummary />
      </div>
      <NodeSummary />
      <nav aria-label="Related administration" className="flex flex-wrap gap-5 text-sm font-medium text-primary">
        <Link to="/app/admin/audit" className="hover:underline">
          Audit logs
        </Link>
        <Link to="/app/admin/database" className="hover:underline">
          Database migration
        </Link>
      </nav>
    </div>
  );
}
