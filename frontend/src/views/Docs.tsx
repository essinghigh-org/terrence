import { buttonVariants } from "../components/ui/button";
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import { StrataContours } from "../components/brand/Terrence";
import { ArrowLeft, ArrowRight, ChevronDown, Copy } from "lucide-react";

import { fetchApi } from "../lib/api";
import { groupDocsByCategory, parseDocSummary, useDocsIndex, type DocSummary } from "../lib/docs-index";
import { PageHeader, PageShell } from "../components/PageHeader";
import { MarkdownContent, markdownBlocks } from "../components/MarkdownContent";
import { cn, copyTextToClipboard } from "../lib/utils";
import { toast } from "../components/ui/toast";
import { Spinner } from "../components/ui/spinner";
import { isRecord, isString } from "../lib/type-guards";

type DocDetail = DocSummary & Readonly<{ markdown: string }>;

function parseDocDetail(value: unknown): DocDetail | null {
  if (!isRecord(value) || !isRecord(value["data"]) || !isRecord(value["data"]["attributes"])) return null;
  const attributes = value["data"]["attributes"];
  const summary = parseDocSummary(attributes);
  const markdown = attributes["markdown"];
  if (summary === null || !isString(markdown)) return null;
  const body = markdown.trimStart();
  const title = "# " + summary.title;
  return { ...summary, markdown: body.startsWith(title + "\n") ? body.slice(title.length).trimStart() : body };
}

