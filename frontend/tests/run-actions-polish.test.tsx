import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { RunDetail } from "../src/views/RunDetail";
import { RunList } from "../src/views/RunList";
import { isString } from "../src/lib/type-guards";
import type { JsonObject, JsonValue } from "../src/lib/json";
import { anyPhaseLog } from "./support/run-log-fixture";

import { EventProvider, type EventStreamFactory } from "../src/lib/event-provider";
import type { SseEvent } from "../src/lib/events";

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

type RunSetup = Readonly<{
  id: string;
  attributes: JsonObject;
  respond?: (url: string, init?: RequestInit) => Response | Promise<Response> | null;
  streamFactory?: EventStreamFactory;
}>;

const confirmable = {
  status: "planned",
  actions: { "is-confirmable": true, "is-discardable": true },
  permissions: { "can-apply": true, "can-discard": true, "can-comment": true },
};

function runFixture(id: string, attributes: JsonObject): JsonValue {
  return {
    data: {
      id,
      type: "runs",
      attributes: {
        message: "Review production changes",
        "created-at": "2026-07-29T08:59:00.000Z",
        "status-timestamps": { "planned-at": "2026-07-29T09:00:00.000Z" },
        ...attributes,
      },
      relationships: { workspace: { data: { id: "ws-1", type: "workspaces" } } },
    },
  };
}

function renderDetail({ id, attributes, respond, streamFactory }: RunSetup) {
  const posts: { url: string; body: unknown }[] = [];
  const read = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    if (init?.method === "POST") posts.push({ url, body: isString(init.body) ? JSON.parse(init.body) : undefined });
    const response = respond?.(url, init);
    if (response != null) return response;
    if (url === `/api/v2/runs/${id}`) return json(runFixture(id, attributes));
    if (url === `/api/v2/runs/${id}/plan`) {
      return json({ data: { attributes: { status: "finished", "resource-additions": 1 } } });
    }
    if (url === `/api/v2/applies/apply-${id}`) {
      return json({ data: { attributes: { status: attributes["status"] === "applying" ? "running" : "pending" } } });
    }
    if (url === `/api/v2/plans/plan-${id}/json-output`) {
      return Response.json({
        resource_changes: [
          {
            address: "terraform_data.web",
            type: "terraform_data",
            change: { actions: ["create"], before: null, after: {} },
          },
        ],
      });
    }
    if (url.endsWith("/cost-estimate")) return json({ data: null });
    return anyPhaseLog(url) ?? json({ data: [] });
  };
  globalThis.fetch = Object.assign(read, originalFetch);
  const route = (
    <MemoryRouter initialEntries={[`/app/acme/workspaces/production/runs/${id}`]}>
      <Routes>
        <Route path="/app/:orgName/workspaces/:workspaceName/runs/:runId" element={<RunDetail />} />
      </Routes>
    </MemoryRouter>
  );
  const view = render(
    streamFactory === undefined ? route : <EventProvider streamFactory={streamFactory}>{route}</EventProvider>,
  );
  return { view, posts };
}

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

test("a blocked apply explains the workspace lock on the button while discard stays available", async () => {
  const { view } = renderDetail({
    id: "run-planned",
    attributes: { ...confirmable, "workspace-locked": true, "workspace-locked-reason": "Migrating state" },
  });
  const apply = await view.findByRole("button", { name: "Apply changes", description: /Migrating state/ });
  expect(apply.hasAttribute("disabled")).toBe(true);
  expect(view.getByRole("button", { name: "Discard plan" }).hasAttribute("disabled")).toBe(false);
});

