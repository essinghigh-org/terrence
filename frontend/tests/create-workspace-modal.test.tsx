import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";

import { CreateWorkspaceModal } from "../src/components/CreateWorkspaceModal";
import { isRecord, isString } from "../src/lib/type-guards";
import type { JsonObject, JsonValue } from "../src/lib/json";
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
type PostedWorkspace = JsonObject & { attributes: JsonObject };

function installFetch(scenario: PoolsScenario, versions: string[] | "offline" = []): PostedWorkspace[] {
  const posted: PostedWorkspace[] = [];
  const fetchMock = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = getUrl(input);
    const method = init?.method ?? "GET";
    if (url.includes("/available-versions")) {
      if (versions === "offline") throw new TypeError("Failed to fetch");
      return json({ data: versions });
    }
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
      if (!isString(init?.body)) throw new Error("Expected a JSON request body");
      const body: JsonValue = JSON.parse(init.body);
      if (!isRecord(body)) throw new Error("Expected a JSON document");
      const { data } = body;
      if (!isRecord(data)) throw new Error("Expected a workspace resource");
      const { type, attributes } = data;
      if (type !== "workspaces" || !isRecord(attributes)) throw new Error("Expected workspace attributes");
      posted.push({ ...data, attributes });
      return json({ data: { id: "ws-new", type: "workspaces" } });
    }
    return json({ data: [] }, 404);
  });
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
  return posted;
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

const modeSelect = (view: ReturnType<typeof render>): HTMLElement => view.getByLabelText("Execution mode");

// Issue #598: the creation modal offers engine and version but no execution
// mode, and picking agent with no pool attached flips runs to unreachable
// with only a log line.
test("inherits project execution settings by default", async () => {
  const posted = installFetch("empty");
  const view = renderModal();
  fireEvent.input(view.getByLabelText("Workspace name"), { target: { value: "infra" } });
  fireEvent.click(view.getByRole("button", { name: "Create Workspace" }));
  await waitFor((): void => {
    expect(posted).toHaveLength(1);
  });
  expect(posted[0]?.attributes["execution-mode"]).toBeUndefined();
  expect(posted[0]?.attributes["agent-pool-id"]).toBeUndefined();
  expect(posted[0]?.attributes["terraform-version"]).toBe("latest");
  expect(posted[0]).not.toHaveProperty("relationships");
});

test("requires an agent pool before submitting agent execution", async () => {
  const posted = installFetch("empty");
  const view = renderModal();
  fireEvent.change(modeSelect(view), { target: { value: "agent" } });
  await view.findByText(/No agent pools are available/);
  fireEvent.input(view.getByLabelText("Workspace name"), { target: { value: "infra" } });
  fireEvent.click(view.getByRole("button", { name: "Create Workspace" }));
  await view.findByText("Choose an agent pool before creating the workspace.");
  expect(posted).toHaveLength(0);
});

test("surfaces agent-pool load failures instead of staying silent", async () => {
  installFetch("error");
  const view = renderModal();
  fireEvent.change(modeSelect(view), { target: { value: "agent" } });
  await view.findByText("Agent pools are unavailable. Ask an organization administrator for agent-pool access.");
});

test("stays quiet about pools when they exist", async () => {
  installFetch("list");
  const view = renderModal();
  fireEvent.change(modeSelect(view), { target: { value: "agent" } });
  await view.findByText("Runs wait for an agent pool to pick them up.");
  expect(view.queryByText(/No agent pools are available/)).toBeNull();
});

// Regression: b846ee7
test.each(["agent", "remote", "local", "inherit"])("submits only the pool applicable to %s execution", async (mode) => {
  const posted = installFetch("list");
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
  expect(posted[0]?.attributes["execution-mode"]).toBe(mode === "inherit" ? undefined : mode);
  expect(posted[0]?.attributes["agent-pool-id"]).toBe(mode === "agent" ? "pool-1" : undefined);
});

test.each([
  ["terraform", "1.9.3"],
  ["tofu", "~> 1.6"],
  ["terraform", ">= 1.6, < 2.0"],
] as const)("creates a %s workspace with %s when the version list fails", async (engine, version) => {
  const posted = installFetch("empty", "offline");
  const view = renderModal({ defaultIacBinary: engine });
  await view.findByText(/Version list unavailable/);
  fireEvent.input(view.getByLabelText("Workspace name"), { target: { value: "network" } });
  fireEvent.change(view.getByLabelText("Engine version"), { target: { value: "custom" } });
  const field = view.getByLabelText("Version or constraint");
  fireEvent.input(field, { target: { value: `  ${version} ` } });
  fireEvent.click(view.getByRole("button", { name: "Create Workspace" }));
  await waitFor((): void => {
    expect(posted[0]?.attributes).toMatchObject({ "iac-binary": engine, "terraform-version": version });
  });
});

