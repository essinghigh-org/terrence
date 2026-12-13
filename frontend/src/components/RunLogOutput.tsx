import {
  ArrowDownToLine,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Pause,
  Play,
  Search,
  WrapText,
} from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { appendedLogLines, logMatchOffsets, truncateLogForDisplay } from "@/lib/log-display";
import { safeHttpUrl } from "@/lib/safe-url";
import { copyTextToClipboard } from "../lib/utils";
import { Button, buttonVariants } from "./ui/button";

type LogPhase = "plan" | "apply";
const warning = "Provider output may contain secrets. Terrence applies best-effort masking.";

function FollowControls({
  phase,
  onPhaseChange,
  following,
  newLines,
  pause,
  jumpToLatest,
}: Readonly<{
  phase: LogPhase;
  onPhaseChange: ((phase: LogPhase) => void) | undefined;
  following: boolean;
  newLines: number;
  pause: () => void;
  jumpToLatest: () => void;
}>): React.JSX.Element {
  return (
    <>
      {onPhaseChange !== undefined && (
        <select
          aria-label="Log phase"
          value={phase}
          onChange={(event): void => {
            const next = event.currentTarget.value;
            if (next === "plan" || next === "apply") onPhaseChange(next);
          }}
          className="h-8 rounded-md border border-input bg-card px-2 font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <option value="plan">Plan</option>
          <option value="apply">Apply</option>
        </select>
      )}
      <Button
        size="sm"
        variant={following ? "secondary" : "outline"}
        aria-pressed={following}
        aria-label={following ? "Pause following log" : "Follow log output"}
        onClick={following ? pause : jumpToLatest}
      >
        {following ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
        {following ? "Following" : "Paused"}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        title="Jump to latest log output"
        aria-label="Jump to latest log output"
        onClick={jumpToLatest}
      >
        <ArrowDownToLine aria-hidden="true" />
        <span className="hidden @sm/log:inline">Latest</span>
        {newLines > 0 && <span>{`${newLines} new line${newLines === 1 ? "" : "s"}`}</span>}
      </Button>
    </>
  );
}

function LogFind({
  search,
  changeSearch,
  navigate,
  index,
  count,
}: Readonly<{
  search: string;
  changeSearch: (value: string) => void;
  navigate: (direction: 1 | -1) => void;
  index: number | null;
  count: number;
}>): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-1 basis-48 items-center gap-1 rounded-md border border-input bg-card pl-2 focus-within:ring-2 focus-within:ring-ring/50">
      <Search aria-hidden="true" className="size-3.5 shrink-0" />
      <input
        type="search"
        value={search}
        onInput={(event): void => {
          changeSearch(event.currentTarget.value);
        }}
        onKeyDown={(event): void => {
          if (event.key === "Enter") {
            event.preventDefault();
            navigate(event.shiftKey ? -1 : 1);
          } else if (event.key === "Escape" && search !== "") {
            event.preventDefault();
            event.stopPropagation();
            changeSearch("");
          }
        }}
        spellCheck={false}
        autoComplete="off"
        placeholder="Search log…"
        aria-label="Search loaded log output"
        className="h-8 min-w-0 flex-1 px-1 text-sm text-foreground outline-none placeholder:text-muted-foreground"
      />
      <span aria-live="polite" className="shrink-0 tabular-nums">
        {search.trim() !== "" &&
          (index === null ? `${count} match${count === 1 ? "" : "es"}` : `${index + 1} of ${count}`)}
      </span>
      {count > 0 && (
        <>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Previous match"
            title="Previous match (Shift+Enter)"
            onClick={(): void => {
              navigate(-1);
            }}
          >
            <ChevronUp aria-hidden="true" />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Next match"
            title="Next match (Enter)"
            onClick={(): void => {
              navigate(1);
            }}
          >
            <ChevronDown aria-hidden="true" />
          </Button>
        </>
      )}
    </div>
  );
}

