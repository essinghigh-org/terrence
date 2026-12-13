import { afterEach, expect, test } from "bun:test";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

import { Layout } from "../src/components/Layout";
import { WorkspaceDetail, type WorkspaceSection } from "../src/views/WorkspaceDetail";
import { isRecord, isString } from "../src/lib/type-guards";
import { getRecentWorkspaces, recordWorkspaceVisit } from "../src/lib/workspace-shortcuts";
import { formatDateTime } from "../src/lib/utils";
import type { JsonObject, JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;
const org = "/api/v2/organizations/acme";
const production = `${org}/workspaces/production`;
const staging = `${org}/workspaces/staging`;
const workspaceUrl = "/api/v2/workspaces/ws-1";
const overview = "/app/acme/workspaces/production";

afterEach((): void => {
  globalThis.fetch = originalFetch;
});

function serve(handler: (url: string, method: string, init: RequestInit) => Response | Promise<Response>) {
  const reads: string[] = [];
  const writes: string[] = [];
  const fetchMock = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init.method ?? "GET";
    if (method === "GET") reads.push(url);
    else writes.push(`${method} ${url}`);
    return handler(url, method, init);
  };
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
  return { reads, writes };
}

function serveLayout() {
  serve((url) => {
    if (url === "/api/v2/account/details") return Response.json({ data: { attributes: { username: "alice" } } });
    if (url === "/api/v2/projects/prj-1")
      return Response.json({ data: { id: "prj-1", attributes: { name: "Default Project" } } });
    if (url.startsWith("/api/v2/organizations?")) return Response.json({ data: [] });
    throw new Error(`Unexpected request: ${url}`);
  });
}

function workspace(attributes: JsonObject = {}) {
  return Response.json({ data: { id: "ws-1", attributes: { name: "production", ...attributes } } });
}

function requestBody(init: RequestInit): JsonObject {
  if (!isString(init.body)) throw new Error("Missing request body");
  const body: JsonValue = JSON.parse(init.body);
  if (!isRecord(body)) throw new Error("Expected a JSON object");
  return body;
}

function CurrentLocation(): React.JSX.Element {
  const location = useLocation();
  return (
    <output aria-label="Current location">
      {location.pathname}
      {location.search}
      {location.hash}
    </output>
  );
}