// The same guides are linked on GitHub as files and in the app as slugs.
// Keep fragments separate from the lookup key, including for new-tab navigation.
function docRoute(href: string): string | undefined {
  if (/^#[a-z0-9-]+$/.test(href)) return href;
  const match = /^(?:\.\/|\/app\/docs\/)?([a-z0-9-]+)(?:\.md)?(#[a-z0-9-]+)?$/.exec(href);
  return match?.[1] === undefined ? undefined : `/app/docs/${match[1]}${match[2] ?? ""}`;
}

function docFragment(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, "")
    .replace(/ /g, "-");
}

function docHeadingId(heading: string): string {
  return "doc-" + docFragment(heading);
}

function DocNav({
  previous,
  next,
}: Readonly<{
  previous: DocSummary | undefined;
  next: DocSummary | undefined;
}>): React.JSX.Element | null {
  if (previous === undefined && next === undefined) return null;
  return (
    <nav aria-label="Document navigation" className="mt-10 grid gap-3 border-t border-border pt-6 sm:grid-cols-2">
      {previous !== undefined ? (
        <Link
          to={`/app/docs/${encodeURIComponent(previous.slug)}`}
          className="group rounded-lg border border-border p-4 outline-none transition-colors hover:border-primary/40 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <ArrowLeft aria-hidden="true" className="size-3.5" />
            Previous
          </div>
          <div className="mt-1 truncate text-sm font-medium text-foreground">{previous.title}</div>
        </Link>
      ) : (
        <div className="hidden sm:block" aria-hidden="true" />
      )}
      {next !== undefined ? (
        <Link
          to={`/app/docs/${encodeURIComponent(next.slug)}`}
          className="group rounded-lg border border-border p-4 text-right outline-none transition-colors hover:border-primary/40 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="flex items-center justify-end gap-1.5 text-xs font-medium text-muted-foreground">
            Next
            <ArrowRight aria-hidden="true" className="size-3.5" />
          </div>
          <div className="mt-1 truncate text-sm font-medium text-foreground">{next.title}</div>
        </Link>
      ) : null}
    </nav>
  );
}

function copyCode(text: string): React.JSX.Element {
  return (
    <button
      type="button"
      aria-label="Copy code"
      title="Copy code"
      className="m-2 ml-0 grid size-9 shrink-0 place-items-center rounded-md hover:bg-code-foreground/15 focus-visible:outline-2 focus-visible:outline-current"
      onClick={(): void => {
        void copyTextToClipboard(text).then((copied): void => {
          toast.add({
            type: copied ? "success" : "warning",
            title: copied ? "Code copied" : "Select the code and copy it manually.",
          });
        });
      }}
    >
      <Copy aria-hidden="true" className="size-4" />
    </button>
  );
}

function DocOutline({
  headings,
  active,
}: Readonly<{ headings: readonly string[]; active: string }>): React.JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <nav
      aria-label="On this page"
      className="rounded-lg border bg-card px-4 text-sm @[58rem]:sticky @[58rem]:top-6 @[58rem]:col-start-2 @[58rem]:row-start-1 @[58rem]:max-h-[calc(100dvh-10rem)] @[58rem]:overflow-auto @[58rem]:rounded-none @[58rem]:border-0 @[58rem]:border-l @[58rem]:bg-transparent @[58rem]:pl-5 @[58rem]:pr-0"
    >
      <p className="hidden font-semibold @[58rem]:block">On this page</p>
      <button
        type="button"
        aria-expanded={open}
        className="group flex w-full items-center justify-between gap-2 py-3 font-semibold focus-visible:outline-ring @[58rem]:hidden"
        onClick={(): void => {
          setOpen(!open);
        }}
      >
        On this page
        <ChevronDown className="size-4 text-muted-foreground group-aria-expanded:rotate-180" aria-hidden="true" />
      </button>
      <ul className={cn("space-y-0.5 pb-3 @[58rem]:mt-2 @[58rem]:block @[58rem]:pb-0", !open && "hidden")}>
        {headings.map((title): React.JSX.Element => {
          const target = "#" + docFragment(title);
          return (
            <li key={target}>
              <Link
                to={target}
                aria-current={active === target ? "location" : undefined}
                onClick={(): void => {
                  setOpen(false);
                }}
                className="block py-1.5 wrap-anywhere text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-ring aria-current:text-primary"
              >
                {title.replace(/`/g, "")}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function DocArticle({
  selected,
  previous,
  next,
}: Readonly<{
  selected: DocDetail;
  previous: DocSummary | undefined;
  next: DocSummary | undefined;
}>): React.JSX.Element {
  const { hash, key } = useLocation();
  const blocks = useMemo(
    (): ReturnType<typeof markdownBlocks> => markdownBlocks(selected.markdown),
    [selected.markdown],
  );
  const headings = blocks.flatMap((block): string[] =>
    block.kind === "heading" && block.level === 2 ? [block.text] : [],
  );
  const outline = headings.length >= 3;
  useEffect((): void => {
    if (hash.length <= 1) return;
    const heading = document.getElementById("doc-" + hash.slice(1));
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: "start" });
  }, [hash, key, selected.slug]);

  return (
    <div className="@container">
      <div
        className={cn(
          "grid min-w-0 grid-cols-1 items-start gap-6",
          outline && "@[58rem]:grid-cols-[minmax(0,1fr)_14rem] @[58rem]:gap-10",
        )}
      >
        {outline && <DocOutline key={selected.slug} headings={headings} active={hash} />}
        <article className="min-w-0">
          <MarkdownContent
            markdown={blocks}
            className="max-w-[80ch] wrap-anywhere leading-relaxed [&_:is(h2,h3,h4)]:scroll-mt-6 [&_:is(h2,h3,h4)]:outline-none [&_h2]:mt-8 [&_h2]:text-xl [&_h3]:mt-6"
            linkRoute={docRoute}
            headingId={docHeadingId}
            codeAction={copyCode}
          />
          <DocNav previous={previous} next={next} />
        </article>
      </div>
    </div>
  );
}

export function Docs(): React.JSX.Element {
  const { slug } = useParams<{ slug: string }>();
  const docs = useDocsIndex();
  const [details, setDetails] = useState<Map<string, DocDetail>>(new Map());
  const [detailError, setDetailError] = useState(false);

  const index = docs.index;
  // No slug in the URL (index route) shows the first document of the index,
  // matching the highlight in the sidebar.
  const selectedSlug = slug ?? index?.[0]?.slug;
  const selected = selectedSlug === undefined ? undefined : details.get(selectedSlug);

  useEffect((): (() => void) | undefined => {
    // A failed detail fetch (unknown slug, network error) must not stick:
    // navigating to another slug clears the error and retries.
    setDetailError(false);
    if (selectedSlug === undefined || details.has(selectedSlug)) return;
    let cancelled = false;
    void fetchApi<{ data?: unknown }>(`/docs/${encodeURIComponent(selectedSlug)}`)
      .then((result): void => {
        if (cancelled) return;
        const parsed = parseDocDetail(result);
        if (parsed === null) {
          setDetailError(true);
          return;
        }
        setDetails((previous): Map<string, DocDetail> => new Map(previous).set(selectedSlug, parsed));
      })
      .catch((): void => {
        if (!cancelled) setDetailError(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, [selectedSlug, details]);

  const groups = useMemo((): ReturnType<typeof groupDocsByCategory> => groupDocsByCategory(index ?? []), [index]);

  const { previous, next } = useMemo((): { previous: DocSummary | undefined; next: DocSummary | undefined } => {
    if (selected === undefined) return { previous: undefined, next: undefined };
    const group = groups.find((entry): boolean => entry.category === selected.category);
    if (group === undefined) return { previous: undefined, next: undefined };
    const position = group.docs.findIndex((doc): boolean => doc.slug === selected.slug);
    return {
      previous: position > 0 ? group.docs[position - 1] : undefined,
      next: position >= 0 && position < group.docs.length - 1 ? group.docs[position + 1] : undefined,
    };
  }, [groups, selected]);

  if (docs.error || detailError) {
    return (
      <PageShell variant="form">
        <PageHeader title="Documentation" description="The documentation could not be loaded." />
        <div role="alert" className="rounded-xl border bg-card px-6 py-10 text-center">
          <h2 className="font-heading text-xl font-semibold">This guide is unavailable</h2>
          <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">
            Choose another guide from the sidebar, or reload the page to try again.
          </p>
          <button
            type="button"
            className={buttonVariants({ variant: "outline", className: "mt-5" })}
            onClick={(): void => {
              window.location.reload();
            }}
          >
            Reload documentation
          </button>
        </div>
      </PageShell>
    );
  }

  if (index === null) {
    return (
      <PageShell variant="form">
        <PageHeader title="Documentation" description="Loading documentation." />
        <div className="flex justify-center py-16">
          <Spinner className="size-6" />
        </div>
      </PageShell>
    );
  }

  return (
    <PageShell variant="form">
      <PageHeader
        title={selected?.title ?? "Documentation"}
        action={selected?.slug === "overview" ? <StrataContours className="hidden sm:block" /> : undefined}
        description={selected?.description ?? "Loading documentation."}
      />
      {selected === undefined ? (
        <div className="flex justify-center py-16">
          <Spinner className="size-6" />
        </div>
      ) : (
        <DocArticle selected={selected} previous={previous} next={next} />
      )}
    </PageShell>
  );
}
