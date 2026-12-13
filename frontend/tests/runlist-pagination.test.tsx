import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { runHistoryPageUrl } from "../src/lib/run-history";
import { RunList } from "../src/views/RunList";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

const json = (data: JsonValue): Response =>
  new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/vnd.api+json" },
  });

type ApiRun = {
  id: string;
  attributes: Record<string, string | null>;
};

const run = (id: string, message: string): ApiRun => ({
  id,
  attributes: {
    message,
    status: "planned",
    "created-at": new Date().toISOString(),
    source: "tfe-api",
    "trigger-reason": "manual",
  },
});

const pageEnvelope = (items: ApiRun[], total: number, next: number | null): JsonValue => ({
  data: items.map((item) => ({
    id: item.id,
    type: "runs",
    attributes: item.attributes,
    relationships: { "created-by": { data: null } },
  })),
  meta: {
    pagination: {
      "current-page": 1,
      "page-size": 20,
      "total-pages": Math.max(1, Math.ceil(total / 20)),
      "total-count": total,
      ...(next === null ? {} : { "next-page": next }),
    },
  },
});

// Five-run history across three pages; the search query matches one run.
const allRuns = [
  run("run-1", "first deploy"),
  run("run-2", "second deploy"),
  run("run-3", "needle-haystack"),
  run("run-4", "fourth"),
  run("run-5", "fifth"),
];

function installFetchMock(): void {
  const fetchMock = mock((input: string | URL | Request): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/api/v2/workspaces/ws-1/runs")) {
      const params = new URL(url, "http://terrence.local").searchParams;
      const search = params.get("search[basic]") ?? "";
      const pool =
        search === "" ? allRuns : allRuns.filter((item) => item.attributes["message"]?.includes(search) === true);
      const page = Number(params.get("page[number]") ?? "1");
      const size = 2;
      const items = pool.slice((page - 1) * size, page * size);
      const hasMore = page * size < pool.length;
      return Promise.resolve(json(pageEnvelope(items, pool.length, hasMore ? page + 1 : null)));
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
}

function renderList(): ReturnType<typeof render> {
  return render(
    <MemoryRouter>
      <RunList workspaceId="ws-1" orgName="acme" workspaceName="production" canStartRun={false} />
    </MemoryRouter>,
  );
}

// Regression: cae4931 6d62bc4
test("run history requests exactly one page for each load-more action", async () => {
  installFetchMock();
  const list = renderList();
  for (const [index, shown] of [2, 4, 5].entries()) {
    if (index > 0) fireEvent.click(list.getByRole("button", { name: /Load more/ }));
    await list.findByText(`Showing ${shown} of 5 runs`);
    expect(globalThis.fetch).toHaveBeenCalledTimes(index + 1);
    if (shown < 5) expect(list.getByRole("button", { name: `Load more (${shown} of 5 shown)` })).toBeTruthy();
  }
  expect(list.queryByRole("button", { name: /Load more/ })).toBeNull();
});

test("run filter builds a server-side whole-history search URL (issue #591)", () => {
  expect(runHistoryPageUrl("ws-1", null, "", "")).toBe("/api/v2/workspaces/ws-1/runs");
  expect(runHistoryPageUrl("ws-1", null, "-created-at", "")).toBe("/api/v2/workspaces/ws-1/runs?sort=-created-at");
  expect(runHistoryPageUrl("ws-1", 2, "", "")).toBe("/api/v2/workspaces/ws-1/runs?page%5Bnumber%5D=2");
  expect(runHistoryPageUrl("ws-1", null, "", "  needle  ")).toBe(
    "/api/v2/workspaces/ws-1/runs?search%5Bbasic%5D=needle",
  );
  expect(runHistoryPageUrl("ws-1", 3, "status", "old run")).toBe(
    "/api/v2/workspaces/ws-1/runs?page%5Bnumber%5D=3&sort=status&search%5Bbasic%5D=old+run",
  );
});

test("a settled search reaches older pages and clearing it restores the whole history", async () => {
  installFetchMock();
  const list = renderList();
  await list.findByText("Showing 2 of 5 runs");
  const search = list.getByRole("searchbox", { name: "Filter runs" });
  fireEvent.input(search, { target: { value: "needle" } });
  await list.findByText("needle-haystack");
  expect(list.queryByText("first deploy")).toBeNull();
  expect(list.queryByRole("button", { name: /Load more/ })).toBeNull();
  fireEvent.input(search, { target: { value: "" } });
  await list.findByText("Showing 2 of 5 runs");
});

test("a late page from a previous sort cannot append to the new query", async () => {
  const pending = Promise.withResolvers<Response>();
  const fetchMock = mock((input: string | URL | Request): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), "http://terrence.local");
    if (url.searchParams.get("sort") === "-status")
      return Promise.resolve(json(pageEnvelope([run("run-sorted", "sorted")], 1, null)));
    // Deliberately complete after cancellation. Consumers cannot assume a
    // transport abort always wins a race against an already received page.
    if (url.searchParams.get("page[number]") === "2") return pending.promise;
    return Promise.resolve(json(pageEnvelope(allRuns.slice(0, 2), 5, 2)));
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const list = renderList();
  fireEvent.click(await list.findByRole("button", { name: /Load more/ }));
  fireEvent.click(list.getByRole("button", { name: /Sort runs by status/ }));
  await list.findByText("sorted");
  await act(async (): Promise<void> => {
    pending.resolve(json(pageEnvelope(allRuns.slice(2, 4), 5, 3)));
    await pending.promise;
  });
  expect(list.queryByText("needle-haystack")).toBeNull();
  expect(list.getByText("Showing 1 of 1 run")).toBeTruthy();
  expect(list.queryByRole("button", { name: /Load more/ })).toBeNull();
});

