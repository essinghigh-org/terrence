import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { Workspaces } from "../src/views/Workspaces";
import { useSyncedSearchParam } from "../src/hooks/useSyncedSearchParam";

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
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
const renderList = () =>
  render(
    <MemoryRouter initialEntries={["/app/acme"]}>
      <Routes>
        <Route path="/app/:orgName" element={<Workspaces />} />
      </Routes>
    </MemoryRouter>,
  );

test("renders one bounded page before auxiliary metadata, cancels old filters and resets pagination", async () => {
  const calls: { url: URL; signal: AbortSignal | null | undefined }[] = [];
  let finishProjects!: (response: Response) => void;
  let finishOldPage!: (response: Response) => void;
  const projects = new Promise<Response>((resolve) => {
    finishProjects = resolve;
  });
  const oldPage = new Promise<Response>((resolve) => {
    finishOldPage = resolve;
  });
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
    if (url.pathname.endsWith("/projects")) return projects;
    if (!url.pathname.endsWith("/workspaces")) return Response.json({ data: { attributes: { permissions: {} } } });
    calls.push({ url, signal: init?.signal });
    if (url.searchParams.get("page[number]") === "2") return oldPage;
    return Response.json(pageBody(url.searchParams.has("search[query]") ? 9000 : 0, 50));
  }) as unknown as typeof fetch;
  const view = renderList();
  await view.findByText("workspace-0");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url.searchParams.get("page[size]")).toBe("50");
  expect(calls[0]?.url.searchParams.get("fields[workspaces]")?.split(",")).toEqual([
    "name",
    "locked",
    "permissions",
    "tag-names",
    "vcs-repo",
    "project",
    "current-run",
  ]);
  expect(calls[0]?.url.searchParams.get("fields[runs]")).toBe("created-at,message,status");
  expect(view.getAllByRole("row")).toHaveLength(51);
  expect(view.getByText("Page 1 of 200")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: /^Next$/ }));
  await waitFor(() => {
    expect(calls).toHaveLength(2);
  });
  for (const value of ["n", "ne", "nee", "need", "needl", "needle"]) {
    fireEvent.input(view.getByLabelText("Search workspaces"), { target: { value } });
  }
  expect(calls[1]?.signal?.aborted).toBe(true);
  await view.findByText("workspace-9000");
  expect(calls[2]?.url.searchParams.get("search[query]")).toBe("needle");
  expect(calls[2]?.url.searchParams.get("page[number]")).toBe("1");
  await act(async () => {
    finishOldPage(Response.json(pageBody(50, 50)));
    finishProjects(Response.json({ data: [] }));
  });
  expect(view.queryByText("workspace-50")).toBeNull();
  expect(view.getByText("Page 1 of 200")).toBeTruthy();
  await act(async () => {
    fireEvent.input(view.getByLabelText("Search workspaces"), { target: { value: "" } });
  });
  await view.findByText("workspace-0");
  expect(calls.at(-1)?.url.searchParams.get("page[number]")).toBe("1");
  expect(calls).toHaveLength(4);
});

test("an empty search keeps focus when cleared and does not show first-workspace instructions", async () => {
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
    if (url.pathname.endsWith("/projects")) return Response.json({ data: [] });
    if (!url.pathname.endsWith("/workspaces")) return Response.json({ data: { attributes: { permissions: {} } } });
    return Response.json(url.searchParams.has("search[query]") ? pageBody(0, 0, 0) : pageBody(0, 1, 1));
  }) as unknown as typeof fetch;
  const view = renderList();
  await view.findByText("workspace-0");
  const input = view.getByLabelText("Search workspaces");
  input.focus();
  fireEvent.input(input, { target: { value: "missing" } });
  await view.findByText("No workspaces match the current filters");
  fireEvent.input(input, { target: { value: "" } });
  await view.findByText("workspace-0");
  expect(document.activeElement).toBe(input);
});

test("delayed tag reads cannot populate a different workspace's editor", async () => {
  let resolveFirst!: (response: Response) => void;
  const first = new Promise<Response>((resolve) => {
    resolveFirst = resolve;
  });
  let firstSignal: AbortSignal | null | undefined;
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
    if (url.pathname.endsWith("/ws-0/tag-bindings")) {
      firstSignal = init?.signal;
      return first;
    }
    if (url.pathname.endsWith("/ws-1/tag-bindings")) {
      return Response.json({ data: [{ id: "two", attributes: { key: "second-workspace" } }] });
    }
    if (url.pathname.endsWith("/workspaces")) {
      return Response.json({
        data: [0, 1].map((i) => ({
          ...row(i),
          attributes: { ...row(i).attributes, permissions: { "can-update": true } },
        })),
      });
    }
    return Response.json({ data: [] });
  }) as unknown as typeof fetch;
  const view = renderList();
  fireEvent.click(await view.findByRole("button", { name: "Manage tags for workspace-0" }));
  await view.findByLabelText("Loading tags");
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  expect(firstSignal?.aborted).toBe(true);
  fireEvent.click(view.getByRole("button", { name: "Manage tags for workspace-1" }));
  await view.findByText("second-workspace");
  await act(async () => {
    resolveFirst(Response.json({ data: [{ id: "one", attributes: { key: "first-workspace" } }] }));
  });
  expect(view.queryByText("first-workspace")).toBeNull();
  expect(view.getByText("second-workspace")).toBeTruthy();
});

function QueryString() {
  return <output>{useLocation().search}</output>;
}

