import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { RunDetail } from "../src/views/RunDetail";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";
import { anyPhaseLog } from "./support/run-log-fixture";

const originalFetch = globalThis.fetch;
const originalCreateObjectURL = URL.createObjectURL.bind(URL);
const originalRevokeObjectURL = URL.revokeObjectURL.bind(URL);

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

function runFixture(runId: string, extraAttributes: Record<string, JsonValue> = {}): JsonValue {
  return {
    data: {
      id: runId,
      type: "runs",
      attributes: {
        message: "Recovery run",
        status: "errored",
        actions: {
          "is-confirmable": false,
          "is-discardable": false,
          "is-cancelable": false,
          "is-force-cancelable": false,
        },
        permissions: {
          "can-apply": false,
          "can-discard": false,
          "can-cancel": false,
          "can-comment": true,
        },
        "created-at": "2026-07-29T09:00:00.000Z",
        "status-timestamps": { "applying-at": "2026-07-29T09:05:00.000Z" },
        ...extraAttributes,
      },
      relationships: {
        workspace: { data: { id: "ws-1", type: "workspaces" } },
      },
    },
  };
}

function recoveryReviewFixture(runId: string, promoted = false): JsonValue {
  return {
    data: {
      id: runId,
      type: "recovery-reviews",
      attributes: {
        capture: { status: "candidate", "marker-present": true, "manifest-present": true },
        "candidate-state": {
          serial: 7,
          lineage: "lineage",
          digest: "a".repeat(64),
          size: 128,
          terraformVersion: "1.9.3",
          representation: "terraform-v4",
        },
        "last-committed-state": {
          serial: 6,
          lineage: "lineage",
          digest: "b".repeat(64),
          size: 120,
          terraformVersion: "1.9.3",
          representation: "terraform-v4",
        },
        checks: [
          { id: "capture-complete", status: "pass", detail: "The durable capture marker is present." },
          {
            id: "candidate-parse",
            status: "pass",
            detail: "The captured state is a supported Terraform state document.",
          },
          { id: "digest", status: "pass", detail: "The captured bytes match their recorded SHA-256 digest." },
          { id: "lineage", status: "pass", detail: "The candidate lineage matches the latest committed state." },
          { id: "serial", status: "pass", detail: "The candidate serial is compatible with the current history." },
          { id: "owner-terminated", status: "pass", detail: "Execution owners are stopped." },
          { id: "workspace-lock", status: "pass", detail: "The workspace lock is held by this caller." },
          { id: "state-write", status: "pass", detail: "The caller has state-write permission." },
        ],
        "execution-owner": { terminated: true },
        promotion: { allowed: true, "already-promoted": promoted, blockers: [] },
        "relevant-logs": [],
      },
    },
  };
}

function installFetch(
  runId: string,
  run: JsonValue,
  extra: (url: string, init?: RequestInit) => Response | null,
  seen: string[],
): void {
  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    const method = init?.method ?? "GET";
    if (method === "POST") seen.push(`POST ${url}`);
    if (method === "GET") seen.push(`GET ${url}`);
    const handled = extra(url, init);
    if (handled !== null) return handled;
    if (url === `/api/v2/runs/${runId}`) return json(run);
    if (url === `/api/v2/runs/${runId}/recovery`) return json(recoveryReviewFixture(runId));
    if (url === `/api/v2/runs/${runId}/plan`) return json({ data: { attributes: { status: "finished" } } });
    if (url === `/api/v2/applies/apply-${runId}`) return json({ data: { attributes: { status: "errored" } } });
    const phaseLog = anyPhaseLog(url);
    if (phaseLog !== null) return phaseLog;
    if (url.endsWith("/json-output")) return json({ resource_changes: [] });
    if (url.endsWith("/cost-estimate")) return json({ data: null });
    return json({ data: [] });
  };
  globalThis.fetch = Object.assign(handler, originalFetch);
}

function renderDetail(runId: string): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={[`/app/acme/workspaces/production/runs/${runId}`]}>
      <Routes>
        <Route path="/app/:orgName/workspaces/:workspaceName/runs/:runId" element={<RunDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
});

test("a failed run without captured state offers no recovery actions or review request", async () => {
  const seen: string[] = [];
  installFetch("run-plain", runFixture("run-plain"), () => null, seen);
  const view = renderDetail("run-plain");
  await view.findByRole("heading", { name: "Recovery run" });
  expect(view.queryByText("Recovery state available")).toBeNull();
  expect(view.queryByRole("button", { name: "Download recovery state" })).toBeNull();
  expect(view.queryByRole("button", { name: "Recover into new state version" })).toBeNull();
  expect(seen).not.toContain("GET /api/v2/runs/run-plain/recovery");
});

