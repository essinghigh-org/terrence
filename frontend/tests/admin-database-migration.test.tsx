import { afterEach, expect, jest, mock, test } from "bun:test";
import { act, fireEvent, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AdminDatabaseMigration } from "../src/views/AdminDatabaseMigration";
import type { JsonObject, JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;
afterEach(() => {
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
});

function status(phase: string, wizard: JsonObject = {}, flags: JsonObject = {}): Response {
  return Response.json({
    data: {
      wizard:
        phase === "idle"
          ? null
          : {
              id: "mig-1",
              phase,
              canResume: ["interrupted", "aborted", "failed"].includes(phase),
              updatedAt: "2026-09-06T11:05:00.000Z",
              targetMasked: "postgres://db/terrence",
              steps: [],
              verification: null,
              report: null,
              error: null,
              copyProgress: null,
              ...wizard,
            },
      running: ["draining", "copying", "verifying"].includes(phase),
      "source-database": { path: "/data/terrence.db", memory: false },
      "restart-disabled": false,
      "environment-database-url": null,
      ...flags,
    },
  });
}

function migration(...responses: Response[]) {
  const posts: [string, JsonValue][] = [];
  const fetchMock = mock((path: string, init: RequestInit = {}) => {
    if (init.method === "POST") {
      posts.push([path, typeof init.body === "string" ? JSON.parse(init.body) : null]);
    } else if (path !== "/api/v2/admin/db-migration/status") {
      throw new Error(`Unexpected read at ${path}`);
    }
    const response = responses.shift();
    if (!response) throw new Error(`Unexpected request to ${path}`);
    return Promise.resolve(response);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const view = render(
    <MemoryRouter>
      <AdminDatabaseMigration />
    </MemoryRouter>,
  );
  return {
    ...view,
    posts,
    click: (name: string) => fireEvent.click(view.getByRole("button", { name })),
  };
}

const target = "postgres://user:private@db/terrence?sslmode=require";
const attributes = { data: { attributes: { url: target } } };
const compatible = () =>
  Response.json({ data: { ok: true, checks: [{ name: "empty", ok: true, detail: "Target is empty" }] } });

test("a connection error or a changed destination requires a fresh compatibility check before copying", async () => {
  const view = migration(
    status("idle"),
    Response.json({ data: { ok: false, error: "Connection refused" } }),
    compatible(),
    Response.json({ data: { ok: false, checks: [{ name: "empty", ok: false, detail: "Contains existing tables" }] } }),
    compatible(),
    Response.json({ data: {} }, { status: 202 }),
    status("copying", {
      steps: [{ key: "copy", status: "running", detail: null, error: null }],
      copyProgress: { table: "runs", rows: 100, doneTables: 7, totalTables: 45 },
    }),
  );
  const input = await view.findByLabelText("PostgreSQL connection URL");
  expect(input.getAttribute("type")).toBe("password");
  fireEvent.input(input, { target: { value: target } });
  view.click("Test connection");
  await view.findByText("Connection refused");
  view.click("Check compatibility");
  await view.findByRole("button", { name: "Start migration" });

  expect(view.getByText("Copy to db/terrence?")).toBeTruthy();
  expect(view.container.textContent).not.toContain("private");

  const other = target.replace("terrence", "old");
  fireEvent.input(input, { target: { value: other } });
  expect(view.queryByRole("button", { name: "Start migration" })).toBeNull();
  view.click("Check compatibility");
  await view.findByText("Contains existing tables");
  expect(view.queryByRole("button", { name: "Start migration" })).toBeNull();

  fireEvent.input(input, { target: { value: target } });
  view.click("Check compatibility");
  await view.findByRole("button", { name: "Start migration" });
  view.click("Start migration");
  expect((await view.findByRole("progressbar")).getAttribute("value")).toBe("7");
  expect(view.getByText("runs").parentElement?.textContent).toContain("100 rows");
  expect(view.queryByLabelText("PostgreSQL connection URL")).toBeNull();
  expect(view.posts).toEqual([
    ["/api/v2/admin/db-migration/test-connection", attributes],
    ["/api/v2/admin/db-migration/compatibility", attributes],
    ["/api/v2/admin/db-migration/compatibility", { data: { attributes: { url: other } } }],
    ["/api/v2/admin/db-migration/compatibility", attributes],
    ["/api/v2/admin/db-migration/start", attributes],
  ]);
});

test("polling updates the existing live region as a copy moves into verification", async () => {
  jest.useFakeTimers();
  const view = await act(async () => migration(status("copying"), status("verifying"), status("ready_to_switch")));
  const announcement = view.getByText(/Copying records/i).closest('[aria-live="polite"]');
  expect(announcement).not.toBeNull();
  for (const phase of [/verifying/i, /ready to switch/i]) {
    await act(async () => {
      jest.advanceTimersByTime(5_000);
    });
    expect(announcement?.textContent).toMatch(phase);
    expect(announcement?.isConnected).toBe(true);
  }
  expect(view.getByRole("button", { name: "Switch to PostgreSQL" }).hasAttribute("disabled")).toBe(false);
});

test("failed verification shows missing artifacts and row mismatches, then resumes without sending credentials", async () => {
  const view = migration(
    status("failed", {
      error: "Restore the missing files before resuming.",
      verification: [
        {
          table: "configuration_versions",
          sourceCount: 16,
          targetCount: 14,
          countMatch: false,
          digestMatch: false,
          digestSkipped: null,
        },
      ],
      report: {
        triggersSkipped: 0,
        defaultsDropped: [],
        checksSkipped: [],
        indexesSkipped: [],
        fkViolations: [],
        journalMatch: true,
        artifactReferences: [{ table: "configuration_versions", column: "archive_path", checked: 16, unavailable: 2 }],
      },
    }),
    Response.json({ data: {} }, { status: 202 }),
    Response.json({ errors: [{ detail: "Database temporarily unavailable" }] }, { status: 503 }),
    status("ready_to_switch", {}, { "environment-database-url": "DATABASE_URL overrides the boot configuration." }),
  );
  await view.findByText("configuration_versions.archive_path");
  expect(view.getByText(/2 unavailable/)).toBeTruthy();
  expect(view.getByText("14 (mismatch)")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Switch to PostgreSQL" })).toBeNull();
  view.click("Resume migration");
  await view.findByRole("button", { name: "Retry" });
  expect(view.getByRole("button", { name: "Resume migration" }).hasAttribute("disabled")).toBe(true);
  view.click("Retry");
  const blocked = await view.findByRole("button", { name: "Switch to PostgreSQL" });
  expect(blocked.hasAttribute("disabled")).toBe(true);
  expect(view.getByText(/DATABASE_URL overrides/)).toBeTruthy();
  fireEvent.click(blocked);
  expect(view.posts).toEqual([["/api/v2/admin/db-migration/start", null]]);
});

test("abandoning an interrupted copy lets the operator choose an empty target", async () => {
  const view = migration(
    status("interrupted"),
    Response.json({}),
    status("aborted"),
    compatible(),
    Response.json({ data: {} }, { status: 202 }),
    status("copying"),
  );
  await view.findByRole("button", { name: "Resume migration" });
  view.click("Cancel migration");
  await view.findByRole("button", { name: "Use a different target" });
  view.click("Use a different target");
  const replacement = target.replace("db/", "other-db/");
  fireEvent.input(view.getByLabelText("PostgreSQL connection URL"), { target: { value: replacement } });
  view.click("Check compatibility");
  await view.findByRole("button", { name: "Start migration" });
  view.click("Start migration");
  await view.findByText("Copying records");
  expect(view.posts).toEqual([
    ["/api/v2/admin/db-migration/cancel", null],
    ["/api/v2/admin/db-migration/compatibility", { data: { attributes: { url: replacement } } }],
    ["/api/v2/admin/db-migration/start", { data: { attributes: { url: replacement } } }],
  ]);
});

test("switch writes the boot configuration, then restart is a separate action until PostgreSQL is active", async () => {
  const view = migration(
    status("ready_to_switch"),
    Response.json({ data: {} }),
    status("switched"),
    Response.json({ data: { restartScheduled: true } }),
    status("switched", {}, { "source-database": null }),
  );
  await view.findByRole("button", { name: "Switch to PostgreSQL" });
  view.click("Switch to PostgreSQL");
  await view.findByRole("button", { name: "Restart process" });
  expect(view.getByText("/data/terrence.db")).toBeTruthy();
  expect(view.posts).toEqual([["/api/v2/admin/db-migration/switch", null]]);
  view.click("Restart process");
  await view.findByText("PostgreSQL is active");
  expect(view.queryByText(/Waiting for PostgreSQL/)).toBeNull();
  expect(view.queryByRole("button", { name: "Restart process" })).toBeNull();
  expect(view.posts.at(-1)).toEqual(["/api/v2/admin/db-migration/restart", null]);
});

test("manual restart mode prevents the browser from requesting a restart", async () => {
  const view = migration(status("switched", {}, { "restart-disabled": true }));
  const restart = await view.findByRole("button", { name: "Restart process" });
  expect(restart.hasAttribute("disabled")).toBe(true);
  expect(view.getByText(/Restart the process manually/)).toBeTruthy();
  fireEvent.click(restart);
  expect(view.posts).toEqual([]);
});

test("a changed source blocks the switch and leaves the operator a path to a fresh copy", async () => {
  const detail = "The copy no longer matches runs. Cancel and copy into an empty database before switching.";
  const view = migration(
    status("ready_to_switch"),
    Response.json({ errors: [{ title: "Migration Conflict", detail }] }, { status: 409 }),
    status("ready_to_switch"),
    Response.json({}),
    status("aborted"),
  );
  await view.findByRole("button", { name: "Switch to PostgreSQL" });
  view.click("Switch to PostgreSQL");
  expect((await view.findByRole("alert")).textContent).toContain(detail);
  expect(view.queryByRole("button", { name: "Restart process" })).toBeNull();
  view.click("Cancel migration");
  await view.findByRole("button", { name: "Use a different target" });
  expect(view.posts).toEqual([
    ["/api/v2/admin/db-migration/switch", null],
    ["/api/v2/admin/db-migration/cancel", null],
  ]);
});
