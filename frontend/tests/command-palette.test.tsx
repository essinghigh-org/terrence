import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

import { CommandPalette } from "../src/components/CommandPalette";
import { DocsIndexProvider } from "../src/lib/docs-index";
import { recordWorkspaceVisit } from "../src/lib/workspace-shortcuts";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;
const originalClipboard = navigator.clipboard;

function json(data: JsonValue): Response {
  return new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/vnd.api+json" },
  });
}

function urlOf(input: string | URL | Request): string {
  return isString(input) ? input : input instanceof URL ? input.toString() : input.url;
}

beforeEach((): void => {
  globalThis.fetch = Object.assign(
    mock(async (input: string | URL | Request): Promise<Response> => {
      const url = urlOf(input);
      if (
        url === "/api/v2/organizations?page[size]=20" ||
        url.startsWith("/api/v2/organizations?page%5Bsize%5D=20&q=")
      ) {
        return json({ data: [{ id: "org-acme", attributes: { name: "acme" } }] });
      }
      if (url === "/api/v2/docs") return json({ data: [] });
      throw new Error(`Unexpected request: ${url}`);
    }),
    originalFetch,
  );
});

afterEach((): void => {
  cleanup();
  if (localStorage !== undefined) localStorage.clear();
  globalThis.fetch = originalFetch;
  Object.defineProperty(navigator, "clipboard", { value: originalClipboard, configurable: true });
});

function LocationProbe(): React.JSX.Element {
  const location = useLocation();
  return <output aria-label="Current location">{location.pathname + location.search}</output>;
}

function changeInput(element: HTMLElement, value: string): void {
  fireEvent.input(element, { target: { value } });
}

