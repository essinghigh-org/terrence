import { useEffect, useState } from "react";
import { fetchApi } from "@/lib/api";

type Page<T> = Readonly<{
  page: number;
  pages: number;
  total: number;
  data: readonly T[];
  error: string;
  loading: boolean;
  setPage: (page: number) => void;
  reload: () => void;
}>;

type Result<T> = Readonly<{
  data: readonly T[];
  meta?: { pagination?: { "total-pages"?: number; "total-count"?: number } };
}>;

// The list, the set and the picker each page independently. A changed filter or
// a completed mutation immediately hides stale rows, including their actions.
export function usePolicyPage<T>(endpoint: string | null, size = 20): Page<T> {
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{
    url: string;
    revision: number;
    data: readonly T[];
    pages: number;
    total: number;
    error: string;
  }>();
  const url = pageUrl(endpoint, page, size);
  useEffect((): (() => void) | undefined => {
    if (url === null) return undefined;
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      try {
        const response = await fetchApi<Result<T>>(url, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!Array.isArray(response.data)) throw new Error("Incomplete policy list. Try again.");
        const pagination = response.meta?.pagination;
        const total = pagination?.["total-count"] ?? response.data.length;
        const pages = Math.max(1, pagination?.["total-pages"] ?? Math.ceil(total / size));
        // A concurrent update or removal may have emptied the final page.
        if (page > pages) {
          setPage(pages);
          return;
        }
        setResult({ url, revision, data: response.data, pages, total, error: "" });
      } catch (err) {
        if (controller.signal.aborted) return;
        const error = err instanceof Error ? err.message : "Could not load the policy list.";
        setResult({ url, revision, data: [], pages: 1, total: 0, error });
      }
    };
    void load();
    return (): void => {
      controller.abort();
    };
  }, [endpoint, page, revision, size, url]);
  const current = result?.url === url && result.revision === revision ? result : undefined;
  return {
    page,
    pages: current?.pages ?? 1,
    total: current?.total ?? 0,
    data: current?.data ?? [],
    loading: url !== null && current === undefined,
    error: current?.error ?? "",
    setPage,
    reload: (): void => {
      setRevision((n): number => n + 1);
    },
  };
}

function pageUrl(endpoint: string | null, page: number, size: number): string | null {
  if (endpoint === null) return null;
  return `${endpoint}${endpoint.includes("?") ? "&" : "?"}page[number]=${page}&page[size]=${size}`;
}

export async function updateRelationship(
  endpoint: string,
  method: "POST" | "DELETE",
  type: "policies" | "workspaces" | "projects",
  ids: readonly string[],
): Promise<void> {
  await fetchApi(endpoint, {
    method,
    body: JSON.stringify({ data: ids.map((id): { type: string; id: string } => ({ type, id })) }),
  });
}
