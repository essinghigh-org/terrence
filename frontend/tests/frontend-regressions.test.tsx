import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { isValidElement } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { AdminDatabaseMigration } from "../src/views/AdminDatabaseMigration";
import { ApplyOutput } from "../src/components/ApplyOutput";
import { PlanOutput } from "../src/components/PlanOutput";
import { clearProviderIconCacheForTests, ProviderIcon } from "../src/components/ProviderIcon";
import { RunList } from "../src/views/RunList";
import { waitForAbortableDelay } from "../src/lib/run-detail-format";
import { WorkspaceDetail } from "../src/views/WorkspaceDetail";
import { EventProvider } from "../src/lib/event-provider";
import type { EventStreamHandle, SseEvent } from "../src/lib/events";
import { inlineMarkdown } from "../src/components/MarkdownContent";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";
import { anyPhaseLog } from "./support/run-log-fixture";

const originalFetch = globalThis.fetch;
const originalClipboard = navigator.clipboard;
const originalSetInterval = window.setInterval.bind(window);
const originalSetTimeout = window.setTimeout.bind(window);
const originalClearTimeout = window.clearTimeout.bind(window);

function json(data: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/vnd.api+json" },
  });
}

function requestUrl(input: string | URL | Request): string {
  if (isString(input)) return input;
  return input instanceof URL ? input.toString() : input.url;
}

function workspaceDocument(): JsonValue {
  return {
    data: {
      id: "ws-1",
      type: "workspaces",
      attributes: {
        name: "production",
        description: null,
        locked: false,
        "working-directory": null,
        "execution-mode": "remote",
        "iac-binary": "tofu",
        "terraform-version": "latest",
        "auto-apply": false,
        permissions: {
          "can-queue-run": false,
          "can-read-state-versions": false,
        },
      },
    },
  };
}

function runDocument(status: string): JsonValue {
  return {
    data: [
      {
        id: "run-1",
        type: "runs",
        attributes: {
          status,
          message: "Regression fixture",
          "created-at": "2026-09-03T10:00:00.000Z",
        },
      },
    ],
  };
}

function renderWorkspace(): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production"]}>
      <Routes>
        <Route path="/app/:orgName/workspaces/:workspaceName" element={<WorkspaceDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  });
}

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: originalClipboard });
  window.setInterval = originalSetInterval;
  window.setTimeout = originalSetTimeout;
  window.clearTimeout = originalClearTimeout;
  clearProviderIconCacheForTests();
  setDocumentHidden(false);
});

test("renders the apply fallback when plan JSON responds with 204", async () => {
  globalThis.fetch = mock(
    async (): Promise<Response> => new Response(null, { status: 204 }),
  ) as unknown as typeof fetch;

  const view = render(<ApplyOutput runId="run-204" status="applied" applyStatus="applied" applyLogs="raw apply log" />);

  await waitFor((): void => {
    expect(view.getByText("Apply view is unavailable. See raw apply logs below.")).toBeTruthy();
  });
  expect(view.queryByText("Cannot read properties of null")).toBeNull();
});

test("matches plain-text apply progress to the exact resource address", async () => {
  const addresses = [
    "null_resource.foo",
    "null_resource.foobar",
    "module.child.null_resource.foo",
    'module.child["west: primary"].null_resource.foo["a\\\"b: Creating..."]',
    "null_resource.other",
  ];
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({
        resource_changes: addresses.map((address) => ({
          address,
          type: "null_resource",
          change: { actions: ["create"], before: null, after: {} },
        })),
      }),
  ) as unknown as typeof fetch;

  const view = render(
    <ApplyOutput
      runId="run-addresses"
      status="applying"
      applyStatus="running"
      applyLogs={[
        "null_resource.foobar: Creation complete after 1s [id=null_resource.other]",
        "module.child.null_resource.foo: Still creating... [10s elapsed]",
        `${addresses[3]}: Error creating resource`,
      ].join("\n")}
    />,
  );
  await waitFor((): void => {
    expect(view.getByLabelText(`Apply details for ${addresses[0]}`)).toBeTruthy();
  });
  const row = (index: number): ReturnType<typeof within> =>
    within(view.getByLabelText(`Apply details for ${addresses[index]}`));
  expect(row(0).getByText("Pending")).toBeTruthy();
  expect(row(1).getByText("created")).toBeTruthy();
  expect(row(2).getByText("creating…")).toBeTruthy();
  expect(row(3).getByText("Failed")).toBeTruthy();
  expect(row(4).getByText("Pending")).toBeTruthy();
});

