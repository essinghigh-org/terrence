import { afterEach, expect, test } from "bun:test";
import { fireEvent, render, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { Workspaces } from "../src/views/Workspaces";

const originalFetch = globalThis.fetch;
const org = "/api/v2/organizations/acme";

afterEach((): void => {
  globalThis.fetch = originalFetch;
});

function renderList(
  page: (query: URLSearchParams) => Response,
  options: {
    initial?: string;
    projects?: () => Response;
    organization?: () => Response;
  } = {},
) {
  const queries: URLSearchParams[] = [];
  const fetchMock = async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input, "http://localhost");
    if (url.pathname === `${org}/workspaces`) {
      queries.push(url.searchParams);
      return page(url.searchParams);
    }
    if (url.pathname === `${org}/projects`) return options.projects?.() ?? Response.json({ data: [] });
    if (url.pathname === org)
      return (
        options.organization?.() ??
        Response.json({ data: { attributes: { permissions: { "can-manage-workspaces": false } } } })
      );
    throw new Error(`Unexpected request: ${url}`);
  };
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
  const view = render(
    <MemoryRouter initialEntries={[options.initial ?? "/app/acme"]}>
      <Routes>
        <Route path="/app/:orgName" element={<Workspaces />} />
      </Routes>
    </MemoryRouter>,
  );
  return { view, queries };
}

function workspace(name: string, currentRun: string | null, locked = false) {
  return {
    id: `ws-${name}`,
    attributes: { name, locked },
    relationships: {
      "current-run": { data: currentRun === null ? null : { id: currentRun, type: "runs" } },
      project: { data: { id: "project-1", type: "projects" } },
    },
  };
}

function includedRun(name: string, status: string) {
  return {
    id: `run-${name}`,
    type: "runs",
    attributes: { status, "created-at": "2026-08-01T00:00:00.000Z", message: `Update ${name}` },
    relationships: { workspace: { data: { id: `ws-${name}`, type: "workspaces" } } },
  };
}

test("all orders of sparse included runs link each workspace to its own current run", async () => {
  // A sparse run has no reverse relationship. Only the workspace identifies its run.
  const runs = ["dns", "media", "unrelated"].map((name) => ({
    type: "runs",
    id: `run-${name}`,
    attributes: { status: "applied", message: `Update ${name}` },
  }));
  const data = [workspace("dns", "run-dns"), workspace("media", "run-media"), workspace("fresh", null)];
  for (const first of runs) {
    for (const second of runs.filter((run) => run !== first)) {
      const included = [first, second, ...runs.filter((run) => run !== first && run !== second)];
      const { view } = renderList(() => Response.json({ data, included }));
      await view.findByText("No runs");
      for (const name of ["dns", "media"]) {
        const row = view.getByRole("link", { name }).closest("tr");
        if (row === null) throw new Error("Expected a workspace row");
        expect(
          within(row)
            .getByRole("link", { name: `Update ${name}` })
            .getAttribute("href"),
        ).toBe(`/app/acme/workspaces/${name}/runs/run-${name}`);
      }
      expect(view.queryByText("Update unrelated")).toBeNull();
      view.unmount();
    }
  }
});

test("an unlocked workspace shows the latest run status and responds to the project filter", async () => {
  const { view, queries } = renderList(
    (query) =>
      query.get("filter[project][id]") === "project-2"
        ? Response.json({ data: [] })
        : Response.json({
            data: [workspace("production", "run-production")],
            included: [includedRun("production", "policy_soft_failed")],
          }),
    {
      projects: () =>
        Response.json({
          data: [
            { id: "project-1", attributes: { name: "Platform" } },
            { id: "project-2", attributes: { name: "Services" } },
          ],
        }),
    },
  );
  await view.findByText("Needs override");
  expect(view.queryByText("Available")).toBeNull();
  expect(view.queryByRole("button", { name: "New workspace" })).toBeNull();
  const option = await view.findByRole("option", { name: "Services" });
  fireEvent.change(view.getByLabelText("Project filter"), { target: { value: option.getAttribute("value") } });
  await view.findByText("No workspaces match the current filters");
  expect(queries.map((query) => query.get("filter[project][id]"))).toEqual([null, "project-2"]);
});

