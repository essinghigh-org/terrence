import { afterEach, expect, jest, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { isString } from "../src/lib/type-guards";
import { RunList } from "../src/views/RunList";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;

afterEach((): void => {
  cleanup();
  jest.useRealTimers();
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

const pageSize = 2;
const pageEnvelope = (items: ApiRun[], total: number, next: number | null): JsonValue => ({
  data: items.map((item) => ({
    id: item.id,
    type: "runs",
    attributes: item.attributes,
    relationships: { "created-by": { data: null } },
  })),
  meta: {
    pagination: {
      "current-page": next === null ? Math.max(1, Math.ceil(total / pageSize)) : next - 1,
      "page-size": pageSize,
      "total-pages": Math.max(1, Math.ceil(total / pageSize)),
      "total-count": total,
      "next-page": next,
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
    const url = input instanceof Request ? input.url : input.toString();
    if (url.includes("/api/v2/workspaces/ws-1/runs")) {
      const params = new URL(url, "http://terrence.local").searchParams;
      const search = params.get("search[basic]") ?? "";
      const pool =
        search === "" ? allRuns : allRuns.filter((item) => item.attributes["message"]?.includes(search) === true);
      const page = Number(params.get("page[number]") ?? "1");
      const items = pool.slice((page - 1) * pageSize, page * pageSize);
      const hasMore = page * pageSize < pool.length;
      return Promise.resolve(json(pageEnvelope(items, pool.length, hasMore ? page + 1 : null)));
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
}

function renderList(): ReturnType<typeof render> {
  return render(
    <MemoryRouter>
      <RunList workspaceId="ws-1" orgName="acme" workspaceName="production" canStartRun={false} />
    </MemoryRouter>,
  );
}

// Regression: cae4931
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

test("only a settled search reaches older pages, and clearing it restores the whole history", async () => {
  jest.useFakeTimers();
  installFetchMock();
  const list = await act(async () => renderList());
  expect(list.getByText("Showing 2 of 5 runs")).toBeTruthy();
  expect(list.queryByText("needle-haystack")).toBeNull();
  const search = list.getByRole("searchbox", { name: "Filter runs" });
  fireEvent.input(search, { target: { value: "need" } });
  fireEvent.input(search, { target: { value: "  needle  " } });
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    jest.advanceTimersByTime(500);
  });
  expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  expect(list.getByText("needle-haystack")).toBeTruthy();
  expect(list.queryByText("first deploy")).toBeNull();
  expect(list.queryByRole("button", { name: /Load more/ })).toBeNull();
  await act(async () => {
    fireEvent.input(search, { target: { value: "" } });
  });
  expect(list.getByText("Showing 2 of 5 runs")).toBeTruthy();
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
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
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
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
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
      if (!isString(init.body)) throw new Error("Missing run payload");
      requestBody = JSON.parse(init.body);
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
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
  const list = render(
    <MemoryRouter>
      <RunList workspaceId="ws-1" orgName="acme" workspaceName="production" />
    </MemoryRouter>,
  );
  const clone = await list.findByRole("button", { name: /Clone/ });
  expect(list.queryByText("Needs confirmation")).toBeNull();
  expect(list.getByText("Plan complete")).toBeTruthy();
  fireEvent.click(clone);
  expect(await list.findByDisplayValue("Preview")).toBeTruthy();
  expect(list.getByRole("radio", { name: "Plan only", checked: true })).toBeTruthy();
  const targets = await list.findByLabelText("Target addresses");
  expect(targets.closest("details")?.open).toBe(true);
  fireEvent.click(list.getByRole("button", { name: "Start run" }));
  await waitFor((): void => {
    expect(requestBody).toMatchObject({
      data: {
        type: "runs",
        relationships: { workspace: { data: { type: "workspaces", id: "ws-1" } } },
        attributes: {
          message: "Preview",
          "plan-only": true,
          "auto-apply": false,
          "target-addrs": addresses,
          "replace-addrs": addresses,
        },
      },
    });
  });
});