test.each(["null_resource.foo", 'module.child["west: primary"].null_resource.foo["key (deposed object abcdef01)"]'])(
  "keeps deposed cleanup separate from the replacement instance for %s",
  async (address) => {
    globalThis.fetch = mock(
      async (): Promise<Response> =>
        json({
          resource_changes: [
            { address, type: "null_resource", change: { actions: ["create", "delete"], before: {}, after: {} } },
          ],
        }),
    ) as unknown as typeof fetch;
    const logs = [
      `${address}: Creation complete after 1s [id=new-instance]`,
      `${address} (deposed object 21af4693): Destroying... [id=old-instance]`,
      `${address} (deposed object deadbeef): Destruction complete after 2s`,
      `${address}: Still destroying... [id=old-instance, 10s elapsed]`,
    ].join("\n");
    const view = render(<ApplyOutput runId="run-deposed" status="applying" applyStatus="running" applyLogs={logs} />);
    await waitFor((): void => {
      expect(view.getByLabelText(`Apply details for ${address}`)).toBeTruthy();
    });
    expect(view.getByText("created")).toBeTruthy();
    expect(within(view.getByLabelText("Cleanup of deposed object 21af4693")).getByText("destroying…")).toBeTruthy();
    expect(view.getByLabelText("Cleanup of deposed object 21af4693").textContent).toContain("10s");
    expect(within(view.getByLabelText("Cleanup of deposed object deadbeef")).getByText("destroyed")).toBeTruthy();

    view.rerender(<ApplyOutput runId="run-deposed" status="errored" applyStatus="errored" applyLogs={logs} />);
    expect(view.getByText("created")).toBeTruthy();
    expect(within(view.getByLabelText("Cleanup of deposed object 21af4693")).getByText("Failed")).toBeTruthy();
    expect(within(view.getByLabelText("Cleanup of deposed object deadbeef")).getByText("destroyed")).toBeTruthy();
  },
);

test("completed deposed cleanup does not capture current-instance destruction progress", async () => {
  const address = "null_resource.deleted";
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({
        resource_changes: [
          { address, type: "null_resource", change: { actions: ["delete"], before: {}, after: null } },
        ],
      }),
  ) as unknown as typeof fetch;
  const logs = [
    `${address} (deposed object deadbeef): Destruction complete after 2s`,
    `${address}: Destroying... [id=current-instance]`,
    `${address}: Still destroying... [id=current-instance, 20s elapsed]`,
  ].join("\n");
  const view = render(<ApplyOutput runId="run-delete" status="applying" applyStatus="running" applyLogs={logs} />);
  expect(await view.findByText("destroying…")).toBeTruthy();
  expect(view.getByLabelText("Apply details for null_resource.deleted").textContent).toContain("20s");
  expect(within(view.getByLabelText("Cleanup of deposed object deadbeef")).getByText("destroyed")).toBeTruthy();
});

test("routes destruction updates by object ID when current and deposed instances destroy together", async () => {
  const address = "null_resource.concurrent";
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({
        resource_changes: [
          { address, type: "null_resource", change: { actions: ["delete"], before: {}, after: null } },
        ],
      }),
  ) as unknown as typeof fetch;
  const logs = [
    `${address}: Destroying... [id=current-instance]`,
    `${address} (deposed object 21af4693): Destroying... [id=first-old-instance]`,
    `${address} (deposed object deadbeef): Destroying... [id=second-old-instance]`,
    `${address}: Still destroying... [id=current-instance, 30s elapsed]`,
    `${address}: Still destroying... [id=first-old-instance, 10s elapsed]`,
    `${address}: Still destroying... [id=second-old-instance, 20s elapsed]`,
  ].join("\n");
  const view = render(<ApplyOutput runId="run-concurrent" status="applying" applyStatus="running" applyLogs={logs} />);
  const row = await view.findByLabelText(`Apply details for ${address}`);
  expect(row.textContent).toContain("30s");
  expect(view.getByLabelText("Cleanup of deposed object 21af4693").textContent).toContain("10s");
  expect(view.getByLabelText("Cleanup of deposed object deadbeef").textContent).toContain("20s");
  expect(view.getByLabelText("Cleanup of deposed object deadbeef").textContent).not.toContain("30s");
});