function LogActions({
  output,
  wrap,
  onToggleWrap,
  safeLogUrl,
}: Readonly<{
  output: string;
  wrap: boolean;
  onToggleWrap: (() => void) | undefined;
  safeLogUrl: string | null;
}>): React.JSX.Element {
  const [copied, setCopied] = useState(false);
  useEffect((): (() => void) | undefined => {
    if (!copied) return;
    const timer = window.setTimeout((): void => {
      setCopied(false);
    }, 1500);
    return (): void => {
      window.clearTimeout(timer);
    };
  }, [copied]);

  return (
    <div className="flex flex-wrap items-center gap-1">
      <Button
        variant="ghost"
        size="sm"
        title={copied ? "Log copied" : "Copy loaded log"}
        aria-label={copied ? "Log copied" : "Copy loaded log"}
        onClick={(): void => {
          void copyTextToClipboard(output).then(setCopied);
        }}
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        <span className="hidden @sm/log:inline">{copied ? "Copied" : "Copy"}</span>
      </Button>
      {onToggleWrap !== undefined && (
        <Button
          size="sm"
          variant={wrap ? "secondary" : "ghost"}
          aria-label={wrap ? "Wrap on" : "Wrap off"}
          title={wrap ? "Unwrap log lines" : "Wrap log lines"}
          aria-pressed={wrap}
          onClick={onToggleWrap}
        >
          <WrapText aria-hidden="true" />
          <span className="hidden @sm/log:inline">Wrap</span>
        </Button>
      )}
      {safeLogUrl !== null && (
        <div className="flex flex-wrap items-center gap-1">
          <a
            href={safeLogUrl}
            download
            aria-label="Download raw log"
            title={warning}
            className={buttonVariants({ variant: "ghost", size: "sm" })}
          >
            <Download aria-hidden="true" /> <span className="hidden @sm/log:inline">Download</span>
          </a>
          <span className="text-xs text-warning-text" title={warning}>
            May contain secrets
          </span>
        </div>
      )}
    </div>
  );
}

