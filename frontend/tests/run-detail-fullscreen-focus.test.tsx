import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { RunPage } from "../src/views/RunPage";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";
import { anyPhaseLog, phaseLogResponse } from "./support/run-log-fixture";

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

function buildFetchMock() {
  return mock(async (input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/runs/run-focus") {
      return json({
        data: {
          id: "run-focus",
          attributes: {
            message: "Focus restoration",
            status: "planned",
            actions: {
              "is-confirmable": true,
              "is-discardable": false,
              "is-cancelable": false,
              "is-force-cancelable": false,
            },
            permissions: {
              "can-apply": true,
              "can-discard": true,
              "can-cancel": true,
              "can-force-cancel": true,
              "can-comment": true,
            },
            "created-at": "2026-07-29T09:00:00.000Z",
            "status-timestamps": {
              "planning-at": "2026-07-29T09:00:01.000Z",
              "planned-at": "2026-07-29T09:00:02.000Z",
            },
          },
        },
      });
    }
    if (url === "/api/v2/runs/run-focus/plan") {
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
    if (url === "/api/v2/applies/apply-run-focus") {
      return json({
        data: { attributes: { status: "pending" } },
      });
    }
    if (url === "/api/v2/plans/plan-run-focus/json-output") {
      return json({
        terraform_version: "1.11.0",
        resource_changes: [],
      });
    }
    if (url.endsWith("/cost-estimate")) return json({ data: null });
    if (url.startsWith("/api/v2/runs/run-focus/plan/log")) {
      return phaseLogResponse("PLAN_FULLSCREEN_LINE\n", url);
    }
    if (url === "/api/v2/runs/run-focus/run-events") return json({ data: [] });
    if (url === "/api/v2/runs/run-focus/comments") return json({ data: [] });
    if (url.endsWith("/policy-checks")) return json({ data: [] });
    if (url.endsWith("/check-results") || url.endsWith("/task-stages")) return json({ data: [] });
    {
      const phaseLogFallback = anyPhaseLog(url);
      if (phaseLogFallback !== null) return phaseLogFallback;
    }
    throw new Error(`Unexpected request: ${url}`);
  });
}

function renderRunDetail(fetchMock: ReturnType<typeof buildFetchMock>): ReturnType<typeof render> {
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
  return render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production/runs/run-focus"]}>
      <Routes>
        <Route path="/app/:orgName/workspaces/:workspaceName/runs/:runId" element={<RunPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

test("run detail does not wait for workspace data", async () => {
  const fetchMock = buildFetchMock();
  const view = await act(async () => renderRunDetail(fetchMock));

  await waitFor((): void => {
    expect(view.getByText("PLAN_FULLSCREEN_LINE")).toBeTruthy();
  });
  expect(
    fetchMock.mock.calls.some(
      ([input]): boolean => requestUrl(input) === "/api/v2/organizations/acme/workspaces/production",
    ),
  ).toBe(false);
});

test.each(["Close", "Escape"])("fullscreen returns keyboard focus to the log trigger after %s", async (exit) => {
  const view = await act(async () => renderRunDetail(buildFetchMock()));
  const trigger = await view.findByRole("button", { name: "Open raw plan log fullscreen" });
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = await view.findByRole("dialog", { name: "Raw plan log" });
  const close = within(dialog).getByRole("button", { name: "Close fullscreen log" });
  expect(within(dialog).getByText("PLAN_FULLSCREEN_LINE")).toBeTruthy();
  expect(document.activeElement).toBe(close);
  expect(trigger.closest("[inert]")).not.toBeNull();
  if (exit === "Escape") fireEvent.keyDown(window, { key: "Escape" });
  else fireEvent.click(close);
  await waitFor((): void => {
    expect(view.queryByRole("dialog")).toBeNull();
    expect(trigger.closest("[inert]")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

test("changing log phase opens both disclosures and moves focus into the target output", async () => {
  const view = await act(async () => renderRunDetail(buildFetchMock()));
  await view.findByText("PLAN_FULLSCREEN_LINE");
  const target = view.getByText("Raw apply log").closest("details");
  const phase = view.getByRole("heading", { name: "Apply Not started" }).closest("details");
  expect(target?.open).toBe(false);
  expect(phase?.open).toBe(false);
  const source = within(view.getByRole("toolbar", { name: "Plan log controls" })).getByRole("combobox", {
    name: "Log phase",
  });
  fireEvent.change(source, { target: { value: "apply" } });
  await waitFor((): void => {
    expect(target?.open).toBe(true);
    expect(phase?.open).toBe(true);
    expect(document.activeElement).toBe(view.getByLabelText("Apply operational log output"));
  });
});
