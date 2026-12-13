import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";

import { AdminDashboard } from "../src/views/AdminDashboard";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;
const json = (data: JsonValue): Response =>
  new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/vnd.api+json" },
  });
const urlOf = (input: string | URL | Request): string =>
  isString(input) ? input : input instanceof URL ? input.toString() : input.url;

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

test("renders and invokes only the advertised admin run actions", async () => {
  const fetchMock = mock(async (input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    if (url === "/api/v2/admin/users") return json({ data: [] });
    if (url === "/api/v2/admin/runs") {
      return json({
        data: [
          {
            id: "run-cancel",
            attributes: {
              status: "planning",
              message: "Cancel only",
              actions: { "is-cancelable": true, "is-force-cancelable": false },
            },
          },
          {
            id: "run-force",
            attributes: {
              status: "applying",
              message: "Force only",
              actions: { "is-cancelable": false, "is-force-cancelable": true },
            },
          },
        ],
      });
    }
    if (
      url === "/api/v2/admin/runs/run-cancel/actions/cancel" ||
      url === "/api/v2/admin/runs/run-force/actions/force-cancel"
    )
      return json({ data: {} });
    throw new Error(`Unexpected request: ${url}`);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(
    <MemoryRouter initialEntries={["/admin/runs"]}>
      <Routes>
        <Route element={<Outlet context={{ accountLoaded: true, siteAdmin: true }} />}>
          <Route path="/admin" element={<AdminDashboard section="security" />} />
          <Route path="/admin/runs" element={<AdminDashboard section="runs" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

  // SAFETY: closest() resolves to the row element that contains the queried text.
  const cancelRow = await waitFor((): HTMLElement => view.getByText("Cancel only").closest("tr") as HTMLElement);
  // SAFETY: closest() resolves to the row element that contains the queried text.
  const forceRow = view.getByText("Force only").closest("tr") as HTMLElement;
  expect(within(cancelRow).getByRole("button", { name: "Cancel" })).toBeTruthy();
  expect(within(cancelRow).queryByRole("button", { name: "Force Cancel" })).toBeNull();
  expect(within(forceRow).queryByRole("button", { name: "Cancel" })).toBeNull();
  expect(within(forceRow).getByRole("button", { name: "Force Cancel" })).toBeTruthy();

  fireEvent.click(within(cancelRow).getByRole("button", { name: "Cancel" }));
  const dialog = within(view.getByRole("dialog", { name: "Cancel run?" }));
  expect(dialog.getByText("run-cancel")).toBeTruthy();
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBeFalse();
  await act(async (): Promise<void> => {
    fireEvent.click(dialog.getByRole("button", { name: "Cancel run" }));
  });
  const forceAfterRefresh = (await view.findByText("Force only")).closest("tr");
  if (forceAfterRefresh === null) throw new Error("Missing force-cancel row");
  fireEvent.click(within(forceAfterRefresh).getByRole("button", { name: "Force Cancel" }));
  const forceDialog = within(view.getByRole("dialog", { name: "Force cancel run?" }));
  expect(forceDialog.getByText("run-force")).toBeTruthy();
  await act(async (): Promise<void> => {
    fireEvent.click(forceDialog.getByRole("button", { name: "Force cancel" }));
  });

  await waitFor((): void => {
    expect(
      fetchMock.mock.calls.some(
        ([input, init]): boolean =>
          urlOf(input) === "/api/v2/admin/runs/run-cancel/actions/cancel" && init?.method === "POST",
      ),
    ).toBeTrue();
    expect(
      fetchMock.mock.calls.some(
        ([input, init]): boolean =>
          urlOf(input) === "/api/v2/admin/runs/run-force/actions/force-cancel" && init?.method === "POST",
      ),
    ).toBeTrue();
  });
});

test("destructive confirmations name the exact user and version (kanban 25.5)", async () => {
  const deleted: string[] = [];
  const fetchMock = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    if (url === "/api/v2/admin/users") {
      return json({
        data: [
          { id: "user-henry", attributes: { username: "henry.essing", email: "henry@essinghigh.dev" } },
          { id: "user-ops", attributes: { username: "ops-bot", email: "bot@essinghigh.dev" } },
        ],
      });
    }
    if (url === "/api/v2/admin/terraform-versions") {
      return json({
        data: [{ id: "tv-1110", attributes: { version: "1.11.0", url: "https://example.test/1.11.0" } }],
      });
    }
    if (url === "/api/v2/admin/users/user-henry" && init?.method === "DELETE") {
      deleted.push("user");
      return json({ data: {} });
    }
    if (url === "/api/v2/admin/terraform-versions/tv-1110" && init?.method === "DELETE") {
      deleted.push("version");
      return json({ data: {} });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(
    <MemoryRouter initialEntries={["/admin/users"]}>
      <Routes>
        <Route element={<Outlet context={{ accountLoaded: true, siteAdmin: true }} />}>
          <Route path="/admin/users" element={<AdminDashboard section="users" />} />
          <Route path="/admin/versions" element={<AdminDashboard section="versions" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByText("henry.essing")).toBeTruthy();
  });
  // SAFETY: closest() resolves to the row element that contains the queried text.
  const henryRow = view.getByText("henry.essing").closest("tr") as HTMLElement;
  fireEvent.click(within(henryRow).getByRole("button", { name: "More actions for henry.essing" }));
  fireEvent.click(await view.findByRole("menuitem", { name: "Delete user" }));

  const userDialog = view.getByRole("dialog");
  expect(within(userDialog).getByText(/Permanently delete user "henry\.essing"\?/)).toBeTruthy();
  expect(within(userDialog).getByText(/cannot be undone/)).toBeTruthy();
  fireEvent.input(within(userDialog).getByRole("textbox"), { target: { value: "henry.essing" } });
  fireEvent.click(within(userDialog).getByRole("button", { name: "Delete User" }));
  await waitFor((): void => {
    expect(deleted).toContain("user");
  });

  // Same flow for registered Terraform versions (separate section route).
  const versionsView = render(
    <MemoryRouter initialEntries={["/admin/versions"]}>
      <Routes>
        <Route element={<Outlet context={{ accountLoaded: true, siteAdmin: true }} />}>
          <Route path="/admin/versions" element={<AdminDashboard section="versions" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  await waitFor((): void => {
    expect(versionsView.getByText("1.11.0")).toBeTruthy();
  });
  // SAFETY: closest() resolves to the row element that contains the queried text.
  const versionRow = versionsView.getByText("1.11.0").closest("tr") as HTMLElement;
  fireEvent.click(within(versionRow).getByRole("button", { name: "Delete version" }));

  const versionDialog = versionsView.getByRole("dialog", { name: "Delete Terraform Version" });
  expect(within(versionDialog).getByText(/Permanently delete version "1\.11\.0"/)).toBeTruthy();
  expect(within(versionDialog).getByText(/cannot be undone/)).toBeTruthy();
  fireEvent.input(within(versionDialog).getByRole("textbox"), { target: { value: "1.11.0" } });
  fireEvent.click(within(versionDialog).getByRole("button", { name: "Delete Version" }));
  await waitFor((): void => {
    expect(deleted).toContain("version");
  });
});

test("runs tab surfaces live concurrency, executing, and queued counts", async () => {
  const fetchMock = mock(async (input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    if (url === "/api/v2/admin/runs") return json({ data: [] });
    if (url === "/api/v2/admin/system-info?view=worker") {
      return json({ data: { worker: { "run-concurrency-limit": 5, "local-runs-executing": 2, "runs-queued": 3 } } });
    }
    throw new Error("Unexpected request: " + url);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(
    <MemoryRouter initialEntries={["/admin/runs"]}>
      <Routes>
        <Route element={<Outlet context={{ accountLoaded: true, siteAdmin: true }} />}>
          <Route path="/admin/runs" element={<AdminDashboard section="runs" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByText(/Concurrency limit 5/)).toBeTruthy();
  });
  expect(view.getByText(/2 executing/)).toBeTruthy();
  expect(view.getByText(/3 queued/)).toBeTruthy();
});

test("searches across account pages, ignores superseded results and keeps the search field mounted", async (): Promise<void> => {
  const requests: string[] = [];
  let resolveSlow!: (response: Response) => void;
  const slow = new Promise<Response>((resolve): void => {
    resolveSlow = resolve;
  });
  const fetchMock = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(urlOf(input), "http://terrence.test");
    const query = url.searchParams.get("q") ?? "";
    const page = url.searchParams.get("page[number]") ?? "1";
    requests.push(`${page}/${query}`);
    if (query === "slow") return slow;
    return json({
      data: [{ id: "user", attributes: { username: query === "" ? `page-${page}` : "match" } }],
      meta: { pagination: { "total-count": query === "" ? 21 : 1, "total-pages": query === "" ? 2 : 1 } },
    });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const view = render(
    <MemoryRouter initialEntries={["/admin/users"]}>
      <Routes>
        <Route element={<Outlet context={{ accountLoaded: true, siteAdmin: true }} />}>
          <Route path="/admin/users" element={<AdminDashboard section="users" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  expect(await view.findByText("page-1")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Next" }));
  expect(await view.findByText("page-2")).toBeTruthy();
  const search = view.getByRole("searchbox", { name: "Search users" });
  search.focus();
  fireEvent.input(search, { target: { value: "slow" } });
  await waitFor((): void => {
    expect(requests).toContain("1/slow");
  });
  fireEvent.input(search, { target: { value: "a+b@example.test" } });
  expect(await view.findByText("match")).toBeTruthy();
  await act(async (): Promise<void> => {
    resolveSlow(json({ data: [{ id: "stale", attributes: { username: "stale" } }] }));
  });
  expect(view.queryByText("stale")).toBeNull();
  expect(requests).toEqual(["1/", "2/", "1/slow", "1/a+b@example.test"]);
  expect(document.activeElement).toBe(search);
  expect(view.queryByRole("button", { name: "Next" })).toBeNull();
});

test("a failed overview never looks like disabled controls and can retry", async (): Promise<void> => {
  let failed = true;
  const fetchMock = mock(
    async (): Promise<Response> =>
      failed
        ? new Response(JSON.stringify({ errors: [{ detail: "Read failed" }] }), {
            status: 500,
            headers: { "content-type": "application/json" },
          })
        : json({
            data: {
              accounts: { total: 1, admins: 1, suspended: 0 },
              events: [],
              database: null,
              sandbox: {
                enabled: true,
                available: true,
                reason: null,
                "extra-rw-allowed": false,
                "net-policy": "deny",
              },
              signIn: { local: true, saml: false, ldap: false, oidc: false, signup: false },
            },
          }),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const view = render(
    <MemoryRouter initialEntries={["/admin"]}>
      <Routes>
        <Route element={<Outlet context={{ accountLoaded: true, siteAdmin: true }} />}>
          <Route path="/admin" element={<AdminDashboard section="security" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  expect(await view.findByRole("alert")).toBeTruthy();
  expect(view.queryByText("Disabled")).toBeNull();
  expect(view.queryByText("No recent events returned")).toBeNull();
  failed = false;
  fireEvent.click(view.getByRole("button", { name: "Retry" }));
  expect(await view.findByText("No recent events returned")).toBeTruthy();
  expect(view.getByText(/Storage metrics are unavailable/)).toBeTruthy();
  expect(view.getByText("Deny (TCP bind/connect only)")).toBeTruthy();
});
