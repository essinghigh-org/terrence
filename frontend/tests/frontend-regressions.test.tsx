import { afterEach, expect, jest, mock, test } from "bun:test";
import { act, cleanup, render, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { AdminDatabaseMigration } from "../src/views/AdminDatabaseMigration";
import { ApplyOutput } from "../src/components/ApplyOutput";
import { clearProviderIconCacheForTests, ProviderIcon } from "../src/components/ProviderIcon";
import { RunList } from "../src/views/RunList";
import { WorkspaceDetail } from "../src/views/WorkspaceDetail";
import { EventProvider } from "../src/lib/event-provider";
import type { SseEvent } from "../src/lib/events";

const originalFetch = globalThis.fetch;

function installFetch(handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
  const fetchMock = mock(handler);
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
  return fetchMock;
}

afterEach((): void => {
  cleanup();
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
  clearProviderIconCacheForTests();
  setDocumentHidden(false);
});

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
}

test("a missing plan artifact points the reader to raw apply logs", async () => {
  installFetch(async () => new Response(null, { status: 204 }));
  const view = render(<ApplyOutput runId="run-204" status="applied" applyStatus="applied" applyLogs="raw apply log" />);
  await view.findByText(/See raw apply logs/);
});

function renderApply(addresses: string[], actions: string[], logs: string[]) {
  const resource_changes = addresses.map((address) => ({
    address,
    type: "terraform_data",
    change: {
      actions,
      before: actions[0] === "create" && actions.length === 1 ? null : {},
      after: actions[0] === "delete" ? null : {},
    },
  }));
  installFetch(async () => Response.json({ resource_changes }));
  return render(
    <ApplyOutput runId="run-applying" status="applying" applyStatus="running" applyLogs={logs.join("\n")} />,
  );
}

test("apply progress belongs to the exact resource, including module and instance keys", async () => {
  const host = "terraform_data.host";
  const hosts = "terraform_data.hosts";
  const child = "module.child.terraform_data.host";
  const keyed = 'module.child["west: primary"].terraform_data.host["api"]';
  const view = renderApply(
    [host, hosts, child, keyed],
    ["create"],
    [
      `${hosts}: Creation complete after 1s [id=host-group]`,
      `${child}: Still creating... [10s elapsed]`,
      `${keyed}: Error creating resource`,
    ],
  );
  await view.findByLabelText(`Apply details for ${host}`);
  const row = (address: string) => within(view.getByLabelText(`Apply details for ${address}`));
  expect(row(host).getByText("Pending")).toBeTruthy();
  expect(row(hosts).getByText("created")).toBeTruthy();
  expect(row(child).getByText("creating…")).toBeTruthy();
  expect(row(keyed).getByText("Failed")).toBeTruthy();
});

test("a failed cleanup does not mark the replacement instance as failed", async () => {
  const address = "terraform_data.host";
  const logs = [
    `${address}: Creation complete after 1s [id=new-instance]`,
    `${address} (deposed object 21af4693): Destroying... [id=old-instance]`,
    `${address}: Still destroying... [id=old-instance, 10s elapsed]`,
  ];
  const view = renderApply([address], ["create", "delete"], logs);
  const previous = await view.findByLabelText("Cleanup of deposed object 21af4693");
  expect(previous.textContent).toContain("10s");
  view.rerender(
    <ApplyOutput runId="run-applying" status="errored" applyStatus="errored" applyLogs={logs.join("\n")} />,
  );
  expect(view.getByText("created")).toBeTruthy();
  expect(within(view.getByLabelText("Cleanup of deposed object 21af4693")).getByText("Failed")).toBeTruthy();
});

test("concurrent destroys separate current progress from cleanup and ignore ambiguous updates", async () => {
  const address = "terraform_data.host";
  const logs = [
    `${address}: Destroying... [id=current]`,
    `${address} (deposed object 21af4693): Destroying... [id=previous]`,
    `${address}: Still destroying... [id=current, 30s elapsed]`,
    `${address}: Still destroying... [id=previous, 10s elapsed]`,
    `${address}: Still destroying... [40s elapsed]`,
  ];
  const view = renderApply([address], ["delete"], logs);
  const row = await view.findByLabelText(`Apply details for ${address}`);
  const previous = view.getByLabelText("Cleanup of deposed object 21af4693");
  expect(row.textContent).toContain("30s");
  expect(previous.textContent).toContain("10s");
  expect(previous.textContent).not.toContain("30s");
  expect(row.textContent).not.toContain("40s");
  logs.push(
    `${address} (deposed object 21af4693): Destruction complete after 12s`,
    `${address}: Still destroying... [id=current, 50s elapsed]`,
  );
  view.rerender(
    <ApplyOutput runId="run-applying" status="applying" applyStatus="running" applyLogs={logs.join("\n")} />,
  );
  const cleanupRow = view.getByLabelText("Cleanup of deposed object 21af4693");
  expect(within(cleanupRow).getByText("destroyed")).toBeTruthy();
  expect(cleanupRow.textContent).not.toContain("50s");
  expect(view.getByLabelText(`Apply details for ${address}`).textContent).toContain("50s");
});