test("fails closed when workspace management permission cannot be loaded", async () => {
  const { view } = renderList(() => Response.json({ data: [] }), {
    organization: () => Response.json({ errors: [{ title: "Internal Server Error" }] }, { status: 500 }),
  });
  await view.findByText("No workspaces yet");
  expect(view.getByText("Ask an organization owner to create a workspace or give you access to one.")).toBeTruthy();
  expect(view.queryByRole("button", { name: "New workspace" })).toBeNull();
  expect(view.queryByRole("heading", { name: "New Workspace" })).toBeNull();
});

test("a failed project lookup leaves the workspace and its project link usable", async () => {
  let attempts = 0;
  const { view, queries } = renderList(() => Response.json({ data: [workspace("production", null)], included: [] }), {
    projects: () => {
      attempts++;
      // Exercise the API client's normal retry path without waiting out a maintenance window.
      return Response.json(
        { errors: [{ title: "Projects unavailable" }] },
        { status: 503, headers: { "Retry-After": "0" } },
      );
    },
  });
  await view.findByText("Projects could not be refreshed. Workspace results are still available.");
  expect(attempts).toBeGreaterThan(1);
  expect(queries).toHaveLength(1);
  expect(view.getByRole("link", { name: "production" }).getAttribute("href")).toBe("/app/acme/workspaces/production");
  expect(view.getByRole("link", { name: "project-1" }).getAttribute("href")).toBe("/app/acme/projects/project-1");
  expect(view.queryByText(/Workspace data is unavailable/)).toBeNull();
});

test("organization totals stay stable when switching from active runs to workspaces needing attention", async () => {
  const summary = {
    total: 10000,
    locked: 120,
    "run-statuses": { post_plan_running: 70, planning: 10, errored: 15, policy_soft_failed: 7 },
  };
  const { view, queries } = renderList(
    (query) => {
      const attention = query.get("filter[current-run][status]")?.split(",").includes("errored");
      const name = attention ? "broken" : "filtered-only";
      return Response.json({
        data: [workspace(name, `run-${name}`, !attention)],
        included: [includedRun(name, attention ? "errored" : "post_plan_running")],
        meta: {
          pagination: { "total-count": attention ? 22 : 80, "total-pages": attention ? 1 : 2 },
          "workspace-summary": summary,
        },
      });
    },
    { initial: "/app/acme?status=running" },
  );
  await view.findByText("Post-plan tasks");
  expect(queries).toHaveLength(1);
  expect(queries[0]?.get("filter[current-run][status]")?.split(",")).toContain("post_plan_running");
  const totals = within(view.getByRole("group", { name: "Organization totals and quick filters" }));
  expect(totals.getByRole("button", { name: /^Total Workspaces\s*10000$/ })).toBeTruthy();
  expect(totals.getByRole("button", { name: /^Locked Workspaces\s*120$/ })).toBeTruthy();
  expect(totals.getByRole("button", { name: /^Active Runs\s*80$/, pressed: true })).toBeTruthy();
  const attention = totals.getByRole("button", { name: /^Attention Needed\s*22$/, pressed: false });
  expect(within(attention).getByText("22").classList.contains("text-attention")).toBe(true);
  expect(attention.querySelector("svg")?.classList.contains("text-attention")).toBe(true);

  fireEvent.click(attention);
  await view.findByRole("link", { name: "broken" });
  expect(view.queryByRole("link", { name: "filtered-only" })).toBeNull();
  expect(queries).toHaveLength(2);
  const statuses = queries[1]?.get("filter[current-run][status]")?.split(",");
  expect(statuses).toContain("errored");
  expect(statuses).toContain("policy_soft_failed");
  expect(statuses).not.toContain("post_plan_running");
  expect(totals.getByRole("button", { name: /^Attention Needed\s*22$/, pressed: true })).toBeTruthy();
  expect(totals.getByRole("button", { name: /^Active Runs\s*80$/, pressed: false })).toBeTruthy();
  expect(totals.getByRole("button", { name: /^Total Workspaces\s*10000$/ })).toBeTruthy();
});

test("missing summary shows unavailable totals even when the page contains locked workspaces", async () => {
  const { view } = renderList(() => Response.json({ data: [workspace("visible", null, true)] }));
  await view.findByText("visible");
  expect(view.getByText(/workspace totals are unavailable/)).toBeTruthy();
  for (const label of ["Total Workspaces", "Locked Workspaces", "Active Runs", "Attention Needed"]) {
    const button = view.getByRole("button", { name: new RegExp(`^${label}`) });
    expect(within(button).getByText("—")).toBeTruthy();
  }
});
