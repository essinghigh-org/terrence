import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { Workspaces } from "../src/views/Workspaces";
import type { JsonValue } from "../src/lib/json";
import { isRecord } from "../src/lib/type-guards";

const originalFetch = globalThis.fetch;
const org = "/api/v2/organizations/acme";

afterEach(() => {
  cleanup();
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
});

const row = (i: number) => ({ id: `ws-${i}`, attributes: { name: `workspace-${i}`, locked: false } });
const pageBody = (start: number, size: number, total = 10000) => ({
  data: Array.from({ length: size }, (_, i) => row(start + i)),
  meta: {
    pagination: { "total-count": total, "total-pages": Math.ceil(total / 50) },
    "workspace-summary": { total, locked: 0, "run-statuses": {} },
  },
});

type Read = Response | Promise<Response>;

function renderList(
  page: (query: URLSearchParams, signal: RequestInit["signal"]) => Read = () => Response.json(pageBody(0, 1, 1)),
  options: {
    entries?: string[];
    projects?: () => Read;
    tags?: (path: string, signal: RequestInit["signal"]) => Read;
    canManage?: boolean;
  } = {},
) {
  const queries: URLSearchParams[] = [];
  const fetchMock = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input, "http://localhost");
    if (url.pathname === `${org}/projects`) return options.projects?.() ?? Response.json({ data: [] });
    if (url.pathname === org)
      return Response.json({
        data: { attributes: { permissions: { "can-manage-workspaces": options.canManage ?? false } } },
      });
    if (url.pathname === `${org}/workspaces`) {
      queries.push(url.searchParams);
      return page(url.searchParams, init.signal);
    }
    if (options.tags !== undefined && url.pathname.endsWith("/tag-bindings"))
      return options.tags(url.pathname, init.signal);
    throw new Error(`Unexpected request: ${url}`);
  };
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
  const router = createMemoryRouter([{ path: "/app/:orgName/workspaces", element: <Workspaces /> }], {
    initialEntries: options.entries ?? ["/app/acme/workspaces"],
  });
  const view = render(<RouterProvider router={router} />);
  return { view, queries, router };
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
}

test("renders a bounded page before project data and cancels the pending page when a search starts", async () => {
  jest.useFakeTimers();
  const projects = Promise.withResolvers<Response>();
  const oldPage = Promise.withResolvers<Response>();
  let pageSignal: RequestInit["signal"];
  const { view, queries } = await act(async () =>
    renderList(
      (query, signal) => {
        if (query.get("page[number]") === "2") {
          pageSignal = signal;
          return oldPage.promise;
        }
        return Response.json(pageBody(query.has("search[query]") ? 9000 : 0, 50));
      },
      { projects: () => projects.promise },
    ),
  );
  expect(view.getByText("workspace-0")).toBeTruthy();
  expect(queries).toHaveLength(1);
  expect(queries[0]?.get("page[size]")).toBe("50");
  expect(queries[0]?.get("include")?.split(",").sort()).toEqual(["current_run", "workspace_summary"]);
  expect(queries[0]?.get("fields[workspaces]")?.split(",").sort()).toEqual([
    "current-run",
    "locked",
    "name",
    "permissions",
    "project",
    "tag-names",
    "vcs-repo",
  ]);
  expect(queries[0]?.get("fields[runs]")?.split(",").sort()).toEqual(["created-at", "message", "status"]);
  expect(view.getAllByRole("row")).toHaveLength(51);
  expect(view.getByText("Page 1 of 200")).toBeTruthy();

  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Next" }));
  });
  expect(pageSignal?.aborted).toBe(false);
  const search = view.getByLabelText("Search workspaces");
  for (const value of ["n", "ne", "needle"]) {
    fireEvent.input(search, { target: { value } });
    expect(search).toHaveProperty("value", value);
    await advance(80);
  }
  expect(pageSignal?.aborted).toBe(true);
  expect(queries).toHaveLength(2);
  await advance(200);
  expect(view.getByText("workspace-9000")).toBeTruthy();
  expect(queries[2]?.get("search[query]")).toBe("needle");
  expect(queries[2]?.get("page[number]")).toBe("1");
  await act(async () => {
    oldPage.resolve(Response.json(pageBody(50, 50)));
    projects.resolve(Response.json({ data: [{ id: "prj-1", attributes: { name: "Platform" } }] }));
  });
  expect(view.getByRole("option", { name: "Platform" })).toBeTruthy();
  expect(view.queryByText("workspace-50")).toBeNull();
  expect(view.getByText("workspace-9000")).toBeTruthy();
  expect(view.getByText("Page 1 of 200")).toBeTruthy();
  await act(async () => {
    fireEvent.input(search, { target: { value: "" } });
  });
  expect(view.getByText("workspace-0")).toBeTruthy();
  expect(queries.at(-1)?.get("page[number]")).toBe("1");
  expect(queries.at(-1)?.has("search[query]")).toBe(false);
  expect(queries).toHaveLength(4);
});