function renderWorkspace(section: WorkspaceSection, suffix = "", initial = overview + suffix) {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <CurrentLocation />
      <Routes>
        <Route
          path={`/app/:orgName/workspaces/:workspaceName${suffix}`}
          element={<WorkspaceDetail section={section} />}
        />
        <Route path="/app/:orgName/workspaces" element={<p>Organization workspaces</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderWorkspaceSwitch() {
  return render(
    <MemoryRouter initialEntries={[overview]}>
      <Link to="/app/acme/workspaces/staging">Open staging</Link>
      <Routes>
        <Route path="/app/:orgName/workspaces/:workspaceName" element={<WorkspaceDetail section="overview" />} />
      </Routes>
    </MemoryRouter>,
  );
}

test("uses a persisted, route-aware workspace settings sidebar", async () => {
  serveLayout();
  const view = render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production/settings/general"]}>
      <Routes>
        <Route path="/app/:orgName/workspaces/:workspaceName" element={<Layout />}>
          <Route index element={<div>Overview content</div>} />
          <Route path="runs" element={<div>Runs content</div>} />
          <Route path="insights" element={<div>Insights content</div>} />
          <Route path="settings/general" element={<div>General settings content</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

  expect(view.getByRole("link", { name: "Skip to main content" }).getAttribute("href")).toBe("#main-content");
  expect(view.getByRole("link", { name: "General" }).getAttribute("aria-current")).toBe("page");
  expect(view.getByRole("link", { name: "production" }).getAttribute("href")).toBe("/app/acme/workspaces/production");
  expect(view.getByRole("link", { name: "Run tasks" }).getAttribute("href")).toBe(
    "/app/acme/workspaces/production/settings/tasks",
  );
  expect(view.getByRole("link", { name: "Destruction and deletion" }).getAttribute("href")).toBe(
    "/app/acme/workspaces/production/settings/delete",
  );
  fireEvent.click(view.getByRole("button", { name: "Help and support" }));
  await waitFor((): void => {
    expect(view.getByRole("menuitem", { name: "Documentation" })).toBeTruthy();
    expect(view.getByRole("menuitem", { name: "Support" }).getAttribute("href")).toBe(
      "https://github.com/essinghigh-org/terrence/issues",
    );
    expect(view.getByRole("menuitem", { name: "Support" }).getAttribute("target")).toBe("_blank");
    expect(view.queryByRole("menuitem", { name: "Tutorials" })).toBeNull();
    expect(view.queryByRole("menuitem", { name: "Status" })).toBeNull();
  });

  const collapse = view.getByRole("button", { name: "Collapse sidebar" });
  expect(collapse.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(collapse);
  expect(localStorage.getItem("terrence-sidebar-collapsed")).toBe("true");
  expect(view.getByRole("button", { name: "Expand sidebar" }).getAttribute("aria-expanded")).toBe("false");

  fireEvent.click(view.getByRole("link", { name: "production" }));
  await waitFor((): void => {
    expect(view.getByText("Overview content")).toBeTruthy();
  });
  expect(view.getByRole("link", { name: "Overview" }).getAttribute("aria-current")).toBe("page");
  expect(view.getByRole("link", { name: "Insights" }).getAttribute("href")).toBe(
    "/app/acme/workspaces/production/insights",
  );
});

test("ignores an aborted workspace response after the route changes", async () => {
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  const { reads } = serve((url, _method, init) => {
    if (url === production) {
      started.resolve(init.signal);
      return pending.promise;
    }
    if (url === staging) return Response.json({ data: { id: "ws-staging", attributes: { name: "staging" } } });
    if (url === "/api/v2/workspaces/ws-staging/runs?page[size]=1") return Response.json({ data: [] });
    throw new Error(`Unexpected request: ${url}`);
  });
  const view = renderWorkspaceSwitch();
  const signal = await started.promise;
  expect(signal?.aborted).toBe(false);
  fireEvent.click(view.getByRole("link", { name: "Open staging" }));
  await view.findByRole("heading", { name: "staging" });
  expect(reads).toContain(staging);
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    pending.resolve(workspace());
  });
  expect(view.getByRole("heading", { name: "staging" })).toBeTruthy();
  expect(view.queryByRole("heading", { name: "production" })).toBeNull();
});

test("renders before the latest run finishes and ignores an aborted run response", async () => {
  const createdAt = new Date(Date.now() - 5 * 60_000).toISOString();
  const productionRun = Promise.withResolvers<Response>();
  const stagingRun = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  serve((url, _method, init) => {
    if (url === production) return workspace();
    if (url === staging) return Response.json({ data: { id: "ws-staging", attributes: { name: "staging" } } });
    if (url === `${workspaceUrl}/runs?page[size]=1`) {
      started.resolve(init.signal);
      return productionRun.promise;
    }
    if (url === "/api/v2/workspaces/ws-staging/runs?page[size]=1") return stagingRun.promise;
    throw new Error(`Unexpected request: ${url}`);
  });
  const view = renderWorkspaceSwitch();
  const signal = await started.promise;
  expect(signal?.aborted).toBe(false);
  await view.findByRole("heading", { name: "production" });
  expect(view.getByText("Loading run history…")).toBeTruthy();
  expect(view.getByRole("link", { name: "View runs" }).getAttribute("href")).toBe(`${overview}/runs`);

  fireEvent.click(view.getByRole("link", { name: "Open staging" }));
  await view.findByRole("heading", { name: "staging" });
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    stagingRun.resolve(
      Response.json({
        data: [{ id: "run-staging", attributes: { status: "planned_and_finished", "created-at": createdAt } }],
      }),
    );
  });
  await view.findByRole("link", { name: "run-staging" });
  const latestRunTime = view.getByText("5 minutes ago");
  expect(latestRunTime.getAttribute("dateTime")).toBe(createdAt);
  expect(latestRunTime.getAttribute("title")).toBe(formatDateTime(createdAt));

  await act(async () => {
    productionRun.resolve(Response.json({ data: [{ id: "run-production", attributes: { status: "applied" } }] }));
  });
  expect(view.getByRole("link", { name: "run-staging" })).toBeTruthy();
  expect(view.queryByRole("link", { name: "run-production" })).toBeNull();
});