test("recovery refreshes the review and acknowledges a promoted state version", async () => {
  const seen: string[] = [];
  let promoted = false;
  installFetch(
    "run-rec",
    runFixture("run-rec", { "has-recovery-state": true }),
    (url) => {
      if (url === "/api/v2/runs/run-rec/actions/recover-state") {
        promoted = true;
        return json({ data: { id: "sv-1", type: "state-versions" } }, 201);
      }
      if (url === "/api/v2/runs/run-rec/recovery") return json(recoveryReviewFixture("run-rec", promoted));
      return null;
    },
    seen,
  );
  const view = renderDetail("run-rec");
  await view.findByText("Ready");
  fireEvent.click(view.getByRole("button", { name: "Recover into new state version" }));
  expect(await view.findByText("Promoted")).toBeTruthy();
  expect(view.getByRole("button", { name: "Recover again (idempotent)" })).toBeTruthy();
  expect(seen.filter((request) => request.includes("/recover"))).toEqual([
    "GET /api/v2/runs/run-rec/recovery",
    "POST /api/v2/runs/run-rec/actions/recover-state",
    "GET /api/v2/runs/run-rec/recovery",
  ]);
});

test("client-encrypted recovery remains downloadable but cannot be promoted", async () => {
  const seen: string[] = [];
  installFetch(
    "run-encrypted",
    runFixture("run-encrypted", {
      "has-recovery-state": true,
      "recovery-state-format-supported": false,
      "recovery-state-unavailable-reason": "Client-encrypted state requires its original keys and cannot be promoted.",
    }),
    () => null,
    seen,
  );
  const view = renderDetail("run-encrypted");
  await view.findByText("Recovery state available");
  await view.findByText("Blocked");
  const recover = view.getByRole("button", { name: "Recover into new state version" });
  expect(recover.hasAttribute("disabled")).toBe(true);
  expect(view.getByRole("button", { name: "Download recovery state" }).hasAttribute("disabled")).toBe(false);
  expect(view.getByText(/Client-encrypted state requires its original keys/)).toBeTruthy();
  fireEvent.click(recover);
  expect(seen.some((entry) => entry.startsWith("POST"))).toBe(false);
});

test("recover explains the workspace lock requirement on conflict", async () => {
  const seen: string[] = [];
  installFetch(
    "run-rec",
    runFixture("run-rec", { "has-recovery-state": true }),
    (url) => {
      if (url === "/api/v2/runs/run-rec/actions/recover-state") {
        return json({ errors: [{ status: "409", title: "Conflict", detail: "Workspace must be locked" }] }, 409);
      }
      return null;
    },
    seen,
  );
  const view = renderDetail("run-rec");
  await view.findByText("Recovery state available");
  const recover = view.getByRole("button", { name: "Recover into new state version" });
  await waitFor((): void => {
    expect(recover.hasAttribute("disabled")).toBe(false);
  });
  fireEvent.click(recover);
  await view.findByText(
    "The workspace must be locked by you before recovering state. Lock it on the workspace page, then try again.",
  );
});

test("download fetches the recovery copy", async () => {
  const seen: string[] = [];
  let downloaded: Blob | undefined;
  const rawState = '{ "version": 4, "serial": 7, "large": 123456789012345678901234567890 }\n';
  URL.createObjectURL = (blob): string => {
    if (!(blob instanceof Blob)) throw new Error("Expected a recovery file");
    downloaded = blob;
    return "#recovery";
  };
  URL.revokeObjectURL = (): void => undefined;
  installFetch(
    "run-rec",
    runFixture("run-rec", { "has-recovery-state": true }),
    (url) => {
      if (url === "/api/v2/runs/run-rec/recovery-state") {
        return new Response(rawState, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return null;
    },
    seen,
  );
  const view = renderDetail("run-rec");
  await view.findByText("Recovery state available");
  fireEvent.click(view.getByRole("button", { name: "Download recovery state" }));
  await waitFor((): void => {
    expect(seen).toContain("GET /api/v2/runs/run-rec/recovery-state");
  });
  await waitFor((): void => {
    expect(downloaded).toBeDefined();
  });
  expect(await downloaded!.text()).toBe(rawState);
  expect(view.queryByRole("alert")).toBeNull();
});