test("clearing an empty search keeps focus and avoids first-workspace instructions", async () => {
  jest.useFakeTimers();
  const { view } = await act(async () =>
    renderList((query) => Response.json(query.has("search[query]") ? pageBody(0, 0, 0) : pageBody(0, 1, 1))),
  );
  const input = view.getByLabelText("Search workspaces");
  input.focus();
  fireEvent.input(input, { target: { value: "missing" } });
  await advance(300);
  expect(view.getByText("No workspaces match the current filters")).toBeTruthy();
  expect(view.queryByText("No workspaces yet")).toBeNull();
  await act(async () => {
    fireEvent.input(input, { target: { value: "" } });
  });
  expect(view.getByText("workspace-0")).toBeTruthy();
  expect(document.activeElement).toBe(input);
});

test("delayed tag reads cannot populate a different workspace's editor", async () => {
  const first = Promise.withResolvers<Response>();
  let firstSignal: RequestInit["signal"];
  const { view } = renderList(
    () =>
      Response.json({
        data: [0, 1].map((i) => ({
          ...row(i),
          attributes: { ...row(i).attributes, permissions: { "can-update": true } },
        })),
      }),
    {
      tags: (path, signal) => {
        if (path === "/api/v2/workspaces/ws-0/tag-bindings") {
          firstSignal = signal;
          return first.promise;
        }
        if (path === "/api/v2/workspaces/ws-1/tag-bindings")
          return Response.json({ data: [{ id: "two", attributes: { key: "second-workspace" } }] });
        throw new Error(`Unexpected tag request: ${path}`);
      },
    },
  );
  fireEvent.click(await view.findByRole("button", { name: "Manage tags for workspace-0" }));
  await view.findByLabelText("Loading tags");
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  expect(firstSignal?.aborted).toBe(true);
  fireEvent.click(view.getByRole("button", { name: "Manage tags for workspace-1" }));
  await view.findByText("second-workspace");
  await act(async () => {
    first.resolve(Response.json({ data: [{ id: "one", attributes: { key: "first-workspace" } }] }));
  });
  expect(view.queryByText("first-workspace")).toBeNull();
  expect(view.getByText("second-workspace")).toBeTruthy();
});

// Regression: 97c3d78
test("status changes show immediately and publish only the last filter with the latest query", async () => {
  jest.useFakeTimers();
  const { view, router } = await act(async () =>
    renderList(undefined, {
      entries: ["/app/acme/workspaces?project=earlier", "/app/acme/workspaces?project=lab&status=locked"],
    }),
  );
  const filter = view.getByLabelText("Status filter");
  for (const value of ["running", "attention", "completed"]) {
    fireEvent.change(filter, { target: { value } });
    expect(filter).toHaveProperty("value", value);
    await advance(125);
    expect(router.state.location.search).toBe("?project=lab&status=locked");
  }
  await act(async () => {
    await router.navigate("?project=updated&status=locked", { replace: true });
  });
  expect(filter).toHaveProperty("value", "completed");
  await advance(205);
  expect(router.state.location.search).toBe("?project=updated&status=completed");
  fireEvent.change(filter, { target: { value: "" } });
  await advance(350);
  expect(router.state.location.search).toBe("?project=updated");
  await act(async () => {
    await router.navigate(-1);
  });
  expect(router.state.location.search).toBe("?project=earlier");
});

test.each(["running", "locked"])(
  "Back to %s and Forward discard pending status changes without rewriting history",
  async (previousStatus) => {
    jest.useFakeTimers();
    const previous = `?project=previous&status=${previousStatus}`;
    const current = "?project=current&status=locked";
    const { view, router } = await act(async () =>
      renderList(undefined, {
        entries: [`/app/acme/workspaces${previous}`, `/app/acme/workspaces${current}`],
      }),
    );
    const filter = view.getByLabelText("Status filter");
    expect(filter).toHaveProperty("value", "locked");
    fireEvent.change(filter, { target: { value: "completed" } });
    expect(filter).toHaveProperty("value", "completed");
    await act(async () => {
      await router.navigate(-1);
    });
    expect(router.state.location.search).toBe(previous);
    expect(filter).toHaveProperty("value", previousStatus);
    await advance(400);
    expect(router.state.location.search).toBe(previous);
    expect(filter).toHaveProperty("value", previousStatus);

    fireEvent.change(filter, { target: { value: "attention" } });
    await act(async () => {
      await router.navigate(1);
    });
    await advance(400);
    expect(router.state.location.search).toBe(current);
    expect(filter).toHaveProperty("value", "locked");
  },
);

