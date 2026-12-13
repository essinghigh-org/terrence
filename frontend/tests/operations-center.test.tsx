import { afterEach, expect, jest, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { AdminOperationsCenter } from "../src/views/AdminOperationsCenter";
import { formatDateTime } from "../src/lib/utils";

const originalFetch = globalThis.fetch;

function requestBodyText(body: BodyInit | null | undefined): string {
  if (typeof body === "string") return body;
  throw new Error("Expected a JSON string request body");
}
const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/vnd.api+json" } });
const resource = (id: string, attributes: Record<string, unknown>) => ({ id, type: "evidence", attributes });
const urlOf = (input: string | URL | Request): string =>
  typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
const operation = (status = "unknown") => ({
  data: resource("operations-center", {
    "rehearsal-max-age-days": 30,
    "checked-at": "2026-09-19T12:00:00Z",
    "local-node-id": "node-1",
    nodes: [],
    backup: { status, "last-verified-restore-at": null },
  }),
});
const show = (tab = "overview", siteAdmin = true) =>
  render(
    <MemoryRouter initialEntries={[`/app/admin/operations?tab=${tab}`]}>
      <Routes>
        <Route element={<Outlet context={{ accountLoaded: true, siteAdmin }} />}>
          <Route path="/app/admin/operations" element={<AdminOperationsCenter />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

test("the operations center does not fetch privileged endpoints for a non-admin", async () => {
  const fetcher = mock(async () => json({}));
  globalThis.fetch = fetcher as unknown as typeof fetch;
  const view = show("overview", false);
  expect(view.getByText("Site-administrator access is required.")).toBeTruthy();
  expect(fetcher).not.toHaveBeenCalled();
});

test("the schedule distinguishes open, closed, malformed, unrestricted and unknown windows", async () => {
  const nextEligibleAt = "2026-09-21T09:00:00Z";
  const settings = { enabled: true, windows: [{ days: [1] }] };
  const cases = [
    [{ ...settings, active: true }, "An apply window is open."],
    [{ ...settings, active: false, nextEligibleAt }, formatDateTime(nextEligibleAt)],
    [{ ...settings, active: false, nextEligibleAt: null }, "Check the schedule. No upcoming window was found."],
    [{ ...settings, enabled: false }, "No time restrictions on applies."],
    [{ enabled: true, windows: [] }, "No time restrictions on applies."],
    [{ windows: [] }, "Apply window unknown."],
    [settings, "Apply window unknown."],
  ] as const;
  for (const [schedule, expected] of cases) {
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = urlOf(input);
      if (url.endsWith("/admin/system-info")) return json({ data: {} });
      if (url.endsWith("/admin/operations-center")) return json(operation());
      if (url.endsWith("/admin/maintenance-windows/preview")) return json({ data: resource("windows", schedule) });
      throw new Error(url);
    }) as unknown as typeof fetch;
    const view = show();
    expect(await view.findByText(expected)).toBeTruthy();
    view.unmount();
  }
});

test("opening a completed rehearsal loads the summary once and keeps unchanged settings read-only", async () => {
  const requests: string[] = [];
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = urlOf(input);
    requests.push(url);
    if (url.endsWith("/admin/operations-center")) return json(operation("current"));
    if (url.endsWith("/admin/backups/restore-rehearsals/finished"))
      return json({ data: resource("finished", { status: "done" }) });
    throw new Error(url);
  }) as unknown as typeof fetch;
  const view = show("backups&rehearsal=finished");
  expect(await view.findByText("done")).toBeTruthy();
  const save = view.getByRole("button", { name: "Save threshold" });
  expect(save.hasAttribute("disabled")).toBe(true);
  const days = view.getByLabelText("Warn after (days)");
  for (const value of ["0", "30", "1.5", "3651", ""]) {
    fireEvent.input(days, { target: { value } });
    expect(save.hasAttribute("disabled")).toBe(true);
  }
  fireEvent.input(days, { target: { value: "1" } });
  expect(save.hasAttribute("disabled")).toBe(false);
  expect(requests.filter((url) => url.endsWith("/admin/operations-center"))).toHaveLength(1);
});

test("runtime errors stay local and recovery is shown as unknown rather than healthy", async () => {
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = urlOf(input);
    if (url.endsWith("/admin/system-info")) return json({ errors: [{ detail: "Database unavailable" }] }, 503);
    if (url.endsWith("/admin/operations-center")) return json(operation());
    if (url.includes("maintenance-windows/preview"))
      return json({ data: resource("windows", { enabled: false, windows: [] }) });
    throw new Error(url);
  }) as unknown as typeof fetch;
  const view = show();
  await waitFor(() => {
    expect(view.getByText("Database unavailable")).toBeTruthy();
  });
  expect(view.getByText("unknown")).toBeTruthy();
  expect(view.getByText(/No node heartbeats recorded/)).toBeTruthy();
  expect(view.getByText("Edit maintenance windows")).toBeTruthy();
});