export const RunLogOutput = memo(function RunLogOutput({
  active,
  children,
  className,
  phase,
  showControls = true,
  onPhaseChange,
  truncated = false,
  wrap = false,
  onToggleWrap,
  logUrl,
}: Readonly<{
  active: boolean;
  children: string;
  className: string;
  phase?: LogPhase;
  showControls?: boolean;
  onPhaseChange?: (phase: LogPhase) => void;
  truncated?: boolean;
  wrap?: boolean;
  onToggleWrap?: () => void;
  logUrl?: string | null | undefined;
}>): React.JSX.Element {
  const element = useRef<HTMLPreElement>(null);
  const match = useRef<HTMLElement>(null);
  const followingRef = useRef(true);
  const previousTop = useRef(0);
  const previousLength = useRef(children.length);
  const positioned = useRef(false);
  const [following, setFollowing] = useState(true);
  const [newLines, setNewLines] = useState(0);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<number | null>(null);

  const output = useMemo((): string => truncateLogForDisplay(children), [children]);
  const query = search.trim();
  const matches = useMemo((): readonly number[] => logMatchOffsets(output, query), [output, query]);
  const index = selected !== null && selected < matches.length ? selected : null;
  const start = index === null ? undefined : matches[index];
  const safeLogUrl = safeHttpUrl(logUrl);
  const label = phase === "plan" ? "Plan" : "Apply";

  const follow = useCallback((): void => {
    const pane = element.current;
    if (pane === null || (!active && !positioned.current) || !followingRef.current || pane.clientHeight === 0) return;
    const smooth = positioned.current && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    pane.scrollTo({ top: pane.scrollHeight, behavior: smooth ? "smooth" : "instant" });
    positioned.current = true;
  }, [active]);

  useLayoutEffect(follow, [follow, children, wrap]);
  useLayoutEffect((): (() => void) | undefined => {
    const pane = element.current;
    if (pane === null) return;
    // A log may mount inside a closed disclosure. Subscribe once, not on
    // every chunk, to keep the viewport pinned when it becomes visible.
    const observer = new ResizeObserver(follow);
    observer.observe(pane);
    return (): void => {
      observer.disconnect();
    };
  }, [follow]);

  useLayoutEffect((): void => {
    const previous = previousLength.current;
    previousLength.current = children.length;
    if (followingRef.current || children.length <= previous) return;
    const added = appendedLogLines(children, previous);
    if (added > 0) setNewLines((current): number => current + added);
  }, [children]);

  useLayoutEffect((): void => {
    const pane = element.current;
    const target = match.current;
    if (pane === null || target === null || pane.clientHeight === 0) return;
    // Keep the search box and page still. Only move the log viewport.
    const bounds = pane.getBoundingClientRect();
    const hit = target.getBoundingClientRect();
    pane.scrollTo({
      top: pane.scrollTop + hit.top - bounds.top - (pane.clientHeight - hit.height) / 2,
      left: pane.scrollLeft + hit.left - bounds.left - Math.max(0, (pane.clientWidth - hit.width) / 2),
      behavior: "instant",
    });
  }, [start, wrap]);

  const pause = (): void => {
    followingRef.current = false;
    setFollowing(false);
  };

  const jumpToLatest = (): void => {
    followingRef.current = true;
    setFollowing(true);
    setSelected(null);
    setNewLines(0);
    const pane = element.current;
    if (pane === null || pane.clientHeight === 0) return;
    pane.scrollTo({ top: pane.scrollHeight, behavior: "instant" });
    positioned.current = true;
  };

  const navigate = (direction: 1 | -1): void => {
    if (matches.length === 0) return;
    pause();
    const current = index ?? (direction === 1 ? -1 : 0);
    setSelected((current + direction + matches.length) % matches.length);
  };

  const changeSearch = (value: string): void => {
    setSearch(value);
    setSelected(null);
  };

  return (
    <div className="@container/log flex min-h-0 min-w-0 flex-1 flex-col">
      {phase !== undefined && showControls && (
        <div
          role="toolbar"
          aria-label={`${label} log controls`}
          className="flex flex-wrap items-center gap-2 border-t border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        >
          <FollowControls
            phase={phase}
            onPhaseChange={onPhaseChange}
            following={following}
            newLines={newLines}
            pause={pause}
            jumpToLatest={jumpToLatest}
          />
          <LogFind
            search={search}
            changeSearch={changeSearch}
            navigate={navigate}
            index={index}
            count={matches.length}
          />
          <LogActions output={output} wrap={wrap} onToggleWrap={onToggleWrap} safeLogUrl={safeLogUrl} />
        </div>
      )}
      {truncated && (
        <p role="status" className="border-b border-warning/30 bg-warning/10 px-4 py-2 text-xs text-warning-text">
          Earlier log ranges are unavailable because this output exceeded the retention limit. Showing the retained
          tail.
        </p>
      )}
      <pre
        ref={element}
        tabIndex={0}
        role="region"
        data-log-phase={phase}
        aria-label={phase === undefined ? "Log output" : `${label} operational log output`}
        className={`${className} min-h-0 [overflow-anchor:none] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${wrap ? "[overflow-wrap:anywhere]" : ""}`}
        onScroll={(event): void => {
          const pane = event.currentTarget;
          if (pane.scrollTop < previousTop.current) pause();
          if (index === null && pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 24) {
            followingRef.current = true;
            setFollowing(true);
            setNewLines(0);
          }
          previousTop.current = pane.scrollTop;
        }}
      >
        {start === undefined ? (
          output
        ) : (
          <>
            {output.slice(0, start)}
            <mark ref={match} className="rounded-sm bg-warning text-warning-foreground">
              {output.slice(start, start + query.length)}
            </mark>
            {output.slice(start + query.length)}
          </>
        )}
      </pre>
    </div>
  );
});
