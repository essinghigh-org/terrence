import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";

import { CreateWorkspaceModal } from "../src/components/CreateWorkspaceModal";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";
import { MemoryRouter } from "react-router-dom";

const originalFetch = globalThis.fetch;

const json = (data: JsonValue, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/vnd.api+json" },
  });

const getUrl = (input: string | URL | Request): string =>
  isString(input) ? input : input instanceof URL ? input.toString() : input.url;

type PoolsScenario = "empty" | "error" | "list";

function installFetch(scenario: PoolsScenario, posted: unknown[]): void {
  const fetchMock = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = getUrl(input);
    const method = init?.method ?? "GET";
    if (url.includes("/available-versions")) return json({ data: [] });
    if (url.includes("/agent-pools")) {
      if (scenario === "error") {
        return json({ errors: [{ status: "404", title: "Not Found", detail: "nope" }] }, 404);
      }
      if (scenario === "list") {
        return json({ data: [{ id: "pool-1", type: "agent-pools", attributes: { name: "pool-1" } }] });
      }
      return json({ data: [] });
    }
    if (url.endsWith("/workspaces") && method === "POST") {
      const rawBody = init?.body;
      posted.push(JSON.parse(typeof rawBody === "string" ? rawBody : "{}") as unknown);
      return json({ data: { id: "ws-new", type: "workspaces" } });
    }
    return json({ data: [] }, 404);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
}

afterEach((): void => {
  cleanup();
  localStorage.clear();
  globalThis.fetch = originalFetch;
});

function renderModal(
  props: Partial<React.ComponentProps<typeof CreateWorkspaceModal>> = {},
): ReturnType<typeof render> {
  // The modal links to organization settings from its dead-end states (no VCS
  // connections, no agent pools), so it needs a router in scope.
  return render(
    <MemoryRouter>
      <CreateWorkspaceModal
        orgName="acme"
        open={true}
        onOpenChange={(): void => {
          /* assertions read fetch traffic, not the callback */
        }}
        onCreated={(): void => {
          /* assertions read fetch traffic, not the callback */
        }}
        {...props}
      />
    </MemoryRouter>,
  );
}

const modeSelect = (view: ReturnType<typeof render>): HTMLElement =>
  view.getByLabelText("Execution mode") as unknown as HTMLElement;

// Issue #598: the creation modal offers engine and version but no execution
// mode, and picking agent with no pool attached flips runs to unreachable
// with only a log line.
test("inherits project execution settings by default", async () => {
  const posted: unknown[] = [];
  installFetch("empty", posted);
  const view = renderModal();
  fireEvent.input(view.getByLabelText("Workspace name"), { target: { value: "infra" } });
  fireEvent.click(view.getByRole("button", { name: "Create Workspace" }));
  await waitFor((): void => {
    expect(posted).toHaveLength(1);
  });
  const body = posted[0] as { data: { attributes: Record<string, unknown> } };
  expect(body.data.attributes["execution-mode"]).toBeUndefined();
  expect(body.data.attributes["agent-pool-id"]).toBeUndefined();
});

test("warns when agent is selected with no pools available", async () => {
  installFetch("empty", []);
  const view = renderModal();
  fireEvent.change(modeSelect(view), { target: { value: "agent" } });
  await view.findByText(/No agent pools are available/);
});

test("requires an agent pool before submitting agent execution", async () => {
  const posted: unknown[] = [];
  installFetch("empty", posted);
  const view = renderModal();
  fireEvent.change(modeSelect(view), { target: { value: "agent" } });
  await view.findByText(/No agent pools are available/);
  fireEvent.input(view.getByLabelText("Workspace name"), { target: { value: "infra" } });
  fireEvent.click(view.getByRole("button", { name: "Create Workspace" }));
  await view.findByText("Choose an agent pool before creating the workspace.");
  expect(posted).toHaveLength(0);
});

test("surfaces agent-pool load failures instead of staying silent", async () => {
  installFetch("error", []);
  const view = renderModal();
  fireEvent.change(modeSelect(view), { target: { value: "agent" } });
  await view.findByText("Agent pools are unavailable. Ask an organization administrator for agent-pool access.");
});

test("stays quiet about pools when they exist", async () => {
  installFetch("list", []);
  const view = renderModal();
  fireEvent.change(modeSelect(view), { target: { value: "agent" } });
  await view.findByText("Runs wait for an agent pool to pick them up.");
  expect(view.queryByText(/No agent pools are available/)).toBeNull();
});