test("canceling mid-apply warns about partial state and leaves force cancel available if the worker is stuck", async () => {
  const id = "run-stuck";
  const attributes = {
    status: "applying",
    actions: { "is-cancelable": true, "is-force-cancelable": false },
    permissions: { "can-cancel": true, "can-force-cancel": false, "can-comment": true },
    "status-timestamps": { "applying-at": "2026-07-29T09:05:00.000Z" },
  };
  let canceled = false;
  const { view, posts } = renderDetail({
    id,
    attributes,
    respond: (url, init) => {
      if (init?.method === "POST" && url.endsWith("/actions/cancel")) {
        canceled = true;
        return new Response(null, { status: 202 });
      }
      if (canceled && url === `/api/v2/runs/${id}`) {
        return json(
          runFixture(id, {
            ...attributes,
            status: "canceled",
            actions: { "is-cancelable": false, "is-force-cancelable": true },
            permissions: { "can-cancel": false, "can-force-cancel": true, "can-comment": true },
            "status-timestamps": {
              ...attributes["status-timestamps"],
              "cancel-requested-at": "2026-07-29T09:05:30.000Z",
            },
          }),
        );
      }
      if (init?.method === "POST" && url.endsWith("/actions/force-cancel")) return new Response(null, { status: 202 });
      return null;
    },
  });
  const cancel = await view.findByRole("button", { name: "Cancel run" });
  expect(view.getByRole("heading", { name: "Applying changes" })).toBeTruthy();
  expect(view.queryByRole("button", { name: "Apply changes" })).toBeNull();
  expect(view.queryByRole("button", { name: "Force cancel" })).toBeNull();
  fireEvent.click(cancel);
  expect(view.getByText(/partial state/)).toBeTruthy();
  expect(posts).toHaveLength(0);
  fireEvent.click(view.getByRole("button", { name: "Yes, cancel the run" }));
  const force = await view.findByRole("button", { name: "Force cancel" });
  expect(view.queryByRole("button", { name: "Cancel run" })).toBeNull();
  fireEvent.click(force);
  expect(view.getByText(/without waiting for the process to exit/)).toBeTruthy();
  expect(posts.map((post) => post.url)).toEqual(["/api/v2/runs/run-stuck/actions/cancel"]);
  fireEvent.click(view.getByRole("button", { name: "Yes, force cancel" }));
  await waitFor(() => {
    expect(posts.map((post) => post.url)).toEqual([
      "/api/v2/runs/run-stuck/actions/cancel",
      "/api/v2/runs/run-stuck/actions/force-cancel",
    ]);
  });
});

test("a delegated reviewer can justify an override without general comment permission", async () => {
  const id = "run-policy";
  let overridden = false;
  const { view, posts } = renderDetail({
    id,
    attributes: {
      status: "policy_soft_failed",
      actions: { "is-confirmable": false, "is-discardable": false },
      permissions: { "can-discard": false, "can-comment": false, "can-override-policy-check": true },
    },
    respond: (url, init) => {
      if (url === `/api/v2/runs/${id}/actions/override-policy` && init?.method === "POST") {
        overridden = true;
        return json(runFixture(id, { status: "planned", actions: { "is-confirmable": false } }));
      }
      if (overridden && url === `/api/v2/runs/${id}`)
        return json(runFixture(id, { status: "planned", actions: { "is-confirmable": false } }));
      if (url.endsWith("/policy-checks")) {
        return json({
          data: [
            { id: "pc-1", type: "policy-checks", attributes: { status: overridden ? "overridden" : "soft_failed" } },
          ],
        });
      }
      return null;
    },
  });
  fireEvent.click(await view.findByRole("button", { name: "Override policy check" }));
  expect(view.queryByRole("button", { name: "Apply changes" })).toBeNull();
  const comment = view.getByRole("textbox", { name: "Comment (required)" });
  const submit = view.getByRole("button", { name: "Yes, override the check" });
  fireEvent.input(comment, { target: { value: "  " } });
  expect(submit.hasAttribute("disabled")).toBe(true);
  expect(posts).toHaveLength(0);
  fireEvent.input(comment, { target: { value: "  Approved exception CHG-123  " } });
  fireEvent.click(submit);
  expect(await view.findByRole("heading", { name: "Plan finished" })).toBeTruthy();
  expect(view.queryByRole("button", { name: "Apply changes" })).toBeNull();
  expect(posts).toEqual([
    {
      url: "/api/v2/runs/run-policy/actions/override-policy",
      body: { data: { type: "runs", attributes: { comment: "Approved exception CHG-123" } } },
    },
  ]);
});