test("backup verification only starts after the user confirms a source copy", async () => {
  const writes: { url: string; body: { data: { attributes: Record<string, unknown> } } }[] = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = urlOf(input);
    if (url.endsWith("/admin/operations-center")) return json(operation());
    if (init?.method === "POST") {
      writes.push({ url, body: JSON.parse(requestBodyText(init.body)) });
      return json({
        data: resource("verification", {
          passed: true,
          checks: [{ code: "database-integrity", status: "pass", detail: "Verified copy" }],
        }),
      });
    }
    throw new Error(url);
  }) as unknown as typeof fetch;
  const view = show("backups");
  await waitFor(() => {
    expect(view.getByText(/No successful restore rehearsal/)).toBeTruthy();
  });
  expect(writes).toHaveLength(0);
  fireEvent.input(view.getByLabelText("Backup path"), { target: { value: "/backups/copy" } });
  const postgresUrl = "postgresql://operator:fixture-password@restore/terrence_rehearsal";
  const targetInput = view.getByLabelText(/Isolated PostgreSQL target URL/);
  expect(targetInput.getAttribute("type")).toBe("password");
  fireEvent.input(targetInput, { target: { value: postgresUrl } });
  fireEvent.click(view.getByRole("button", { name: "Verify integrity" }));
  expect(writes).toHaveLength(0);
  const confirm = view.getByRole("button", { name: "Continue" });
  expect(confirm.hasAttribute("disabled")).toBe(true);
  fireEvent.click(view.getByLabelText(/This is an operator-created/));
  fireEvent.click(confirm);
  await waitFor(() => {
    expect(view.getByText("Verified copy")).toBeTruthy();
  });
  expect(writes).toHaveLength(1);
  expect(writes[0]?.url).toBe("/api/v2/admin/backups/integrity-checks");
  expect(writes[0]?.body.data.attributes["backup-path"]).toBe("/backups/copy");
  expect(writes[0]?.body.data.attributes["postgres-target-url"]).toBe(postgresUrl);
});

test("a new restore refreshes its summary once without losing an unsaved warning threshold", async () => {
  let reads = 0;
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = urlOf(input);
    if (url.endsWith("/admin/operations-center")) {
      reads++;
      return json(operation(reads === 1 ? "unknown" : "current"));
    }
    if (init?.method === "POST" && url.endsWith("/admin/backups/restore-rehearsals"))
      return json({ data: { ...resource("job", { status: "running" }), type: "backup-restore-rehearsals" } }, 202);
    if (url.endsWith("/admin/backups/restore-rehearsals/job"))
      return json({ data: resource("job", { status: "done" }) });
    throw new Error(url);
  }) as unknown as typeof fetch;
  const view = show("backups");
  fireEvent.input(await view.findByLabelText("Warn after (days)"), { target: { value: "14" } });
  fireEvent.input(view.getByLabelText("Backup path"), { target: { value: "/backups/fixture" } });
  fireEvent.click(view.getByRole("button", { name: "Rehearse restore" }));
  fireEvent.click(view.getByLabelText(/This is an operator-created/));
  fireEvent.click(view.getByRole("button", { name: "Continue" }));
  expect(await view.findByText("current")).toBeTruthy();
  expect(view.getByLabelText("Warn after (days)").getAttribute("value")).toBe("14");
  expect(reads).toBe(2);
});

test("webhook delivery paging and retries use fixed application endpoints", async () => {
  const requests: string[] = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = urlOf(input);
    requests.push(`${init?.method ?? "GET"} ${url}`);
    if (url.endsWith("/actions/retry")) return json({ data: resource("failed-job", { status: "pending" }) });
    if (url.includes("webhook-deliveries?"))
      return json({
        data: [
          resource("failed-job", {
            status: "failed",
            repository: "org/repo",
            provider: "github",
            "event-name": "push",
            attempts: 2,
          }),
          resource("done-job", { status: "processed", repository: "org/other", provider: "github" }),
        ],
        meta: { pagination: { "current-page": 1, "total-pages": 2, "total-count": 22 } },
      });
    throw new Error(url);
  }) as unknown as typeof fetch;
  const view = show("webhooks");
  await waitFor(() => {
    expect(view.getByText("org/repo")).toBeTruthy();
  });
  expect(view.getAllByRole("button", { name: "Retry" })).toHaveLength(1);
  fireEvent.click(view.getByRole("button", { name: "Retry" }));
  expect(requests.some((item) => item.startsWith("POST"))).toBe(false);
  fireEvent.click(view.getByRole("button", { name: "Retry delivery" }));
  await waitFor(() => {
    expect(requests.some((item) => item === "POST /api/v2/admin/webhook-deliveries/failed-job/actions/retry")).toBe(
      true,
    );
  });
  await waitFor(() => {
    expect(view.getByRole("button", { name: "Next" }).hasAttribute("disabled")).toBe(false);
  });
  fireEvent.click(view.getByRole("button", { name: "Next" }));
  await waitFor(() => {
    expect(requests.some((item) => item.includes("page[number]=2"))).toBe(true);
  });
});

