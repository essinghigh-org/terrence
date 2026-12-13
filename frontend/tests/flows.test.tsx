import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { expireAuthSession, getAuthToken, isRefreshableSession } from "../src/lib/api";
import type { JsonObject, JsonValue } from "../src/lib/json";
import { isRecord, isString } from "../src/lib/type-guards";
import { Login } from "../src/views/Login";
import { RunDetail } from "../src/views/RunDetail";
import { WorkspaceDetail, type WorkspaceSection } from "../src/views/WorkspaceDetail";
import { Workspaces } from "../src/views/Workspaces";
import { VariableSets } from "../src/views/VariableSets";
import { anyPhaseLog } from "./support/run-log-fixture";

const originalFetch = globalThis.fetch;
const json = (body: JsonValue): Response => Response.json(body);

afterEach((): void => {
  cleanup();
  expireAuthSession();
  globalThis.fetch = originalFetch;
});

type ApiHandler = (
  path: string,
  method: string,
  init: RequestInit,
  query: URLSearchParams,
) => Response | Promise<Response>;

function serve(handler: ApiHandler) {
  const fetchMock = mock(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input, "http://localhost");
    return handler(url.pathname, init.method ?? "GET", init, url.searchParams);
  });
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
}

function payload(init: RequestInit): JsonValue {
  if (!isString(init.body)) throw new Error("Expected a JSON request body");
  return JSON.parse(init.body);
}

function resourceData(init: RequestInit) {
  const body = payload(init);
  if (!isRecord(body)) throw new Error("Expected a JSON document");
  const { data } = body;
  if (!isRecord(data)) throw new Error("Expected one resource");
  const { attributes } = data;
  if (!isRecord(attributes)) throw new Error("Expected resource attributes");
  return { ...data, attributes };
}

const workspacePath = "/api/v2/organizations/acme/workspaces/production";

