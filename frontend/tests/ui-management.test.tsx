import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, Link, MemoryRouter, Route, RouterProvider, Routes } from "react-router-dom";
import { UnsavedChangesProvider } from "../src/lib/use-unsaved-changes";

import { WorkspaceDetail } from "../src/views/WorkspaceDetail";
import { OrganizationSettings } from "../src/views/OrganizationSettings";
import { Layout } from "../src/components/Layout";
import { setActiveUserId } from "../src/lib/storage-identity";
import { recordWorkspaceVisit } from "../src/lib/workspace-shortcuts";
import { Projects } from "../src/views/Projects";
import { Workspaces } from "../src/views/Workspaces";
import { isString } from "../src/lib/type-guards";
import type { JsonObject, JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;

function installFetch(handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
  const fetchMock = mock(handler);
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
  return fetchMock;
}

const json = (data: JsonValue, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/vnd.api+json" },
  });
const urlOf = (input: string | URL | Request): string =>
  isString(input) ? input : input instanceof URL ? input.toString() : input.url;

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

const orgPath = "/api/v2/organizations/acme";

function requestBody(init: RequestInit): string {
  if (!isString(init.body)) throw new Error("Expected a JSON request body");
  return init.body;
}

function renderProjects() {
  return render(
    <MemoryRouter initialEntries={["/app/acme/projects"]}>
      <Link to="/app/platform/projects">Switch organization</Link>
      <Routes>
        <Route path="/app/:orgName/projects" element={<Projects />} />
      </Routes>
    </MemoryRouter>,
  );
}