// Regression: b846ee7
test.each(["agent", "remote", "local", "inherit"])("submits only the pool applicable to %s execution", async (mode) => {
  const posted: unknown[] = [];
  installFetch("list", posted);
  const view = renderModal();
  fireEvent.change(modeSelect(view), { target: { value: "agent" } });
  fireEvent.change(await view.findByLabelText("Agent pool"), { target: { value: "pool-1" } });
  if (mode !== "agent") {
    fireEvent.change(modeSelect(view), { target: { value: mode } });
    expect(view.queryByLabelText("Agent pool")).toBeNull();
  }
  fireEvent.input(view.getByLabelText("Workspace name"), { target: { value: "infra" } });
  fireEvent.click(view.getByRole("button", { name: "Create Workspace" }));
  await waitFor((): void => {
    expect(posted).toHaveLength(1);
  });
  const body = posted[0] as { data: { attributes: Record<string, unknown> } };
  expect(body.data.attributes["execution-mode"]).toBe(mode === "inherit" ? undefined : mode);
  expect(body.data.attributes["agent-pool-id"]).toBe(mode === "agent" ? "pool-1" : undefined);
});

test.each([
  ["terraform", "tofu"],
  ["tofu", "terraform"],
] as const)("keeps %s pins out of %s workspaces when the catalog is unavailable", async (initial, other) => {
  const posted: unknown[] = [];
  installFetch("empty", posted);
  const view = renderModal({ defaultIacBinary: initial, defaultTerraformVersion: "1.9.3" });
  await view.findByText(/Version list unavailable/);
  const engine = view.getByLabelText("Execution engine");
  fireEvent.change(engine, { target: { value: other } });
  expect(view.queryByText(/1\.9\.3/)).toBeNull();
  fireEvent.change(engine, { target: { value: initial } });
  expect(view.getByText("1.9.3 (organization default)")).toBeTruthy();
  fireEvent.change(engine, { target: { value: other } });
  const name = view.getByLabelText("Workspace name");
  fireEvent.input(name, { target: { value: "home" } });
  fireEvent.input(name, { target: { value: "  home-network " } });
  fireEvent.click(view.getByRole("button", { name: "Create Workspace" }));
  await waitFor((): void => {
    expect(posted[0]).toMatchObject({
      data: { attributes: { "iac-binary": other, "terraform-version": "latest", name: "home-network" } },
    });
  });
});

test("previews the worker mount path and inherited execution as the project and name change", async () => {
  installFetch("empty", []);
  const view = renderModal({
    projects: [
      { id: "prj-lab", attributes: { name: "Lab", "default-execution-mode": "agent" } },
      { id: "prj-default", attributes: { name: "Main", "is-default": true, "default-execution-mode": "remote" } },
    ],
  });
  const name = view.getByLabelText("Workspace name");
  fireEvent.input(name, { target: { value: "net" } });
  fireEvent.change(view.getByLabelText("Workspace source"), { target: { value: "local" } });
  expect(view.getByText("/app/backend/storage/local/acme/prj-default/net")).toBeTruthy();
  expect(view.getByText(/Terrence waits for approval/)).toBeTruthy();
  fireEvent.change(view.getByLabelText("Project (optional)"), { target: { value: "prj-lab" } });
  fireEvent.input(name, { target: { value: " networking " } });
  expect(view.getByText("/app/backend/storage/local/acme/prj-lab/networking")).toBeTruthy();
  expect(view.getByText(/An agent waits for approval/)).toBeTruthy();
  await view.findByText(/Version list unavailable/);
});

test("does not guess a directory name when the default project is unavailable", async () => {
  installFetch("empty", []);
  const view = renderModal();
  fireEvent.change(view.getByLabelText("Workspace source"), { target: { value: "local" } });
  expect(view.getByText("/app/backend/storage/local/acme/{project-id}/{name}")).toBeTruthy();
  await view.findByText(/Version list unavailable/);
});

test("changing VCS connections clears the previous repository and rejects partial configuration", async () => {
  const posted: string[] = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = getUrl(input);
    if (init?.method === "POST") posted.push(url);
    if (url.endsWith("/github-app/installations")) {
      return json({ data: ["lab", "home"].map((id) => ({ id, attributes: { name: id } })) });
    }
    return json({ data: [] });
  }) as unknown as typeof fetch;
  const view = renderModal();
  fireEvent.input(view.getByLabelText("Workspace name"), { target: { value: "dns" } });
  fireEvent.change(view.getByLabelText("Workspace source"), { target: { value: "vcs" } });
  await view.findByRole("option", { name: "lab — GitHub App" });
  const connection = view.getByLabelText("VCS connection");
  fireEvent.change(connection, { target: { value: "github-app:lab" } });
  await waitFor((): void => {
    expect(view.getByLabelText("Repository Identifier").hasAttribute("disabled")).toBe(false);
  });
  fireEvent.input(view.getByLabelText("Repository Identifier"), { target: { value: "lab/dns" } });
  expect(view.getByDisplayValue("lab/dns")).toBeTruthy();
  fireEvent.change(connection, { target: { value: "github-app:home" } });
  await waitFor((): void => {
    expect(view.queryByDisplayValue("lab/dns")).toBeNull();
  });
  fireEvent.click(view.getByRole("button", { name: "Create Workspace" }));
  expect(view.getByRole("alert").textContent).toContain("enter a repository identifier");
  expect(posted).toHaveLength(0);
});
