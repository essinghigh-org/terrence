import { memo, useState } from "react";
import { ChevronDown, Filter, Search } from "lucide-react";
import { Badge } from "./ui/badge";
import { buttonVariants } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { operationConfig, type Operation } from "../lib/plan-operations";

type FilterProps = Readonly<{
  options: readonly Operation[];
  defaultOps: ReadonlySet<Operation>;
  selectedOps: ReadonlySet<Operation>;
  onChange: (next: ReadonlySet<Operation>) => void;
  opCounts: Readonly<Record<string, number>>;
}>;

export const OperationFilterDropdown = memo(function OperationFilterDropdown({
  options,
  defaultOps,
  selectedOps,
  onChange,
  opCounts,
}: FilterProps): React.JSX.Element {
  const [activation, setActivation] = useState<"focus" | "open">();
  const allSelected = options.every((op): boolean => selectedOps.has(op));
  const trigger = {
    "aria-label": allSelected
      ? "Filter operations, all selected"
      : `Filter operations, ${selectedOps.size} of ${options.length} selected`,
    className: buttonVariants({ size: "sm", variant: "outline" }),
    children: (
      <>
        <Filter aria-hidden="true" />
        Operations{" "}
        <Badge variant="secondary" className="px-1.5 py-0 text-2xs font-semibold">
          {allSelected ? "All" : selectedOps.size}
        </Badge>
        <ChevronDown aria-hidden="true" />
      </>
    ),
  };

  // Mount the menu once, on first use. Hand keyboard focus to the real
  // trigger before the first keystroke. A pointer click opens it directly.
  if (activation === undefined) {
    return (
      <button
        {...trigger}
        type="button"
        aria-haspopup="menu"
        aria-expanded={false}
        onFocus={(event): void => {
          if (event.currentTarget.matches(":focus-visible")) setActivation("focus");
        }}
        onClick={(): void => {
          setActivation("open");
        }}
      />
    );
  }
  return (
    <DropdownMenu defaultOpen={activation === "open"}>
      <DropdownMenuTrigger {...trigger} autoFocus />
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Filter by operation</DropdownMenuLabel>
          <div className="grid grid-cols-3 gap-1 text-center">
            <DropdownMenuItem
              closeOnClick={false}
              className="justify-center text-xs"
              onClick={(): void => {
                onChange(new Set(options));
              }}
            >
              All
            </DropdownMenuItem>
            <DropdownMenuItem
              closeOnClick={false}
              className="justify-center text-xs"
              onClick={(): void => {
                onChange(new Set());
              }}
            >
              Clear
            </DropdownMenuItem>
            <DropdownMenuItem
              closeOnClick={false}
              className="justify-center text-xs"
              onClick={(): void => {
                onChange(new Set(defaultOps));
              }}
            >
              Reset
            </DropdownMenuItem>
          </div>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        {options.map((op): React.JSX.Element => {
          const config = operationConfig[op];
          const label = op.charAt(0).toUpperCase() + op.slice(1);
          return (
            <DropdownMenuCheckboxItem
              key={op}
              closeOnClick={false}
              checked={selectedOps.has(op)}
              aria-label={label}
              onCheckedChange={(checked: boolean): void => {
                const next = new Set(selectedOps);
                if (checked) next.add(op);
                else next.delete(op);
                onChange(next);
              }}
              className="min-h-8 gap-2"
            >
              <span
                className={`inline-flex size-4 items-center justify-center font-semibold ${config.className}`}
                aria-hidden="true"
              >
                {"icon" in config ? <config.icon className="size-3.5" /> : config.symbol}
              </span>
              <span className="flex-1">{label}</span>
              <span className="text-xs tabular-nums text-muted-foreground">{opCounts[op] ?? 0}</span>
            </DropdownMenuCheckboxItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
});

export function ResourceFilter({
  phase,
  query,
  onSearch,
  count,
  total,
  drift,
  ...filters
}: FilterProps &
  Readonly<{
    phase: "plan" | "apply";
    query: string;
    onSearch: (value: string) => void;
    count: number;
    total: number;
    drift?: Readonly<{ count: number; total: number }>;
  }>): React.JSX.Element | null {
  if (total === 0 && (drift?.total ?? 0) === 0) return null;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 border-b border-border px-3 py-3 sm:px-4 @lg/resources:grid-cols-[minmax(0,1fr)_auto_auto]">
      <label className="relative col-span-2 min-w-0 text-xs font-medium text-muted-foreground @lg/resources:col-span-1">
        <span className="sr-only">Filter resources by address or type</span>
        <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-2 size-4" />
        <input
          id={`${phase}-resource-search`}
          name="resource-search"
          type="search"
          autoComplete="off"
          spellCheck={false}
          value={query}
          placeholder="Filter by address or type"
          aria-label="Filter resources by address or type"
          className="h-8 w-full rounded-md border border-input bg-card pr-2.5 pl-8 text-sm font-normal text-foreground focus-visible:outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/20"
          onInput={(event): void => {
            onSearch(event.currentTarget.value);
          }}
        />
      </label>
      <OperationFilterDropdown {...filters} />
      <span
        aria-live="polite"
        className="col-start-1 row-start-2 text-xs tabular-nums text-muted-foreground @lg/resources:col-start-3 @lg/resources:row-start-1"
      >
        Showing {count} of {total}
        {drift !== undefined && drift.total > 0 && (
          <span className="block">
            {drift.count} of {drift.total} drifted
          </span>
        )}
      </span>
    </div>
  );
}