test.each(["missing ID", "duplicate ID", "unmatched ID"])(
  "does not attribute ambiguous destruction progress with %s",
  async (scenario) => {
    const address = "null_resource.ambiguous";
    const currentId = scenario === "duplicate ID" ? "old-instance" : "current-instance";
    const progress = scenario === "missing ID" ? "40s elapsed" : "id=old-instance, 40s elapsed";
    globalThis.fetch = mock(
      async (): Promise<Response> =>
        json({
          resource_changes: [
            { address, type: "null_resource", change: { actions: ["delete"], before: {}, after: null } },
          ],
        }),
    ) as unknown as typeof fetch;
    const logs = [
      `${address}: Destroying... [id=${currentId}]`,
      `${address} (deposed object 21af4693): Destroying... [id=${scenario === "unmatched ID" ? "different-instance" : "old-instance"}]`,
      `${address}: Still destroying... [${progress}]`,
    ].join("\n");
    const view = render(<ApplyOutput runId="run-ambiguous" status="applying" applyStatus="running" applyLogs={logs} />);
    const row = await view.findByLabelText(`Apply details for ${address}`);
    expect(row.textContent).not.toContain("40s");
    expect(within(row).getAllByText("destroying…")).toHaveLength(2);
  },
);

test("resolves duplicate provider icons by notification without per-instance intervals", async () => {
  clearProviderIconCacheForTests();
  let resolveFetch: ((response: Response) => void) | undefined;
  const response = new Promise<Response>((resolve): void => {
    resolveFetch = resolve;
  });
  const fetchMock = mock(async (): Promise<Response> => response);
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  let intervalCalls = 0;
  window.setInterval = ((handler: TimerHandler, timeout?: number): number => {
    intervalCalls++;
    return originalSetInterval(handler, timeout);
  }) as typeof window.setInterval;

  const view = render(
    <>
      <ProviderIcon providerName="hashicorp/aws" />
      <ProviderIcon providerName="hashicorp/aws" />
    </>,
  );

  await waitFor((): void => {
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  expect(intervalCalls).toBe(0);
  if (resolveFetch === undefined) throw new Error("Expected the provider icon request to be pending");
  resolveFetch(
    json({
      data: [{ id: "hashicorp/aws", attributes: { "icon-url": "https://example.com/aws.svg" } }],
    }),
  );

  await waitFor((): void => {
    expect(view.container.querySelectorAll("img")).toHaveLength(2);
  });
});

test("keeps a mounted provider icon subscribed after the fallback timeout", async () => {
  clearProviderIconCacheForTests();
  let resolveFetch: ((response: Response) => void) | undefined;
  const response = new Promise<Response>((resolve): void => {
    resolveFetch = resolve;
  });
  const fetchMock = mock(async (): Promise<Response> => response);
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  let triggerFallback: (() => void) | undefined;
  window.setTimeout = ((handler: TimerHandler, timeout?: number): number => {
    if (timeout === 5000) {
      triggerFallback = (): void => {
        if (typeof handler === "function") handler();
      };
      return 0;
    }
    return originalSetTimeout(handler, timeout);
  }) as typeof window.setTimeout;

  const view = render(<ProviderIcon providerName="hashicorp/aws" fallback={<span>Fallback</span>} />);
  await waitFor((): void => {
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(triggerFallback).toBeTruthy();
  });
  const fallbackTimer = triggerFallback;
  if (fallbackTimer === undefined) throw new Error("Expected the provider icon fallback timer");
  act((): void => {
    fallbackTimer();
  });
  expect(view.getByText("Fallback")).toBeTruthy();

  const resolve = resolveFetch;
  if (resolve === undefined) throw new Error("Expected the provider icon request to be pending");
  resolve(
    json({
      data: [{ id: "hashicorp/aws", attributes: { "icon-url": "https://example.com/aws.svg" } }],
    }),
  );
  await waitFor((): void => {
    expect(view.container.querySelector("img")).toBeTruthy();
  });
});

test("does not poll WorkspaceDetail while hidden and resumes on visibility", async () => {
  let runRequests = 0;
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/organizations/acme/workspaces/production") return json(workspaceDocument());
    if (url === "/api/v2/workspaces/ws-1/runs?page[size]=1") {
      runRequests++;
      return json(runDocument("planning"));
    }
    {
      const phaseLogFallback = anyPhaseLog(url);
      if (phaseLogFallback !== null) return phaseLogFallback;
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;
  setDocumentHidden(true);

  const view = renderWorkspace();
  await waitFor((): void => {
    expect(view.getByRole("heading", { name: "production" })).toBeTruthy();
  });
  expect(runRequests).toBe(0);

  act((): void => {
    setDocumentHidden(false);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await waitFor((): void => {
    expect(runRequests).toBe(1);
  });
  expect(view.getByRole("link", { name: "Regression fixture" })).toBeTruthy();

  act((): void => {
    setDocumentHidden(true);
    document.dispatchEvent(new Event("visibilitychange"));
  });
});

test("stops WorkspaceDetail polling after a terminal run but refreshes on run status events", async () => {
  let runRequests = 0;
  const runResolvers: ((response: Response) => void)[] = [];
  const scheduledDelays: number[] = [];
  let emitRunStatus: ((event: SseEvent) => void) | undefined;
  const streamFactory = (onEvent: (event: SseEvent) => void): EventStreamHandle => {
    emitRunStatus = onEvent;
    return { close: (): void => undefined };
  };
  window.setTimeout = ((handler: TimerHandler, timeout?: number): number => {
    if (timeout === 5000) scheduledDelays.push(timeout);
    return originalSetTimeout(handler, timeout);
  }) as typeof window.setTimeout;
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/organizations/acme/workspaces/production") return json(workspaceDocument());
    if (url === "/api/v2/workspaces/ws-1/runs?page[size]=1") {
      runRequests++;
      return new Promise<Response>((resolve): void => {
        runResolvers.push(resolve);
      });
    }
    {
      const phaseLogFallback = anyPhaseLog(url);
      if (phaseLogFallback !== null) return phaseLogFallback;
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const view = render(
    <EventProvider streamFactory={streamFactory}>
      <MemoryRouter initialEntries={["/app/acme/workspaces/production"]}>
        <Routes>
          <Route path="/app/:orgName/workspaces/:workspaceName" element={<WorkspaceDetail />} />
        </Routes>
      </MemoryRouter>
    </EventProvider>,
  );
  await waitFor((): void => {
    expect(runResolvers).toHaveLength(1);
  });
  const resolveInitial = runResolvers[0];
  if (resolveInitial === undefined) throw new Error("Expected the initial latest-run request");
  act((): void => {
    resolveInitial(json(runDocument("applied")));
  });
  await waitFor((): void => {
    expect(view.getByRole("link", { name: "Regression fixture" })).toBeTruthy();
  });
  expect(runRequests).toBe(1);
  expect(scheduledDelays).toHaveLength(0);
  const liveRegion = view.container.querySelector('[aria-live="polite"]');
  expect(liveRegion?.textContent).toContain("Applied");
  expect(view.queryByText("Workspace readiness")).toBeNull();

  const emit = emitRunStatus;
  if (emit === undefined) throw new Error("Expected the SSE stream to be connected");
  act((): void => {
    emit({
      name: "run.status",
      data: {
        "run-id": "run-2",
        "workspace-id": "ws-1",
        "org-id": "org-1",
        status: "planning",
        at: "2026-09-03T10:00:02.000Z",
      },
    });
    emit({
      name: "run.status",
      data: {
        "run-id": "run-3",
        "workspace-id": "ws-1",
        "org-id": "org-1",
        status: "planning",
        at: "2026-09-03T10:00:03.000Z",
      },
    });
  });
  await waitFor((): void => {
    expect(runRequests).toBe(3);
  });
  const resolveOlder = runResolvers[1];
  const resolveNewest = runResolvers[2];
  if (resolveOlder === undefined || resolveNewest === undefined) {
    throw new Error("Expected both event-triggered latest-run requests");
  }
  act((): void => {
    resolveNewest(json(runDocument("planning")));
    resolveOlder(json(runDocument("errored")));
  });
  await waitFor((): void => {
    expect(view.getByText("Planning")).toBeTruthy();
  });
  expect(view.queryByText("Errored")).toBeNull();
  expect(scheduledDelays).toHaveLength(1);

  act((): void => {
    setDocumentHidden(true);
    document.dispatchEvent(new Event("visibilitychange"));
  });
});

test("announces run status in the RunList live region", async () => {
  globalThis.fetch = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/workspaces/ws-1/runs") {
      return json({
        data: [
          {
            id: "run-1",
            type: "runs",
            attributes: {
              status: "applied",
              message: "Completed fixture",
              "created-at": "2026-09-03T10:00:00.000Z",
            },
          },
        ],
      });
    }
    {
      const phaseLogFallback = anyPhaseLog(url);
      if (phaseLogFallback !== null) return phaseLogFallback;
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as unknown as typeof fetch;

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production/runs"]}>
      <RunList workspaceId="ws-1" orgName="acme" workspaceName="production" canStartRun={false} />
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByText("Applied")).toBeTruthy();
  });
  const liveRegion = view.container.querySelector('[aria-live="polite"]');
  expect(liveRegion?.textContent).toContain("Applied");
  expect(view.queryByText("Workspace readiness")).toBeNull();
  expect(liveRegion?.textContent).toContain("run-1");
  expect(liveRegion?.textContent).toContain("Completed fixture");
});

test("announces the polled database migration phase", async () => {
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({
        data: {
          wizard: {
            id: "migration-1",
            phase: "copying",
            createdAt: "2026-09-03T10:00:00.000Z",
            updatedAt: "2026-09-03T10:00:01.000Z",
            targetUrl: "postgres://internal",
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
  ) as unknown as typeof fetch;

  const view = render(
    <MemoryRouter>
      <AdminDatabaseMigration />
    </MemoryRouter>,
  );
  await waitFor((): void => {
    expect(view.getByText("Copying records")).toBeTruthy();
  });
  const liveRegion = view.container.querySelector('[aria-live="polite"]');
  expect(liveRegion?.textContent).toContain("Copying records");
});

test("removes the abort listener after every explainer retry delay", async () => {
  const controller = new AbortController();
  let removeCount = 0;
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  Object.defineProperty(controller.signal, "removeEventListener", {
    configurable: true,
    value: ((...args: Parameters<AbortSignal["removeEventListener"]>): void => {
      if (args[0] === "abort") removeCount++;
      remove(...args);
    }) as AbortSignal["removeEventListener"],
  });

  await waitForAbortableDelay(controller.signal, 0);
  await waitForAbortableDelay(controller.signal, 0);
  await waitForAbortableDelay(controller.signal, 0);

  expect(removeCount).toBe(3);
});

// Regression: b683822
test.each(["**same**", "`same`", "[same](https://example.test)"])(
  "keeps repeated %s keys stable across edits",
  (token) => {
    const keys = (prefix: string): string[] => {
      const nodes = inlineMarkdown(`${prefix}${token} and ${token}`);
      return Array.isArray(nodes) ? nodes.filter(isValidElement).map((node) => String(node.key)) : [];
    };
    const before = keys("");
    expect(before).toHaveLength(2);
    expect(new Set(before).size).toBe(2);
    for (const key of before) expect(key).toContain("inline:");
    expect(keys("prefix ")).toEqual(before);
  },
);

test("ignores a clipboard completion after PlanOutput unmounts", async () => {
  let resolveWrite: (() => void) | undefined;
  const writeText = mock(
    (): Promise<void> =>
      new Promise<void>((resolve): void => {
        resolveWrite = resolve;
      }),
  );
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({
        terraform_version: "1.11.0",
        format_version: "1.2",
        resource_changes: [],
      }),
  ) as unknown as typeof fetch;
  let resetTimerCalls = 0;
  window.setTimeout = ((handler: TimerHandler, timeout?: number): number => {
    if (timeout === 2_000) resetTimerCalls++;
    return originalSetTimeout(handler, timeout);
  }) as typeof window.setTimeout;

  const view = render(<PlanOutput runId="run-copy-unmount" status="planned" />);
  await waitFor((): void => {
    expect(view.getByRole("button", { name: "Copy plan summary as markdown" })).toBeTruthy();
  });
  fireEvent.click(view.getByRole("button", { name: "Copy plan summary as markdown" }));
  view.unmount();

  if (resolveWrite === undefined) throw new Error("Expected the clipboard request to be pending");
  await act(async (): Promise<void> => {
    resolveWrite?.();
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(resetTimerCalls).toBe(0);
});

test("keeps derived plan and apply output visible across rerenders", async () => {
  const plan: JsonValue = {
    terraform_version: "1.11.0",
    format_version: "1.2",
    resource_changes: [
      {
        address: "aws_instance.web",
        type: "aws_instance",
        change: {
          actions: ["create"],
          before: null,
          after: { id: "i-web" },
        },
      },
    ],
  };
  globalThis.fetch = mock(async (): Promise<Response> => json(plan)) as unknown as typeof fetch;

  const view = render(
    <>
      <PlanOutput runId="run-memo" status="planned" />
      <ApplyOutput runId="run-memo" status="applied" applyStatus="applied" applyLogs="" />
    </>,
  );
  await waitFor((): void => {
    expect(view.getAllByText("aws_instance.web").length).toBeGreaterThanOrEqual(2);
  });

  view.rerender(
    <>
      <PlanOutput runId="run-memo" status="planned" />
      <ApplyOutput runId="run-memo" status="applied" applyStatus="applied" applyLogs="" />
    </>,
  );
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  expect(view.getAllByText("aws_instance.web").length).toBeGreaterThanOrEqual(2);
});