test("delivery details open in a dialog and mount redacted payloads only while expanded", async () => {
  const requests: string[] = [];
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = urlOf(input);
    requests.push(url);
    if (url.includes("/admin/webhook-deliveries?")) return json({ data: [resource("evt-1", { status: "processed" })] });
    if (url.endsWith("/admin/webhook-deliveries/evt-1"))
      return json({
        data: resource("evt-1", {
          repository: "lab/garden",
          "redacted-payload": { ref: "refs/heads/example" },
        }),
      });
    throw new Error(url);
  }) as unknown as typeof fetch;
  const view = show("webhooks");
  const inspect = await view.findByRole("button", { name: "Inspect" });
  expect(requests).toHaveLength(1);
  fireEvent.click(inspect);
  expect(await view.findByRole("dialog", { name: "Delivery details" })).toBeTruthy();
  expect(await view.findByText("lab/garden")).toBeTruthy();
  const summary = view.getByText("Inspect redacted delivery");
  expect(view.queryByText(/refs\/heads\/example/)).toBeNull();
  fireEvent.click(summary);
  expect(await view.findByText(/refs\/heads\/example/)).toBeTruthy();
  fireEvent.click(summary);
  await waitFor(() => {
    expect(view.queryByText(/refs\/heads\/example/)).toBeNull();
  });
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  await waitFor(() => {
    expect(view.queryByRole("dialog")).toBeNull();
  });
  expect(requests).toHaveLength(2);
});

test("support bundle actions never require or call the separate System API", async () => {
  const requests: string[] = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = urlOf(input);
    requests.push(`${init?.method ?? "GET"} ${url}`);
    if (init?.method === "POST")
      return json({ data: resource("support-1", { status: "finished", nodes: [{ node: "local" }] }) }, 202);
    return json({ data: [] });
  }) as unknown as typeof fetch;
  const view = show("support");
  await waitFor(() => {
    expect(view.getByText("No retained support bundles.")).toBeTruthy();
  });
  fireEvent.click(view.getByRole("button", { name: "Generate local bundle" }));
  expect(requests.filter((item) => item.startsWith("POST"))).toHaveLength(0);
  fireEvent.click(view.getByRole("button", { name: "Generate bundle" }));
  await waitFor(() => {
    expect(requests).toContain("POST /api/v2/admin/support-bundles");
  });
  expect(requests.every((item) => !item.includes("/api/v1/"))).toBe(true);
});

test("generating a support bundle from a later page returns to the new archive", async () => {
  const requests: string[] = [];
  let created = false;
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = urlOf(input);
    requests.push(`${init?.method ?? "GET"} ${url}`);
    if (init?.method === "POST") {
      created = true;
      return json({ data: resource("new-archive", { status: "generating" }) }, 202);
    }
    const page = url.includes("page[number]=2") ? 2 : 1;
    const id = page === 2 ? "oldest-archive" : created ? "new-archive" : "previous-archive";
    return json({
      data: [resource(id, { status: "finished" })],
      meta: { pagination: { current_page: page, total_pages: 2, total_count: created ? 22 : 21 } },
    });
  }) as unknown as typeof fetch;
  const view = show("support");
  fireEvent.click(await view.findByRole("button", { name: "Next" }));
  expect(await view.findByText("oldest-archive")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Generate local bundle" }));
  fireEvent.click(view.getByRole("button", { name: "Generate bundle" }));
  expect(await view.findByText("new-archive")).toBeTruthy();
  expect(requests).toHaveLength(4);
  expect(requests.at(-1)).toContain("page[number]=1");
});

test("background jobs pause polling in hidden tabs and stop after completion", async () => {
  const visibility = (hidden: boolean): void => {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    document.dispatchEvent(new window.Event("visibilitychange"));
  };
  const advance = async (ms: number): Promise<void> => {
    await act(async (): Promise<void> => {
      jest.advanceTimersByTime(ms);
      await Promise.resolve();
    });
  };
  jest.useFakeTimers();
  try {
    for (const tab of ["support", "backups&rehearsal=job"]) {
      let reads = 0;
      globalThis.fetch = mock(async (input: string | URL | Request) => {
        const url = urlOf(input);
        if (url.endsWith("/admin/operations-center")) return json(operation());
        reads++;
        if (url.endsWith("/admin/backups/restore-rehearsals/job"))
          return json({ data: resource("job", { status: reads === 1 ? "running" : "done" }) });
        if (url.includes("/admin/support-bundles?"))
          return json({ data: [resource("bundle", { status: reads === 1 ? "generating" : "finished" })] });
        throw new Error(url);
      }) as unknown as typeof fetch;
      const view = show(tab);
      await advance(0);
      visibility(true);
      await advance(60_000);
      expect(reads).toBe(1);
      visibility(false);
      await advance(2500);
      expect(reads).toBe(2);
      await advance(60_000);
      expect(reads).toBe(2);
      view.unmount();
    }
  } finally {
    jest.useRealTimers();
    visibility(false);
  }
});
