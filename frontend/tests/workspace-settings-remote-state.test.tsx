import { afterEach, expect, mock, test } from "bun:test";
import { act, fireEvent, render } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { ComponentProps } from "react";

import { WorkspaceSettings } from "../src/components/WorkspaceSettings";
import { WorkspaceDetail } from "../src/views/WorkspaceDetail";
import { isRecord, isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;
const workspaceUrl = "/api/v2/workspaces/ws-production";
const consumersUrl = `${workspaceUrl}/relationships/remote-state-consumers`;
const orgUrl = "/api/v2/organizations/acme";
const production = {
  id: "ws-production",
  attributes: {
    name: "production",
    "global-remote-state": false,
    "project-remote-state": false,
    permissions: { "can-update": true },
  },
};

afterEach((): void => {
  globalThis.fetch = originalFetch;
});

function candidate(name: string) {
  return { id: `ws-${name}`, type: "workspaces", attributes: { name } };
}

function serveSettings({
  workspace = production,
  list = () => Response.json({ data: [candidate("app")] }),
  approved = [],
  replace = () => new Response(null, { status: 204 }),
}: {
  workspace?: ComponentProps<typeof WorkspaceSettings>["workspace"];
  list?: (page: string) => Response | Promise<Response>;
  approved?: string[];
  replace?: () => Response | Promise<Response>;
} = {}) {
  const patches: { url: string; body: JsonValue }[] = [];
  const pages: string[] = [];
  const fields: (string | null)[] = [];
  const reads: string[] = [];
  const fetchMock = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (init.method === "PATCH") {
      if (!isString(init.body)) throw new Error("Expected a JSON request body");
      const body: JsonValue = JSON.parse(init.body);
      patches.push({ url, body });
      if (url === consumersUrl) return replace();
      if (url === workspaceUrl && isRecord(body)) {
        const { data } = body;
        if (!isRecord(data)) throw new Error("Missing workspace");
        const { attributes } = data;
        if (!isRecord(attributes)) throw new Error("Missing workspace attributes");
        return Response.json({
          data: { ...workspace, attributes: { ...workspace.attributes, ...attributes } },
        });
      }
    }
    if ((init.method ?? "GET") === "GET") {
      reads.push(url);
      if (url === `${orgUrl}/workspaces/production`) return Response.json({ data: workspace });
      if (url === orgUrl) return Response.json({ data: { attributes: { "default-iac-binary": "terraform" } } });
      if (url === "/api/v2/projects/prj-1")
        return Response.json({ data: { attributes: { "default-execution-mode": "agent" } } });
      if (url === `${orgUrl}/agent-pools`)
        return Response.json({ data: [{ id: "apool-workspace", attributes: { name: "Workspace pool" } }] });
      if (url === consumersUrl) return Response.json({ data: approved.map((id) => ({ id, type: "workspaces" })) });
      if (url.startsWith(`${orgUrl}/workspaces?`)) {
        const query = new URL(url, "http://localhost").searchParams;
        const page = query.get("page[number]") ?? "1";
        pages.push(page);
        fields.push(query.get("fields[workspaces]"));
        return list(page);
      }
    }
    throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
  };
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
  return { patches, pages, fields, reads };
}

function renderSettingsRoute() {
  return render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production/settings/general"]}>
      <Routes>
        <Route
          path="/app/:orgName/workspaces/:workspaceName/settings/general"
          element={<WorkspaceDetail section="settings" />}
        />
      </Routes>
    </MemoryRouter>,
  );
}

test("loads every workspace page and replaces specific remote-state consumers", async () => {
  const { pages, patches } = serveSettings({
    approved: ["ws-staging"],
    list: (page) =>
      page === "2"
        ? Response.json({ data: [candidate("staging")], meta: { pagination: { "next-page": null } } })
        : Response.json({
            data: [candidate("production"), candidate("application")],
            meta: { pagination: { "next-page": 2 } },
          }),
  });
  const view = renderSettingsRoute();
  const staging = await view.findByRole("checkbox", { name: "staging" });
  expect(staging.getAttribute("aria-checked")).toBe("true");
  expect(view.getByRole("checkbox", { name: "application" }).getAttribute("aria-checked")).toBe("false");
  expect(view.queryByRole("checkbox", { name: "production" })).toBeNull();
  expect(pages).toEqual(["1", "2"]);

  const sharing = view.getByLabelText("Remote state sharing");
  fireEvent.change(sharing, { target: { value: "global" } });
  expect(view.queryByRole("checkbox", { name: "application" })).toBeNull();
  fireEvent.change(sharing, { target: { value: "specific" } });
  fireEvent.click(view.getByRole("checkbox", { name: "staging" }));
  fireEvent.click(view.getByRole("checkbox", { name: "application" }));
  fireEvent.input(view.getByLabelText("Description"), { target: { value: "Shared outputs" } });
  fireEvent.click(view.getByRole("button", { name: "Save settings" }));
  await view.findByText("Settings saved.");

  expect(patches.map((patch) => patch.url)).toEqual([workspaceUrl, consumersUrl]);
  expect(patches[0]?.body).toMatchObject({
    data: {
      id: production.id,
      type: "workspaces",
      attributes: {
        description: "Shared outputs",
        "global-remote-state": false,
        "project-remote-state": false,
      },
    },
  });
  expect(patches[1]?.body).toEqual({ data: [{ id: "ws-application", type: "workspaces" }] });
});

