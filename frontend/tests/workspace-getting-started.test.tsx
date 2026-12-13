import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { WorkspaceGettingStarted } from "../src/components/WorkspaceGettingStarted";

afterEach(cleanup);
const defaults = {
  orgName: "homelab",
  workspaceName: "network",
  engine: "tofu",
  hasRepository: false,
  localExecution: false,
  canQueueRun: true,
  canUpdate: true,
  canReadVariable: true,
};

test("CLI onboarding uses the workspace engine and actual connection names without proposing an apply", () => {
  const view = render(
    <MemoryRouter>
      <WorkspaceGettingStarted {...defaults} />
    </MemoryRouter>,
  );
  expect(view.getByText(/backend "remote"/).textContent).toContain('organization = "homelab"');
  expect(view.getByText(/backend "remote"/).textContent).toContain('name = "network"');
  const commands = view.getByText(/tofu login/).textContent;
  expect(commands).toContain("tofu init\ntofu plan");
  expect(commands).not.toContain("apply");
  expect(view.getByRole("link", { name: "Configure variables" }).getAttribute("href")).toBe(
    "/app/homelab/workspaces/network/variables",
  );
  expect(view.queryByRole("link", { name: "Start first plan" })).toBeNull();
});

test("connected repositories get a first-plan action while read-only users get no mutation links", () => {
  const view = render(
    <MemoryRouter>
      <WorkspaceGettingStarted {...defaults} hasRepository />
    </MemoryRouter>,
  );
  expect(view.queryByText(/backend "remote"/)).toBeNull();
  expect(view.getByRole("link", { name: "Start first plan" }).getAttribute("href")).toBe(
    "/app/homelab/workspaces/network/runs?new-run=true",
  );
  view.rerender(
    <MemoryRouter>
      <WorkspaceGettingStarted
        {...defaults}
        hasRepository
        canQueueRun={false}
        canUpdate={false}
        canReadVariable={false}
      />
    </MemoryRouter>,
  );
  expect(view.queryByRole("link", { name: "Start first plan" })).toBeNull();
  expect(view.queryByRole("link", { name: "Configure variables" })).toBeNull();
});

test("local execution keeps CLI instructions even when a repository is attached", () => {
  const view = render(
    <MemoryRouter>
      <WorkspaceGettingStarted {...defaults} engine="terraform" hasRepository localExecution />
    </MemoryRouter>,
  );
  expect(view.getByText(/terraform login/)).toBeTruthy();
  expect(view.getByText("Plans execute on your computer. Terrence stores the state.")).toBeTruthy();
  expect(view.queryByRole("link", { name: "Start first plan" })).toBeNull();
});

test("guidance reflects the configuration source and does not declare readiness before checks", () => {
  const view = render(
    <MemoryRouter>
      <WorkspaceGettingStarted {...defaults} workspaceId="ws-1" />
    </MemoryRouter>,
  );
  expect(view.getByRole("heading", { name: "Workspace readiness" })).toBeTruthy();
  expect(view.getByText(/Connect a repository or upload/)).toBeTruthy();
  const cli = view.getByText("Connect with OpenTofu CLI");
  expect(cli.closest("details")?.open).toBe(false);
  fireEvent.click(cli);
  expect(cli.closest("details")?.open).toBe(true);

  view.rerender(
    <MemoryRouter>
      <WorkspaceGettingStarted {...defaults} workspaceId="ws-1" hasRepository />
    </MemoryRouter>,
  );
  expect(view.getByText(/Your repository is connected/)).toBeTruthy();
  expect(view.queryByText("Checks passed")).toBeNull();
  expect(view.queryByText("Ready for a plan")).toBeNull();
});

test("only requests the server assessment on demand, never variable values, and clears old checks on failure", async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  const fetchMock = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url !== "/api/v2/workspaces/ws-1/actions/preflight" || init?.method !== "POST") {
      throw new Error(`Unexpected request: ${url}`);
    }
    attempts++;
    if (attempts > 1) return Response.json({ data: null });
    return Response.json({
      data: {
        attributes: {
          status: "blocked",
          "can-run-anyway": false,
          checks: [
            { id: "inputs", status: "failed", detail: "A required input is missing.", fix: "Set the region variable." },
            { id: "sandbox", status: "usable", detail: "The remote run sandbox is available." },
          ],
        },
      },
    });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  try {
    const view = render(
      <MemoryRouter>
        <WorkspaceGettingStarted {...defaults} workspaceId="ws-1" hasRepository />
      </MemoryRouter>,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole("button", { name: "Run preflight" }));
    expect(await view.findByText("A required input is missing.")).toBeTruthy();
    expect(view.getByText("Set the region variable.")).toBeTruthy();
    expect(view.getByText("The remote run sandbox is available.")).toBeTruthy();
    expect(view.queryByText("Run anyway")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(view.getByRole("button", { name: "Run preflight" }));
    expect(await view.findByRole("alert")).toBeTruthy();
    expect(view.queryByText("A required input is missing.")).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the first-plan action requires a source, permission and an unlocked server execution target", () => {
  const cases = [false, true];
  for (const localExecution of cases) {
    for (const hasRepository of cases) {
      for (const canQueueRun of cases) {
        for (const locked of cases) {
          for (const agentPoolConfigured of cases) {
            const view = render(
              <MemoryRouter>
                <WorkspaceGettingStarted
                  {...defaults}
                  {...{ localExecution, hasRepository, canQueueRun, locked, agentPoolConfigured }}
                  executionMode={localExecution ? "local" : "agent"}
                />
              </MemoryRouter>,
            );
            const action = view.queryByRole("link", { name: "Start first plan" });
            expect(action !== null).toBe(
              !localExecution && hasRepository && canQueueRun && !locked && agentPoolConfigured,
            );
            view.unmount();
          }
        }
      }
    }
  }
});
