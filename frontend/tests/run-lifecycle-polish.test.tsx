import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { RunDetail } from "../src/views/RunDetail";
import { RunList } from "../src/views/RunList";
import { RunPage } from "../src/views/RunPage";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";
import { anyPhaseLog, handlePhaseLogs, phaseLogResponse } from "./support/run-log-fixture";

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

function CurrentLocation(): React.JSX.Element {
  const location = useLocation();
  return (
    <output aria-label="Current location">
      {location.pathname}
      {location.search}
    </output>
  );
}

function phaseLogOrThrow(url: string): Response {
  if (url.endsWith("/task-stages") || url.endsWith("/check-results")) return json({ data: [] });
  const fallback = anyPhaseLog(url);
  if (fallback !== null) return fallback;
  throw new Error(`Unexpected request: ${url}`);
}

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

test("separates phase logs and only renders backend-authorized run actions", async () => {
  let applied = false;
  let applyBody: unknown;
  const fetchMock = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/runs/run-polished/actions/apply" && init?.method === "POST") {
      applyBody = isString(init.body) ? JSON.parse(init.body) : undefined;
      applied = true;
      return new Response(null, { status: 202 });
    }
    if (url === "/api/v2/runs/run-polished") {
      return json({
        data: {
          id: "run-polished",
          attributes: {
            message: "Polished lifecycle",
            status: applied ? "applied" : "planned",
            actions: {
              "is-confirmable": !applied,
              "is-discardable": !applied,
              "is-cancelable": false,
              "is-force-cancelable": false,
            },
            permissions: {
              "can-apply": !applied,
              "can-discard": !applied,
              "can-cancel": false,
              "can-force-cancel": false,
              "can-comment": true,
            },
            "created-at": "2026-07-29T08:59:00.000Z",
            "status-timestamps": {
              "planning-at": "2026-07-29T09:00:01.000Z",
              "planned-at": "2026-07-29T09:00:02.000Z",
              ...(applied
                ? {
                    "applying-at": "2026-07-29T09:00:03.000Z",
                    "applied-at": "2026-07-29T09:00:04.000Z",
                  }
                : undefined),
            },
          },
        },
      });
    }
    {
      const phaseLog = handlePhaseLogs(url, "run-polished", {
        plan: "PLAN_PHASE_ONLY\nPLAN_PHASE_SECOND",
        apply: applied ? "APPLY_PHASE_ONLY\nAPPLY_PHASE_SECOND" : "",
      });
      if (phaseLog !== null) return phaseLog;
    }
    if (url === "/api/v2/runs/run-polished/plan") {
      return json({
        data: {
          attributes: {
            status: "finished",
            "log-read-url": "http://terrence.test/api/v2/runs/run-polished/plan/log/token",
            "resource-additions": 1,
            "resource-changes": 1,
            "resource-destructions": 0,
            "resource-imports": 1,
            "status-timestamps": {
              "planning-at": "2026-07-29T09:00:01.000Z",
              "planned-at": "2026-07-29T09:00:02.000Z",
            },
          },
        },
      });
    }
    if (url === "/api/v2/applies/apply-run-polished") {
      return json({
        data: {
          attributes: {
            status: applied ? "finished" : "pending",
            "resource-additions": applied ? 1 : 0,
            "resource-changes": applied ? 1 : 0,
            "resource-destructions": 0,
            "resource-imports": applied ? 1 : 0,
          },
        },
      });
    }
    if (url === "/api/v2/plans/plan-run-polished/json-output") {
      return json({
        public_plan_version: 1,
        terraform_version: "1.15.0",
        action_invocations: [
          {
            address: "action.aws_lambda_invoke.deploy",
            type: "aws_lambda_invoke",
            name: "deploy",
            lifecycle_action_trigger: {
              triggering_resource_address: "aws_instance.web",
              action_trigger_event: "after_update",
            },
          },
        ],
        resource_changes: [
          {
            address: "aws_vpc.main",
            type: "aws_vpc",
            change: {
              actions: ["create"],
              before: null,
              after: { cidr_block: "10.0.0.0/16" },
            },
          },
          {
            address: "aws_instance.web",
            type: "aws_instance",
            change: {
              actions: ["update"],
              before: { instance_type: "t3.micro" },
              after: { instance_type: "t3.small" },
              importing: { unknown: true },
            },
          },
        ],
      });
    }
    if (url.endsWith("/cost-estimate")) return json({ data: null });
    if (url === "/api/v2/runs/run-polished/run-events") {
      if (!applied) return json({ data: [] });
      return json({
        data: [
          {
            id: "event-confirmed",
            type: "run-events",
            attributes: {
              action: "apply",
              "actor-username": "essinghigh",
              "created-at": "2026-07-29T09:00:03.000Z",
              details: { fromStatus: "planned", toStatus: "confirmed" },
            },
          },
        ],
      });
    }
    if (url === "/api/v2/runs/run-polished/comments") {
      return json({
        data: [
          {
            id: "comment-1",
            type: "comments",
            attributes: {
              body: "Approved for production",
              "actor-username": "essinghigh",
              "created-at": "2026-07-29T09:00:02.500Z",
            },
          },
        ],
      });
    }
    if (url.endsWith("/policy-checks")) return json({ data: [] });
    return phaseLogOrThrow(url);
  });
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
  const view = render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production/runs/run-polished"]}>
      <Routes>
        <Route path="/app/:orgName/workspaces/:workspaceName/runs/:runId" element={<RunPage />} />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByText("aws_instance.web", { selector: "code" })).toBeTruthy();
  });

  const planSection = view.getByRole("heading", { name: "Plan Finished" }).closest("details");
  const applySection = view.getByRole("heading", { name: "Apply Not started" }).closest("details");
  if (planSection === null || applySection === null) throw new Error("Missing phase disclosure");
  expect(planSection.open).toBeTrue();
  expect(applySection.open).toBeFalse();
  const plan = within(planSection);
  expect(plan.getByLabelText("Plan operational log output").textContent).toBe("PLAN_PHASE_ONLY\nPLAN_PHASE_SECOND");
  expect(plan.getByRole("link", { name: "Download raw log" }).getAttribute("href")).toContain(
    "/run-polished/plan/log/",
  );
  expect(plan.getByText(/Started/)).toBeTruthy();
  expect(plan.getAllByText(/Finished/)).toHaveLength(2);
  expect(within(applySection).getByText("Resources pending")).toBeTruthy();
  expect(view.getByText("Plan & apply duration")).toBeTruthy();
  expect(view.getByText("Less than a minute")).toBeTruthy();
  expect(view.getByText("Resources changed", { selector: "dt" })).toBeTruthy();
  expect(view.getByRole("heading", { name: "Needs confirmation" })).toBeTruthy();
  expect(view.getByText("Resources changed", { selector: "dt" }).closest("div")?.textContent).toContain("&1 to import");
  await waitFor((): void => {
    expect(view.getByText("Actions", { selector: "dt" }).closest("div")?.textContent).toContain("1 to invoke");
  });

  expect(view.getByRole("button", { name: "Apply changes" })).toBeTruthy();
  expect(view.getByRole("link", { name: "New run" }).getAttribute("href")).toBe(
    "/app/acme/workspaces/production/runs?new-run=true",
  );
  expect(view.getAllByRole("navigation", { name: "Breadcrumb" })).toHaveLength(1);
  expect(view.getByRole("button", { name: "Discard plan" })).toBeTruthy();
  expect(view.queryByRole("button", { name: "Cancel run" })).toBeNull();
  expect(view.queryByRole("button", { name: "Force cancel" })).toBeNull();

  expect(view.queryByText("Run confirmed")).toBeNull();
  const comments = within(view.getByRole("region", { name: "Comments" }));
  expect(comments.getByText("essinghigh")).toBeTruthy();
  expect(comments.getByText("Approved for production")).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "Apply changes" }));
  expect(view.getByRole("heading", { name: "Apply these changes?" })).toBeTruthy();
  const actionComment = view.getByRole("textbox", { name: "Comment (optional)" });
  fireEvent.input(actionComment, { target: { value: "Approved after reviewing the dependency graph" } });
  expect(applyBody).toBeUndefined();
  fireEvent.click(view.getByRole("button", { name: "Yes, apply changes" }));
  expect(await view.findByRole("heading", { name: "Apply Finished" })).toBeTruthy();
  const activity = within(view.getByRole("region", { name: "Activity" }));
  expect(await activity.findByText("Run confirmed")).toBeTruthy();
  expect(activity.getByText("Needs confirmation → Confirmed")).toBeTruthy();
  expect(activity.getByText("essinghigh")).toBeTruthy();
  await waitFor(() => {
    expect(view.getByLabelText("Apply operational log output").textContent).toBe(
      "APPLY_PHASE_ONLY\nAPPLY_PHASE_SECOND",
    );
  });
  expect(view.getByLabelText("Plan operational log output").textContent).toBe("PLAN_PHASE_ONLY\nPLAN_PHASE_SECOND");
  expect(view.queryByRole("button", { name: "Apply changes" })).toBeNull();
  expect(applyBody).toMatchObject({
    data: { attributes: { comment: "Approved after reviewing the dependency graph" } },
  });
  expect(view.getByText("Actions", { selector: "dt" }).closest("div")?.textContent).toContain("1 invoked");
  expect(view.getByText("Resources changed", { selector: "dt" }).closest("div")?.textContent).toContain("&1 to import");
  expect(view.getByText("Less than a minute")).toBeTruthy();
});

