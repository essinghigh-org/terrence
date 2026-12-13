import { useEffect, useState } from "react";
import { StatusBadge } from "../../components/ui/status-badge";
import { formatDateTime } from "../../lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "../../components/ui/card";
import { fetchApi } from "../../lib/api";
import { Button } from "../../components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../../components/ui/table";
import { type DataItem } from "./types";
// Live run-concurrency surface (issue #632), best-effort: the queue table
// renders without it when system-info is unreachable.
type QueueStats = { limit: number; executing: number; queued: number | null };
type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function QueueExplanationCell({ inspection }: Readonly<{ inspection: JsonRecord | null }>): React.JSX.Element {
  if (inspection === null) return <>No queue explanation available.</>;
  const reason = typeof inspection["reason"] === "string" ? inspection["reason"] : null;
  const state = typeof inspection["state"] === "string" ? inspection["state"] : null;
  const position = typeof inspection["position"] === "number" ? inspection["position"] : null;
  const positionQualified = position !== null && inspection["position-qualified"] === true;
  return (
    <div className="space-y-1">
      <div className="font-medium text-foreground">{reason ?? "Queue state unavailable"}</div>
      <div>
        {state ?? "unknown"}
        {positionQualified ? ` · position ${String(position)}` : ""}
      </div>
      {typeof inspection["reason-code"] === "string" && (
        <div className="font-mono text-2xs break-all">{inspection["reason-code"]}</div>
      )}
    </div>
  );
}

function RunQueueRow({
  r,
  onCancelRun,
}: Readonly<{
  r: DataItem;
  onCancelRun: (runId: string, force?: boolean) => void;
}>): React.JSX.Element {
  const inspection = record(r.attributes["queue-inspection"]);
  const workspace = record(inspection?.["workspace"])?.["name"];
  return (
    <TableRow className="@max-3xl:grid @max-3xl:grid-cols-[minmax(0,1fr)_auto] @max-3xl:gap-3 @max-3xl:px-4 @max-3xl:py-4 @max-3xl:*:p-0">
      <TableCell className="min-w-0 @3xl:min-w-44 max-w-sm whitespace-normal break-words">
        {typeof workspace === "string" && <p className="font-semibold">{workspace}</p>}
        <div>{r.attributes.message ?? "—"}</div>
        <div className="mt-1 break-all font-mono text-xs text-muted-foreground">{r.id}</div>
      </TableCell>
      <TableCell>
        <StatusBadge status={r.attributes.status} />
      </TableCell>
      <TableCell className="min-w-0 @3xl:min-w-48 @max-3xl:col-span-2 max-w-md whitespace-normal break-words text-xs text-muted-foreground">
        <QueueExplanationCell inspection={inspection} />
      </TableCell>
      <TableCell className="px-4 py-3 @max-3xl:col-span-2">
        {r.attributes.actions !== undefined && (
          <div className="flex flex-wrap justify-end gap-2 @max-3xl:justify-start">
            {r.attributes.actions["is-cancelable"] === true && (
              <Button
                size="sm"
                variant="outline"
                onClick={(): void => {
                  onCancelRun(r.id, false);
                }}
              >
                Cancel
              </Button>
            )}
            {r.attributes.actions["is-force-cancelable"] === true && (
              <Button
                size="sm"
                variant="outline"
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={(): void => {
                  onCancelRun(r.id, true);
                }}
              >
                Force Cancel
              </Button>
            )}
          </div>
        )}
      </TableCell>
    </TableRow>
  );
}

export function RunsAdmin(
  props: Readonly<{
    runs: DataItem[];
    queueMeta?: JsonRecord | null;
    handleCancelRun: (runId: string, force?: boolean) => void;
  }>,
): React.JSX.Element {
  const { runs, queueMeta = null, handleCancelRun } = props;
  const [queue, setQueue] = useState<QueueStats | null>(null);
  useEffect((): (() => void) => {
    let cancelled = false;
    fetchApi("/api/v2/admin/system-info?view=worker")
      .then((response: unknown): void => {
        if (cancelled) return;
        const worker = (response as { data?: { worker?: Record<string, unknown> } }).data?.worker;
        if (worker === undefined) return;
        const limit = worker["run-concurrency-limit"];
        const executing = worker["local-runs-executing"];
        const queued = worker["runs-queued"];
        if (typeof limit !== "number" || typeof executing !== "number") return;
        // Null queued means the backend read failed: show the rest and mark
        // the queue count unknown rather than rendering a false 0.
        if (queued !== null && typeof queued !== "number") return;
        setQueue({ limit, executing, queued });
      })
      .catch((): void => {
        // Advisory summary only; the table below stands on its own.
      });
    return (): void => {
      cancelled = true;
    };
  }, []);
  return (
    <Card className="@container pb-0">
      <CardHeader>
        <CardTitle>
          {runs.length} active {runs.length === 1 ? "run" : "runs"}
          {queueMeta?.["truncated-at"] === runs.length && " shown (most recent)"}
        </CardTitle>
        {queue !== null && (
          <p className="mt-2 text-sm text-muted-foreground">
            <span title="TERRENCE_RUN_CONCURRENCY">Concurrency limit {queue.limit}</span> · {queue.executing} executing
            · {queue.queued === null ? "queued unknown" : `${String(queue.queued)} queued`}
          </p>
        )}
        {queueMeta !== null &&
          ((): React.JSX.Element => {
            const capacity = record(queueMeta["capacity"]);
            const pools =
              capacity !== null && Array.isArray(capacity["pools"])
                ? capacity["pools"].map(record).filter((pool): pool is JsonRecord => pool !== null)
                : [];
            const available = pools.reduce((total, pool): number => total + numberValue(pool["available-agents"]), 0);
            const queuedJobs = pools.reduce((total, pool): number => total + numberValue(pool["queued-jobs"]), 0);
            const snapshot = typeof queueMeta["snapshot-at"] === "string" ? queueMeta["snapshot-at"] : null;
            const controls = record(queueMeta["controls"]);
            return (
              <div className="mt-3 rounded-md border bg-muted/20 px-3 py-2 text-sm text-muted-foreground">
                <div className="font-medium text-foreground">Capacity snapshot</div>
                <div>
                  {available} available agent{available === 1 ? "" : "s"} · {queuedJobs} queued agent job
                  {queuedJobs === 1 ? "" : "s"}
                  {snapshot === null ? "" : ` · observed ${formatDateTime(snapshot)}`}
                </div>
                {controls?.["reprioritize-supported"] === false && (
                  <div className="mt-1 text-xs">
                    The scheduler sets the queue order. Positions can change as runs start or finish.
                  </div>
                )}
              </div>
            );
          })()}
      </CardHeader>
      <CardContent className="px-0 border-t">
        <Table scrollLabel="Active runs" className="@max-3xl:block">
          <TableHeader className="@max-3xl:sr-only">
            <TableRow>
              <TableHead>Run</TableHead>
              <TableHead className="px-4 py-3">Status</TableHead>
              <TableHead className="px-4 py-3">Queue explanation</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody className="@max-3xl:block">
            {runs.length === 0 ? (
              <TableRow>
                <TableCell colSpan={4} className="px-4 py-6 text-center text-muted-foreground">
                  No active runs found.
                </TableCell>
              </TableRow>
            ) : (
              runs.map((r): React.JSX.Element => <RunQueueRow key={r.id} r={r} onCancelRun={handleCancelRun} />)
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
