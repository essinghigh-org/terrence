import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, render, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { RunDetail } from "../src/views/RunDetail";
import { runExecutionDurationMilliseconds } from "../src/lib/run-detail-format";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";
import { handlePhaseLogs } from "./support/run-log-fixture";

const originalFetch = globalThis.fetch;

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

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

test("run duration sums execution phases and ignores input-state metadata", () => {
  expect(
    runExecutionDurationMilliseconds(
      {
        "planning-at": "2026-08-24T20:40:00.000Z",
        "planned-at": "2026-08-24T20:46:26.000Z",
        "input-state-serial": "1346",
        "confirmed-at": "2026-08-24T20:54:00.000Z",
        "applying-at": "2026-08-24T20:54:30.000Z",
        "applied-at": "2026-08-24T20:55:32.000Z",
      },
      false,
      Date.parse("2026-08-24T20:55:32.000Z"),
    ),
  ).toBe(6 * 60_000 + 26_000 + 62_000);
});

test("legacy applied runs with planning markers show the full duration", () => {
  expect(
    runExecutionDurationMilliseconds(
      {
        "planning-at": "2026-08-24T20:40:00.000Z",
        "planned-at": "2026-08-24T20:46:26.000Z",
        "applied-at": "2026-08-24T20:55:32.000Z",
      },
      false,
      Date.parse("2026-08-24T20:55:32.000Z"),
    ),
  ).toBe(15 * 60_000 + 32_000);
});

test("a finished plan shows warning details and orders simultaneous timeline entries", async () => {
  const fetchMock = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/runs/run-warn") {
      return json({
        data: {
          id: "run-warn",
          type: "runs",
          attributes: {
            message: "Run with plan warning",
            status: "planned",
            actions: {
              "is-confirmable": true,
              "is-discardable": true,
              "is-cancelable": false,
              "is-force-cancelable": false,
            },
            permissions: {
              "can-apply": true,
              "can-discard": true,
            },
            "created-at": "2026-07-29T08:58:00.000Z",
            "status-timestamps": {
              "planned-at": "2026-07-29T09:00:00.000Z",
              "planning-at": "2026-07-29T09:00:00.000Z",
              "plan-queued-at": "2026-07-29T08:59:00.000Z",
              "input-state-serial": "1346",
            },
          },
        },
      });
    }
    if (url === "/api/v2/runs/run-warn/plan") {
      return json({
        data: {
          attributes: {
            status: "finished",
            "resource-additions": 1,
            "resource-changes": 0,
            "resource-destructions": 0,
            "resource-imports": 0,
          },
        },
      });
    }
    if (url === "/api/v2/applies/apply-run-warn") {
      return json({ data: { attributes: { status: "pending" } } });
    }
    {
      const phaseLog = handlePhaseLogs(url, "run-warn", {
        plan: "Warning: Argument is deprecated\n\n  on main.tf line 5:\n  Use new_param instead of old_param.\n",
      });
      if (phaseLog !== null) return phaseLog;
    }
    if (url === "/api/v2/plans/plan-run-warn/json-output") {
      return json({
        resource_changes: [
          {
            address: "aws_instance.new",
            type: "aws_instance",
            change: { actions: ["create"], before: null, after: { id: "i-123" } },
          },
        ],
      });
    }
    if (url.endsWith("/cost-estimate")) return json({ data: null });
    return json({ data: [] });
  });
  globalThis.fetch = Object.assign(fetchMock, originalFetch);

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production/runs/run-warn"]}>
      <Routes>
        <Route path="/app/:orgName/workspaces/:workspaceName/runs/:runId" element={<RunDetail />} />
      </Routes>
    </MemoryRouter>,
  );

  const plan = (await view.findByRole("heading", { name: "Plan Finished" })).closest("details");
  if (plan === null) throw new Error("Missing plan section");
  const warnings = (await within(plan).findByText("Warnings")).closest("details");
  if (warnings === null) throw new Error("Missing warning disclosure");
  expect(warnings.open).toBeTrue();
  const diagnostic = within(warnings).getByRole("listitem");
  expect(diagnostic.textContent).toContain("Argument is deprecated");
  expect(diagnostic.textContent).toContain("Use new_param instead of old_param");
  const timeline = view.getByText("Run timeline").closest("details");
  if (timeline === null) throw new Error("Missing run timeline");
  timeline.open = true;
  expect(
    within(timeline)
      .getAllByRole("term")
      .map((item) => item.textContent),
  ).toEqual(["plan queued", "planning", "planned", "Input state serial"]);
  expect(within(timeline).getByText("#1346")).toBeTruthy();
  expect(view.getByRole("link", { name: "Insights & compare" }).getAttribute("href")).toBe(
    "/app/acme/workspaces/production/runs/run-warn/insights",
  );
});
