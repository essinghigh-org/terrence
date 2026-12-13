import { afterEach, expect, jest, mock, test } from "bun:test";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { RunDetail } from "../src/views/RunDetail";
import type { JsonValue } from "../src/lib/json";
import { useRunView } from "../src/lib/use-run-view";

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

/**
 * A phase log that grows between polls, served over the byte-offset protocol
 * the raw log endpoints speak.
 *
 * The view used to read the paged `/runs/:id/logs` collection, which returns
 * page 1 of 20 rows: once a run wrote more than twenty rows the pane was
 * pinned to the first twenty forever, which is what "the log window is frozen
 * while the run streams" was. These fixtures make that failure observable —
 * a reader that ignores `offset` can only ever show the first chunk.
 */
function logSlice(whole: string, offsetParam: string | null): Response {
  const bytes = new TextEncoder().encode(whole);
  const offset = Number.parseInt(offsetParam ?? "0", 10);
  const from = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
  return new Response(bytes.slice(from), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Terrence-Log-Total-Bytes": String(bytes.byteLength),
      "X-Terrence-Log-Truncated": "false",
    },
  });
}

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
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw, "http://terrence.local");
    options.onRead?.(url.pathname);
    if (url.pathname.endsWith("/runs/run-polling")) {
      const timestamps: Record<string, string> = { "planning-at": "2026-07-29T10:00:01.000Z" };
      if (status === "applied") timestamps["applied-at"] = "2026-07-29T10:00:02.000Z";
      return (options.beforeRun ?? Promise.resolve()).then(
        (): Response =>
          json({
            data: {
              id: "run-polling",
              attributes: {
                message: "Polling run",
                status,
                ...(options.structuredRunOutputEnabled === undefined
                  ? {}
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
      return Promise.resolve(logSlice(planLog(), url.searchParams.get("offset")));
    }
    if (url.pathname.endsWith("/runs/run-polling/apply/log")) {
      onApplyLog(url.searchParams.get("offset"));
      return Promise.resolve(logSlice(options.applyLog?.() ?? "", url.searchParams.get("offset")));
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
  globalThis.fetch = fetchMock as unknown as typeof fetch;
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
test("an active run tails its plan log from committed byte offsets every two seconds", async () => {
  jest.useFakeTimers();
  const offsets: (string | null)[] = [];
  let log = "first line\n";
  installFetchMock(
    "planning",
    (offset): void => {
      offsets.push(offset);
    },
    () => log,
  );
  const { result } = renderHook(() => useRunView("run-polling"));
  await act(async (): Promise<void> => {
    await Promise.resolve();
  });
  expect(offsets).toEqual(["0"]);
  for (const suffix of ["next line\n", "café⚡\n", "last line\n"]) {
    const offset = String(new TextEncoder().encode(log).length);
    log += suffix;
    await act(async (): Promise<void> => {
      jest.advanceTimersByTime(2_000);
      await Promise.resolve();
    });
    expect(offsets.at(-1)).toBe(offset);
    expect(result.current.state.planLog.text).toBe(log);
  }
});

// Regression: 92bc749
test("overlapping refreshes coalesce without dropping queued sections", async () => {
  let release = noteNothing;
  const beforeRun = new Promise<void>((resolve) => {
    release = resolve;
  });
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
    release();
    await beforeRun;
  });
  for (const suffix of ["/comments", "/applies/apply-run-polling", "/run-events"]) {
    expect(paths.filter((path) => path.endsWith(suffix))).toHaveLength(2);
  }
  expect(paths.filter((path) => path.endsWith("/plan"))).toHaveLength(1);
});

test("appended log output is added to what is already on screen", async () => {
  let log = "alpha\n";
  installFetchMock("planning", noteNothing, (): string => log);
  // NOTE: global `screen` queries stay bound to the document at import time
  // and throw under bun+happy-dom ("a global document has to be available"),
  // so every query here goes through the render result like the other suites.
  const view = renderDetail();

  await waitFor(
    (): void => {
      expect(view.getByText(/alpha/)).toBeTruthy();
    },
    { timeout: 10000 },
  );

  log = "alpha\nomega\n";
  // Both the original and the appended text must be present: a reader that
  // replaced its buffer with each response would show only the delta.
  await waitFor(
    (): void => {
      const pane = view.getByText(/omega/);
      expect(pane.textContent ?? "").toContain("alpha");
    },
    { timeout: 15000 },
  );
}, 25000);

test("a terminal run stops polling once it has read its logs", async () => {
  jest.useFakeTimers();
  let releaseRun = noteNothing;
  const beforeRun = new Promise<void>((resolve): void => {
    releaseRun = resolve;
  });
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
    releaseRun();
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