test.each([
  { section: "notifications", control: "Add notification" },
  { section: "run-triggers", control: "Add trigger" },
  { section: "ssh-key", control: "Save assignment" },
  { section: "team-access", control: "Add team" },
] as const)("blocks $section settings when can-update is false", async ({ section, control }) => {
  const { reads, writes } = serve((url) => {
    if (url === production) return workspace({ permissions: { "can-update": false } });
    throw new Error(`Unexpected request: ${url}`);
  });
  const view = renderWorkspace(section, `/settings/${section}`);
  await view.findByText("Workspace administrator access required");
  expect(view.queryByRole("button", { name: control })).toBeNull();
  expect(reads).toEqual([production]);
  expect(writes).toEqual([]);
});

test.each([
  { section: "health", control: "Save health settings" },
  { section: "vcs", control: "Connect repository" },
] as const)("keeps $section readable without update permission", async ({ section, control }) => {
  const { writes } = serve((url) => {
    if (url === production) return workspace({ permissions: {} });
    throw new Error(`Unexpected request: ${url}`);
  });
  const view = renderWorkspace(section, `/settings/${section}`);
  const button = await view.findByRole("button", { name: control });
  expect(button.matches(":disabled")).toBeTrue();
  fireEvent.click(button);
  expect(writes).toEqual([]);
});

test("keeps workspace variables readable without mutation permission", async () => {
  const { writes } = serve((url) => {
    if (url === production)
      return workspace({ permissions: { "can-read-variable": true, "can-update-variable": false } });
    if (url === `${workspaceUrl}/vars?page[size]=100`)
      return Response.json({
        data: [
          {
            id: "var-1",
            attributes: {
              key: "region",
              value: "eu-west-2",
              category: "env",
              sensitive: false,
              hcl: false,
              description: "Deployment region",
            },
          },
        ],
      });
    throw new Error(`Unexpected request: ${url}`);
  });
  const view = renderWorkspace("variables", "/variables");
  await view.findByText("region");
  expect(view.getByText("You can view variables, but you do not have permission to change them.")).toBeTruthy();
  for (const name of ["Add variable", "Edit", "Delete"]) expect(view.queryByRole("button", { name })).toBeNull();
  expect(view.queryByRole("columnheader", { name: "Actions" })).toBeNull();
  expect(writes).toEqual([]);
});