// Regression: b683822
test("repeated provider icons share one slow request and replace both fallbacks when it finishes", async () => {
  jest.useFakeTimers();
  const pending = Promise.withResolvers<Response>();
  const fetchMock = installFetch(() => pending.promise);
  const view = render(
    <>
      <ProviderIcon providerName="hashicorp/aws" alt="AWS" fallback={<span>Loading provider</span>} />
      <ProviderIcon providerName="hashicorp/aws" alt="AWS" fallback={<span>Loading provider</span>} />
    </>,
  );
  await advance(10_000);
  expect(view.getAllByText("Loading provider")).toHaveLength(2);
  const icon = "https://example.com/aws.svg";
  await act(async () => {
    pending.resolve(Response.json({ data: [{ id: "hashicorp/aws", attributes: { "icon-url": icon } }] }));
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(view.getAllByRole("img", { name: "AWS" }).map((image) => image.getAttribute("src"))).toEqual([icon, icon]);
  expect(view.queryByText("Loading provider")).toBeNull();
});

function runs(id: string, status: string, message = `Deploy ${id}`): Response {
  return Response.json({
    data: [{ id, type: "runs", attributes: { status, message, "created-at": "2026-09-03T10:00:00.000Z" } }],
  });
}

function workspaceOverview(getLatestRun: () => Response | Promise<Response>) {
  installFetch(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input, "http://localhost");
    if (url.pathname === "/api/v2/organizations/acme/workspaces/production") {
      return Response.json({
        data: { id: "ws-1", type: "workspaces", attributes: { name: "production", locked: false } },
      });
    }
    if (url.pathname === "/api/v2/workspaces/ws-1/runs") return getLatestRun();
    throw new Error(`Unexpected request: ${url.pathname}`);
  });
  let emit!: (event: SseEvent) => void;
  const view = render(
    <EventProvider
      streamFactory={(listener) => {
        emit = listener;
        return { close: () => undefined };
      }}
    >
      <MemoryRouter initialEntries={["/app/acme/workspaces/production"]}>
        <Routes>
          <Route path="/app/:orgName/workspaces/:workspaceName" element={<WorkspaceDetail />} />
        </Routes>
      </MemoryRouter>
    </EventProvider>,
  );
  function announce(runId: string): void {
    emit({
      name: "run.status",
      data: {
        "run-id": runId,
        "workspace-id": "ws-1",
        "org-id": "org-1",
        status: "planning",
        at: "2026-09-03T10:00:02.000Z",
      },
    });
  }
  return { view, announce };
}

test("the workspace pauses run reads in hidden tabs and catches up on return", async () => {
  jest.useFakeTimers();
  const latest = mock(() => runs("run-1", "planning"));
  setDocumentHidden(true);
  const { view } = await act(async () => workspaceOverview(latest));
  expect(view.getByRole("heading", { name: "production" })).toBeTruthy();
  expect(latest).not.toHaveBeenCalled();
  await act(async () => {
    setDocumentHidden(false);
  });
  expect(view.getByRole("link", { name: "Deploy run-1" })).toBeTruthy();
  await act(async () => {
    setDocumentHidden(true);
  });
  await advance(60_000);
  expect(latest).toHaveBeenCalledTimes(1);
  latest.mockImplementation(() => runs("run-1", "applied"));
  await act(async () => {
    setDocumentHidden(false);
  });
  expect(view.getByText("Applied")).toBeTruthy();
});

test("a completed run stops polling until an event, and late responses cannot replace the new run", async () => {
  jest.useFakeTimers();
  const older = Promise.withResolvers<Response>();
  const latest = mock((): Response | Promise<Response> => runs("run-3", "applied"))
    .mockImplementationOnce(() => runs("run-1", "applied"))
    .mockImplementationOnce(() => older.promise)
    .mockImplementationOnce(() => runs("run-3", "planning"));
  const { view, announce } = await act(async () => workspaceOverview(latest));
  expect(view.getByText("Applied").closest('[aria-live="polite"]')?.textContent).toContain("Deploy run-1");
  await advance(60_000);
  expect(latest).toHaveBeenCalledTimes(1);
  await act(async () => {
    announce("run-2");
  });
  await act(async () => {
    announce("run-3");
  });
  expect(view.getByText("Planning").closest('[aria-live="polite"]')?.textContent).toContain("Deploy run-3");
  await act(async () => {
    older.resolve(runs("run-2", "errored"));
  });
  expect(view.getByRole("link", { name: "Deploy run-3" }).getAttribute("href")).toBe(
    "/app/acme/workspaces/production/runs/run-3",
  );
  expect(view.queryByText("Errored")).toBeNull();
  await advance(10_000);
  expect(view.getByText("Applied").closest('[aria-live="polite"]')?.textContent).toContain("Deploy run-3");
});

test("the run history announces which run changed alongside the status", async () => {
  installFetch(async () => runs("run-1", "applied", "Deploy production"));
  const view = render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production/runs"]}>
      <RunList workspaceId="ws-1" orgName="acme" workspaceName="production" canStartRun={false} />
    </MemoryRouter>,
  );
  const applied = await view.findByText("Applied");
  const announcement = applied.closest('[aria-live="polite"]')?.textContent;
  expect(announcement).toContain("Deploy production");
  expect(announcement).toContain("run-1");
});

test("a migration announces the new phase as polling advances", async () => {
  jest.useFakeTimers();
  let phase = "copying";
  installFetch(async () =>
    Response.json({
      data: {
        wizard: {
          id: "migration-1",
          phase,
          createdAt: "2026-09-03T10:00:00.000Z",
          updatedAt: "2026-09-03T10:00:01.000Z",
          targetMasked: "postgres://***",
          steps: [],
          verification: null,
          report: null,
          error: null,
          copyProgress: null,
        },
        running: true,
        "source-database": { path: "/tmp/terrence.db", memory: false },
        "restart-disabled": false,
        "environment-database-url": null,
      },
    }),
  );
  const view = await act(async () =>
    render(
      <MemoryRouter>
        <AdminDatabaseMigration />
      </MemoryRouter>,
    ),
  );
  expect(view.getByText("Copying records").closest('[aria-live="polite"]')).not.toBeNull();
  phase = "verifying";
  await advance(5_000);
  expect(view.getByText("Verifying the target").closest('[aria-live="polite"]')).not.toBeNull();
  expect(view.queryByText("Copying records")).toBeNull();
});