test("requires a custom version and keeps the organization default and catalog available", async () => {
  const posted = installFetch("empty", ["1.9.3", "1.9.4"]);
  const view = renderModal({ defaultTerraformVersion: "~> 1.6" });
  const select = view.getByLabelText("Engine version");
  expect(select).toHaveProperty("value", "~> 1.6");
  fireEvent.input(view.getByLabelText("Workspace name"), { target: { value: "network" } });
  fireEvent.change(select, { target: { value: "custom" } });
  const field = view.getByLabelText("Version or constraint");
  const create = view.getByRole("button", { name: "Create Workspace" });
  fireEvent.input(field, { target: { value: "  " } });
  await view.findByRole("option", { name: "1.9.4" });
  expect(select).toHaveProperty("value", "custom");
  expect(field).toHaveProperty("value", "  ");
  fireEvent.click(create);
  expect(view.getByRole("alert").textContent).toContain("Enter a version or constraint");
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(field);
  expect(posted).toHaveLength(0);
  expect(view.getByRole("option", { name: "~> 1.6 (organization default)" })).toBeTruthy();
  expect(view.getByRole("option", { name: "Latest available" })).toBeTruthy();
  fireEvent.change(select, { target: { value: "1.9.3" } });
  expect(view.queryByLabelText("Version or constraint")).toBeNull();
  expect(view.queryByRole("alert")).toBeNull();
  fireEvent.click(create);
  await waitFor((): void => {
    expect(posted[0]?.attributes["terraform-version"]).toBe("1.9.3");
  });
});

test.each([
  ["terraform", "tofu"],
  ["tofu", "terraform"],
] as const)("keeps %s pins out of %s workspaces when the catalog is unavailable", async (initial, other) => {
  const posted = installFetch("empty");
  const view = renderModal({ defaultIacBinary: initial, defaultTerraformVersion: "1.9.3" });
  await view.findByText(/Version list unavailable/);
  const engine = view.getByLabelText("Execution engine");
  const select = view.getByLabelText("Engine version");
  fireEvent.change(select, { target: { value: "custom" } });
  fireEvent.input(view.getByLabelText("Version or constraint"), { target: { value: "~> 1.8" } });
  fireEvent.change(engine, { target: { value: other } });
  expect(view.queryByText(/1\.9\.3/)).toBeNull();
  expect(view.queryByLabelText("Version or constraint")).toBeNull();
  expect(select).toHaveProperty("value", "latest");
  fireEvent.change(engine, { target: { value: initial } });
  expect(view.getByText("1.9.3 (organization default)")).toBeTruthy();
  expect(select).toHaveProperty("value", "1.9.3");
  fireEvent.change(engine, { target: { value: other } });
  const name = view.getByLabelText("Workspace name");
  fireEvent.input(name, { target: { value: "home" } });
  fireEvent.input(name, { target: { value: "  home-network " } });
  fireEvent.click(view.getByRole("button", { name: "Create Workspace" }));
  await waitFor((): void => {
    expect(posted[0]?.attributes).toMatchObject({
      "iac-binary": other,
      "terraform-version": "latest",
      name: "home-network",
    });
  });
});

test("previews the worker mount path and submits the selected project with inherited execution", async () => {
  const posted = installFetch("empty");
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
  fireEvent.click(view.getByRole("button", { name: "Create Workspace" }));
  await waitFor((): void => {
    expect(posted[0]).toMatchObject({
      attributes: { name: "networking", source: "local" },
      relationships: { project: { data: { type: "projects", id: "prj-lab" } } },
    });
  });
  expect(posted[0]?.attributes["execution-mode"]).toBeUndefined();
});

test("does not guess a directory name when the default project is unavailable", async () => {
  installFetch("empty");
  const view = renderModal();
  fireEvent.change(view.getByLabelText("Workspace source"), { target: { value: "local" } });
  expect(view.getByText("/app/backend/storage/local/acme/{project-id}/{name}")).toBeTruthy();
  await view.findByText(/Version list unavailable/);
});

test("changing VCS connections clears the previous repository and rejects partial configuration", async () => {
  const posted: string[] = [];
  const fetchMock = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = getUrl(input);
    if (init?.method === "POST") posted.push(url);
    if (url.endsWith("/github-app/installations")) {
      return json({ data: ["lab", "home"].map((id) => ({ id, attributes: { name: id } })) });
    }
    return json({ data: [] });
  });
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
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