test("opens a requested run dialog, sends the selected run type, and navigates to the run", async () => {
  let createBody: unknown;
  const fetchMock = mock(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/workspaces/ws-1/runs" || url === "/api/v2/workspaces/ws-1/runs?sort=-created-at")
      return json({ data: [] });
    if (url === "/api/v2/runs" && init?.method === "POST") {
      if (!isString(init.body)) throw new Error("Expected a JSON request body");
      createBody = JSON.parse(init.body);
      return json({ data: { id: "run-plan-only" } }, 201);
    }
    return phaseLogOrThrow(url);
  });
  globalThis.fetch = Object.assign(fetchMock, originalFetch);

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production/runs?new-run=true"]}>
      <Routes>
        <Route
          path="/app/:orgName/workspaces/:workspaceName/runs"
          element={<RunList workspaceId="ws-1" orgName="acme" workspaceName="production" />}
        />
        <Route path="/app/:orgName/workspaces/:workspaceName/runs/:runId" element={<p>Created run detail</p>} />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByRole("dialog")).toBeTruthy();
  });
  fireEvent.click(view.getByRole("radio", { name: "Plan only" }));
  fireEvent.click(view.getByRole("button", { name: "Start run" }));

  await waitFor((): void => {
    expect(view.getByText("Created run detail")).toBeTruthy();
  });
  expect(createBody).toMatchObject({
    data: {
      attributes: {
        "plan-only": true,
        "refresh-only": false,
        "allow-empty-apply": false,
        "auto-apply": false,
      },
    },
  });
});