test("renaming a workspace preserves its settings route, query and fragment", async () => {
  const renamed = `${org}/workspaces/renamed`;
  const permissions = { "can-update": true };
  const patches: JsonObject[] = [];
  const { reads, writes } = serve((url, method, init) => {
    if (url === production) return workspace({ permissions });
    if (url === renamed) return workspace({ name: "renamed", permissions });
    if (url === org) return Response.json({ data: { attributes: { "default-iac-binary": "terraform" } } });
    if (url.startsWith(`${org}/workspaces?`) || url === `${workspaceUrl}/relationships/remote-state-consumers`)
      return Response.json({ data: [] });
    if (url === workspaceUrl && method === "PATCH") {
      const { data } = requestBody(init);
      if (!isRecord(data)) throw new Error("Expected workspace");
      const { attributes } = data;
      if (!isRecord(attributes)) throw new Error("Expected workspace settings");
      patches.push(attributes);
      return workspace({ ...attributes, permissions });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
  const view = renderWorkspace("settings", "/settings/general", `${overview}/settings/general?from=test#advanced`);
  await view.findByText("General settings");
  fireEvent.input(view.getByLabelText("Name"), { target: { value: "renamed" } });
  fireEvent.click(view.getByRole("button", { name: "Save settings" }));
  await waitFor(() => {
    expect(view.getByRole("link", { name: "renamed" }).getAttribute("href")).toBe("/app/acme/workspaces/renamed");
  });
  expect(writes).toEqual([`PATCH ${workspaceUrl}`]);
  expect(patches[0]).toMatchObject({ name: "renamed" });
  expect(reads).toContain(renamed);
  expect(view.getByLabelText("Current location").textContent).toBe(
    "/app/acme/workspaces/renamed/settings/general?from=test#advanced",
  );
});

test("renders controlled workspace sections with current resources and project context", async () => {
  const project = Promise.withResolvers<Response>();
  serve((url) => {
    if (url === production)
      return Response.json({
        data: {
          id: "ws-1",
          attributes: {
            name: "production",
            locked: false,
            "terraform-version": "1.9.3",
            "vcs-repo": { identifier: "acme/infrastructure", "github-app-installation-id": "ghain-1" },
            "working-directory": "modules/network",
            "iac-binary": "tofu",
            permissions: { "can-queue-run": true, "can-read-state-versions": true },
          },
          relationships: { project: { data: { id: "prj-1", type: "projects" } } },
        },
      });
    if (url === `${workspaceUrl}/runs?page[size]=1`)
      return Response.json({ data: [{ id: "run-1", attributes: { status: "planned_and_finished" } }] });
    if (url === "/api/v2/projects/prj-1") return project.promise;
    if (url.startsWith(`${workspaceUrl}/resources?`))
      return Response.json({
        data: [
          {
            id: "resource-1",
            attributes: { address: "aws_instance.web", provider: "aws", "provider-type": "aws_instance" },
          },
        ],
      });
    if (url === `${workspaceUrl}/current-state-version-outputs`) return Response.json({ data: [] });
    throw new Error(`Unexpected request: ${url}`);
  });
  const view = renderWorkspace("overview");
  await view.findByText("Workspace details");
  expect(view.queryByRole("navigation", { name: "Workspace sections" })).toBeNull();
  expect(view.getByRole("link", { name: "Workspaces" }).getAttribute("href")).toBe("/app/acme/workspaces");
  expect(view.getByRole("link", { name: "New run" }).getAttribute("href")).toBe(`${overview}/runs?new-run=true`);
  expect(view.getByRole("link", { name: "Open GitHub repository acme/infrastructure" }).getAttribute("href")).toBe(
    "https://github.com/acme/infrastructure",
  );
  expect(view.getByText("modules/network")).toBeTruthy();
  expect(view.getByText("OpenTofu")).toBeTruthy();
  expect(view.getByText("Loading project…")).toBeTruthy();
  await act(async () => {
    project.resolve(Response.json({ data: { id: "prj-1", attributes: { name: "Platform foundation" } } }));
  });
  await view.findByText("aws_instance.web");
  const link = await view.findByRole("link", { name: "Platform foundation" });
  expect(link.getAttribute("href")).toBe("/app/acme/projects/prj-1");
});

test("passes workspace run-task permission into the routed settings section", async () => {
  const { reads } = serve((url) => {
    if (url === production) return workspace({ permissions: { "can-manage-run-tasks": true } });
    if (url === `${org}/run-tasks` || url === `${workspaceUrl}/run-tasks`) return Response.json({ data: [] });
    throw new Error(`Unexpected request: ${url}`);
  });
  const view = renderWorkspace("run-tasks", "/settings/tasks");
  await view.findByRole("button", { name: "Attach run task" });
  expect(reads).toContain(`${org}/run-tasks`);
  expect(reads).toContain(`${workspaceUrl}/run-tasks`);
});

test("deletion requires the current workspace name and returns to the organization list", async () => {
  const { writes } = serve((url, method) => {
    if (url === production) return workspace({ permissions: { "can-force-delete": true } });
    if (url === workspaceUrl && method === "DELETE") return new Response(null, { status: 204 });
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
  const view = renderWorkspace("destruction", "/settings/delete");
  fireEvent.click(await view.findByRole("button", { name: "Delete workspace" }));
  const name = view.getByLabelText("Workspace name");
  fireEvent.input(name, { target: { value: "wrong-name" } });
  const confirm = view.getByRole("button", { name: "Delete workspace permanently" });
  expect(confirm.matches(":disabled")).toBeTrue();
  fireEvent.click(confirm);
  expect(writes).toEqual([]);
  fireEvent.input(name, { target: { value: "production" } });
  fireEvent.click(confirm);
  await view.findByText("Organization workspaces");
  expect(writes).toEqual([`DELETE ${workspaceUrl}`]);
});

test("project sidebar updates the active section when navigating to variable sets and back", async () => {
  serveLayout();
  const view = render(
    <MemoryRouter initialEntries={["/app/acme/projects/prj-1/settings"]}>
      <Routes>
        <Route path="/app" element={<Layout />}>
          <Route path=":orgName/projects/:projectId/settings" element={<p>Project settings content</p>} />
          <Route path=":orgName/projects/:projectId/settings/variable-sets" element={<p>Variable sets content</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  const general = () => view.getByRole("link", { name: "General" });
  const variables = () => view.getByRole("link", { name: "Variable sets" });
  await view.findByText("Project settings content");
  expect(general().getAttribute("aria-current")).toBe("page");
  expect(variables().getAttribute("aria-current")).toBeNull();
  fireEvent.click(variables());
  await view.findByText("Variable sets content");
  expect(general().getAttribute("aria-current")).toBeNull();
  expect(variables().getAttribute("aria-current")).toBe("page");
  fireEvent.click(general());
  await view.findByText("Project settings content");
  expect(general().getAttribute("aria-current")).toBe("page");
  expect(variables().getAttribute("aria-current")).toBeNull();
});

test("confirms workspace locking and unlocking before sending mutations", async () => {
  let locked = false;
  const reasons: JsonValue[] = [];
  const lockUrl = `${workspaceUrl}/actions/lock`;
  const unlockUrl = `${workspaceUrl}/actions/unlock`;
  const { writes } = serve((url, method, init) => {
    if (url === production)
      return workspace({
        locked,
        "locked-reason": locked ? (reasons.at(-1) ?? null) : null,
        permissions: { "can-lock": true, "can-unlock": true },
      });
    if (url === `${workspaceUrl}/runs?page[size]=1`) return Response.json({ data: [] });
    if (url === lockUrl && method === "POST") {
      locked = true;
      const { reason: message } = requestBody(init);
      reasons.push(message ?? null);
      return workspace({ locked });
    }
    if (url === unlockUrl && method === "POST") {
      locked = false;
      return workspace({ locked });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
  const view = renderWorkspace("overview");
  await view.findByText("Workspace details");
  fireEvent.click(view.getByRole("button", { name: "Lock" }));
  expect(writes).toEqual([]);
  fireEvent.input(view.getByLabelText("Reason (Optional)"), { target: { value: "Maintenance" } });
  fireEvent.click(view.getByRole("button", { name: "Lock workspace" }));
  await view.findByText("Locked");
  expect(writes).toEqual([`POST ${lockUrl}`]);
  expect(reasons).toEqual(["Maintenance"]);
  fireEvent.click(view.getByRole("button", { name: "Unlock" }));
  expect(view.getByRole("heading", { name: "Unlock workspace production" })).toBeTruthy();
  expect(view.getByText(/cannot be undone/)).toBeTruthy();
  expect(writes).toEqual([`POST ${lockUrl}`]);
  fireEvent.click(view.getByRole("button", { name: "Yes, unlock workspace" }));
  await view.findByRole("button", { name: "Lock" });
  expect(writes).toEqual([`POST ${lockUrl}`, `POST ${unlockUrl}`]);
});

test.each([
  { status: 404, detail: "Workspace missing", expected: ["production"] },
  { status: 403, detail: "Workspace forbidden", expected: ["production", "ghost"] },
])("sidebar recents after a workspace lookup returns $status", async ({ status, detail, expected }) => {
  const recents = () => getRecentWorkspaces().map((visit) => visit.workspaceName);
  recordWorkspaceVisit("acme", "ghost");
  recordWorkspaceVisit("acme", "production");
  expect(recents()).toEqual(["production", "ghost"]);
  serve((url) => {
    if (url === `${org}/workspaces/ghost`)
      return Response.json({ errors: [{ status: String(status), detail }] }, { status });
    throw new Error(`Unexpected request: ${url}`);
  });
  const view = renderWorkspace("overview", "", "/app/acme/workspaces/ghost");
  const error = await view.findByRole("alert");
  expect(error.textContent).toContain(detail);
  expect(recents()).toEqual([...expected]);
});
