import { ChevronLeft, ChevronRight } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "./ui/button";

const PAGE_SIZE = 50;

/** Bound mounted disclosure trees. Filtering always runs over the complete
 * artifact and creates a new items list. A progress update keeps its page. */
export function ResourcePager<T>({
  items,
  label,
  children,
}: Readonly<{
  items: readonly T[];
  label: string;
  children: (item: T, index: number) => React.JSX.Element;
}>): React.JSX.Element {
  const top = useRef<HTMLElement>(null);
  const [page, setPage] = useState<{ items: readonly T[]; start: number }>();
  // The first page needs no state update while the user types a filter.
  if (page !== undefined && page.items !== items) {
    setPage(undefined);
    return <></>;
  }
  if (items.length <= PAGE_SIZE) return <>{items.map(children)}</>;

  const start = page?.start ?? 0;
  const end = Math.min(start + PAGE_SIZE, items.length);
  const goTo = (index: number): void => {
    setPage(index === 0 ? undefined : { items, start: index });
    top.current?.focus({ preventScroll: true });
    top.current?.scrollIntoView({ block: "nearest" });
  };
  const controls = (first: boolean): React.JSX.Element => (
    <nav
      ref={first ? top : undefined}
      tabIndex={-1}
      aria-label={first ? label : `${label} footer`}
      className="flex flex-wrap items-center justify-between gap-2 border-y border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <span aria-live={first ? "polite" : "off"} className="tabular-nums">
        {start + 1}–{end} of {items.length}
      </span>
      <div className="flex items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          disabled={start === 0}
          onClick={(): void => {
            goTo(start - PAGE_SIZE);
          }}
        >
          <ChevronLeft aria-hidden="true" /> Previous
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={end === items.length}
          onClick={(): void => {
            goTo(end);
          }}
        >
          Next <ChevronRight aria-hidden="true" />
        </Button>
      </div>
    </nav>
  );
  return (
    <>
      {controls(true)}
      {items.slice(start, end).map((item, index): React.JSX.Element => children(item, start + index))}
      {controls(false)}
    </>
  );
}
