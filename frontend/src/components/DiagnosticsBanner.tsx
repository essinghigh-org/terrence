import { useState } from "react";
import { AlertTriangle, ChevronRight, Search, XCircle } from "lucide-react";
import type { TerraformDiagnostic, TerraformDiagnosticSeverity } from "../lib/diagnostics";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const PAGE_SIZE = 5;

export function DiagnosticsBanner({
  severity,
  diagnostics,
}: Readonly<{
  severity: TerraformDiagnosticSeverity;
  diagnostics: readonly TerraformDiagnostic[];
}>): React.JSX.Element | null {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  if (diagnostics.length === 0) return null;
  const warning = severity === "warning";
  const label = warning ? "Warnings" : "Diagnostics";
  const filter = "Filter " + label.toLowerCase();
  const needle = query.trim().toLowerCase();
  const matches =
    needle === ""
      ? diagnostics
      : diagnostics.filter(
          ({ title, body }): boolean => title.toLowerCase().includes(needle) || body.toLowerCase().includes(needle),
        );
  const visible = matches.slice(0, limit);
  const remaining = matches.length - visible.length;
  return (
    <details className="border-t border-border group/diagnostics" open>
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-2 text-sm font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3.5 text-muted-foreground group-open/diagnostics:rotate-90" aria-hidden="true" />
        {warning ? (
          <AlertTriangle className="size-4 text-warning" aria-hidden="true" />
        ) : (
          <XCircle className="size-4 text-destructive" aria-hidden="true" />
        )}
        <span>
          {label} <span className="font-normal tabular-nums text-muted-foreground">({diagnostics.length})</span>
        </span>
      </summary>
      <div className="border-t border-border px-4 py-3">
        {(diagnostics.length > PAGE_SIZE || query !== "") && (
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                type="search"
                className="h-9 pl-8 sm:text-xs"
                aria-label={filter}
                placeholder={filter}
                value={query}
                onInput={(e): void => {
                  setQuery(e.currentTarget.value);
                  setLimit(PAGE_SIZE);
                }}
              />
            </div>
            <span role="status" className="text-xs tabular-nums text-muted-foreground">
              {matches.length === 0 ? "No matches" : `${visible.length} of ${matches.length}`}
            </span>
          </div>
        )}
        <ul
          className={`divide-y divide-border/70 rounded-r-md border-l-2 ${warning ? "border-warning bg-warning/5" : "border-destructive bg-destructive/5"}`}
        >
          {visible.map(
            (diagnostic, index): React.JSX.Element => (
              <li key={index} className="min-w-0 px-3 py-2">
                <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{diagnostic.title}</p>
                {diagnostic.body !== "" && (
                  <pre className="mt-1 whitespace-pre-wrap font-mono text-xs leading-4 text-foreground/85 [overflow-wrap:anywhere]">
                    {diagnostic.body.trim().replace(/\n(?:[ \t]*\n)+/g, "\n")}
                  </pre>
                )}
              </li>
            ),
          )}
        </ul>
        {remaining > 0 && (
          <Button
            size="sm"
            variant="outline"
            className="mt-3"
            onClick={(): void => {
              setLimit(limit * 2);
            }}
          >
            Show more {label.toLowerCase()} ({remaining} remaining)
          </Button>
        )}
      </div>
    </details>
  );
}