test("closing a deep-linked new-run dialog clears the query", async () => {
  globalThis.fetch = Object.assign(async (input: string | URL | Request): Promise<Response> => {
    if (
      requestUrl(input) === "/api/v2/workspaces/ws-1/runs" ||
      requestUrl(input) === "/api/v2/workspaces/ws-1/runs?sort=-created-at"
    )
      return json({ data: [] });
    return phaseLogOrThrow(requestUrl(input));
  }, originalFetch);

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production/runs?new-run=true"]}>
      <Routes>
        <Route
          path="/app/:orgName/workspaces/:workspaceName/runs"
          element={
            <>
              <RunList workspaceId="ws-1" canStartRun />
              <CurrentLocation />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByRole("dialog")).toBeTruthy();
  });
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  await waitFor((): void => {
    expect(view.queryByRole("dialog")).toBeNull();
    expect(view.getByLabelText("Current location").textContent).toBe("/app/acme/workspaces/production/runs");
  });
});

test("does not offer run creation without workspace permission", async () => {
  globalThis.fetch = Object.assign(async (input: string | URL | Request): Promise<Response> => {
    if (
      requestUrl(input) === "/api/v2/workspaces/ws-readonly/runs" ||
      requestUrl(input) === "/api/v2/workspaces/ws-readonly/runs?sort=-created-at"
    )
      return json({ data: [] });
    return phaseLogOrThrow(requestUrl(input));
  }, originalFetch);

  const view = render(
    <MemoryRouter>
      <RunList workspaceId="ws-readonly" orgName="acme" workspaceName="production" canStartRun={false} />
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByText(/do not have permission to start one/)).toBeTruthy();
  });
  expect(view.queryByRole("button", { name: "Start new run" })).toBeNull();
});

