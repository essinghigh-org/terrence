import { afterEach, expect, jest, mock, test } from "bun:test";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { RunDetail } from "../src/views/RunDetail";
import type { JsonValue } from "../src/lib/json";
import { useRunView } from "../src/lib/use-run-view";
import { phaseLogResponse } from "./support/run-log-fixture";

const originalFetch = globalThis.fetch;

afterEach((): void => {
  cleanup();
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
});

const json = (data: JsonValue): Response =>
  new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/vnd.api+json" },
  });

type FetchMockOptions = Readonly<{
  beforeRun?: Promise<void>;
  onRead?: (path: string) => void;
  applyLog?: () => string;
  structuredRunOutputEnabled?: boolean;
}>;

function installFetchMock(
  status: string,
  onPlanLog: (offset: string | null) => void,
  planLog: () => string,
  onApplyLog: (offset: string | null) => void = (): void => undefined,
  options: FetchMockOptions = {},
): void {
  const fetchMock = mock((input: string | URL | Request): Promise<Response> => {
    const raw = input instanceof Request ? input.url : input.toString();
    const url = new URL(raw, "http://terrence.local");
    options.onRead?.(url.pathname);
    if (url.pathname.endsWith("/runs/run-polling")) {
      const timestamps = {
        "planning-at": "2026-07-29T10:00:01.000Z",
        ...(status === "applied" ? { "applied-at": "2026-07-29T10:00:02.000Z" } : undefined),
      };
      return (options.beforeRun ?? Promise.resolve()).then(
        (): Response =>
          json({
            data: {
              id: "run-polling",
              attributes: {
                message: "Polling run",
                status,
                ...(options.structuredRunOutputEnabled === undefined
                  ? undefined
                  : { "structured-run-output-enabled": options.structuredRunOutputEnabled }),
                actions: { "is-confirmable": false },
                permissions: { "can-apply": false },
                "created-at": "2026-07-29T10:00:00.000Z",
                "status-timestamps": timestamps,
              },
            },
          }),
      );
    }
    if (url.pathname.endsWith("/runs/run-polling/plan/log")) {
      onPlanLog(url.searchParams.get("offset"));
      return Promise.resolve(phaseLogResponse(planLog(), raw));
    }
    if (url.pathname.endsWith("/runs/run-polling/apply/log")) {
      onApplyLog(url.searchParams.get("offset"));
      return Promise.resolve(phaseLogResponse(options.applyLog?.() ?? "", raw));
    }
    if (url.pathname.endsWith("/plans/plan-run-polling/json-output")) {
      return Promise.resolve(
        json({
          resource_changes: [
            { address: "local_file.report", type: "local_file", change: { actions: ["create"], after: {} } },
          ],
        }),
      );
    }
    return Promise.resolve(json({ data: null }));
  });
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
}

/** This test does not care which offsets were requested, only what renders. */
const noteNothing = (): void => undefined;