test("deleting a renamed project requires moving its last workspace and confirming its current name", async () => {
  const defaultProject = {
    id: "project-default",
    attributes: { name: "Default Project", "is-default": true, "workspace-count": 0 },
  };
  const project = { id: "project-app", attributes: { name: "Applications", "workspace-count": 1 } };
  const workspace = {
    id: "workspace-1",
    attributes: { name: "production" },
    relationships: { project: { data: { id: project.id, type: "projects" } } },
  };
  let deleted = false;
  installFetch(async (input, init) => {
    const { pathname } = new URL(urlOf(input), "http://localhost");
    if (pathname === orgPath) return json({ data: { attributes: { permissions: { "can-manage-projects": true } } } });
    if (pathname === `${orgPath}/projects`)
      return json({ data: deleted ? [defaultProject] : [defaultProject, project] });
    if (pathname === `${orgPath}/workspaces`) return json({ data: [workspace] });
    if (pathname === "/api/v2/projects/project-app" && init?.method === "PATCH") {
      project.attributes.name = JSON.parse(requestBody(init)).data.attributes.name;
      return json({ data: project });
    }
    if (pathname === "/api/v2/workspaces/workspace-1" && init?.method === "PATCH") {
      workspace.relationships.project = JSON.parse(requestBody(init)).data.relationships.project;
      return json({ data: workspace });
    }
    if (pathname === "/api/v2/projects/project-app" && init?.method === "DELETE") {
      deleted = true;
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${pathname}`);
  });

  const view = renderProjects();
  fireEvent.click(await view.findByRole("button", { name: "Edit Applications" }));
  fireEvent.input(view.getByLabelText("Name"), { target: { value: "Platform" } });
  fireEvent.click(view.getByRole("button", { name: "Save project" }));
  await view.findByRole("link", { name: "Platform" });
  expect(view.queryByRole("button", { name: "Delete Default Project" })).toBeNull();
  expect(view.getByRole("button", { name: "Delete Platform" }).hasAttribute("disabled")).toBeTrue();

  fireEvent.click(view.getByRole("button", { name: "Assign workspaces" }));
  fireEvent.change(await view.findByLabelText("Project for production"), { target: { value: defaultProject.id } });
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  await waitFor(() => {
    expect(view.getByRole("button", { name: "Delete Platform" }).hasAttribute("disabled")).toBeFalse();
  });
  expect(workspace.relationships.project.data.id).toBe(defaultProject.id);

  fireEvent.click(view.getByRole("button", { name: "Delete Platform" }));
  const confirm = await view.findByRole("button", { name: "Delete project" });
  const name = view.getByLabelText(/Type Platform to confirm deletion/);
  fireEvent.input(name, { target: { value: "Applications" } });
  expect(confirm.hasAttribute("disabled")).toBeTrue();
  expect(deleted).toBeFalse();
  fireEvent.input(name, { target: { value: "Platform" } });
  await act(async () => {
    fireEvent.click(confirm);
  });
  expect(view.queryByRole("link", { name: "Platform" })).toBeNull();
  await view.findByRole("link", { name: "Default Project" });
  expect(deleted).toBeTrue();
});

test("late project data cannot restore management controls in a read-only organization", async () => {
  const acme = Promise.withResolvers<Response>();
  const fetchMock = installFetch(async (input, init) => {
    const { pathname } = new URL(urlOf(input), "http://localhost");
    if (pathname === `${orgPath}/projects`) return acme.promise;
    if (pathname === "/api/v2/organizations/platform/projects")
      return json({ data: [{ id: "project-platform", attributes: { name: "Platform" } }] });
    if (pathname === orgPath || pathname === "/api/v2/organizations/platform")
      return json({ data: { attributes: { permissions: { "can-manage-projects": pathname === orgPath } } } });
    throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${pathname}`);
  });
  const view = await act(async () => renderProjects());
  expect(fetchMock.mock.calls.some(([input]) => urlOf(input).startsWith(`${orgPath}/projects?`))).toBe(true);
  fireEvent.click(view.getByRole("link", { name: "Switch organization" }));
  await view.findByRole("link", { name: "Platform" });
  await act(async () => {
    acme.resolve(json({ data: [{ id: "project-acme", attributes: { name: "Acme project" } }] }));
  });
  expect(view.getByRole("link", { name: "Platform" })).toBeTruthy();
  expect(view.queryByText("Acme project")).toBeNull();
  for (const name of ["Create project", "Assign workspaces", "Edit Platform", "Delete Platform"])
    expect(view.queryByRole("button", { name })).toBeNull();
  expect(fetchMock.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
});

function renderWorkspaces() {
  return render(
    <MemoryRouter initialEntries={["/app/acme"]}>
      <Routes>
        <Route path="/app/:orgName" element={<Workspaces />} />
      </Routes>
    </MemoryRouter>,
  );
}

function serveWorkspaces(
  list: (query: URLSearchParams) => Response,
  tags?: (path: string, init: RequestInit) => Response,
) {
  installFetch(async (input, init = {}) => {
    const { pathname, searchParams } = new URL(urlOf(input), "http://localhost");
    if (pathname === orgPath) return json({ data: { id: "org-acme", attributes: { name: "acme", permissions: {} } } });
    if (pathname === `${orgPath}/projects`) return json({ data: [] });
    if (pathname === `${orgPath}/workspaces`) return list(searchParams);
    if (tags) return tags(pathname, init);
    throw new Error(`Unexpected request: ${pathname}`);
  });
}

test("tag edits affect the selected binding and require confirmation before removal", async () => {
  let tags: { id: string; attributes: { key: string; value: string } }[] = [];
  const removed: unknown[] = [];
  serveWorkspaces(
    () =>
      json({
        data: [
          {
            id: "workspace-1",
            attributes: {
              name: "production",
              locked: false,
              permissions: { "can-update": true },
              "tag-names": tags.map((tag) => tag.attributes.key),
            },
          },
        ],
      }),
    (path, init) => {
      if (path === "/api/v2/workspaces/workspace-1/tag-bindings") {
        if (init.method === "PATCH") {
          const payload: { data: { attributes: { key: string; value: string } }[] } = JSON.parse(requestBody(init));
          tags = payload.data.map(({ attributes }) => ({ id: attributes.key, attributes }));
        }
        return json({ data: tags });
      }
      if (path === "/api/v2/workspaces/workspace-1/relationships/tags" && init.method === "DELETE") {
        removed.push(JSON.parse(requestBody(init)));
        tags = [];
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request: ${path}`);
    },
  );
  const view = renderWorkspaces();
  fireEvent.click(await view.findByRole("button", { name: "Manage tags for production" }));
  const editor = within(view.getByRole("dialog"));
  await editor.findByText(/No tags set on this workspace itself/);
  fireEvent.input(editor.getByLabelText("Key"), { target: { value: "environment" } });
  fireEvent.input(editor.getByLabelText("Value"), { target: { value: "production" } });
  fireEvent.click(editor.getByRole("button", { name: "Add tag" }));
  const row = await editor.findByRole("row", { name: /environment.*production/ });
  fireEvent.click(within(row).getByRole("button", { name: "Edit tag environment" }));
  fireEvent.input(editor.getByLabelText("Value"), { target: { value: "prod" } });
  fireEvent.click(editor.getByRole("button", { name: "Update tag" }));
  await editor.findByText("prod");
  fireEvent.click(editor.getByRole("button", { name: "Delete tag environment" }));
  const confirm = await view.findByRole("button", { name: "Remove tag" });
  expect(removed).toEqual([]);
  fireEvent.click(confirm);
  await editor.findByText(/No tags set on this workspace itself/);
  expect(removed).toEqual([{ data: [{ id: "environment", type: "tags" }] }]);
});

function renderSettings(tab = "") {
  return render(
    <MemoryRouter initialEntries={[`/app/acme/settings${tab ? "?tab=" + tab : ""}`]}>
      <Routes>
        <Route path="/app/:orgName/settings" element={<OrganizationSettings />} />
      </Routes>
    </MemoryRouter>,
  );
}

function organization(attributes: JsonObject) {
  return {
    id: "org-1",
    attributes: { name: "acme", ...attributes },
    relationships: { "data-retention-policy": { data: null } },
  };
}

// Regression: 41aad43
test("saves only changed team grants and invites and removes a member of that team", async () => {
  const memberships = [
    { id: "membership-owner", attributes: { email: "owner@example.com", role: "owner", status: "active" } },
  ];
  const team = {
    id: "team-1",
    attributes: { name: "Developers", visibility: "organization", "organization-access": { "manage-providers": true } },
  };
  const changes: JsonObject[] = [];
  let invitation: unknown;
  let removed = false;
  installFetch(async (input, init) => {
    const url = urlOf(input);
    if (url === orgPath)
      return json({
        data: organization({
          permissions: {
            "can-create-team": true,
            "can-manage-users": true,
            "can-update-organization-access": true,
          },
        }),
      });
    if (url === `${orgPath}/teams`) return json({ data: [team] });
    if (url === "/api/v2/teams/team-1?include=users")
      return json({ data: { ...team, relationships: { users: { data: [] } } } });
    if (url === "/api/v2/teams/team-1" && init?.method === "PATCH") {
      const attributes: JsonObject = JSON.parse(requestBody(init)).data.attributes;
      changes.push(attributes);
      return json({ data: { ...team, attributes: { ...team.attributes, ...attributes } } });
    }
    if (url === `${orgPath}/organization-memberships`) {
      if (init?.method === "POST") {
        const data = JSON.parse(requestBody(init)).data;
        invitation = data;
        const invited = {
          id: "membership-invite",
          attributes: { email: data.attributes.email, role: "member", status: "invited" },
        };
        memberships.push(invited);
        return json({ data: invited }, 201);
      }
      return json({ data: memberships });
    }
    if (url === "/api/v2/organization-memberships/membership-invite" && init?.method === "DELETE") {
      removed = true;
      memberships.splice(1);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const view = renderSettings("teams");
  fireEvent.click(await view.findByRole("button", { name: "Manage permissions for Developers" }));
  const teamSettings = within(view.getByRole("group", { name: "Team settings for Developers" }));
  for (const name of [/^Secret team/, /^Team API tokens/])
    fireEvent.click(teamSettings.getByRole("checkbox", { name }));
  for (const verb of ["Read", "Manage"]) {
    const project = view.getByLabelText(verb + " Projects");
    const workspace = view.getByLabelText(verb + " Workspaces");
    fireEvent.click(project);
    expect(workspace.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(workspace);
    expect(project.getAttribute("aria-checked")).toBe("false");
  }
  fireEvent.click(view.getByLabelText("Manage Projects"));
  fireEvent.click(view.getByLabelText("Manage Modules"));
  expect(changes).toEqual([]);
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Save permissions" }));
  });
  expect(view.queryByRole("button", { name: "Save permissions" })).toBeNull();
  expect(changes).toEqual([
    {
      visibility: "secret",
      "allow-member-token-management": true,
      "organization-access": { "manage-projects": true, "manage-workspaces": true, "manage-modules": true },
    },
  ]);

  fireEvent.input(view.getByLabelText("Email"), { target: { value: "new@example.com" } });
  fireEvent.change(view.getByLabelText("Team"), { target: { value: "team-1" } });
  fireEvent.click(view.getByRole("button", { name: "Invite" }));
  const remove = await view.findByRole("button", { name: "Remove new@example.com" });
  expect(invitation).toMatchObject({
    attributes: { email: "new@example.com" },
    relationships: { teams: { data: [{ id: "team-1", type: "teams" }] } },
  });
  fireEvent.click(remove);
  const confirmation = await view.findByRole("dialog", { name: "Remove organization member?" });
  expect(removed).toBeFalse();
  await act(async () => {
    fireEvent.click(within(confirmation).getByRole("button", { name: "Remove member" }));
  });
  expect(view.queryByText("new@example.com")).toBeNull();
  await view.findByText("owner@example.com");
  expect(removed).toBeTrue();
});

test("an owner can switch the default execution mode from remote to agent", async () => {
  const edits: JsonObject[] = [];
  installFetch(async (input, init) => {
    if (urlOf(input) !== orgPath) throw new Error(`Unexpected request: ${urlOf(input)}`);
    if (init?.method === "PATCH") edits.push(JSON.parse(requestBody(init)).data.attributes);
    return json({
      data: organization({ permissions: { "can-update": true }, "default-execution-mode": "remote", ...edits.at(-1) }),
    });
  });
  const view = renderSettings();
  await view.findByRole("radio", { name: /^Remote/, checked: true });
  fireEvent.click(view.getByRole("radio", { name: /^Agent/ }));
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Save settings" }));
  });
  expect(view.queryByRole("button", { name: "Discard changes" })).toBeNull();
  expect(edits).toEqual([expect.objectContaining({ "default-execution-mode": "agent" })]);
  expect(view.getByRole("radio", { name: /^Agent/, checked: true })).toBeTruthy();
});

test("fails closed for organization and team mutations without explicit permissions", async () => {
  const fetchMock = installFetch(async (input) => {
    const url = urlOf(input);
    if (url === "/api/v2/organizations/acme") {
      return json({ data: organization({}) });
    }
    if (url === "/api/v2/organizations/acme/teams") {
      return json({ data: [{ id: "team-1", attributes: { name: "Developers" } }] });
    }
    if (url === "/api/v2/organizations/acme/organization-memberships") {
      return json({
        data: [
          {
            id: "membership-1",
            attributes: { email: "member@example.com", role: "member", status: "active" },
          },
        ],
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const teamsView = renderSettings("teams");

  for (const field of [
    await teamsView.findByRole("button", { name: "Manage permissions for Developers" }),
    await teamsView.findByRole("button", { name: "Remove member@example.com" }),
    teamsView.getByPlaceholderText("New team name"),
    teamsView.getByLabelText("Email"),
    teamsView.getByRole("button", { name: "Invite" }),
  ])
    expect(field.hasAttribute("disabled")).toBeTrue();
  teamsView.unmount();

  const generalView = renderSettings();
  for (const field of [
    await generalView.findByLabelText("Organization name"),
    generalView.getByRole("button", { name: "Save settings" }),
    generalView.getByRole("button", { name: "Delete Organization" }),
  ])
    expect(field.hasAttribute("disabled")).toBeTrue();
  expect(fetchMock.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBeTrue();
});

test("shows a retryable organization load error", async () => {
  let organizationRequests = 0;
  installFetch(async (input) => {
    const url = urlOf(input);
    if (url === "/api/v2/organizations/acme") {
      organizationRequests += 1;
      if (organizationRequests === 1) {
        return json({ errors: [{ title: "Service unavailable" }] }, 503);
      }
      return json({ data: organization({ permissions: {} }) });
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const view = renderSettings();

  await view.findByRole("alert");
  expect(view.getByText("Could not load organization settings")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Save settings" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Try again" }));
  await view.findByDisplayValue("acme");
  expect(view.queryByRole("alert")).toBeNull();
});

test("surfaces and retries team and member load errors", async () => {
  let teamRequests = 0;
  let membershipRequests = 0;
  installFetch(async (input) => {
    const url = urlOf(input);
    if (url === "/api/v2/organizations/acme") {
      return json({ data: organization({ permissions: {} }) });
    }
    if (url === "/api/v2/organizations/acme/teams") {
      teamRequests += 1;
      return teamRequests === 1 ? json({ errors: [{ title: "Teams unavailable" }] }, 503) : json({ data: [] });
    }
    if (url === "/api/v2/organizations/acme/organization-memberships") {
      membershipRequests += 1;
      return membershipRequests === 1 ? json({ errors: [{ title: "Members unavailable" }] }, 503) : json({ data: [] });
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const view = renderSettings("teams");

  const retryTeams = await view.findByRole("button", { name: "Retry teams" });
  await view.findByRole("button", { name: "Retry members" });
  expect(view.queryByText("No teams created yet.")).toBeNull();
  expect(view.queryByText("No organization members found.")).toBeNull();

  fireEvent.click(retryTeams);
  await view.findByText("No teams created yet.");
  const retryMembers = view.getByRole("button", { name: "Retry members" });
  expect(membershipRequests).toBe(1);
  fireEvent.click(retryMembers);
  await view.findByText("No organization members found.");
  expect(teamRequests).toBe(2);
});

test("renaming an organization reopens its settings at the new URL", async () => {
  let savedName = "acme";
  const reads: string[] = [];
  installFetch(async (input, init) => {
    const url = urlOf(input);
    if (url !== `/api/v2/organizations/${savedName}`) throw new Error(`Unexpected request: ${url}`);
    if (init?.method === "PATCH") savedName = JSON.parse(requestBody(init)).data.attributes.name;
    else reads.push(url);
    return json({ data: organization({ name: savedName, permissions: { "can-update": true } }) });
  });

  const router = createMemoryRouter(
    [
      {
        path: "/app/:orgName/settings",
        element: (
          <UnsavedChangesProvider>
            <OrganizationSettings />
          </UnsavedChangesProvider>
        ),
      },
    ],
    { initialEntries: ["/app/acme/settings"] },
  );
  const view = render(<RouterProvider router={router} />);

  const input = await view.findByLabelText("Organization name");
  fireEvent.input(input, { target: { value: "renamed-org" } });
  expect(view.getByRole("button", { name: "Discard changes" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Save settings" }));
  await waitFor(() => {
    expect(router.state.location.pathname).toBe("/app/renamed-org/settings");
  });
  await view.findByDisplayValue("renamed-org");
  expect(reads).toContain("/api/v2/organizations/renamed-org");
  expect(view.queryByRole("dialog")).toBeNull();
  router.dispose();
});

test("late organization settings cannot enable editing in a read-only organization", async () => {
  const acme = Promise.withResolvers<Response>();
  const fetchMock = installFetch(async (input) => {
    const url = urlOf(input);
    if (url === orgPath) return acme.promise;
    if (url === "/api/v2/organizations/platform")
      return json({
        data: { ...organization({ name: "platform", permissions: { "can-update": false } }), id: "org-platform" },
      });
    throw new Error(`Unexpected request: ${url}`);
  });

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/settings"]}>
      <Link to="/app/platform/settings">Switch organization</Link>
      <Routes>
        <Route path="/app/:orgName/settings" element={<OrganizationSettings />} />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor(() => {
    expect(fetchMock.mock.calls.some(([input]) => urlOf(input) === orgPath)).toBeTrue();
  });
  fireEvent.click(view.getByRole("link", { name: "Switch organization" }));
  await view.findByDisplayValue("platform");
  await act(async () => {
    acme.resolve(json({ data: organization({ permissions: { "can-update": true } }) }));
  });
  expect(view.getByDisplayValue("platform").hasAttribute("disabled")).toBeTrue();
  expect(view.getByRole("button", { name: "Save settings" }).hasAttribute("disabled")).toBeTrue();
  expect(view.queryByDisplayValue("acme")).toBeNull();
});

test("settings only load the active section and share loaded member pages between teams and users", async () => {
  const requested: string[] = [];
  installFetch(async (input) => {
    const url = urlOf(input);
    requested.push(url);
    if (url === orgPath) return json({ data: organization({}) });
    if (url === orgPath + "/teams") return json({ data: [] });
    if (url === orgPath + "/organization-memberships")
      return json({ data: [{ id: "m1", attributes: { username: "Juno" } }], meta: { pagination: { "next-page": 2 } } });
    if (url === orgPath + "/organization-memberships?page[number]=2")
      return json({ data: [{ id: "m2", attributes: { username: "Ron" } }] });
    if (url === orgPath + "/roles") return json({ data: [] });
    throw new Error("Unexpected request " + url);
  });
  const view = render(
    <MemoryRouter initialEntries={["/app/acme/settings"]}>
      <Link to="?tab=teams">Team settings</Link>
      <Link to="?tab=users">User settings</Link>
      <Link to="?tab=roles">Role settings</Link>
      <Routes>
        <Route path="/app/:orgName/settings" element={<OrganizationSettings />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await view.findByLabelText("Keep state versions")).toHaveProperty("value", "0");
  expect(requested).toEqual([orgPath]);
  fireEvent.click(view.getByRole("link", { name: "Team settings" }));
  await view.findByText("Juno");
  expect(view.queryByText("Ron")).toBeNull();
  expect(requested).not.toContain(orgPath + "/roles");
  fireEvent.click(view.getByRole("button", { name: "Load more members" }));
  await view.findByText("Ron");
  expect(view.getByText("Juno")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Load more members" })).toBeNull();
  fireEvent.click(view.getByRole("link", { name: "User settings" }));
  await view.findByText("Ron");
  expect(view.getByText("Juno")).toBeTruthy();
  expect(view.queryByPlaceholderText("New team name")).toBeNull();
  expect(requested.filter((path) => path.includes("/organization-memberships"))).toHaveLength(2);
  fireEvent.click(view.getByRole("link", { name: "Role settings" }));
  await view.findByText("No reusable roles yet.");
  expect(requested).toContain(orgPath + "/roles");
});

test("a missing policy response cannot silently replace limits and clearing a limit requires confirmation", async () => {
  let reads = 0;
  const posts: JsonObject[] = [];
  installFetch(async (input, init) => {
    if (urlOf(input) === orgPath)
      return json({
        data: {
          id: "o1",
          attributes: { name: "acme", permissions: { "can-update": true } },
          relationships: { "data-retention-policy": { data: { id: "p1" } } },
        },
      });
    if (urlOf(input) !== orgPath + "/relationships/data-retention-policy")
      throw new Error(`Unexpected request: ${urlOf(input)}`);
    if (init?.method === "POST") {
      posts.push(JSON.parse(requestBody(init)).data.attributes);
      return json({ data: { id: "p1", attributes: { "state-versions-count": 0, "delete-older-than-n-days": 90 } } });
    }
    if (++reads === 1) return json({ errors: [{ title: "Policy unavailable" }] }, 503);
    return json({ data: { id: "p1", attributes: { "state-versions-count": 20, "delete-older-than-n-days": 90 } } });
  });
  const view = renderSettings();
  await view.findByText("Could not load the retention policy");
  expect(view.queryByLabelText("Keep state versions")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Retry" }));
  const count = await view.findByLabelText("Keep state versions");
  expect(count).toHaveProperty("value", "20");
  fireEvent.input(count, { target: { value: "0" } });
  fireEvent.click(view.getByRole("button", { name: "Save retention policy" }));
  const dialog = await view.findByRole("dialog", { name: "Apply retention policy?" });
  expect(posts).toHaveLength(0);
  fireEvent.click(within(dialog).getByRole("button", { name: "Apply policy" }));
  await waitFor(() => {
    expect(posts).toEqual([{ "state-versions-count": 0, "delete-older-than-n-days": 90 }]);
  });
});

test("clearing a workspace limit stays scoped through an override and return to organization defaults", async () => {
  const path = (name: string) => `/api/v2/workspaces/ws-${name}/relationships/data-retention-policy`;
  const page = (name: string) => `/app/acme/workspaces/${name}/settings/retention`;
  const writes: JsonValue[] = [];
  let reads = 0;
  installFetch(async (input, init) => {
    const url = urlOf(input);
    const name = url.split("/").at(-1) ?? "";
    if (url.startsWith(orgPath + "/workspaces/")) {
      const attributes = { name, permissions: { "can-update": true } };
      const relationships = name === "home" ? { "data-retention-policy": { data: { id: "drp-home" } } } : {};
      return json({ data: { id: "ws-" + name, attributes, relationships } });
    }
    if (init?.method === "POST") {
      const data = JSON.parse(requestBody(init)).data;
      writes.push({ url, ...data });
      return json({ data: { id: "drp-saved", ...data } });
    }
    if (init?.method === "DELETE") {
      writes.push([url, "DELETE"]);
      return new Response(null, { status: 204 });
    }
    if (url === path("lab") || (url === path("home") && ++reads === 1))
      return json({ errors: [{ title: "Not Found" }] }, 404);
    if (url === path("home"))
      return json({
        data: { id: "drp-home", attributes: { "state-versions-count": 2, "delete-older-than-n-days": 14 } },
      });
    throw new Error("Unexpected request " + url);
  });
  const router = createMemoryRouter(
    [
      {
        path: "/app/:orgName/workspaces/:workspaceName/settings/retention",
        element: (
          <UnsavedChangesProvider>
            <WorkspaceDetail section="retention" />
          </UnsavedChangesProvider>
        ),
      },
    ],
    { initialEntries: [page("home")] },
  );
  const view = render(<RouterProvider router={router} />);
  const button = (name: string) => view.getByRole("button", { name });
  const save = () => button("Save retention policy");
  await view.findByText("Could not load the retention policy");
  expect(view.queryByLabelText("Keep state versions")).toBeNull();
  fireEvent.click(button("Retry"));
  const count = await view.findByLabelText("Keep state versions");
  expect(count).toHaveProperty("value", "2");
  fireEvent.input(count, { target: { value: "" } });
  expect(save()).toHaveProperty("disabled", true);
  expect(count.getAttribute("aria-invalid")).toBe("true");
  fireEvent.input(count, { target: { value: "0" } });
  expect(view.queryByRole("button", { name: "Use organization defaults" })).toBeNull();
  fireEvent.click(save());
  const dialog = await view.findByRole("dialog", { name: "Apply retention policy?" });
  expect(dialog.textContent).toContain("home");
  expect(writes).toEqual([]);
  fireEvent.click(button("Apply policy"));
  await view.findByRole("button", { name: "Use organization defaults" });
  expect(writes.shift()).toEqual({
    url: path("home"),
    type: "data-retention-policy-delete-olders",
    attributes: { "state-versions-count": 0, "delete-older-than-n-days": 14 },
  });

  fireEvent.input(count, { target: { value: "5" } });
  await act(async () => {
    await router.navigate(page("lab"));
  });
  await view.findByRole("dialog", { name: "Unsaved changes" });
  fireEvent.click(button("Discard and leave"));
  await view.findByText("Using organization defaults");
  expect(view.queryByLabelText("Keep state versions")).toBeNull();
  fireEvent.click(button("Override defaults"));
  expect(view.getByLabelText("Keep state versions")).toHaveProperty("value", "0");
  expect(view.getByLabelText("Delete older than (days)")).toHaveProperty("value", "0");
  fireEvent.click(save());
  fireEvent.click(button("Apply policy"));
  fireEvent.click(await view.findByRole("button", { name: "Use organization defaults" }));
  await view.findByRole("dialog", { name: "Use organization defaults?" });
  expect(writes.shift()).toEqual({
    url: path("lab"),
    type: "data-retention-policy-dont-deletes",
    attributes: { "state-versions-count": 0, "delete-older-than-n-days": null },
  });
  expect(writes).toEqual([]);
  fireEvent.click(button("Use defaults"));
  await view.findByText("Using organization defaults");
  expect(writes).toEqual([[path("lab"), "DELETE"]]);
  router.dispose();
});

test("switching organizations discards a pending membership confirmation and its invitation draft", async () => {
  installFetch(async (input) => {
    const url = urlOf(input);
    const name = url.includes("/acme") ? "acme" : "platform";
    if (url.endsWith("/teams")) return json({ data: [] });
    if (url.endsWith("/organization-memberships"))
      return json({ data: [{ id: "m-" + name, attributes: { email: name + "@example.com" } }] });
    return json({ data: { id: name, attributes: { name, permissions: { "can-manage-users": true } } } });
  });
  const router = createMemoryRouter([{ path: "/app/:orgName/settings", element: <OrganizationSettings /> }], {
    initialEntries: ["/app/acme/settings?tab=users"],
  });
  const view = render(<RouterProvider router={router} />);
  await view.findByText("acme@example.com");
  fireEvent.input(view.getByLabelText("Email"), { target: { value: "draft@example.com" } });
  fireEvent.click(view.getByRole("button", { name: "Remove acme@example.com" }));
  await view.findByRole("dialog");
  await act(async () => {
    await router.navigate("/app/platform/settings?tab=users");
  });
  await view.findByText("platform@example.com");
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.getByLabelText("Email")).toHaveProperty("value", "");
  router.dispose();
});

test("a read-only user gets an empty workspace list without a creation action", async () => {
  serveWorkspaces(() => json({ data: [] }));
  const view = renderWorkspaces();
  await view.findByText("No workspaces yet");
  expect(view.queryByRole("table")).toBeNull();
  expect(view.queryByRole("button", { name: "New workspace" })).toBeNull();
});

function serveRunStatuses(): void {
  const workspaces = [
    { id: "ws-1", name: "alpha", status: "planned_and_finished" },
    { id: "ws-2", name: "beta", status: "errored" },
  ];
  serveWorkspaces((query) => {
    const statuses = query.get("filter[current-run][status]")?.split(",");
    const matches = workspaces.filter(({ status }) => statuses === undefined || statuses.includes(status));
    return json({
      data: matches.map(({ id, name }) => ({
        id,
        attributes: { name, locked: false },
        relationships: { "current-run": { data: { id: `run-${id}`, type: "runs" } } },
      })),
      included: matches.map(({ id, status }) => ({
        id: `run-${id}`,
        type: "runs",
        attributes: { status, message: "Deploy", "created-at": "2026-08-01T00:00:00.000Z" },
      })),
    });
  });
}

test("pinning changes the workspace order across visits until unpinned", async () => {
  setActiveUserId("operator");
  serveRunStatuses();
  const names = (view: ReturnType<typeof render>) =>
    view.getAllByRole("link", { name: /^(alpha|beta)$/ }).map((link) => link.textContent);
  const view = renderWorkspaces();
  await view.findByText("alpha");
  expect(names(view)).toEqual(["alpha", "beta"]);
  fireEvent.click(view.getByRole("button", { name: "Pin beta" }));
  expect(names(view)).toEqual(["beta", "alpha"]);
  view.unmount();
  const next = renderWorkspaces();
  await next.findByText("alpha");
  expect(names(next)).toEqual(["beta", "alpha"]);
  fireEvent.click(next.getByRole("button", { name: "Unpin beta" }));
  expect(names(next)).toEqual(["alpha", "beta"]);
});

test("the sidebar links to the current organization's recent workspaces", async () => {
  setActiveUserId("operator");
  recordWorkspaceVisit("acme", "cache");
  recordWorkspaceVisit("other", "private");
  installFetch(async (input) => {
    const path = new URL(urlOf(input), "http://localhost").pathname;
    if (path === "/api/v2/account/details")
      return json({ data: { id: "operator", attributes: { username: "tester", "is-site-admin": false } } });
    if (path === "/api/v2/organizations") return json({ data: [{ id: "org-acme", attributes: { name: "acme" } }] });
    if (path === orgPath) return json({ data: { id: "org-acme", attributes: { name: "acme", permissions: {} } } });
    if (path === `${orgPath}/workspaces`) return json({ data: [] });
    throw new Error(`Unexpected request: ${path}`);
  });
  const view = render(
    <MemoryRouter initialEntries={["/app/acme"]}>
      <Routes>
        <Route
          path="/app/:orgName"
          element={
            <Layout>
              <p>Workspaces page</p>
            </Layout>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
  const recent = await view.findByRole("link", { name: "cache" });
  expect(recent.getAttribute("href")).toBe("/app/acme/workspaces/cache");
  expect(view.queryByRole("link", { name: "private" })).toBeNull();
});

test("a saved workspace view restores filtered results after remount and stays deleted", async () => {
  setActiveUserId("operator");
  serveRunStatuses();
  const view = renderWorkspaces();
  await view.findByText("alpha");
  fireEvent.change(view.getByLabelText("Status filter"), { target: { value: "errored" } });
  await view.findByText("beta");
  expect(view.queryByText("alpha")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Save current filters as a view" }));
  const dialog = within(view.getByRole("dialog"));
  fireEvent.input(dialog.getByLabelText("View name"), { target: { value: "Errored only" } });
  fireEvent.click(dialog.getByRole("button", { name: "Save view" }));
  await view.findByRole("button", { name: "Errored only" });
  view.unmount();

  const returning = renderWorkspaces();
  await returning.findByText("beta");
  fireEvent.change(returning.getByLabelText("Status filter"), { target: { value: "completed" } });
  await returning.findByText("alpha");
  expect(returning.queryByText("beta")).toBeNull();
  fireEvent.input(returning.getByLabelText("Search workspaces"), { target: { value: "unrelated" } });
  fireEvent.click(returning.getByRole("button", { name: "Errored only" }));
  await returning.findByText("beta");
  expect(returning.queryByText("alpha")).toBeNull();
  expect(returning.getByLabelText("Search workspaces")).toHaveProperty("value", "");
  expect(returning.getByRole("button", { name: "Errored only" }).getAttribute("aria-pressed")).toBe("true");

  fireEvent.click(returning.getByRole("button", { name: "Delete saved view Errored only" }));
  expect(returning.queryByRole("button", { name: "Errored only" })).toBeNull();
  returning.unmount();
  const afterDeletion = renderWorkspaces();
  await afterDeletion.findByText("alpha");
  expect(afterDeletion.queryByRole("button", { name: "Errored only" })).toBeNull();
});

test("the workspace list remembers row density and column choices together", async () => {
  setActiveUserId("operator");
  serveWorkspaces(() =>
    json({
      data: [
        {
          id: "ws-1",
          attributes: {
            name: "production",
            locked: false,
            "vcs-repo": {
              identifier: "acme/terraform-aws",
              "github-app-installation-id": "ghain-1",
            },
          },
        },
      ],
    }),
  );
  const repository = "Open GitHub repository acme/terraform-aws";
  async function toggleColumn(view: ReturnType<typeof render>, name: string) {
    const chooser = view.getByRole("button", { name: "Choose visible columns" });
    if (chooser.getAttribute("aria-expanded") !== "true") {
      fireEvent.mouseDown(chooser);
      fireEvent.click(chooser);
    }
    const menu = within(await view.findByRole("menu"));
    fireEvent.click(menu.getByText(name));
  }
  const view = renderWorkspaces();
  await view.findByRole("link", { name: repository });
  expect(view.getByRole("columnheader", { name: "Status" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Switch to dense table density" }));
  await toggleColumn(view, "Repository");
  await toggleColumn(view, "Status");
  expect(view.queryByRole("link", { name: repository })).toBeNull();
  view.unmount();

  const next = renderWorkspaces();
  await next.findByText("production");
  expect(next.getByRole("table").getAttribute("data-density")).toBe("dense");
  expect(next.getByRole("columnheader", { name: "Workspace" })).toBeTruthy();
  expect(next.queryByRole("columnheader", { name: "Status" })).toBeNull();
  expect(next.queryByRole("columnheader", { name: "Repository" })).toBeNull();
  expect(next.queryByRole("link", { name: repository })).toBeNull();
  fireEvent.click(next.getByRole("button", { name: "Switch to comfortable table density" }));
  expect(next.getByRole("table").getAttribute("data-density")).toBe("comfortable");
  await toggleColumn(next, "Repository");
  expect((await next.findByRole("link", { name: repository })).getAttribute("href")).toBe(
    "https://github.com/acme/terraform-aws",
  );
  expect(next.queryByRole("columnheader", { name: "Status" })).toBeNull();
});
