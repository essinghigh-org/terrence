import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { ProjectDetail, type ProjectSection } from "../src/views/ProjectDetail";
import { Toaster } from "../src/components/ui/toast";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;

function workspacePage(size: number): string {
  const query = new URLSearchParams({
    "page[size]": String(size),
    "filter[project][id]": "prj-1",
    include: "current_run",
    "fields[workspaces]": "name,locked,vcs-repo,current-run",
    "fields[runs]": "status,message,created-at",
  });
  return `GET /api/v2/organizations/acme/workspaces?${query.toString()}`;
}

function json(data: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/vnd.api+json" } });
}

function urlOf(input: string | URL | Request): string {
  return isString(input) ? input : input instanceof URL ? input.toString() : input.url;
}

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

const project = {
  id: "prj-1",
  attributes: {
    name: "Platform",
    description: null,
    permissions: { "can-update": true, "can-destroy": true },
  },
};

const baseFetchMock = (overrides: Readonly<Record<string, (init?: RequestInit) => Response>>) =>
  mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    const method = init?.method ?? "GET";
    const override = overrides[`${method} ${url}`];
    if (override !== undefined) return override(init);
    if (url === "/api/v2/projects/prj-1" && method === "GET") return json({ data: project });
    if (url.startsWith("/api/v2/organizations/acme/workspaces") && method === "GET") return json({ data: [] });
    if (url.startsWith("/api/v2/organizations/acme/runs") && method === "GET") return json({ data: [] });
    if (url.startsWith("/api/v2/organizations/acme/varsets") && method === "GET") return json({ data: [] });
    throw new Error(`Unexpected request: ${method} ${url}`);
  });

function renderProject(section: ProjectSection): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={["/app/acme/projects/prj-1"]}>
      <Routes>
        <Route path="/app/:orgName/projects/:projectId" element={<ProjectDetail section={section} />} />
      </Routes>
      <Toaster />
    </MemoryRouter>,
  );
}