function renderDetail(): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production/runs/run-polling"]}>
      <Routes>
        <Route path="/app/:orgName/workspaces/:workspaceName/runs/:runId" element={<RunDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

test("text-only runs open both raw logs and never request the structured plan", async () => {
  const paths: string[] = [];
  installFetchMock("applied", noteNothing, () => "Warning: A plan warning\n", noteNothing, {
    structuredRunOutputEnabled: false,
    applyLog: () => "Apply complete!\n",
    onRead: (path): void => {
      paths.push(path);
    },
  });
  const view = await act(async () => renderDetail());
  expect((await view.findByText("Warning: A plan warning")).closest("details")?.open).toBe(true);
  expect(view.getByText("Apply complete!").closest("details")?.open).toBe(true);
  expect(view.queryByText("Warnings")).toBeNull();
  expect(view.queryByLabelText("Apply details for local_file.report")).toBeNull();
  expect(paths.filter((path) => path.endsWith("/json-output"))).toHaveLength(0);
  expect(paths.filter((path) => path.includes("/workspaces/"))).toHaveLength(0);
});

test("missing text logs do not promise a structured plan in text-only workspaces", async () => {
  installFetchMock("applied", noteNothing, () => "", noteNothing, { structuredRunOutputEnabled: false });
  const view = await act(async () => renderDetail());
  expect(view.getByText("No raw plan log was captured for this run.")).toBeTruthy();
  expect(view.getByText("No raw apply log was captured for this run.")).toBeTruthy();
});

test("an active run switches to text logs on refresh without keeping the previous plan summary", async () => {
  const options = { structuredRunOutputEnabled: true, applyLog: (): string => "Applying changes\n" };
  installFetchMock("applying", noteNothing, () => "Plan complete\n", noteNothing, options);
  const view = await act(async () => renderDetail());
  expect(await view.findByLabelText("Apply details for local_file.report")).toBeTruthy();
  expect(view.getByText("0 to invoke")).toBeTruthy();
  options.structuredRunOutputEnabled = false;
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(view.queryByLabelText("Apply details for local_file.report")).toBeNull();
  expect(view.queryByText("0 to invoke")).toBeNull();
  expect(view.getByLabelText("Apply operational log output").closest("details")?.open).toBe(true);
});

test.each([{}, { structuredRunOutputEnabled: true }])(
  "structured output remains available with %j",
  async (options) => {
    installFetchMock("applied", noteNothing, () => "Warning: A plan warning\n", noteNothing, options);
    const view = await act(async () => renderDetail());
    expect(await view.findByLabelText("Apply details for local_file.report")).toBeTruthy();
    expect(view.getByText("Warnings")).toBeTruthy();
    expect(view.getByText("Raw plan log").closest("details")?.open).toBe(false);
    expect(view.getByText("Raw apply log").closest("details")?.open).toBe(false);
  },
);

// Regression: 1641912
test("live plan output appends each poll from the last committed UTF-8 byte offset", async () => {
  jest.useFakeTimers();
  const offsets: (string | null)[] = [];
  let log = "terraform_data.example: Refreshing state... [id=café⚡]\n";
  installFetchMock(
    "planning",
    (offset): void => {
      offsets.push(offset);
    },
    () => log,
  );
  const view = await act(async () => renderDetail());
  const pane = view.getByLabelText("Plan operational log output");
  expect(pane.textContent).toBe(log);
  expect(offsets).toEqual(["0"]);

  // An idle poll must neither rewind the stream nor duplicate the previous chunk.
  for (const suffix of ["", "Plan: 1 to add, 0 to change, 0 to destroy.\n", "Warning: Argument is deprecated\n"]) {
    const offset = String(new TextEncoder().encode(log).byteLength);
    log += suffix;
    await act(async (): Promise<void> => {
      jest.advanceTimersByTime(2_000);
    });
    expect(offsets.at(-1)).toBe(offset);
    expect(pane.textContent).toBe(log);
  }
  expect(view.getByText("Argument is deprecated")).toBeTruthy();
});

// Regression: 92bc749
test("overlapping refreshes coalesce and periodic status checks resume without events", async () => {
  jest.useFakeTimers();
  const { promise: beforeRun, resolve: release } = Promise.withResolvers<undefined>();
  const paths: string[] = [];
  installFetchMock("planning", noteNothing, () => "", noteNothing, {
    beforeRun,
    onRead: (path) => {
      paths.push(path);
    },
  });
  const { result } = renderHook(() => useRunView("run-polling"));
  await act(async () => {
    for (const kind of ["comments", "apply", "comments", "events", "apply"] as const) result.current.refresh([kind]);
    release(undefined);
    await beforeRun;
  });
  for (const suffix of ["/comments", "/applies/apply-run-polling", "/run-events"]) {
    expect(paths.filter((path) => path.endsWith(suffix))).toHaveLength(2);
  }
  expect(paths.filter((path) => path.endsWith("/plan"))).toHaveLength(1);
  // With no event stream the next safety refresh still has to pick up a status change.
  await act(async () => {
    jest.advanceTimersByTime(16_000);
  });
  expect(paths.filter((path) => path.endsWith("/runs/run-polling"))).toHaveLength(2);
});

test("a terminal run stops polling once it has read its logs", async () => {
  jest.useFakeTimers();
  const { promise: beforeRun, resolve: releaseRun } = Promise.withResolvers<undefined>();
  let planLog = "plan started\n";
  let applyLog = "apply started\n";
  const planOffsets: (string | null)[] = [];
  const applyOffsets: (string | null)[] = [];
  installFetchMock(
    "applied",
    (offset): void => {
      planOffsets.push(offset);
    },
    (): string => planLog,
    (offset): void => {
      applyOffsets.push(offset);
    },
    { beforeRun, applyLog: (): string => applyLog },
  );
  const { result } = renderHook(() => useRunView("run-polling"));

  // Hold the run response until the opening reads have committed. Seeing the
  // first request alone is not a barrier: the terminal-status effect still
  // owes each started phase its final read.
  await act(async (): Promise<void> => {
    await Promise.resolve();
  });
  expect(result.current.state.run).toBeNull();
  expect(result.current.state.planLog.text).toBe(planLog);
  expect(result.current.state.applyLog.text).toBe(applyLog);
  const planFinalOffset = String(new TextEncoder().encode(planLog).byteLength);
  const applyFinalOffset = String(new TextEncoder().encode(applyLog).byteLength);

  planLog += "plan finished\n";
  applyLog += "apply finished\n";
  await act(async (): Promise<void> => {
    releaseRun(undefined);
    await beforeRun;
  });
  expect(result.current.state.run?.attributes.status).toBe("applied");
  expect(result.current.state.planLog.text).toBe(planLog);
  expect(result.current.state.applyLog.text).toBe(applyLog);
  expect(planOffsets).toEqual(["0", planFinalOffset]);
  expect(applyOffsets).toEqual(["0", applyFinalOffset]);

  // Cross the old 30s cadence twice without a wall-clock sleep. Both phases
  // must remain idle after their final bytes have actually reached state.
  await act(async (): Promise<void> => {
    jest.advanceTimersByTime(60_000);
    await Promise.resolve();
  });
  expect(planOffsets).toEqual(["0", planFinalOffset]);
  expect(applyOffsets).toEqual(["0", applyFinalOffset]);
});