// Regression: 97c3d78
test("filter bursts update the field immediately and only publish the last value to the URL", async () => {
  function Filter() {
    const [value, setValue] = useSyncedSearchParam("status", "");
    return (
      <input
        value={value}
        onInput={(event) => {
          setValue(event.currentTarget.value);
        }}
      />
    );
  }
  const view = render(
    <MemoryRouter initialEntries={["/app/acme?project=lab&status=locked"]}>
      <Filter />
      <QueryString />
    </MemoryRouter>,
  );
  const field = view.getByRole("textbox");
  const query = view.getByRole("status");
  for (const next of ["pending", "planning", "planned"]) {
    fireEvent.input(field, { target: { value: next } });
    expect(field.getAttribute("value")).toBe(next);
    expect(query.textContent).toBe("?project=lab&status=locked");
  }
  await view.findByText("?project=lab&status=planned");
  fireEvent.input(field, { target: { value: "" } });
  await view.findByText("?project=lab");
});

for (const permitted of [true, false]) {
  test(`palette creation consumes its action, retains filters and respects permission=${permitted}`, async () => {
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
      if (url.pathname === "/api/v2/organizations/acme") {
        return Response.json({ data: { attributes: { permissions: { "can-manage-workspaces": permitted } } } });
      }
      if (url.pathname.endsWith("/workspaces")) return Response.json(pageBody(0, 1, 1));
      return Response.json({ data: [] });
    }) as unknown as typeof fetch;
    const view = render(
      <MemoryRouter initialEntries={["/app/acme/workspaces?status=locked&new-workspace=true"]}>
        <QueryString />
        <Routes>
          <Route path="/app/:orgName/workspaces" element={<Workspaces />} />
        </Routes>
      </MemoryRouter>,
    );
    await view.findByText("workspace-0");
    await view.findByText("?status=locked");
    if (permitted) {
      await view.findByRole("dialog");
      expect((view.getByLabelText(/Execution engine/i) as HTMLSelectElement).value).toBe("terraform");
      fireEvent.click(view.getByRole("button", { name: "Cancel" }));
      await waitFor(() => {
        expect(view.queryByRole("dialog")).toBeNull();
      });
    } else {
      expect(view.queryByRole("dialog")).toBeNull();
      expect(view.queryByRole("button", { name: "New workspace" })).toBeNull();
    }
  });
}

test("export is explicit, reports progress and cancellation never publishes a partial file", async () => {
  const originalCreate = URL.createObjectURL.bind(URL);
  const originalRevoke = URL.revokeObjectURL.bind(URL);
  const downloads: Blob[] = [];
  let finishExport!: (response: Response) => void;
  let exportSignal: AbortSignal | null | undefined;
  let exports = 0;
  let downloadActivations = 0;
  const revokedUrls: string[] = [];
  const observeDownloadActivation = (event: MouseEvent): void => {
    const target = event.target;
    if (!(target instanceof HTMLAnchorElement) || target.getAttribute("href") !== "#test-export") return;
    downloadActivations += 1;
    event.preventDefault();
  };
  document.addEventListener("click", observeDownloadActivation, true);
  URL.createObjectURL = (blob) => {
    if (!(blob instanceof Blob)) throw new Error("Expected Blob download");
    downloads.push(blob);
    return "#test-export";
  };
  URL.revokeObjectURL = (url) => {
    revokedUrls.push(url);
  };
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
    if (url.pathname.endsWith("/projects")) return Response.json({ data: [] });
    if (!url.pathname.endsWith("/workspaces")) return Response.json({ data: { attributes: { permissions: {} } } });
    if (url.searchParams.has("include")) return Response.json(pageBody(0, 50, 150));
    exports++;
    if (url.searchParams.get("page[number]") === "2") {
      exportSignal = init?.signal;
      return new Promise<Response>((resolve) => {
        finishExport = resolve;
      });
    }
    return Response.json({
      data: Array.from({ length: 100 }, (_, i) => row(i)),
      meta: { pagination: { "next-page": 2 } },
    });
  }) as unknown as typeof fetch;
  try {
    const view = renderList();
    await view.findByText("workspace-0");
    expect(exports).toBe(0);
    fireEvent.click(view.getByRole("button", { name: "Export matching workspaces" }));
    await view.findByText("Exported 100 workspaces…");
    expect(downloads).toHaveLength(0);
    fireEvent.click(view.getByRole("button", { name: "Cancel export" }));
    expect(exportSignal?.aborted).toBe(true);
    await act(async () => {
      finishExport(Response.json({ data: [row(100)] }));
    });
    expect(downloads).toHaveLength(0);
    fireEvent.click(view.getByRole("button", { name: "Export matching workspaces" }));
    await view.findByText("Exported 100 workspaces…");
    await act(async () => {
      finishExport(
        Response.json({
          data: Array.from({ length: 50 }, (_, i) => row(100 + i)),
          meta: { pagination: { "next-page": null } },
        }),
      );
    });
    await waitFor(() => {
      expect(downloads).toHaveLength(1);
    });
    const payload = JSON.parse(await downloads[0]!.text());
    expect(payload.organization).toBe("acme");
    expect(payload.workspaces).toHaveLength(150);
    expect(new Set(payload.workspaces.map((workspace: { id: string }) => workspace.id)).size).toBe(150);
    expect(downloadActivations).toBe(1);
    expect(revokedUrls).toEqual(["#test-export"]);
  } finally {
    document.removeEventListener("click", observeDownloadActivation, true);
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});