test("links GitHub App-backed repositories in project workspace tables", async () => {
  const workspace = {
    id: "ws-1",
    attributes: {
      name: "production",
      locked: false,
      "vcs-repo": {
        identifier: "acme/infrastructure",
        "github-app-installation-id": "ghain-1",
      },
    },
  };
  const fetchMock = baseFetchMock({
    [workspacePage(25)]: () => json({ data: [workspace] }),
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = renderProject("workspaces");
  const repositoryLink = await view.findByRole("link", { name: "Open GitHub repository acme/infrastructure" });
  expect(repositoryLink.getAttribute("href")).toBe("https://github.com/acme/infrastructure");
  expect(repositoryLink.getAttribute("target")).toBe("_blank");
});

test("renders project latest changes as relative time with an exact tooltip", async () => {
  const createdAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const workspace = {
    id: "ws-1",
    attributes: { name: "production", locked: false },
    relationships: { "current-run": { data: { id: "run-1", type: "runs" } } },
  };
  const fetchMock = baseFetchMock({
    [workspacePage(25)]: () =>
      json({
        data: [workspace],
        included: [
          {
            id: "run-1",
            attributes: { "created-at": createdAt, message: "Apply network", status: "applied" },
            relationships: { workspace: { data: { id: "ws-1" } } },
          },
        ],
      }),
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = renderProject("workspaces");
  const link = await view.findByRole("link", { name: /Apply network/ });
  expect(link.getAttribute("href")).toBe("/app/acme/workspaces/production/runs/run-1");
  expect(fetchMock.mock.calls.some(([input]): boolean => urlOf(input).includes("/runs?"))).toBeFalse();

  const relativeTime = await view.findByText(/minutes? ago/);
  expect(relativeTime.getAttribute("title")).not.toBeNull();
});

test("creates a project variable set from the project detail settings", async () => {
  let postedBody: unknown;
  const fetchMock = baseFetchMock({
    "POST /api/v2/organizations/acme/varsets": (init) => {
      postedBody = init?.body;
      return json(
        {
          data: { id: "vs-1", attributes: { name: "Shared", description: "Shared values" } },
        },
        201,
      );
    },
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = renderProject("variable-sets");

  fireEvent.click(await view.findByRole("button", { name: "New variable set" }));

  await view.findByRole("heading", { name: "Create a new project variable set" });

  fireEvent.input(view.getByLabelText("Name"), { target: { value: "Shared" } });
  fireEvent.input(view.getByLabelText("Description (Optional)"), { target: { value: "Shared values" } });

  const form = view.getByRole("button", { name: "Create variable set" }).closest("form");
  expect(form).not.toBeNull();
  // SAFETY: closest("form") above resolved the form element for the dialog.
  fireEvent.submit(form!);

  await waitFor((): void => {
    expect(postedBody).toBeDefined();
  });
  // SAFETY: the captured call argument is a stringified JSON body.
  const posted = JSON.parse(postedBody as string) as {
    data?: { attributes?: { name?: string; "parent-project-id"?: string } };
  };
  expect(posted.data?.attributes?.name).toBe("Shared");
  expect(posted.data?.attributes?.["parent-project-id"]).toBe("prj-1");
  await waitFor((): void => {
    expect(view.getByText("Shared")).toBeTruthy();
  });
});

test("saves a project default execution mode and agent pool", async () => {
  let postedBody: string | undefined;
  const projectWithSettings = {
    ...project,
    attributes: {
      ...project.attributes,
      "default-execution-mode": "remote",
      "setting-overwrites": { "execution-mode": false },
    },
    relationships: { "default-agent-pool": { data: null } },
  };
  const fetchMock = baseFetchMock({
    "GET /api/v2/projects/prj-1": () => json({ data: projectWithSettings }),
    "GET /api/v2/organizations/acme/agent-pools": () =>
      json({
        data: [{ id: "apool-build", attributes: { name: "Build pool" } }],
      }),
    "PATCH /api/v2/projects/prj-1": (init) => {
      // SAFETY: this component sends the PATCH body through JSON.stringify.
      postedBody = init?.body as string;
      return json({
        data: {
          ...projectWithSettings,
          attributes: {
            ...projectWithSettings.attributes,
            "default-execution-mode": "agent",
            "setting-overwrites": { "execution-mode": true },
          },
          relationships: { "default-agent-pool": { data: { id: "apool-build", type: "agent-pools" } } },
        },
      });
    },
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = renderProject("settings");
  const executionMode = await view.findByLabelText("Default execution mode");
  expect((executionMode as HTMLSelectElement).value).toBe("inherit");
  fireEvent.change(executionMode, { target: { value: "agent" } });
  await view.findByRole("option", { name: "Build pool" });
  fireEvent.change(view.getByLabelText("Default agent pool"), {
    target: { value: "apool-build" },
  });

  const form = view.getByRole("button", { name: "Save changes" }).closest("form");
  expect(form).not.toBeNull();
  // SAFETY: the form is present because the preceding role query found its submit button.
  fireEvent.submit(form!);

  await waitFor((): void => {
    expect(postedBody).toBeDefined();
  });
  if (postedBody === undefined) throw new Error("Expected a serialized project PATCH body");
  // SAFETY: the request body is JSON.stringify'd by the component and has the JSON:API shape asserted below.
  const posted = JSON.parse(postedBody) as {
    data?: {
      attributes?: {
        "default-execution-mode"?: string;
        "setting-overwrites"?: { "execution-mode"?: boolean };
      };
      relationships?: { "default-agent-pool"?: { data?: { id?: string } | null } };
    };
  };
  expect(posted.data?.attributes?.["default-execution-mode"]).toBe("agent");
  expect(posted.data?.attributes?.["setting-overwrites"]?.["execution-mode"]).toBe(true);
  expect(posted.data?.relationships?.["default-agent-pool"]?.data?.id).toBe("apool-build");
});

test("preserves an inherited project execution mode when saving other settings", async () => {
  let postedBody: string | undefined;
  const inheritedProject = {
    ...project,
    attributes: {
      ...project.attributes,
      "default-execution-mode": "remote",
      "setting-overwrites": { "execution-mode": false },
    },
    relationships: { "default-agent-pool": { data: null } },
  };
  const fetchMock = baseFetchMock({
    "GET /api/v2/projects/prj-1": () => json({ data: inheritedProject }),
    "PATCH /api/v2/projects/prj-1": (init) => {
      postedBody = init?.body as string;
      return json({ data: inheritedProject });
    },
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = renderProject("settings");
  const executionMode = await view.findByLabelText("Default execution mode");
  expect((executionMode as HTMLSelectElement).value).toBe("inherit");

  const form = view.getByRole("button", { name: "Save changes" }).closest("form");
  expect(form).not.toBeNull();
  // SAFETY: the form is present because the preceding role query found its submit button.
  fireEvent.submit(form!);

  await waitFor((): void => {
    expect(postedBody).toBeDefined();
  });
  if (postedBody === undefined) throw new Error("Expected a serialized project PATCH body");
  // SAFETY: the request body is JSON.stringify'd by the component and has the JSON:API shape asserted below.
  const posted = JSON.parse(postedBody) as {
    data?: {
      attributes?: { "setting-overwrites"?: { "execution-mode"?: boolean } };
      relationships?: Record<string, unknown>;
    };
  };
  expect(posted.data?.attributes?.["setting-overwrites"]?.["execution-mode"]).toBe(false);
  expect(posted.data?.relationships).toEqual({});
});

test("deletes a project from the project detail settings", async () => {
  let deleteCalled = false;
  const fetchMock = baseFetchMock({
    "DELETE /api/v2/projects/prj-1": (): Response => {
      deleteCalled = true;
      return new Response(null, { status: 204 });
    },
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const page = renderProject("settings");

  const deleteButtons = await page.findAllByRole("button", { name: "Delete project" });
  fireEvent.click(deleteButtons[0]!);

  const confirmation = await page.findByLabelText(/Type Platform to confirm deletion/);
  expect(deleteCalled).toBeFalse();
  fireEvent.input(confirmation, { target: { value: "Platform" } });
  const confirmButtons = await page.findAllByRole("button", { name: "Delete project" });
  fireEvent.click(confirmButtons[confirmButtons.length - 1]!);

  await page.findByText("Project deleted");
  expect(deleteCalled).toBe(true);
});

test("read-only settings do not request unrelated project data or offer edits", async () => {
  const fetchMock = baseFetchMock({
    "GET /api/v2/projects/prj-1": () =>
      json({
        data: {
          id: project.id,
          attributes: {
            name: "Default Project",
            "is-default": true,
            "default-execution-mode": "agent",
            "setting-overwrites": { "execution-mode": true },
            permissions: { "can-update": false, "can-destroy": true },
          },
        },
      }),
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const view = renderProject("settings");
  expect((await view.findByLabelText("Project name")).hasAttribute("disabled")).toBeTrue();
  expect(view.getByLabelText("Default execution mode").hasAttribute("disabled")).toBeTrue();
  expect(view.queryByRole("button", { name: "Save changes" })).toBeNull();
  expect(view.queryByRole("button", { name: "Delete project" })).toBeNull();
  expect(fetchMock.mock.calls.map(([input]): string => urlOf(input))).toEqual(["/api/v2/projects/prj-1"]);
});

test("distinguishes an absent current run from missing run metadata", async () => {
  globalThis.fetch = baseFetchMock({
    [workspacePage(10)]: () =>
      json({
        data: [
          { id: "ws-1", attributes: { name: "no-runs" }, relationships: { "current-run": { data: null } } },
          {
            id: "ws-2",
            attributes: { name: "missing-summary" },
            relationships: { "current-run": { data: { id: "run-hidden" } } },
          },
        ],
        included: [{ id: "run-other", attributes: { message: "Wrong run", status: "applied" } }],
      }),
  }) as unknown as typeof fetch;
  const view = renderProject("overview");
  expect(await view.findByText("Run details unavailable")).toBeTruthy();
  expect(view.getAllByText("No runs")).toHaveLength(1);
  expect(view.queryByText("Wrong run")).toBeNull();
});

test("an unavailable variable-set collection is retryable and cannot appear empty", async () => {
  let failed = true;
  globalThis.fetch = baseFetchMock({
    "GET /api/v2/organizations/acme/varsets?page%5Bsize%5D=100&filter%5Bproject%5D%5Bid%5D=prj-1": () =>
      failed ? json({ errors: [{ title: "Collection unavailable" }] }, 500) : json({ data: [] }),
  }) as unknown as typeof fetch;
  const view = renderProject("variable-sets");
  expect(await view.findByRole("alert")).toBeTruthy();
  expect(view.queryByText("No variable sets yet")).toBeNull();
  failed = false;
  fireEvent.click(view.getByRole("button", { name: "Retry" }));
  expect(await view.findByText("No variable sets yet")).toBeTruthy();
});

test("project settings protect edits and release the navigation guard after saving", async () => {
  const fetchMock = baseFetchMock({
    "PATCH /api/v2/projects/prj-1": () =>
      json({ data: { ...project, attributes: { ...project.attributes, name: "Core" } } }),
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const view = renderProject("settings");
  const field = await view.findByLabelText("Project name");
  const canLeave = (): boolean => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  expect(canLeave()).toBeTrue();
  fireEvent.input(field, { target: { value: "Core" } });
  expect(canLeave()).toBeFalse();
  fireEvent.click(view.getByRole("button", { name: "Save changes" }));
  expect(await view.findByText("Project updated")).toBeTruthy();
  await waitFor((): void => {
    expect(canLeave()).toBeTrue();
  });
});

test("a mismatched organization never exposes project actions or loads workspace details", async () => {
  const fetchMock = baseFetchMock({
    "GET /api/v2/projects/prj-1": () =>
      json({
        data: {
          ...project,
          relationships: { organization: { data: { id: "other-org", type: "organizations" } } },
        },
      }),
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const view = renderProject("overview");
  expect(await view.findByText("This project belongs to another organization.")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Edit project" })).toBeNull();
  expect(fetchMock.mock.calls).toHaveLength(1);
});

test("project deletion is offered exactly for empty non-default projects with explicit delete permission", async () => {
  // Exhaust all combinations, including absent permission and independent update rights.
  const cases = [true, false];
  for (const canDestroy of [true, false, undefined]) {
    for (const isDefault of cases) {
      for (const count of [0, 1]) {
        for (const canUpdate of cases) {
          const permissions =
            canDestroy === undefined
              ? { "can-update": canUpdate }
              : { "can-update": canUpdate, "can-destroy": canDestroy };
          const fetchMock = baseFetchMock({
            "GET /api/v2/projects/prj-1": () =>
              json({
                data: {
                  id: project.id,
                  attributes: { name: "Storage", "is-default": isDefault, "workspace-count": count, permissions },
                },
              }),
          });
          globalThis.fetch = fetchMock as unknown as typeof fetch;
          const view = renderProject("settings");
          await view.findByLabelText("Project name");
          expect(view.queryByRole("button", { name: "Delete project" }) !== null).toBe(
            canDestroy === true && !isDefault && count === 0,
          );
          expect(view.queryByRole("button", { name: "Save changes" }) !== null).toBe(canUpdate);
          expect(fetchMock.mock.calls.every(([, init]): boolean => (init?.method ?? "GET") === "GET")).toBeTrue();
          cleanup();
        }
      }
    }
  }
});
