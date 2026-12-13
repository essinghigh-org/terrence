import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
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
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = urlOf(input);
    if (url === "/api/v2/organizations?page[size]=20" || url.startsWith("/api/v2/organizations?page%5Bsize%5D=20&q=")) {
      return json({ data: [{ id: "org-acme", attributes: { name: "acme" } }] });
    }
    if (url === "/api/v2/docs") return json({ data: [] });
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;
});

afterEach((): void => {
  cleanup();
  if (localStorage !== undefined) localStorage.clear();
  globalThis.fetch = originalFetch;
  Object.defineProperty(navigator, "clipboard", { value: originalClipboard, configurable: true });
});

let capturedPathname = "";
function LocationProbe(): React.JSX.Element {
  const location = useLocation();
  capturedPathname = location.pathname + location.search;
  return <></>;
}

// SAFETY: React attaches the _valueTracker to controlled inputs in the test renderer.
const changeInput = (element: HTMLElement, value: string): void => {
  const tracker = (element as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
  if (tracker !== undefined) {
    tracker.setValue(value === "" ? "x" : "");
  }
  Reflect.set(element, "value", value);
  // Base UI portals swallow the native change event under jsdom (only the
  // input event reaches React handlers), so fire input — matching how real
  // browsers deliver text entry.
  fireEvent.input(element, { target: { value } });
};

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

test("renders an ARIA combobox whose listbox owns every result row", async () => {
  const view = renderPalette();

  const input = await waitFor((): HTMLElement => view.getByRole("combobox"));
  const listboxId = input.getAttribute("aria-controls");
  expect(listboxId).not.toBeNull();
  expect(view.getByRole("listbox")).toBeTruthy();
  // Two navigation entries plus the acme organization.
  expect(view.getAllByRole("option")).toHaveLength(3);
  expect(input.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-0`);
});

test("arrow keys move the highlight and Enter activates the selection", async () => {
  const onOpenChange = mock((): void => undefined);
  const view = renderPalette({ onOpenChange });

  const input = await waitFor((): HTMLElement => view.getByRole("combobox"));
  // Wait for the async organization row too, so the result set is complete
  // before keyboard events are dispatched.
  await waitFor((): void => {
    expect(view.getAllByRole("option")).toHaveLength(3);
  });
  const listboxId = input.getAttribute("aria-controls") ?? "";

  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(input.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-1`);
  expect(view.getAllByRole("option")[1]?.getAttribute("data-highlighted")).toBe("true");
  expect(view.getAllByRole("option")[0]?.getAttribute("data-highlighted")).toBeNull();

  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(input.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-2`);

  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor((): void => {
    expect(capturedPathname).toBe("/app/acme/workspaces");
  });
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

test("the highlight wraps around at both ends of the list", async () => {
  const view = renderPalette();

  const input = await waitFor((): HTMLElement => view.getByRole("combobox"));
  await waitFor((): void => {
    expect(view.getAllByRole("option")).toHaveLength(3);
  });
  const listboxId = input.getAttribute("aria-controls") ?? "";

  // Up from the first row lands on the last one.
  fireEvent.keyDown(input, { key: "ArrowUp" });
  expect(input.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-2`);

  // Down from the last row wraps back to the top.
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(input.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-0`);

  fireEvent.keyDown(input, { key: "End" });
  expect(input.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-2`);
  fireEvent.keyDown(input, { key: "Home" });
  expect(input.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-0`);
});

test("typing filters results and resets the highlight to the top row", async () => {
  const view = renderPalette();

  const input = await waitFor((): HTMLElement => view.getByRole("combobox"));
  const listboxId = input.getAttribute("aria-controls") ?? "";

  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "ArrowDown" });
  changeInput(input, "acme");

  await waitFor((): void => {
    expect(view.getAllByRole("option")).toHaveLength(1);
  });
  expect(input.getAttribute("aria-activedescendant")).toBe(`${listboxId}-option-0`);
  expect(view.getByRole("option", { name: /acme/ })).toBeTruthy();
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
for (const [index, [title, destination]] of destinations.entries()) {
  test(`Enter activates the displayed option at index ${index} (${title})`, async () => {
    recordWorkspaceVisit("acme", "dns");
    recordWorkspaceVisit("revoked", "old workspace");
    const writeText = mock(async (): Promise<void> => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const onOpenChange = mock((): void => undefined);
    const requests: string[] = [];
    // SAFETY: the mock supplies only the two palette API responses.
    globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
      const url = urlOf(input);
      requests.push(url);
      if (url === previewUrl) return json({ data: [{ attributes: { name: "dns" } }] });
      if (url === "/api/v2/workspaces/ws-edge/runs?page[size]=1&sort=-created-at")
        return json({ data: [{ id: "run-7" }] });
      throw new Error(`Unexpected request: ${url}`);
    }) as unknown as typeof fetch;
    const view = renderPalette({ ...workspaceProps, onOpenChange });
    const input = await view.findByRole("combobox");
    await waitFor((): void => {
      expect(view.getByRole("listbox").getAttribute("aria-busy")).toBe("false");
    });
    expect(view.queryByText("old workspace")).toBeNull();
    const options = view.getAllByRole("option");
    expect(options).toHaveLength(destinations.length);
    for (let i = 0; i < index; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    const selected = options[index];
    expect(selected?.textContent?.startsWith(title)).toBe(true);
    expect(selected?.getAttribute("aria-selected")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe(selected?.id ?? null);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor((): void => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    if (destination === "clipboard") expect(writeText).toHaveBeenCalledWith("ws-edge");
    else expect(capturedPathname).toBe(destination);
    expect(requests).toHaveLength(title === "Open latest run" ? 2 : 1);
  });
}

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
  let finish!: (response: Response) => void;
  // SAFETY: controlled HTTP response simulates a late workspace preview.
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      new Promise((resolve): void => {
        finish = resolve;
      }),
  ) as unknown as typeof fetch;
  const view = renderPalette({ currentOrgName: "acme", organizationNames: ["acme", "second"] });
  const input = await view.findByRole("combobox");
  fireEvent.keyDown(input, { key: "End" });
  await act(async (): Promise<void> => {
    finish(json({ data: [{ attributes: { name: "late" } }] }));
  });
  await view.findByText("late");
  expect(view.getByRole("option", { selected: true }).textContent).toBe("second");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(capturedPathname).toBe("/app/second/workspaces");
});

test("a slow preview never replaces typed results, clearing the query restores the preview", async () => {
  const requests: string[] = [];
  let finish!: (response: Response) => void;
  // SAFETY: controlled response order mimics an out-of-order HTTP preview.
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = urlOf(input);
    requests.push(url);
    if (url === previewUrl)
      return new Promise((resolve): void => {
        finish = resolve;
      });
    if (url === previewUrl + "&search%5Bname%5D=gateway")
      return json({ data: [{ attributes: { name: "gateway-test" } }] });
    throw new Error(url);
  }) as unknown as typeof fetch;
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
  // SAFETY: only the docs index can be requested with this directory.
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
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
  }) as unknown as typeof fetch;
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
  expect(capturedPathname).toBe("/app/docs/quick-start");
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
  expect(capturedPathname).toBe("/app/lab/workspaces");
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

test("a complete one-page workspace preview searches locally without another request", async () => {
  const requests: string[] = [];
  // SAFETY: the mock returns a complete single-page workspace list.
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    requests.push(urlOf(input));
    return json({ data: [{ attributes: { name: "proxy" } }], meta: { pagination: { "total-count": 1 } } });
  }) as unknown as typeof fetch;
  const view = renderPalette({ currentOrgName: "acme", organizationNames: ["acme"] });
  await view.findByText("proxy");
  const input = view.getByRole("combobox");
  changeInput(input, "PrOx");
  expect(view.getByRole("listbox").getAttribute("aria-busy")).toBe("false");
  expect(view.getByRole("option").textContent).toContain("proxy");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(capturedPathname).toBe("/app/acme/workspaces/proxy");
  expect(requests).toEqual([previewUrl]);
});