function renderPalette(props: Partial<Parameters<typeof CommandPalette>[0]> = {}): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={["/app"]}>
      <LocationProbe />
      <Routes>
        <Route
          path="/app"
          element={<CommandPalette open onOpenChange={(): void => undefined} canManageWorkspaces={false} {...props} />}
        />
        <Route path="*" element={<p>navigated</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

test("the command palette announces the active result across wrapping, filtering and navigation", async () => {
  const onOpenChange = mock((): void => undefined);
  const view = renderPalette({ onOpenChange });
  const input = await view.findByRole("combobox");
  const list = view.getByRole("listbox");
  const active = () => {
    const selected = within(list).getByRole("option", { selected: true });
    expect(selected.id).not.toBe("");
    expect(input.getAttribute("aria-activedescendant")).toBe(selected.id);
    return selected;
  };
  const press = (key: string) => fireEvent.keyDown(input, { key });
  await view.findByRole("option", { name: "acme" });
  expect(input.getAttribute("aria-controls")).toBe(list.id);
  const options = within(list).getAllByRole("option");
  expect(options[0]).toBe(active());
  press("ArrowUp");
  expect(options.at(-1)).toBe(active());
  press("ArrowDown");
  expect(options[0]).toBe(active());
  press("End");
  expect(options.at(-1)).toBe(active());
  press("Home");
  expect(options[0]).toBe(active());
  press("ArrowDown");
  expect(options[1]).toBe(active());

  changeInput(input, "acme");
  await waitFor(() => {
    expect(within(list).getAllByRole("option")).toHaveLength(1);
  });
  expect(active().textContent).toBe("acme");
  press("Enter");
  expect(view.getByLabelText("Current location").textContent).toBe("/app/acme/workspaces");
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

const workspaceProps = {
  currentOrgName: "acme",
  organizationNames: ["acme"],
  currentWorkspaceName: "edge lab",
  canManageWorkspaces: true,
  canReadProjects: true,
  workspace: {
    id: "ws-edge",
    attributes: { locked: false, permissions: { "can-queue-run": true, "can-lock": true } },
  },
};
const previewUrl = "/api/v2/organizations/acme/workspaces?page[size]=20&fields[workspaces]=name";
const workspacePath = "/app/acme/workspaces/edge%20lab";

// Traverse every visible row, including two distinct options for the same
// URL. An accidental regrouping after filtering must not change activation.
const destinations = [
  ["dns", "/app/acme/workspaces/dns"],
  ["New workspace", "/app/acme/workspaces?new-workspace=true"],
  ["New run", `${workspacePath}/runs?new-run=true`],
  ["Copy workspace ID", "clipboard"],
  ["Open latest run", `${workspacePath}/runs/run-7`],
  ["Workspace locking", `${workspacePath}/settings/lock`],
  ["All organizations", "/app"],
  ["Account settings", "/app/account"],
  ["Workspaces", "/app/acme/workspaces"],
  ["Projects", "/app/acme/projects"],
  ["Registry", "/app/acme/registry"],
  ["Variable sets", "/app/acme/variable-sets"],
  ["Organization settings", "/app/acme/settings"],
  ["acme", "/app/acme/workspaces"],
] as const;

// Regression: 5e6c8d7 72327c1
test("Enter activates each visible workspace command, including commands sharing a URL", async () => {
  for (const [title, destination] of destinations) {
    recordWorkspaceVisit("acme", "dns");
    recordWorkspaceVisit("revoked", "old workspace");
    const writeText = mock(async (): Promise<void> => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const onOpenChange = mock((): void => undefined);
    const requests: string[] = [];
    globalThis.fetch = Object.assign(
      mock(async (input: string | URL | Request): Promise<Response> => {
        const url = urlOf(input);
        requests.push(url);
        if (url === previewUrl) return json({ data: [{ attributes: { name: "dns" } }] });
        if (url === "/api/v2/workspaces/ws-edge/runs?page[size]=1&sort=-created-at")
          return json({ data: [{ id: "run-7" }] });
        throw new Error(`Unexpected request: ${url}`);
      }),
      originalFetch,
    );
    const view = renderPalette({ ...workspaceProps, onOpenChange });
    const input = await view.findByRole("combobox");
    await waitFor((): void => {
      expect(view.getByRole("listbox").getAttribute("aria-busy")).toBe("false");
    });
    expect(view.queryByText("old workspace")).toBeNull();
    const options = view.getAllByRole("option");
    const target = view.getByRole("option", { name: (name) => name.startsWith(title) });
    const index = options.indexOf(target);
    for (let i = 0; i < index; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    const selected = view.getByRole("option", { selected: true });
    expect(selected).toBe(target);
    expect(input.getAttribute("aria-activedescendant")).toBe(selected.id);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor((): void => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    if (destination === "clipboard") expect(writeText).toHaveBeenCalledWith("ws-edge");
    else expect(view.getByLabelText("Current location").textContent).toBe(destination);
    expect(requests).toHaveLength(title === "Open latest run" ? 2 : 1);
    view.unmount();
  }
});

test("unavailable grants, read-only access and locks hide inapplicable actions", async () => {
  const view = renderPalette({
    ...workspaceProps,
    canManageWorkspaces: false,
    canReadProjects: false,
    workspace: undefined,
  });
  await view.findByRole("combobox");
  for (const label of [
    "Projects",
    "Variable sets",
    "New workspace",
    "New run",
    "Copy workspace ID",
    "Workspace locking",
  ]) {
    expect(view.queryByText(label)).toBeNull();
  }
  view.unmount();
  const locked = renderPalette({
    ...workspaceProps,
    workspace: {
      id: "ws-edge",
      attributes: { locked: true, permissions: { "can-queue-run": true, "can-unlock": true } },
    },
  });
  expect(await locked.findByText("Workspace locking")).toBeTruthy();
  expect(locked.queryByText("New run")).toBeNull();
});

test("keeps the selected organization stable when a workspace response arrives above it", async () => {
  const preview = Promise.withResolvers<Response>();
  globalThis.fetch = Object.assign(() => preview.promise, originalFetch);
  const view = renderPalette({ currentOrgName: "acme", organizationNames: ["acme", "second"] });
  const input = await view.findByRole("combobox");
  fireEvent.keyDown(input, { key: "End" });
  await act(async (): Promise<void> => {
    preview.resolve(json({ data: [{ attributes: { name: "late" } }] }));
  });
  await view.findByText("late");
  expect(view.getByRole("option", { selected: true }).textContent).toBe("second");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(view.getByLabelText("Current location").textContent).toBe("/app/second/workspaces");
});

test("a slow preview never replaces typed results, clearing the query restores the preview", async () => {
  const requests: string[] = [];
  let finish!: (response: Response) => void;
  globalThis.fetch = Object.assign(
    mock(async (input: string | URL | Request): Promise<Response> => {
      const url = urlOf(input);
      requests.push(url);
      if (url === previewUrl)
        return new Promise((resolve): void => {
          finish = resolve;
        });
      if (url === previewUrl + "&search%5Bname%5D=gateway")
        return json({ data: [{ attributes: { name: "gateway-test" } }] });
      throw new Error(url);
    }),
    originalFetch,
  );
  const view = renderPalette({ currentOrgName: "acme", organizationNames: ["acme"] });
  const input = await view.findByRole("combobox");
  for (const value of ["ga", "gate", "gateway"]) changeInput(input, value);
  await view.findByText("gateway-test");
  await act(async (): Promise<void> => {
    finish(json({ data: [{ attributes: { name: "proxy" } }] }));
  });
  expect(view.getByText("gateway-test")).toBeTruthy();
  changeInput(input, "");
  expect(await view.findByText("proxy")).toBeTruthy();
  expect(view.queryByText("gateway-test")).toBeNull();
  expect(requests).toHaveLength(2);
});

test("closed search stays idle and the first open shares the docs index with later visits", async () => {
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    mock(async (input: string | URL | Request): Promise<Response> => {
      requests.push(urlOf(input));
      return json({
        data: [
          {
            attributes: {
              slug: "quick-start",
              title: "Quick start",
              category: "Basics",
              order: 1,
              description: "Start here.",
            },
          },
        ],
      });
    }),
    originalFetch,
  );
  const renderState = (open: boolean, enabled: boolean): React.JSX.Element => (
    <MemoryRouter initialEntries={["/app"]}>
      <LocationProbe />
      <DocsIndexProvider enabled={enabled}>
        <CommandPalette
          open={open}
          organizationNames={[]}
          canManageWorkspaces={false}
          onOpenChange={(): void => undefined}
        />
      </DocsIndexProvider>
    </MemoryRouter>
  );
  const view = render(renderState(false, false));
  expect(requests).toHaveLength(0);
  view.rerender(renderState(true, false));
  fireEvent.click(await view.findByText("Quick start"));
  expect(view.getByLabelText("Current location").textContent).toBe("/app/docs/quick-start");
  view.rerender(renderState(false, true));
  expect(requests).toEqual(["/api/v2/docs"]);
});

test("a large local directory returns a bounded list and promotes an exact match beyond its first page", async () => {
  const organizationNames = [...Array.from({ length: 10_000 }, (_, index): string => `lab-${index}`), "lab"];
  const view = renderPalette({ organizationNames });
  const input = await view.findByRole("combobox");
  changeInput(input, "LAB");
  expect(view.getAllByRole("option")).toHaveLength(20);
  expect(view.getByRole("option", { selected: true }).textContent).toBe("lab");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(view.getByLabelText("Current location").textContent).toBe("/app/lab/workspaces");
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

test("a complete one-page workspace preview searches locally without another request", async () => {
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    mock(async (input: string | URL | Request): Promise<Response> => {
      requests.push(urlOf(input));
      return json({ data: [{ attributes: { name: "proxy" } }], meta: { pagination: { "total-count": 1 } } });
    }),
    originalFetch,
  );
  const view = renderPalette({ currentOrgName: "acme", organizationNames: ["acme"] });
  await view.findByText("proxy");
  const input = view.getByRole("combobox");
  changeInput(input, "PrOx");
  expect(view.getByRole("listbox").getAttribute("aria-busy")).toBe("false");
  expect(view.getByRole("option").textContent).toContain("proxy");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(view.getByLabelText("Current location").textContent).toBe("/app/acme/workspaces/proxy");
  expect(requests).toEqual([previewUrl]);
});