test("omits stages that cannot run for a finished plan-only run", async () => {
  globalThis.fetch = Object.assign(async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/runs/run-speculative") {
      return json({
        data: {
          id: "run-speculative",
          attributes: {
            message: "Speculative plan",
            status: "planned_and_finished",
            "plan-only": true,
            permissions: { "can-comment": true },
          },
        },
      });
    }
    if (url === "/api/v2/runs/run-speculative/plan") {
      return json({ data: { attributes: { status: "finished" } } });
    }
    if (url === "/api/v2/applies/apply-run-speculative") {
      return json({ data: { attributes: { status: "pending" } } });
    }
    if (url === "/api/v2/plans/plan-run-speculative/json-output") {
      return json({ resource_changes: [] });
    }
    if (url.endsWith("/policy-checks") || url.endsWith("/run-events") || url.endsWith("/comments")) {
      return json({ data: [] });
    }
    if (url.endsWith("/cost-estimate")) return json({ data: null });
    return phaseLogOrThrow(url);
  }, originalFetch);

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production/runs/run-speculative"]}>
      <Routes>
        <Route path="/app/:orgName/workspaces/:workspaceName/runs/:runId" element={<RunDetail />} />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByText("Speculative plan")).toBeTruthy();
  });
  expect(view.queryByRole("heading", { name: /^Apply / })).toBeNull();
  expect(view.queryByRole("heading", { name: "Cost estimation" })).toBeNull();
  expect(view.queryByRole("heading", { name: "Policy check" })).toBeNull();
  expect(view.getByText("No run activity or comments yet.")).toBeTruthy();
  expect(view.getByText("Plan duration").nextElementSibling?.textContent).toBe("Unavailable");
});

// Regression: 23bf6e9
test.each(["plain", "boxed"])(
  "shows %s diagnostics and keeps the raw log available after a failed apply",
  async (format) => {
    const output =
      format === "plain"
        ? "Error: resource name already exists\n  on main.tf line 5\n"
        : "╷\n│ Error: resource name already exists\n│   on main.tf line 5\n╵\n";
    globalThis.fetch = Object.assign(async (input: string | URL | Request): Promise<Response> => {
      const url = requestUrl(input);
      if (url === "/api/v2/runs/run-apply-error") {
        return json({
          data: {
            id: "run-apply-error",
            attributes: {
              message: "Apply with diagnostics",
              status: "errored",
              permissions: { "can-comment": false },
              "status-timestamps": {
                "planning-at": "2026-07-29T09:00:00.000Z",
                "planned-at": "2026-07-29T09:01:00.000Z",
                "applying-at": "2026-07-29T09:02:00.000Z",
                "errored-at": "2026-07-29T09:03:00.000Z",
              },
            },
          },
        });
      }
      if (url === "/api/v2/runs/run-apply-error/plan") {
        return json({ data: { attributes: { status: "finished" } } });
      }
      if (url === "/api/v2/applies/apply-run-apply-error") {
        return json({
          data: {
            attributes: {
              status: "errored",
              "status-timestamps": {
                "applying-at": "2026-07-29T09:02:00.000Z",
                "errored-at": "2026-07-29T09:03:00.000Z",
              },
            },
          },
        });
      }
      if (url === "/api/v2/plans/plan-run-apply-error/json-output") {
        return json({ resource_changes: [] });
      }
      if (url.endsWith("/cost-estimate")) return json({ data: null });
      if (url.startsWith("/api/v2/runs/run-apply-error/apply/log")) {
        return phaseLogResponse(output, url);
      }
      if (url.endsWith("/policy-checks") || url.endsWith("/run-events") || url.endsWith("/comments")) {
        return json({ data: [] });
      }
      return phaseLogOrThrow(url);
    }, originalFetch);

    const view = render(
      <MemoryRouter initialEntries={["/app/acme/workspaces/production/runs/run-apply-error"]}>
        <Routes>
          <Route path="/app/:orgName/workspaces/:workspaceName/runs/:runId" element={<RunDetail />} />
        </Routes>
      </MemoryRouter>,
    );

    const heading = await view.findByRole("heading", { name: "Apply Failed" });
    const applySection = heading.closest("details");
    if (applySection === null) throw new Error("Missing failed apply disclosure");
    expect(applySection.open).toBeTrue();
    const phase = within(applySection);
    const banner = (await phase.findByText("Diagnostics")).closest("details");
    if (banner === null) throw new Error("Missing diagnostics disclosure");
    expect(banner.open).toBeTrue();
    const diagnostic = within(banner).getByRole("listitem");
    expect(diagnostic.textContent).toContain("resource name already exists");
    expect(diagnostic.textContent).toContain("on main.tf line 5");
    fireEvent.click(phase.getByText("Raw apply log"));
    const raw = phase.getByLabelText("Apply operational log output");
    expect(raw.closest("details")?.open).toBeTrue();
    expect(raw.textContent).toBe(output);
  },
);