function renderWorkspace(section: WorkspaceSection) {
  return act(async () =>
    render(
      <MemoryRouter initialEntries={["/app/acme/workspaces/production"]}>
        <Routes>
          <Route path="/app/:orgName/workspaces/:workspaceName" element={<WorkspaceDetail section={section} />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
}

function input(field: HTMLElement, value: string): void {
  fireEvent.input(field, { target: { value } });
}

test("a browser login opens the dashboard without persisting its access token", async () => {
  let login: unknown;
  serve((path, method, init) => {
    if (path === "/api/v2/ping") return json({});
    if (path === "/api/v2/users/login" && method === "POST") {
      login = payload(init);
      return json({ data: { attributes: { "session-commit-token": "login-handoff" } } });
    }
    if (path === "/api/v2/users/login/complete" && method === "POST")
      return json({ data: { attributes: { token: "user-token" } } });
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  const view = render(
    <MemoryRouter initialEntries={["/login"]}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/app" element={<div>Home</div>} />
      </Routes>
    </MemoryRouter>,
  );

  input(view.getByLabelText(/Username/i), "alice");
  input(view.getByLabelText("Password"), "correct horse");
  fireEvent.click(view.getByRole("button", { name: "Sign in" }));
  await view.findByText("Home");
  expect(login).toEqual({
    data: { attributes: { username: "alice", password: "correct horse", "browser-session": true } },
  });
  expect(getAuthToken()).toBe("user-token");
  expect(isRefreshableSession()).toBe(true);
  expect(localStorage.getItem("tfe_token")).toBeNull();
  expect(localStorage.getItem("tfe_refreshable_session")).toBeNull();
});

test("creates the first workspace using organization defaults and opens its first-plan instructions", async () => {
  const created: JsonObject[] = [];
  serve((path, method, init) => {
    if (path === "/api/v2/organizations/acme") {
      return json({
        data: {
          attributes: {
            permissions: { "can-manage-workspaces": true },
            "default-iac-binary": "tofu",
            "default-terraform-version": "1.9.3",
          },
        },
      });
    }
    if (path === "/api/v2/available-versions") return json({ data: ["1.9.3"] });
    if (path === "/api/v2/organizations/acme/workspaces" && method === "POST") {
      const { attributes } = resourceData(init);
      created.push(attributes);
      return json({ data: { id: "ws-1", attributes } });
    }
    if (path === workspacePath && created[0]) return json({ data: { id: "ws-1", attributes: created[0] } });
    if (
      path === "/api/v2/organizations/acme/workspaces" ||
      path === "/api/v2/organizations/acme/projects" ||
      path === "/api/v2/workspaces/ws-1/runs"
    )
      return json({ data: [] });
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  const view = render(
    <MemoryRouter initialEntries={["/app/acme"]}>
      <Routes>
        <Route path="/app/:orgName" element={<Workspaces />} />
        <Route path="/app/:orgName/workspaces/:workspaceName" element={<WorkspaceDetail />} />
      </Routes>
    </MemoryRouter>,
  );
  await view.findByText("Create your first workspace");
  fireEvent.click(view.getByRole("button", { name: "New workspace" }));
  await view.findByRole("option", { name: "1.9.3" });
  expect(view.getByLabelText("Execution engine")).toHaveProperty("value", "tofu");
  expect(view.getByLabelText("Engine version")).toHaveProperty("value", "1.9.3");
  input(view.getByLabelText("Workspace name"), "production");
  fireEvent.click(view.getByLabelText("Apply changes without manual approval"));
  fireEvent.click(view.getByRole("button", { name: "Create Workspace" }));
  await view.findByText("Plan your first change");
  expect(view.getByRole("heading", { name: "production" })).toBeTruthy();
  expect(created).toEqual([
    expect.objectContaining({
      name: "production",
      "iac-binary": "tofu",
      "terraform-version": "1.9.3",
      "auto-apply": true,
    }),
  ]);
});

test("a workspace variable becomes write-only and requires its key before deletion", async () => {
  const writes: JsonObject[] = [];
  const deleted: string[] = [];
  serveWorkspace({ permissions: { "can-read-variable": true, "can-update-variable": true } }, (path, method, init) => {
    if (
      method === "GET" &&
      ["/api/v2/workspaces/ws-1/vars", "/api/v2/workspaces/ws-1/all-vars", "/api/v2/workspaces/ws-1/varsets"].includes(
        path,
      )
    )
      return json({ data: [] });
    if (
      (path === "/api/v2/workspaces/ws-1/vars" && method === "POST") ||
      (path === "/api/v2/workspaces/ws-1/vars/var-1" && method === "PATCH")
    ) {
      const attributes = resourceData(init).attributes;
      writes.push(attributes);
      const { sensitive } = attributes;
      return json({
        data: { id: "var-1", attributes: sensitive ? { ...attributes, value: null } : attributes },
      });
    }
    if (method === "DELETE") {
      deleted.push(path);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  const view = await renderWorkspace("variables");
  fireEvent.click(await view.findByRole("button", { name: "Add variable" }));
  input(view.getByLabelText("Key"), "region");
  input(view.getByLabelText("Value"), "eu-west-2");
  fireEvent.change(view.getByLabelText("Category"), { target: { value: "env" } });
  fireEvent.click(view.getByRole("button", { name: "Save variable" }));

  const row = await view.findByRole("row", { name: /region.*eu-west-2/ });
  expect(within(row).getByText("Environment")).toBeTruthy();
  fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
  input(view.getByLabelText("Value"), "eu-central-1");
  fireEvent.click(view.getByLabelText("Sensitive"));
  fireEvent.click(view.getByRole("button", { name: "Save variable" }));

  const sensitive = await view.findByRole("row", { name: /region.*Write only/ });
  expect(writes).toEqual([
    expect.objectContaining({ key: "region", category: "env", value: "eu-west-2" }),
    expect.objectContaining({ key: "region", category: "env", value: "eu-central-1", sensitive: true }),
  ]);
  expect(sensitive.textContent).not.toContain("eu-central-1");
  fireEvent.click(within(sensitive).getByRole("button", { name: "Delete" }));
  const confirm = await view.findByRole("button", { name: "Delete variable" });
  input(view.getByPlaceholderText("region"), "reg");
  expect(confirm.hasAttribute("disabled")).toBe(true);
  expect(deleted).toEqual([]);
  input(view.getByPlaceholderText("region"), "region");
  fireEvent.click(confirm);
  await view.findByText("No workspace variables have been added.");
  expect(deleted).toEqual(["/api/v2/workspaces/ws-1/vars/var-1"]);
});

const workspaceEndpoint = "/api/v2/workspaces/ws-1";

function serveWorkspace(attributes: JsonObject, route?: ApiHandler) {
  const workspace = {
    id: "ws-1",
    attributes: { name: "production", locked: false, permissions: { "can-update": true }, ...attributes },
  };
  const updates: JsonObject[] = [];
  serve((path, method, init, query) => {
    if (path === workspacePath && method === "GET") return json({ data: workspace });
    if (path === workspaceEndpoint && method === "PATCH") {
      const changes = resourceData(init).attributes;
      updates.push(changes);
      return json({ data: { ...workspace, attributes: { ...workspace.attributes, ...changes } } });
    }
    if (route) return route(path, method, init, query);
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  return updates;
}

test("saves workspace execution, state sharing and auto-apply settings", async () => {
  const updates = serveWorkspace({
    "execution-mode": "remote",
    "global-remote-state": true,
    "iac-binary": "tofu",
    "terraform-version": "latest",
  });
  const view = await renderWorkspace("settings");
  input(await view.findByLabelText("Description"), "Primary production stack");
  fireEvent.change(view.getByLabelText("Execution mode"), { target: { value: "local" } });
  fireEvent.change(view.getByLabelText("Execution engine"), { target: { value: "terraform" } });
  input(view.getByLabelText("Engine version"), "1.9.3");
  input(view.getByLabelText("Terraform working directory"), "environments/production");
  fireEvent.change(view.getByLabelText("Remote state sharing"), { target: { value: "project" } });
  fireEvent.click(view.getByLabelText("Auto-apply API, UI, and VCS runs"));
  fireEvent.click(view.getByLabelText("Auto-apply run-triggered runs"));
  fireEvent.click(view.getByRole("button", { name: "Save settings" }));
  await view.findByText("Settings saved.");
  expect(updates).toEqual([
    expect.objectContaining({
      description: "Primary production stack",
      "execution-mode": "local",
      "working-directory": "environments/production",
      "global-remote-state": false,
      "project-remote-state": true,
      "iac-binary": "terraform",
      "terraform-version": "1.9.3",
      "auto-apply": true,
      "auto-apply-run-trigger": true,
      "setting-overwrites": { "execution-mode": true, "agent-pool": false },
    }),
  ]);
});

test("waits for SSH keys before allowing assignment and removal", async () => {
  const keys = Promise.withResolvers<Response>();
  const assignments: unknown[] = [];
  serveWorkspace({}, (path, method, init) => {
    if (path === "/api/v2/organizations/acme/ssh-keys") return keys.promise;
    if (path === `${workspaceEndpoint}/relationships/ssh-key` && method === "PATCH") {
      assignments.push(payload(init));
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  const view = await renderWorkspace("ssh-key");
  const assignment = await view.findByLabelText("Assigned key");
  expect(assignment.hasAttribute("disabled")).toBe(true);
  expect(view.getByRole("button", { name: "Save assignment" }).hasAttribute("disabled")).toBe(true);
  keys.resolve(json({ data: [{ id: "ssh-1", attributes: { name: "Deploy key" } }] }));
  await view.findByRole("option", { name: "Deploy key" });
  for (const value of ["ssh-1", ""]) {
    fireEvent.change(assignment, { target: { value } });
    fireEvent.click(view.getByRole("button", { name: "Save assignment" }));
    await view.findByText("SSH key assignment saved.");
  }
  expect(assignments).toEqual([{ data: { id: "ssh-1", type: "ssh-keys" } }, { data: null }]);
});

test("enabling health assessments changes only the assessment setting", async () => {
  const updates = serveWorkspace({ "assessments-enabled": false });
  const view = await renderWorkspace("health");
  fireEvent.click(await view.findByLabelText("Enable health assessments"));
  fireEvent.click(view.getByRole("button", { name: "Save health settings" }));
  await view.findByText("Health assessment setting saved.");
  expect(updates).toEqual([{ "assessments-enabled": true }]);
});

test("a trigger uses the selected upstream workspace for both attachment and confirmed removal", async () => {
  const changes: unknown[] = [];
  const source = { id: "ws-source", type: "workspaces" };
  serveWorkspace({}, (path, method, init, query) => {
    if (path === "/api/v2/organizations/acme/workspaces") {
      return query.get("page[number]") === "2"
        ? json({ data: [{ ...source, attributes: { name: "networking" } }] })
        : json({
            data: [{ id: "ws-1", attributes: { name: "production" } }],
            meta: { pagination: { "next-page": 2 } },
          });
    }
    if (path === `${workspaceEndpoint}/run-triggers`) {
      const trigger = {
        id: "rt-1",
        attributes: { "created-at": "2026-07-28T12:00:00.000Z" },
        relationships: { "sourceable-workspace": { data: source } },
      };
      return json({ data: changes.length === 1 ? [trigger] : [] });
    }
    if (path === `${workspaceEndpoint}/relationships/run-triggers`) {
      changes.push({ method, body: payload(init) });
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  const view = await renderWorkspace("run-triggers");
  await view.findByRole("option", { name: "networking" });
  expect(view.queryByRole("option", { name: "production" })).toBeNull();
  fireEvent.change(view.getByLabelText("Source workspace"), { target: { value: "ws-source" } });
  fireEvent.click(view.getByRole("button", { name: "Add trigger" }));
  const trigger = await view.findByRole("row", { name: /networking/ });
  fireEvent.click(within(trigger).getByRole("button", { name: "Remove" }));
  const confirm = await view.findByRole("button", { name: "Remove trigger" });
  expect(changes).toEqual([{ method: "POST", body: { data: [source] } }]);
  fireEvent.click(confirm);
  await view.findByText("No upstream workspaces are configured.");
  expect(changes.slice(1)).toEqual([{ method: "DELETE", body: { data: [source] } }]);
});

test("manages custom team permissions alongside existing multi-page workspace grants", async () => {
  let grant: unknown;
  let removed = false;
  const relationship = {
    team: { data: { id: "team-1", type: "teams" } },
    workspace: { data: { id: "ws-1", type: "workspaces" } },
  };
  serveWorkspace({}, (path, method, init, query) => {
    const last = query.get("page[number]") === "2";
    const meta = { pagination: { "next-page": last ? null : 2 } };
    if (path === "/api/v2/organizations/acme/teams") {
      const data = last
        ? [
            { id: "team-1", attributes: { name: "Platform" } },
            { id: "team-3", attributes: { name: "QA" } },
          ]
        : [{ id: "team-2", attributes: { name: "Ops" } }];
      return json({ data, meta });
    }
    if (path === "/api/v2/team-workspaces" && method === "GET" && query.get("filter[workspace][id]") === "ws-1") {
      const team = last ? "team-3" : "team-2";
      return json({
        data: [{ id: `tw-${team}`, attributes: { access: "read" }, relationships: { team: { data: { id: team } } } }],
        meta,
      });
    }
    if (path === "/api/v2/team-workspaces" && method === "POST") {
      const data = resourceData(init);
      grant = data;
      return json({ data: { id: "tw-1", ...data } });
    }
    if (path === "/api/v2/team-workspaces/tw-1" && method === "PATCH") {
      return json({ data: { ...resourceData(init), relationships: relationship } });
    }
    if (path === "/api/v2/team-workspaces/tw-1" && method === "DELETE") {
      removed = true;
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  const view = await renderWorkspace("team-access");
  await view.findByRole("cell", { name: "QA" });
  expect(view.getByRole("cell", { name: "Ops" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Add team" }));
  fireEvent.change(view.getByLabelText("Team"), { target: { value: "team-1" } });
  fireEvent.change(view.getByLabelText("Access level"), { target: { value: "custom" } });
  fireEvent.change(view.getByLabelText("Runs"), { target: { value: "apply" } });
  fireEvent.change(view.getByLabelText("Variables"), { target: { value: "write" } });
  fireEvent.click(view.getByLabelText("Workspace locking"));
  fireEvent.click(view.getByRole("button", { name: "Save team access" }));
  const custom = await view.findByRole("row", { name: /Platform.*custom/ });
  expect(grant).toMatchObject({
    relationships: relationship,
    attributes: { access: "custom", permissions: { runs: "apply", variables: "write", "workspace-locking": true } },
  });
  fireEvent.click(within(custom).getByRole("button", { name: "Edit" }));
  fireEvent.change(view.getByLabelText("Access level"), { target: { value: "admin" } });
  fireEvent.click(view.getByRole("button", { name: "Save team access" }));
  const admin = await view.findByRole("row", { name: /Platform.*admin/ });
  fireEvent.click(within(admin).getByRole("button", { name: "Remove" }));
  const confirm = await view.findByRole("button", { name: "Remove access" });
  expect(removed).toBe(false);
  await act(async () => {
    fireEvent.click(confirm);
  });
  expect(view.queryByRole("cell", { name: "Platform" })).toBeNull();
  expect(removed).toBe(true);
  expect(view.getByRole("cell", { name: "QA" })).toBeTruthy();
});

test("creates, verifies, disables, and deletes a workspace notification", async () => {
  const pathForList = `${workspaceEndpoint}/notification-configurations`;
  const pathForAlert = "/api/v2/notification-configurations/nc-1";
  let attributes: JsonObject = {};
  let deleted = false;
  serveWorkspace({}, (path, method, init) => {
    if (path === pathForList && method === "GET") return json({ data: [] });
    if ((path === pathForList && method === "POST") || (path === pathForAlert && method === "PATCH")) {
      attributes = resourceData(init).attributes;
      return json({ data: { id: "nc-1", attributes } });
    }
    if (path === `${pathForAlert}/actions/verify` && method === "POST") return json({ status: "verification_sent" });
    if (path === pathForAlert && method === "GET") return json({ data: { id: "nc-1", attributes } });
    if (path === pathForAlert && method === "DELETE") {
      deleted = true;
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  const view = await renderWorkspace("notifications");
  fireEvent.click(await view.findByRole("button", { name: "Add notification" }));
  input(view.getByLabelText("Name"), "Deploy alerts");
  fireEvent.change(view.getByLabelText("Destination type"), { target: { value: "slack" } });
  input(view.getByLabelText("Webhook URL"), "https://hooks.example.test/deploy");
  fireEvent.click(view.getByRole("button", { name: "Save notification" }));
  const row = await view.findByRole("row", { name: /Deploy alerts.*slack/ });
  expect(attributes).toMatchObject({ url: "https://hooks.example.test/deploy", enabled: true });
  fireEvent.click(within(row).getByRole("button", { name: "Verify" }));
  await view.findByText("Verification requested for Deploy alerts.");
  fireEvent.click(view.getByRole("button", { name: "Edit" }));
  fireEvent.click(view.getByLabelText("Enabled"));
  fireEvent.click(view.getByRole("button", { name: "Save notification" }));
  const disabled = await view.findByRole("row", { name: /Deploy alerts.*Disabled/ });
  fireEvent.click(within(disabled).getByRole("button", { name: "Delete" }));
  const confirm = await view.findByRole("button", { name: "Delete notification" });
  expect(deleted).toBe(false);
  fireEvent.click(confirm);
  await view.findByText("No notification configurations have been added.");
  expect(deleted).toBe(true);
});

test("the workspace lists effective policy sets with their scope, engine and rule count", async () => {
  serveWorkspace({}, (path) => {
    if (path !== `${workspaceEndpoint}/policy-sets`) throw new Error(`Unexpected request: ${path}`);
    return json({
      data: [
        {
          id: "polset-1",
          type: "policy-sets",
          attributes: {
            name: "Production guardrails",
            kind: "opa",
            scope: "global",
            overridable: false,
            "policy-count": 2,
          },
        },
      ],
    });
  });
  const view = await renderWorkspace("policy-sets");
  const policy = within(await view.findByRole("row", { name: /Production guardrails/ }));
  expect(policy.getByText("global")).toBeTruthy();
  expect(policy.getByText("OPA")).toBeTruthy();
  expect(policy.getByText("2")).toBeTruthy();
});

test("workspace VCS changes preserve the installation and disconnect only when requested", async () => {
  const updates = serveWorkspace(
    {
      "working-directory": "",
      "auto-apply": false,
      "file-triggers-enabled": true,
      "trigger-prefixes": ["modules"],
      "trigger-patterns": ["services/**/*.tf"],
      "speculative-enabled": true,
      "vcs-repo": {
        identifier: "acme/infrastructure",
        branch: "main",
        "github-app-installation-id": "ghain-123",
        "ingress-submodules": false,
      },
    },
    (path) => {
      if (path === "/api/v2/organizations/acme/github-app/installations")
        return json({ data: [{ id: "ghain-123", attributes: { name: "Acme GitHub" } }] });
      if (path === "/api/v2/organizations/acme/oauth-clients") return json({ data: [] });
      throw new Error(`Unexpected request: ${path}`);
    },
  );
  const view = await renderWorkspace("vcs");
  await view.findByText("Connected");
  input(view.getByLabelText("VCS branch"), "release");
  input(view.getByLabelText("Terraform working directory"), "environments/production");
  input(view.getByLabelText("Git tag regular expression"), "^v[0-9]+$");
  input(view.getByLabelText("Trigger prefixes"), "modules, shared");
  input(view.getByLabelText("Trigger patterns"), "services/**/*.tf, common/**/*.tf");
  fireEvent.click(view.getByLabelText("Auto-apply successful plans"));
  fireEvent.click(view.getByLabelText("Include submodules when cloning"));
  fireEvent.click(view.getByRole("button", { name: "Save VCS settings" }));
  await view.findByText("VCS settings saved.");
  expect(updates).toEqual([
    {
      "vcs-repo": {
        identifier: "acme/infrastructure",
        branch: "release",
        "github-app-installation-id": "ghain-123",
        "oauth-token-id": null,
        "ingress-submodules": true,
        "tags-regex": "^v[0-9]+$",
      },
      "working-directory": "environments/production",
      "auto-apply": true,
      "file-triggers-enabled": true,
      "trigger-prefixes": ["modules", "shared"],
      "trigger-patterns": ["services/**/*.tf", "common/**/*.tf"],
      "speculative-enabled": true,
    },
  ]);
  fireEvent.click(view.getByRole("button", { name: "Disconnect" }));
  await view.findByText("Not connected");
  expect(updates.slice(1)).toEqual([{ "vcs-repo": null }]);
});

function reviewRun(id: string, attributes: JsonObject, checks: JsonObject[], cost: JsonObject | null = null) {
  const run = `/api/v2/runs/${id}`;
  serve((path) => {
    const log = anyPhaseLog(path);
    if (log) return log;
    if (path === run)
      return json({
        data: {
          id,
          attributes: { message: "Review production changes", "created-at": "2026-07-28T12:00:00.000Z", ...attributes },
        },
      });
    if (path === `${run}/plan`) return json({ data: { attributes: { status: "finished" } } });
    if (path === `/api/v2/applies/apply-${id}`) return json({ data: { attributes: { status: "pending" } } });
    if (path === `/api/v2/plans/plan-${id}/json-output`) return json({ resource_changes: [] });
    if (path === `${run}/policy-checks`) return json({ data: checks });
    if (path === `${run}/cost-estimate`) return json({ data: cost });
    if ([`${run}/run-events`, `${run}/check-results`, `${run}/comments`].includes(path)) return json({ data: [] });
    throw new Error(`Unexpected request: ${path}`);
  });
  return render(
    <MemoryRouter initialEntries={[`/app/acme/workspaces/production/runs/${id}`]}>
      <Routes>
        <Route path="/app/:orgName/workspaces/:workspaceName/runs/:runId" element={<RunDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

test("a soft policy failure requires an override while the cost estimate remains visible", async () => {
  const view = reviewRun(
    "run-policy",
    {
      status: "policy_soft_failed",
      permissions: { "can-override-policy-check": true, "can-apply": true, "can-comment": true },
    },
    [
      {
        id: "polchk-regions",
        attributes: { status: "soft_failed", result: { policy: "Restrict regions", violations: ["eu-west-3"] } },
      },
    ],
    {
      id: "ce-run-policy",
      attributes: {
        status: "finished",
        "prior-monthly-cost": "100",
        "proposed-monthly-cost": "125.5",
        "delta-monthly-cost": "25.5",
        "resources-count": 3,
        "matched-resources-count": 2,
        "unmatched-resources-count": 1,
        "error-message": null,
      },
    },
  );
  await view.findByText("Restrict regions — 1 violation: eu-west-3");
  expect(view.getByText("$100.00 / month")).toBeTruthy();
  expect(view.getByText("$125.50 / month")).toBeTruthy();
  expect(view.getAllByText("$25.50 / month").length).toBeGreaterThan(0);
  expect(view.getByText("2 of 3")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Apply changes" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Override policy check" }));
  const confirm = view.getByRole("button", { name: "Yes, override the check" });
  expect(confirm.hasAttribute("disabled")).toBe(true);
  input(view.getByLabelText(/Comment .*required/), "Approved regional exception for this deployment");
  expect(confirm.hasAttribute("disabled")).toBe(false);
});

test("advisory failures identify the policies but still allow an authorized apply", async () => {
  const view = reviewRun(
    "run-advisory",
    {
      status: "planned",
      actions: { "is-confirmable": true },
      permissions: { "can-apply": true, "can-comment": true },
    },
    [
      {
        id: "pchk-advisory",
        attributes: {
          status: "failed",
          "policy-name": "Tag recommendations",
          "enforcement-level": "advisory",
          result: { "total-failed": 1, "hard-failed": 0, "soft-failed": 0, "advisory-failed": 1 },
        },
      },
      {
        id: "pchk-advisory-error",
        attributes: {
          status: "errored",
          "policy-name": "Optional naming advice",
          "enforcement-level": "advisory",
          result: { error: "Advisory service unavailable" },
        },
      },
    ],
  );
  await view.findByText("Tag recommendations");
  expect(view.getByText("Optional naming advice")).toBeTruthy();
  expect(view.getByText("passed · 2 advisory issues")).toBeTruthy();
  expect(view.getByText("Advisory service unavailable")).toBeTruthy();
  expect(view.getByRole("button", { name: "Apply changes" }).hasAttribute("disabled")).toBe(false);
});

const variableSetPath = "/api/v2/varsets/varset-shared";
const variablesPath = `${variableSetPath}/relationships/vars`;
const workspaceChoicesPath = "/api/v2/organizations/acme/workspaces";

function variableSets({
  canManage = true,
  projectId,
  route,
}: {
  canManage?: boolean;
  projectId?: string;
  route?: ApiHandler;
} = {}) {
  const writes: string[] = [];
  serve((path, method, init, query) => {
    if (method !== "GET") writes.push(`${method} ${path}`);
    if (method === "GET" && path === "/api/v2/organizations/acme")
      return json({ data: { attributes: { permissions: { "can-manage-workspaces": canManage } } } });
    if (method === "GET" && path === "/api/v2/organizations/acme/varsets") {
      return json({
        data: [
          {
            id: "varset-shared",
            type: "varsets",
            attributes: {
              name: "Shared credentials",
              description: null,
              global: false,
              "var-count": 1,
              "workspace-count": 1,
              "parent-project-id": projectId ?? null,
            },
            relationships: { workspaces: { data: [{ id: "ws-dev", type: "workspaces" }] } },
          },
        ],
      });
    }
    if (method === "GET" && path === variablesPath) {
      return json({
        data: [
          {
            id: "var-token",
            type: "vars",
            attributes: {
              key: "API_TOKEN",
              value: null,
              category: "env",
              sensitive: true,
              hcl: false,
              description: "Existing secret",
            },
          },
        ],
      });
    }
    if (route) return route(path, method, init, query);
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  const view = render(
    <MemoryRouter initialEntries={["/app/acme/variable-sets"]}>
      <Routes>
        <Route path="/app/:orgName/variable-sets" element={<VariableSets />} />
      </Routes>
    </MemoryRouter>,
  );
  return { view, writes };
}

test("variable sets remain readable without workspace management permission", async () => {
  const { view, writes } = variableSets({ canManage: false });
  await view.findByText("Shared credentials");
  for (const name of ["New variable set", "Workspaces", "Edit", "Delete"])
    expect(view.queryByRole("button", { name })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Variables" }));
  await view.findByText("API_TOKEN");
  for (const name of ["Add variable", "Edit", "Delete"]) expect(view.queryByRole("button", { name })).toBeNull();
  expect(writes).toEqual([]);
});

test("a global variable set can be restricted to selected workspaces", async () => {
  const saved: JsonObject[] = [];
  const { view } = variableSets({
    route(path, method, init) {
      if (
        (path === "/api/v2/organizations/acme/varsets" && method === "POST") ||
        (path === "/api/v2/varsets/varset-global" && method === "PATCH")
      ) {
        const attributes = resourceData(init).attributes;
        saved.push(attributes);
        return json({
          data: {
            id: "varset-global",
            type: "varsets",
            attributes: { ...attributes, "var-count": 0, "workspace-count": 0 },
            relationships: { workspaces: { data: [] } },
          },
        });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    },
  });
  fireEvent.click(await view.findByRole("button", { name: "New variable set" }));
  input(view.getByLabelText("Name"), "Global defaults");
  input(view.getByLabelText("Description"), "Organization defaults");
  fireEvent.click(view.getByLabelText("Global"));
  fireEvent.click(view.getByRole("button", { name: "Save variable set" }));
  const global = within(await view.findByRole("row", { name: /Global defaults/ }));
  expect(global.getByText("Global")).toBeTruthy();
  expect(global.getByRole("button", { name: "Workspaces" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(global.getByRole("button", { name: "Edit" }));
  input(view.getByLabelText("Name"), "Environment defaults");
  fireEvent.click(view.getByLabelText("Global"));
  fireEvent.click(view.getByRole("button", { name: "Save variable set" }));
  const selected = within(await view.findByRole("row", { name: /Environment defaults/ }));
  expect(selected.getByText("Selected")).toBeTruthy();
  expect(selected.getByRole("button", { name: "Workspaces" }).hasAttribute("disabled")).toBe(false);
  expect(saved).toEqual([
    { name: "Global defaults", description: "Organization defaults", global: true },
    { name: "Environment defaults", description: "Organization defaults", global: false },
  ]);
});

test("project-owned sets request only workspaces in the owning project", async () => {
  const { view } = variableSets({
    projectId: "prj-a",
    route(path, method, _init, query) {
      if (path !== workspaceChoicesPath || method !== "GET") throw new Error(`Unexpected request: ${path}`);
      const workspaces = [
        { id: "ws-dev", project: "prj-a", attributes: { name: "development" } },
        { id: "ws-prod", project: "prj-b", attributes: { name: "production" } },
      ];
      const owner = query.get("filter[project][id]");
      return json({ data: workspaces.filter((ws) => owner === null || ws.project === owner) });
    },
  });
  await view.findByText("Project-owned");
  fireEvent.click(view.getByRole("button", { name: "Workspaces" }));
  await view.findByLabelText("development");
  expect(view.queryByLabelText("production")).toBeNull();
});

test("moving a variable set to production attaches production and detaches development", async () => {
  const changes: unknown[] = [];
  let choicesRequested = false;
  const { view } = variableSets({
    route(path, method, init) {
      if (path === workspaceChoicesPath && method === "GET") {
        choicesRequested = true;
        return json({
          data: [
            { id: "ws-dev", type: "workspaces", attributes: { name: "development" } },
            { id: "ws-prod", type: "workspaces", attributes: { name: "production" } },
          ],
        });
      }
      if (path === `${variableSetPath}/relationships/workspaces`) {
        changes.push({ method, body: payload(init) });
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    },
  });
  const open = await view.findByRole("button", { name: "Workspaces" });
  expect(choicesRequested).toBe(false);
  fireEvent.click(open);
  fireEvent.click(await view.findByLabelText("development"));
  fireEvent.click(view.getByLabelText("production"));
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Save workspaces" }));
  });
  expect(view.queryByRole("heading", { name: "Apply to workspaces" })).toBeNull();
  expect(changes).toHaveLength(2);
  expect(changes).toContainEqual({ method: "POST", body: { data: [{ id: "ws-prod", type: "workspaces" }] } });
  expect(changes).toContainEqual({ method: "DELETE", body: { data: [{ id: "ws-dev", type: "workspaces" }] } });
});

test("editing secret metadata preserves its value while adding and deleting other variables", async () => {
  let edit: JsonObject | undefined;
  const { view, writes } = variableSets({
    route(path, method, init) {
      if (path === `${variablesPath}/var-token` && method === "PATCH") {
        edit = resourceData(init).attributes;
        return json({ data: { id: "var-token", type: "vars", attributes: { ...edit, value: null } } });
      }
      if (path === variablesPath && method === "POST") {
        return json({ data: { id: "var-database", type: "vars", attributes: resourceData(init).attributes } });
      }
      if (path === `${variablesPath}/var-database` && method === "DELETE") return new Response(null, { status: 204 });
      throw new Error(`Unexpected request: ${method} ${path}`);
    },
  });
  fireEvent.click(await view.findByRole("button", { name: "Variables" }));
  const token = await view.findByRole("row", { name: /API_TOKEN/ });
  expect(within(token).getByText("••••••••")).toBeTruthy();
  fireEvent.click(within(token).getByRole("button", { name: "Edit" }));
  expect(view.getByLabelText("Value")).toHaveProperty("value", "");
  input(view.getByLabelText("Description"), "Deployment secret");
  fireEvent.click(view.getByRole("button", { name: "Save variable" }));
  await view.findByText("Deployment secret");
  expect(edit).toMatchObject({ key: "API_TOKEN", sensitive: true, description: "Deployment secret" });
  expect(edit).not.toHaveProperty("value");

  fireEvent.click(view.getByRole("button", { name: "Add variable" }));
  input(await view.findByLabelText("Key"), "DATABASE_URL");
  input(view.getByLabelText("Value"), "postgres://database");
  fireEvent.click(view.getByRole("button", { name: "Save variable" }));
  const db = await view.findByRole("row", { name: /DATABASE_URL.*postgres:\/\/database/ });
  fireEvent.click(within(db).getByRole("button", { name: "Delete" }));
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Delete Variable" }));
  });
  expect(view.queryByText("DATABASE_URL")).toBeNull();
  expect(view.getByText("API_TOKEN")).toBeTruthy();
  expect(writes).toEqual([
    `PATCH ${variablesPath}/var-token`,
    `POST ${variablesPath}`,
    `DELETE ${variablesPath}/var-database`,
  ]);
});

test("deletion requires the exact variable set name", async () => {
  const { view, writes } = variableSets({
    route(path, method) {
      if (path === variableSetPath && method === "DELETE") return new Response(null, { status: 204 });
      throw new Error(`Unexpected request: ${method} ${path}`);
    },
  });
  fireEvent.click(await view.findByRole("button", { name: "Delete" }));
  const confirm = view.getByRole("button", { name: "Delete Variable Set" });
  const field = view.getByRole("textbox");
  input(field, "Shared");
  expect(confirm.hasAttribute("disabled")).toBe(true);
  expect(writes).toEqual([]);
  input(field, "Shared credentials");
  await act(async () => {
    fireEvent.click(confirm);
  });
  expect(view.queryByText("Shared credentials")).toBeNull();
  expect(writes).toEqual([`DELETE ${variableSetPath}`]);
});