test("reconciles general settings before reporting a remote-state replacement failure", async () => {
  const replacement = Promise.withResolvers<Response>();
  const onSaved = mock();
  const { patches } = serveSettings({ replace: () => replacement.promise });
  const view = render(<WorkspaceSettings orgName="acme" workspace={production} onSaved={onSaved} />);
  fireEvent.click(await view.findByRole("checkbox", { name: "app" }));
  const description = view.getByLabelText("Description");
  fireEvent.input(description, { target: { value: "Saved before consumers" } });
  fireEvent.click(view.getByRole("button", { name: "Save settings" }));
  await view.findByRole("button", { name: "Saving…" });
  expect(onSaved).toHaveBeenCalledTimes(1);
  expect(onSaved.mock.calls[0]?.[0]).toMatchObject({ attributes: { description: "Saved before consumers" } });
  expect(patches.map((patch) => patch.url)).toEqual([workspaceUrl, consumersUrl]);
  expect(patches[1]?.body).toEqual({ data: [{ id: "ws-app", type: "workspaces" }] });
  expect(view.queryByText("Settings saved.")).toBeNull();
  expect(description).toHaveProperty("value", "Saved before consumers");

  await act(async () => {
    replacement.resolve(Response.json({ errors: [{ detail: "consumer update failed" }] }, { status: 503 }));
  });
  await view.findByText(
    "Workspace settings were saved, but approved workspaces could not be updated: consumer update failed",
  );
  expect(view.queryByText("Settings saved.")).toBeNull();
  expect(view.getByRole("button", { name: "Save settings" }).matches(":disabled")).toBe(false);
  expect(onSaved).toHaveBeenCalledTimes(1);
  fireEvent.click(view.getByRole("button", { name: "Discard" }));
  expect(view.getByRole("checkbox", { name: "app" }).getAttribute("aria-checked")).toBe("false");
  expect(description).toHaveProperty("value", "Saved before consumers");
  expect(view.getByRole("button", { name: "Save settings" }).matches(":disabled")).toBe(true);
});

test("failed approval loading allows general edits and retry without replacing consumers", async () => {
  const pending = Promise.withResolvers<Response>();
  let attempts = 0;
  const { patches } = serveSettings({
    approved: ["ws-existing"],
    list: () => (++attempts === 1 ? pending.promise : Response.json({ data: [candidate("existing")] })),
  });
  const view = renderSettingsRoute();
  await view.findByText("Loading approved workspaces…");
  fireEvent.input(view.getByLabelText("Description"), { target: { value: "Edited while consumers were loading" } });
  const save = view.getByRole("button", { name: "Save settings" });
  expect(save.matches(":disabled")).toBe(false);
  await act(async () => {
    pending.resolve(Response.json({ errors: [{ detail: "temporarily unavailable" }] }, { status: 503 }));
  });
  await view.findByText("Could not load approved workspaces: temporarily unavailable");
  expect(save.matches(":disabled")).toBe(false);
  fireEvent.click(save);
  await view.findByText("Settings saved.");
  expect(patches.map((patch) => patch.url)).toEqual([workspaceUrl]);
  expect(patches[0]?.body).toMatchObject({
    data: { attributes: { description: "Edited while consumers were loading" } },
  });
  fireEvent.click(view.getByRole("button", { name: "Try again" }));
  const existing = await view.findByRole("checkbox", { name: "existing" });
  expect(existing.getAttribute("aria-checked")).toBe("true");
  expect(attempts).toBe(2);
  expect(patches).toHaveLength(1);
});