test("a speculative configuration never offers apply, even when a planned run advertises it", async () => {
  const id = "run-preview";
  const attributes = { ...confirmable, "plan-only": true };
  const { view } = renderDetail({
    id,
    attributes,
    respond: (url) => {
      if (url === "/api/v2/runs/run-preview")
        return json({
          data: {
            id,
            type: "runs",
            attributes,
            relationships: {
              "configuration-version": { data: { id: "cv-preview", type: "configuration-versions" } },
            },
          },
        });
      if (url === "/api/v2/configuration-versions/cv-preview") {
        return json({ data: { id: "cv-preview", type: "configuration-versions", attributes: { speculative: true } } });
      }
      return null;
    },
  });
  expect(await view.findByText("Speculative")).toBeTruthy();
  expect(view.getByRole("heading", { name: /Speculative plan .* never applies/ })).toBeTruthy();
  expect(view.queryByRole("button", { name: "Apply changes" })).toBeNull();
});

test("destroy runs show a disabled re-run with a reason", async () => {
  const { view } = renderDetail({ id: "run-destroy", attributes: { ...confirmable, "is-destroy": true } });
  expect(await view.findByText("Rerun is unavailable for destroy runs.")).toBeTruthy();
  expect(view.getByRole("button", { name: "Re-run" }).hasAttribute("disabled")).toBe(true);
});

// Regression: 742b959
test("destroy runs from the dialog confirm and pin auto-apply false (issue #586)", async () => {
  let createBody: unknown;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    if (url === "/api/v2/workspaces/ws-1/runs" || url === "/api/v2/workspaces/ws-1/runs?sort=-created-at") {
      return json({ data: [] });
    }
    if (url === "/api/v2/runs" && init?.method === "POST") {
      if (!isString(init.body)) throw new Error("Expected a JSON request body");
      createBody = JSON.parse(init.body);
      return json({ data: { id: "run-destroy-new" } }, 201);
    }
    {
      const phaseLogFallback = anyPhaseLog(url);
      if (phaseLogFallback !== null) return phaseLogFallback;
    }
    throw new Error(`Unexpected request: ${url}`);
  }, originalFetch);

  const view = render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production/runs"]}>
      <Routes>
        <Route
          path="/app/:orgName/workspaces/:workspaceName/runs"
          element={<RunList workspaceId="ws-1" orgName="acme" workspaceName="production" canStartRun />}
        />
        <Route path="/app/:orgName/workspaces/:workspaceName/runs/:runId" element={<p>Destroy run detail</p>} />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor((): void => {
    expect(view.getAllByRole("button", { name: "Start new run" }).length).toBeGreaterThan(0);
  });
  const startButtons = view.getAllByRole("button", { name: "Start new run" });
  const startButton = startButtons[0];
  if (startButton === undefined) throw new Error("Start new run button not found");
  fireEvent.click(startButton);
  await waitFor((): void => {
    expect(view.getByRole("dialog")).toBeTruthy();
  });
  fireEvent.click(view.getByLabelText("Destroy infrastructure"));
  fireEvent.click(view.getByRole("button", { name: "Start run" }));
  await waitFor((): void => {
    expect(view.getByRole("heading", { name: "Destroy infrastructure?" })).toBeTruthy();
  });
  expect(createBody).toBeUndefined();
  fireEvent.click(view.getByRole("button", { name: "Start destroy run" }));
  await waitFor((): void => {
    expect(view.getByText("Destroy run detail")).toBeTruthy();
  });
  expect(createBody).toMatchObject({
    data: { attributes: { "auto-apply": false, "is-destroy": true } },
  });
}, 15000);

