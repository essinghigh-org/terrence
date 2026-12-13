import { Popover } from "@base-ui/react/popover";
import { useLayoutEffect, useRef, useState } from "react";
import { Badge } from "./ui/badge";

// Bound the work per row even when a workspace has hundreds of tags.
const PREVIEW_LIMIT = 4;

function tagsThatFit(row: HTMLElement, strip: HTMLElement, total: number): number {
  const available = row.getBoundingClientRect().width;
  const start = strip.getBoundingClientRect().left;
  const counter = strip.lastElementChild;
  if (counter === null) return 0;
  const last = counter.previousElementSibling;
  if (last === null) return 0;
  const reserve = counter.getBoundingClientRect().right - last.getBoundingClientRect().right;
  let visible = 0;
  for (const chip of strip.children) {
    if (chip === counter) break;
    const width = chip.getBoundingClientRect().right - start;
    if (width + (visible + 1 < total ? reserve : 0) > available) break;
    visible++;
  }
  return visible;
}

export function WorkspaceTags({
  tags,
  workspace,
}: Readonly<{ tags: readonly string[]; workspace: string }>): React.JSX.Element {
  const row = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(Math.min(PREVIEW_LIMIT, tags.length));
  const [open, setOpen] = useState(false);

  useLayoutEffect((): (() => void) | undefined => {
    const outer = row.current;
    const inner = strip.current;
    if (outer === null || inner === null || typeof ResizeObserver === "undefined") return;
    const measure = (): void => {
      const fit = tagsThatFit(outer, inner, tags.length);
      setVisible(fit);
      if (fit === tags.length) setOpen(false);
    };
    measure();
    // Column preferences, sidebar width and late font loads all affect fit.
    const observer = new ResizeObserver(measure);
    observer.observe(outer);
    observer.observe(inner);
    return (): void => {
      observer.disconnect();
    };
  }, [tags]);

  const preview = tags.slice(0, PREVIEW_LIMIT).map(
    (tag): React.JSX.Element => (
      <Badge variant="secondary" key={tag} className="min-w-0">
        <span className="truncate">{tag}</span>
      </Badge>
    ),
  );
  const count = tags.length - Math.max(1, visible);
  const label = `Tags for ${workspace}`;
  return (
    <div ref={row} className="relative flex min-w-0 items-center gap-1">
      <span aria-hidden="true" className="pointer-events-none invisible absolute inset-0 overflow-hidden">
        <span ref={strip} className="flex w-max gap-1">
          {preview}
          <Badge variant="outline" className="px-1.5">
            +{tags.length - 1}
          </Badge>
        </span>
      </span>
      {visible >= tags.length ? (
        preview
      ) : (
        <Popover.Root open={open} onOpenChange={setOpen}>
          <Popover.Trigger
            ref={trigger}
            openOnHover
            delay={180}
            closeDelay={120}
            onFocus={(event): void => {
              if (event.relatedTarget === panel.current && panel.current !== null) return;
              if (event.currentTarget.matches(":focus-visible")) setOpen(true);
            }}
            onKeyDown={(event): void => {
              if (!["ArrowDown", "PageDown", "Enter", " "].includes(event.key)) return;
              const popup = panel.current;
              if (popup === null || popup.scrollHeight <= popup.clientHeight) return;
              event.preventDefault();
              popup.focus({ preventScroll: true });
            }}
            aria-label={label}
            className="group/tags flex min-h-7 max-w-full items-center gap-1 rounded-md focus-visible:outline-2 focus-visible:outline-ring"
          >
            {preview.slice(0, Math.max(1, visible))}
            {count > 0 && (
              <Badge
                variant="outline"
                className="shrink-0 px-1.5 tabular-nums group-hover/tags:bg-accent group-aria-expanded/tags:bg-accent"
              >
                +{count}
              </Badge>
            )}
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner align="end" sideOffset={6} className="z-50">
              <Popover.Popup
                aria-label={label}
                ref={panel}
                initialFocus={false}
                onKeyDownCapture={(event): void => {
                  // Restore focus while the panel is still mounted, so the
                  // trigger can distinguish dismissal from a new Tab visit.
                  if (event.key === "Escape") trigger.current?.focus({ preventScroll: true });
                }}
                className="max-h-[min(18rem,var(--available-height))] max-w-[min(20rem,var(--available-width))] overflow-auto overscroll-contain rounded-lg border bg-popover p-3 text-popover-foreground shadow-md focus-visible:outline-2 focus-visible:outline-ring"
              >
                <p className="mb-2 text-xs font-semibold [overflow-wrap:anywhere]">{label}</p>
                <ul className="flex flex-wrap gap-1.5">
                  {tags.map(
                    (tag): React.JSX.Element => (
                      <li key={tag} className="min-w-0">
                        <Badge variant="secondary" className="whitespace-normal [overflow-wrap:anywhere]">
                          {tag}
                        </Badge>
                      </li>
                    ),
                  )}
                </ul>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      )}
    </div>
  );
}