test("configures a workspace-specific agent pool override", async () => {
  const workspace = {
    ...production,
    attributes: {
      ...production.attributes,
      "execution-mode": "remote",
      "setting-overwrites": { "execution-mode": false, "agent-pool": false },
    },
    relationships: { project: { data: { id: "prj-1", type: "projects" } } },
  };
  const { patches } = serveSettings({ workspace });
  const view = render(<WorkspaceSettings orgName="acme" workspace={workspace} onSaved={mock()} />);
  await view.findByRole("option", { name: "Workspace pool" });
  const mode = view.getByLabelText("Execution mode");
  const pool = view.getByLabelText("Agent pool");
  expect(mode).toHaveProperty("value", "inherit");
  expect(pool).toHaveProperty("value", "");
  fireEvent.change(mode, { target: { value: "agent" } });
  fireEvent.change(pool, { target: { value: "apool-workspace" } });
  fireEvent.click(view.getByRole("button", { name: "Save settings" }));
  await view.findByText("Settings saved.");
  expect(patches.map((patch) => patch.url)).toEqual([workspaceUrl]);
  expect(patches[0]?.body).toMatchObject({
    data: {
      attributes: {
        "execution-mode": "agent",
        "agent-pool-id": "apool-workspace",
        "setting-overwrites": { "execution-mode": true, "agent-pool": true },
      },
    },
  });
});

test("loads approvals on demand and preserves selections across filtering, mode switches and discard", async () => {
  const workspace = {
    ...production,
    attributes: { ...production.attributes, "global-remote-state": true, "iac-binary": "terraform" },
  };
  const { reads, pages, fields } = serveSettings({
    workspace,
    approved: ["ws-999"],
    list: () =>
      Response.json({
        data: Array.from({ length: 1000 }, (_, i) => ({ id: `ws-${i}`, attributes: { name: `app-${i}` } })),
      }),
  });
  const view = render(<WorkspaceSettings orgName="acme" workspace={workspace} onSaved={mock()} />);
  expect(reads).toEqual([]);
  const sharing = view.getByLabelText("Remote state sharing");
  fireEvent.change(sharing, { target: { value: "specific" } });
  const filter = await view.findByRole("searchbox", { name: "Filter approved workspaces" });
  expect(view.getAllByRole("checkbox").length).toBeLessThan(100);
  expect(view.queryByRole("checkbox", { name: "app-999" })).toBeNull();
  const showSelected = view.getByRole("button", { name: "Selected only" });
  fireEvent.click(showSelected);
  expect(view.getByRole("checkbox", { name: "app-999" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(showSelected);
  fireEvent.input(filter, { target: { value: "WS-999" } });
  const selected = view.getByRole("checkbox", { name: "app-999" });
  expect(selected.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(selected);
  fireEvent.input(filter, { target: { value: "unknown" } });
  expect(view.getByText("No matching workspaces.")).toBeTruthy();
  fireEvent.change(sharing, { target: { value: "project" } });
  fireEvent.change(sharing, { target: { value: "specific" } });
  expect(view.getByText("0 selected")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Discard" }));
  expect(sharing).toHaveProperty("value", "global");
  fireEvent.change(sharing, { target: { value: "specific" } });
  expect(view.getByText("1 selected")).toBeTruthy();
  expect(pages).toEqual(["1"]);
  expect(fields).toEqual(["name"]);
  expect(reads.filter((path) => path === consumersUrl)).toHaveLength(1);
});

test("unrelated edits do not replace remote state approvals or pin an engine", async () => {
  const { patches } = serveSettings({ approved: ["ws-app"] });
  const view = render(<WorkspaceSettings orgName="acme" workspace={production} onSaved={mock()} />);
  const consumer = await view.findByRole("checkbox", { name: "app" });
  fireEvent.click(consumer);
  fireEvent.click(consumer);
  const save = view.getByRole("button", { name: "Save settings" });
  expect(save.matches(":disabled")).toBe(true);
  const name = view.getByLabelText("Name");
  fireEvent.input(name, { target: { value: "not valid" } });
  expect(name.getAttribute("aria-invalid")).toBe("true");
  expect(save.matches(":disabled")).toBe(true);
  fireEvent.click(view.getByRole("button", { name: "Discard" }));
  fireEvent.input(view.getByLabelText("Description"), { target: { value: "New description" } });
  fireEvent.click(save);
  await view.findByText("Settings saved.");
  expect(patches.map((patch) => patch.url)).toEqual([workspaceUrl]);
  expect(patches[0]?.body).toMatchObject({ data: { attributes: { description: "New description" } } });
  expect(patches[0]?.body).not.toHaveProperty("data.attributes.iac-binary");
  fireEvent.click(consumer);
  fireEvent.click(view.getByRole("button", { name: "Save settings" }));
  await view.findByText("Settings saved.");
  expect(patches.map((patch) => patch.url)).toEqual([workspaceUrl, consumersUrl]);
  expect(patches[1]?.body).toEqual({ data: [] });
});