test("an explicit apply collapse survives the apply starting", async () => {
  let status = "planned";
  let applyReads = 0;
  let emit: ((event: SseEvent) => void) | undefined;
  const streamFactory: EventStreamFactory = (listener) => {
    emit = listener;
    return { close: (): void => undefined };
  };
  const { view } = renderDetail({
    id: "run-expand",
    attributes: confirmable,
    streamFactory,
    respond: (url) => {
      if (url === "/api/v2/runs/run-expand" && status === "applying") return json(runFixture("run-expand", { status }));
      if (url === "/api/v2/applies/apply-run-expand") {
        applyReads += 1;
        return json({ data: { attributes: { status: status === "applying" ? "running" : "pending" } } });
      }
      return null;
    },
  });
  const section = await waitFor((): HTMLDetailsElement => {
    const element = view.container.querySelector<HTMLDetailsElement>('details[aria-labelledby="apply-heading"]');
    expect(element).not.toBeNull();
    return element!;
  });
  const summary = section.querySelector("summary")!;
  fireEvent.click(summary);
  await waitFor((): void => {
    expect(section.open).toBe(true);
  });
  const raw = view.getByText("Raw apply log").closest("details")!;
  expect(raw.open).toBe(false);
  fireEvent.click(summary);
  await waitFor((): void => {
    expect(section.open).toBe(false);
  });
  const readsBeforeApply = applyReads;
  act((): void => {
    status = "applying";
    emit?.({ name: "run.status", data: { "run-id": "run-expand", status } });
  });
  // The refresh lands (the apply section re-reads and its heading reports
  // the new Running state) but the explicit collapse is preserved instead
  // of being forced back open.
  await waitFor((): void => {
    expect(applyReads).toBeGreaterThan(readsBeforeApply);
  });
  await waitFor((): void => {
    expect(within(section).getByText("Running")).toBeTruthy();
  });
  expect(section.open).toBe(false);
  expect(raw.open).toBe(false);
});

test("an accepted comment appears once without fetching the plan again", async () => {
  const pending = Promise.withResolvers<Response>();
  const comment = {
    id: "rc-1",
    type: "comments",
    attributes: { body: "Ready for review", "actor-username": "reviewer" },
  };
  let posted = false;
  let planReads = 0;
  const { view, posts } = renderDetail({
    id: "run-comment",
    attributes: confirmable,
    respond: (url, init) => {
      if (url.endsWith("/plan")) planReads++;
      if (!url.endsWith("/comments")) return null;
      if (init?.method === "POST") return pending.promise;
      return json({ data: posted ? [comment] : [] });
    },
  });
  const field = await view.findByRole("textbox", { name: "Add a comment" });
  const submit = view.getByRole("button", { name: "Add comment" });
  expect(submit.hasAttribute("disabled")).toBe(true);
  field.focus();
  fireEvent.input(field, { target: { value: "Ready for review" } });
  fireEvent.keyUp(field, { key: "w" });
  expect(submit.hasAttribute("disabled")).toBe(false);
  fireEvent.click(submit);
  expect(submit.hasAttribute("disabled")).toBe(true);
  fireEvent.click(submit);
  posted = true;
  pending.resolve(json({ data: comment }, 201));
  expect(await view.findByText("Ready for review", { selector: "p" })).toBeTruthy();
  expect(view.queryByDisplayValue("Ready for review")).toBeNull();
  expect(posts).toEqual([
    {
      url: "/api/v2/runs/run-comment/comments",
      body: { data: { type: "comments", attributes: { body: "Ready for review" } } },
    },
  ]);
  expect(planReads).toBe(1);
});

test("a pending apply cannot be submitted twice and a conflicting status refresh withdraws the offer", async () => {
  const pending = Promise.withResolvers<Response>();
  let discarded = false;
  const { view, posts } = renderDetail({
    id: "run-apply",
    attributes: confirmable,
    respond: (url, init) => {
      if (url === "/api/v2/runs/run-apply/actions/apply" && init?.method === "POST") return pending.promise;
      if (discarded && url === "/api/v2/runs/run-apply") return json(runFixture("run-apply", { status: "discarded" }));
      return null;
    },
  });
  fireEvent.click(await view.findByRole("button", { name: "Apply changes" }));
  expect(posts).toHaveLength(0);
  fireEvent.click(view.getByRole("button", { name: "Yes, apply changes" }));
  const sending = await view.findByRole("button", { name: "Sending…" });
  expect(sending.hasAttribute("disabled")).toBe(true);
  fireEvent.click(sending);
  discarded = true;
  pending.resolve(
    json({ errors: [{ status: "409", title: "Conflict", detail: "Run is no longer confirmable" }] }, 409),
  );
  expect(await view.findByRole("heading", { name: "Plan discarded" })).toBeTruthy();
  expect(view.queryByRole("button", { name: "Apply changes" })).toBeNull();
  expect(view.queryByRole("button", { name: "Yes, apply changes" })).toBeNull();
  expect(posts.map((post) => post.url)).toEqual(["/api/v2/runs/run-apply/actions/apply"]);
});
