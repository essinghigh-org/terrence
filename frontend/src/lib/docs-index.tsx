import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

import { fetchApi } from "./api";
import { isRecord, isString } from "./type-guards";

export type DocSummary = Readonly<{
  slug: string;
  title: string;
  category: string;
  order: number;
  description: string;
}>;

export function parseDocSummary(value: unknown): DocSummary | null {
  if (!isRecord(value)) return null;
  const slug = value["slug"];
  const title = value["title"];
  const category = value["category"];
  const order = value["order"];
  const description = value["description"];
  if (!isString(slug) || !isString(title) || !isString(category) || !isString(description)) return null;
  if (typeof order !== "number") return null;
  return { slug, title, category, order, description };
}

export function groupDocsByCategory(docs: DocSummary[]): { category: string; docs: DocSummary[] }[] {
  const groups: { category: string; docs: DocSummary[] }[] = [];
  for (const doc of docs) {
    const existing = groups.find((group): boolean => group.category === doc.category);
    if (existing === undefined) groups.push({ category: doc.category, docs: [doc] });
    else existing.docs.push(doc);
  }
  return groups;
}

type DocsIndexState = Readonly<{
  index: DocSummary[] | null;
  error: boolean;
}>;

const DEFAULT_STATE: DocsIndexState = { index: null, error: false };

type DocsIndex = DocsIndexState & Readonly<{ requestIndex: () => void }>;

const DocsIndexContext = createContext<DocsIndex>({ ...DEFAULT_STATE, requestIndex: (): void => undefined });

/**
 * Loads the documentation index once per app session and shares it between
 * the sidebar navigation and the documentation view. Mounted above Layout,
 * so a single /docs fetch serves every consumer.
 */
export function DocsIndexProvider({
  children,
  enabled = true,
}: Readonly<{ children: ReactNode; enabled?: boolean }>): React.JSX.Element {
  const [state, setState] = useState<DocsIndexState>(DEFAULT_STATE);

  const [requested, setRequested] = useState(enabled);
  const requestIndex = useCallback((): void => {
    setRequested(true);
  }, []);
  const value = useMemo((): DocsIndex => ({ ...state, requestIndex }), [state, requestIndex]);
  // Opening the palette opts into the same request as the docs route.
  useEffect((): void => {
    if (enabled) requestIndex();
  }, [enabled, requestIndex]);
  const needed = requested && state.index === null;

  useEffect((): (() => void) | undefined => {
    if (!needed) return undefined;
    const controller = new AbortController();
    const unavailable = (): void => {
      if (controller.signal.aborted) return;
      setState({ index: null, error: true });
      // Let a subsequent visit retry a transient failure.
      setRequested(false);
    };
    void fetchApi<{ data?: unknown }>("/docs", { signal: controller.signal })
      .then((result): void => {
        if (controller.signal.aborted) return;
        if (!isRecord(result) || !Array.isArray(result["data"])) {
          unavailable();
          return;
        }
        const parsed = result["data"]
          .map((item): DocSummary | null => (isRecord(item) ? parseDocSummary(item["attributes"]) : null))
          .filter((item): item is DocSummary => item !== null);
        // The API groups categories alphabetically. Open on the overview,
        // preserving the published order within each section.
        parsed.sort(
          (a, b): number => Number(b.category === "Getting started") - Number(a.category === "Getting started"),
        );
        setState({ index: parsed, error: false });
      })
      .catch(unavailable);
    return (): void => {
      controller.abort();
    };
  }, [needed]);

  return <DocsIndexContext.Provider value={value}>{children}</DocsIndexContext.Provider>;
}

/**
 * Falls back to an empty state when no provider is mounted so components
 * render safely in isolation (tests, storybook-style usage).
 */
export function useDocsIndex(): DocsIndex {
  return useContext(DocsIndexContext);
}