test("pagination keeps one copy of each run across overlapping pages and can resume live updates", async () => {
  const fetchMock = mock((input: string | URL | Request): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), "http://terrence.local");
    return Promise.resolve(
      json(
        url.searchParams.has("page[number]")
          ? pageEnvelope(allRuns.slice(1, 3), 3, null)
          : pageEnvelope(allRuns.slice(0, 2), 3, 2),
      ),
    );
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const list = renderList();
  fireEvent.click(await list.findByRole("button", { name: /Load more/ }));
  await list.findByText("Showing 3 of 3 runs");
  expect(list.getAllByText("second deploy")).toHaveLength(1);
  fireEvent.click(list.getByRole("button", { name: "Show latest runs" }));
  await list.findByText("Showing 2 of 3 runs");
  expect(list.queryByText("needle-haystack")).toBeNull();
});

test("plan-only history never offers confirmation and cloning preserves quoted resource keys", async () => {
  const addresses = ['aws_instance.web["lab,blue"]', 'aws_instance.api["a\\"b,c"]', "aws_instance.db[0]"];
  let requestBody: unknown;
  const fetchMock = mock((_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") {
      if (typeof init.body !== "string") throw new Error("Missing run payload");
      requestBody = JSON.parse(init.body) as unknown;
      return Promise.resolve(json({ data: { id: "run-cloned" } }));
    }
    return Promise.resolve(
      json({
        data: [
          {
            id: "run-preview",
            attributes: {
              status: "planned",
              "plan-only": true,
              "target-addrs": addresses,
              "replace-addrs": addresses,
              message: "Preview",
            },
          },
        ],
      }),
    );
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const list = render(
    <MemoryRouter>
      <RunList workspaceId="ws-1" orgName="acme" workspaceName="production" />
    </MemoryRouter>,
  );
  const clone = await list.findByRole("button", { name: /Clone/ });
  expect(list.queryByText("Needs confirmation")).toBeNull();
  expect(list.getByText("Planned and finished")).toBeTruthy();
  fireEvent.click(clone);
  const targets = await list.findByLabelText("Target addresses");
  expect(targets.closest("details")?.open).toBe(true);
  fireEvent.click(list.getByRole("button", { name: "Start run" }));
  await waitFor((): void => {
    expect(requestBody).toMatchObject({
      data: {
        attributes: {
          "plan-only": true,
          "auto-apply": false,
          "target-addrs": addresses,
          "replace-addrs": addresses,
        },
      },
    });
  });
});