test("clears stale activity immediately when navigating to another run", async () => {
  const { promise: secondEvents, resolve: resolveSecondEvents } = Promise.withResolvers<Response>();
  globalThis.fetch = Object.assign(async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    const runId = url.includes("run-activity-second") ? "run-activity-second" : "run-activity-first";
    if (url === `/api/v2/runs/${runId}`) {
      return json({
        data: {
          id: runId,
          attributes: {
            message: runId === "run-activity-first" ? "First activity run" : "Second activity run",
            status: "planned_and_finished",
            "plan-only": true,
            permissions: { "can-comment": false },
          },
        },
      });
    }
    if (url === `/api/v2/runs/${runId}/run-events`) {
      if (runId === "run-activity-second") return await secondEvents;
      return json({
        data: [
          {
            id: "first-event",
            attributes: {
              action: "apply",
              "actor-username": "first-user",
              "created-at": "2026-07-29T09:00:00.000Z",
            },
          },
        ],
      });
    }
    if (url === `/api/v2/runs/${runId}/plan`) {
      return json({ data: { attributes: { status: "finished" } } });
    }
    if (url === `/api/v2/applies/apply-${runId}`) {
      return json({ data: { attributes: { status: "pending" } } });
    }
    if (url === `/api/v2/plans/plan-${runId}/json-output`) {
      return json({ resource_changes: [] });
    }
    if (url.endsWith("/cost-estimate")) return json({ data: null });
    if (url.endsWith("/policy-checks") || url.endsWith("/comments")) {
      return json({ data: [] });
    }
    return phaseLogOrThrow(url);
  }, originalFetch);

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production/runs/run-activity-first"]}>
      <Link to="/app/acme/workspaces/production/runs/run-activity-second">Next run</Link>
      <Routes>
        <Route path="/app/:orgName/workspaces/:workspaceName/runs/:runId" element={<RunDetail />} />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByText("Run confirmed")).toBeTruthy();
  });
  fireEvent.click(view.getByRole("link", { name: "Next run" }));
  await waitFor((): void => {
    expect(view.getByText("Second activity run")).toBeTruthy();
  });
  expect(view.queryByText("Run confirmed")).toBeNull();

  resolveSecondEvents(json({ data: [] }));
  await waitFor((): void => {
    expect(view.getByText("No run activity or comments yet.")).toBeTruthy();
  });
});

test("shows a slow-run indicator when duration exceeds the recent baseline", async () => {
  globalThis.fetch = Object.assign(async (input: string | URL | Request): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/runs/run-slow") {
      return json({
        data: {
          id: "run-slow",
          type: "runs",
          attributes: {
            message: "Slow run",
            status: "applied",
            actions: {
              "is-cancelable": false,
              "is-confirmable": false,
              "is-discardable": false,
              "is-force-cancelable": false,
            },
            "created-at": "2026-07-29T08:59:00.000Z",
            "status-timestamps": {
              "planned-at": "2026-07-29T09:00:00.000Z",
              "applied-at": "2026-07-29T09:10:00.000Z",
            },
            "duration-baseline": {
              "duration-seconds": 600,
              "median-duration-seconds": 60,
              "is-slow": true,
            },
          },
        },
      });
    }
    if (url === "/api/v2/runs/run-slow/plan") {
      return json({
        data: {
          attributes: {
            status: "finished",
            "resource-additions": 0,
            "resource-changes": 0,
            "resource-destructions": 0,
            "resource-imports": 0,
          },
        },
      });
    }
    if (url === "/api/v2/applies/apply-run-slow") {
      return json({
        data: {
          attributes: {
            status: "finished",
            "resource-additions": 0,
            "resource-changes": 0,
            "resource-destructions": 0,
            "resource-imports": 0,
          },
        },
      });
    }
    if (url.endsWith("/json-output")) return Response.json({ resource_changes: [] });
    const log = anyPhaseLog(url);
    if (log !== null) return log;
    if (url.endsWith("/cost-estimate")) return json({ data: null });
    return json({ data: [] });
  }, originalFetch);

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production/runs/run-slow"]}>
      <Routes>
        <Route path="/app/:orgName/workspaces/:workspaceName/runs/:runId" element={<RunDetail />} />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getByText(/Slower than typical/)).toBeTruthy();
  });
  expect(view.getByText(/median 1 minute/)).toBeTruthy();
});