test.each([{ permitted: true }, { permitted: false }])(
  "palette creation consumes its action and retains the filter with permission $permitted",
  async ({ permitted }) => {
    const { view, queries, router } = renderList(undefined, {
      entries: ["/app/acme/workspaces?status=locked&new-workspace=true"],
      canManage: permitted,
    });
    await view.findByText("workspace-0");
    expect(router.state.location.search).toBe("?status=locked");
    expect(queries[0]?.get("filter[locked]")).toBe("true");
    if (permitted) {
      await view.findByRole("dialog");
      expect(view.getByLabelText(/Execution engine/i)).toHaveProperty("value", "terraform");
      fireEvent.click(view.getByRole("button", { name: "Cancel" }));
      await waitFor(() => {
        expect(view.queryByRole("dialog")).toBeNull();
      });
    } else {
      expect(view.queryByRole("dialog")).toBeNull();
      expect(view.queryByRole("button", { name: "New workspace" })).toBeNull();
    }
  },
);

test("exporting matching workspaces reports progress and never downloads a cancelled page", async () => {
  const downloads: Blob[] = [];
  const filenames: string[] = [];
  const revoke = spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  const observeDownload = (event: MouseEvent): void => {
    const target = event.target;
    if (!(target instanceof HTMLAnchorElement) || target.getAttribute("href") !== "#test-export") return;
    filenames.push(target.download);
    event.preventDefault();
  };
  document.addEventListener("click", observeDownload, true);
  spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    if (!(blob instanceof Blob)) throw new Error("Expected Blob download");
    downloads.push(blob);
    return "#test-export";
  });
  try {
    const cancelled = Promise.withResolvers<Response>();
    const completed = Promise.withResolvers<Response>();
    const signals: RequestInit["signal"][] = [];
    const { view, queries } = renderList(
      (query, signal) => {
        if (query.has("include")) return Response.json(pageBody(0, 50, 150));
        if (query.get("page[number]") === "2") {
          signals.push(signal);
          return signals.length === 1 ? cancelled.promise : completed.promise;
        }
        return Response.json({
          data: Array.from({ length: 100 }, (_, i) => row(i)),
          meta: { pagination: { "next-page": 2 } },
        });
      },
      { entries: ["/app/acme/workspaces?status=locked"] },
    );
    await view.findByText("workspace-0");
    expect(queries).toHaveLength(1);
    const start = view.getByRole("button", { name: "Export matching workspaces" });
    fireEvent.click(start);
    await view.findByText("Exported 100 workspaces…");
    expect(downloads).toHaveLength(0);
    fireEvent.click(view.getByRole("button", { name: "Cancel export" }));
    expect(signals[0]?.aborted).toBe(true);
    fireEvent.click(start);
    await view.findByText("Exported 100 workspaces…");
    await act(async () => {
      cancelled.resolve(Response.json({ data: [row(999)] }));
    });
    expect(downloads).toHaveLength(0);
    expect(signals[1]?.aborted).toBe(false);
    expect(view.getByText("Exported 100 workspaces…")).toBeTruthy();
    await act(async () => {
      completed.resolve(
        Response.json({
          data: Array.from({ length: 50 }, (_, i) => row(100 + i)),
          meta: { pagination: { "next-page": null } },
        }),
      );
    });
    expect(queries.slice(1).map((query) => query.get("filter[locked]"))).toEqual(["true", "true", "true", "true"]);
    expect(downloads).toHaveLength(1);
    const file = downloads[0];
    if (file === undefined) throw new Error("Missing export");
    const payload: JsonValue = JSON.parse(await file.text());
    if (!isRecord(payload)) throw new Error("Expected a JSON workspace export");
    const { organization, workspaces } = payload;
    expect(organization).toBe("acme");
    expect(workspaces).toHaveLength(150);
    expect(workspaces).toMatchObject(
      Array.from({ length: 150 }, (_, i) => ({ id: `ws-${i}`, name: `workspace-${i}` })),
    );
    expect(filenames).toEqual(["acme-workspaces.json"]);
    expect(revoke.mock.calls).toEqual([["#test-export"]]);
  } finally {
    document.removeEventListener("click", observeDownload, true);
  }
});
