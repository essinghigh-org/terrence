import { useId, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Button } from "../ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/card";
import { Spinner } from "../ui/spinner";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "../ui/table";
import { formatDateTime } from "../../lib/utils";
import { text, type InsightCollection } from "../../lib/insights-api";

export type InsightTableRow = Readonly<{ id: string; cells: readonly ReactNode[] }>;

export function InsightSection({
  title,
  description,
  action,
  children,
}: Readonly<{ title: string; description?: string; action?: ReactNode; children: ReactNode }>): React.JSX.Element {
  const id = useId();
  return (
    <Card aria-labelledby={id} className="min-w-0">
      <CardHeader className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-44 space-y-1">
          <CardTitle>
            <h2 id={id}>{title}</h2>
          </CardTitle>
          {description !== undefined && <CardDescription className="max-w-prose">{description}</CardDescription>}
        </div>
        {action}
      </CardHeader>
      <CardContent className="min-w-0 space-y-4">{children}</CardContent>
    </Card>
  );
}

export function InsightNotice({ children }: Readonly<{ children: ReactNode }>): React.JSX.Element {
  return <p className="rounded-md border border-border bg-muted/30 p-3 text-sm text-muted-foreground">{children}</p>;
}

export function InsightError({
  error,
  retry,
}: Readonly<{ error: string; retry?: () => void }>): React.JSX.Element | null {
  if (error === "") return null;
  return (
    <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
      <p>{error}</p>
      {retry !== undefined && (
        <Button type="button" variant="outline" size="sm" className="mt-2" onClick={retry}>
          Try again
        </Button>
      )}
    </div>
  );
}

export function InsightLoading(): React.JSX.Element {
  return (
    <p role="status" className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
      <Spinner className="size-4" />
      Loading…
    </p>
  );
}

export function InsightTabs({
  tabs,
  current,
  queryKey = "tab",
}: Readonly<{
  tabs: readonly Readonly<{ id: string; label: string }>[];
  current: string;
  queryKey?: string;
}>): React.JSX.Element {
  const [params] = useSearchParams();
  return (
    <nav
      aria-label="Section navigation"
      className="grid grid-cols-2 gap-1 border-b border-border pb-2 sm:flex sm:flex-wrap"
    >
      {tabs.map((tab): React.JSX.Element => {
        const next = new URLSearchParams(params);
        next.set(queryKey, tab.id);
        return (
          <Link
            key={tab.id}
            to={`?${next.toString()}`}
            aria-current={current === tab.id ? "page" : undefined}
            className={`flex min-h-11 items-center justify-center rounded-md px-1.5 py-2 text-center text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring max-[360px]:text-xs sm:min-h-10 sm:px-3 ${current === tab.id ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground"}`}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}

export function InsightTable({
  headings,
  rows,
  empty = "No records found.",
}: Readonly<{
  headings: readonly string[];
  rows: readonly Readonly<{ id: string; cells: readonly ReactNode[] }>[];
  empty?: string;
}>): React.JSX.Element {
  if (rows.length === 0) return <p className="py-6 text-sm text-muted-foreground">{empty}</p>;
  return (
    <div className="@container/rows overflow-hidden rounded-lg border border-border">
      <Table density="dense" className="text-left @max-xl/rows:block">
        <TableHeader className="@max-xl/rows:sr-only">
          <TableRow>
            {headings.map(
              (heading): React.JSX.Element => (
                <TableHead key={heading} scope="col" className="whitespace-normal py-2">
                  {heading}
                </TableHead>
              ),
            )}
          </TableRow>
        </TableHeader>
        {/* Keep the responsive rules on the body. Large comparison tables can
            have thousands of cells, each with the same presentation. */}
        <TableBody
          className="@max-xl/rows:block [&>tr]:border-b [&>tr:hover]:bg-muted/50 @max-xl/rows:[&>tr]:block @max-xl/rows:[&>tr]:py-2
          [&>tr>td]:max-w-xl [&>tr>td]:px-3 [&>tr>td]:py-2.5 [&>tr>td]:wrap-anywhere
          @max-xl/rows:[&>tr>td]:grid @max-xl/rows:[&>tr>td]:grid-cols-[32%_minmax(0,1fr)] @max-xl/rows:[&>tr>td]:items-baseline @max-xl/rows:[&>tr>td]:gap-2 @max-xl/rows:[&>tr>td]:py-1
          @max-xl/rows:[&>tr>td]:before:text-xs @max-xl/rows:[&>tr>td]:before:font-medium @max-xl/rows:[&>tr>td]:before:text-muted-foreground @max-xl/rows:[&>tr>td]:before:content-[attr(data-label)]"
        >
          {rows.map(
            (row): React.JSX.Element => (
              <tr key={row.id}>
                {row.cells.map(
                  (cell, index): React.JSX.Element => (
                    <td key={headings[index] ?? index} data-label={headings[index]}>
                      {cell}
                    </td>
                  ),
                )}
              </tr>
            ),
          )}
        </TableBody>
      </Table>
    </div>
  );
}

export function InsightPagination({
  collection,
  page,
  setPage,
  busy = false,
}: Readonly<{
  collection: InsightCollection;
  page: number;
  setPage: (page: number) => void;
  busy?: boolean;
}>): React.JSX.Element | null {
  if (collection.pages <= 1 && page <= 1) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
      <span>
        Page {page} of {collection.pages}
        {collection.total === null ? "" : ` · ${collection.total} records`}
      </span>
      <div className="flex gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy || page <= 1}
          onClick={(): void => {
            setPage(page - 1);
          }}
        >
          Previous
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || page >= collection.pages}
          onClick={(): void => {
            setPage(page + 1);
          }}
        >
          Next
        </Button>
      </div>
    </div>
  );
}

export function InsightDate({ value }: Readonly<{ value: unknown }>): React.JSX.Element {
  const candidate = typeof value === "number" ? value : Date.parse(text(value, ""));
  const date = Number.isFinite(candidate) && Math.abs(candidate) <= 8.64e15 ? new Date(candidate).toISOString() : "";
  return <span>{date !== "" && Number.isFinite(Date.parse(date)) ? formatDateTime(date) : "Not recorded"}</span>;
}

export function InsightStatus({ value }: Readonly<{ value: unknown }>): React.JSX.Element {
  const status = text(value, "unknown");
  const good = ["current", "finished", "done", "completed", "pass", "ok", "applied", "active", "processed"].includes(
    status.toLowerCase(),
  );
  const bad = ["failed", "errored", "error", "overdue", "fail", "blocked", "dead_letter", "stale"].includes(
    status.toLowerCase(),
  );
  const style = good
    ? "bg-success/10 text-success-text"
    : bad
      ? "bg-destructive/10 text-destructive"
      : "bg-muted text-muted-foreground";
  return (
    <span className={`inline-flex w-fit rounded px-2 py-0.5 text-xs font-medium wrap-break-word ${style}`}>
      {status.replace(/_/g, " ")}
    </span>
  );
}

export function JsonDetails({
  value,
  label = "View redacted evidence",
}: Readonly<{ value: unknown; label?: string }>): React.JSX.Element {
  // A comparison may contain hundreds of disclosures. Only serialize evidence
  // the operator opens, and release its formatted copy when closed.
  const [expanded, setExpanded] = useState(false);
  return (
    <details
      className="text-sm"
      onToggle={(event): void => {
        setExpanded(event.currentTarget.open);
      }}
    >
      <summary className="w-fit cursor-pointer rounded-sm py-1 font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring">
        {label}
      </summary>
      {expanded && (
        <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-code-background p-3 text-xs leading-relaxed text-code-foreground">
          {JSON.stringify(value, null, 2)}
        </pre>
      )}
    </details>
  );
}
