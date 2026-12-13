import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { AttributeDiff, PlanOutput } from "../src/components/PlanOutput";
import { clearProviderIconCacheForTests } from "../src/components/ProviderIcon";
import { EventProvider, type EventStreamFactory } from "../src/lib/event-provider";
import { isString } from "../src/lib/type-guards";
import type { JsonObject, JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;

function json(data: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/vnd.api+json" },
  });
}

function servePlan(plan: JsonObject): void {
  globalThis.fetch = Object.assign(
    mock(async (input: string | URL | Request): Promise<Response> => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.startsWith("/api/v2/provider-icons?")) return json({ data: [] });
      if (url.endsWith("/json-output")) return Response.json(plan);
      throw new Error(`Unexpected request: ${url}`);
    }),
    originalFetch,
  );
}

/** Controllable SSE stream for EventProvider tests. */
type FakeStream = {
  factory: EventStreamFactory;
  emit: (name: string, data: Readonly<JsonObject>) => void;
};

function createFakeStream(): FakeStream {
  const listeners = new Set<(event: { name: string; data: Readonly<JsonObject> }) => void>();
  return {
    factory: (onEvent) => {
      listeners.add(onEvent);
      return {
        close: (): void => {
          listeners.delete(onEvent);
        },
      };
    },
    emit: (name, data): void => {
      for (const listener of [...listeners]) listener({ name, data });
    },
  };
}

function changeInput(element: HTMLElement, value: string): void {
  fireEvent.input(element, { target: { value } });
}

async function selectOperation(view: ReturnType<typeof render>, name: string): Promise<void> {
  const click = async (element: HTMLElement): Promise<void> => {
    fireEvent.click(element);
    await act(async (): Promise<void> => {
      // The popup and check indicators commit their transitions on a frame.
      await new Promise<void>((resolve): void => {
        requestAnimationFrame((): void => {
          resolve();
        });
      });
    });
  };
  await click(view.getByRole("button", { name: /^Filter operations,/ }));
  const menu = within(view.getByRole("menu"));
  await click(menu.getByRole("menuitem", { name: "Clear" }));
  await click(menu.getByRole("menuitemcheckbox", { name }));
  expect(menu.getByRole("menuitemcheckbox", { name }).getAttribute("aria-checked")).toBe("true");
}

afterEach((): void => {
  cleanup();
  clearProviderIconCacheForTests();
  globalThis.fetch = originalFetch;
});

test("loads a running plan when plan.output.ready arrives over SSE", async () => {
  let request = 0;
  const fetchMock = mock(async (_input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    request++;
    if (request === 1) {
      return json(
        {
          errors: [{ status: "404", detail: "Plan JSON output is unavailable." }],
        },
        404,
      );
    }
    return json({
      terraform_version: "1.11.0",
      format_version: "1.2",
      resource_changes: [
        {
          address: "aws_instance.ready",
          type: "aws_instance",
          change: {
            actions: ["create"],
            before: null,
            after: { instance_type: "t3.small" },
          },
        },
      ],
    });
  });
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
  const stream = createFakeStream();

  const view = render(
    <EventProvider streamFactory={stream.factory}>
      <PlanOutput runId="run-ready" status="planning" />
    </EventProvider>,
  );

  // First fetch 404s: the plan is still running. The view waits instead of
  // polling every second (degraded poll is 30s and never fires here).
  await waitFor((): void => {
    expect(view.getByText("Preparing structured plan output…")).toBeTruthy();
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  // The worker's plan.output.ready event triggers exactly one more fetch.
  act((): void => {
    stream.emit("plan.output.ready", { "run-id": "run-ready" });
  });
  await waitFor((): void => {
    expect(view.getByText("aws_instance.ready")).toBeTruthy();
  });

  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    "/api/v2/plans/plan-run-ready/json-output",
    "/api/v2/plans/plan-run-ready/json-output",
  ]);
});

// Regression: 0870536 61648ba
test("renders replacement and nested safe diffs and filters resources", async () => {
  servePlan({
    terraform_version: "1.11.0",
    format_version: "1.2",
    resource_changes: [
      {
        address: "module.app.secret_resource.replaced",
        module_address: "module.app",
        provider_name: "registry.terraform.io/example/secret",
        action_reason: "replace_because_cannot_update",
        type: "secret_resource",
        change: {
          actions: ["delete", "create"],
          before: {
            token: "old-super-secret",
            settings: { endpoints: [{ url: "https://old.example" }] },
            id: "old-id",
            name: "stable-resource",
            region: "eu-west-2",
          },
          after: {
            token: "new-super-secret",
            settings: { endpoints: [{ url: "https://new.example" }] },
            id: null,
            name: "stable-resource",
            region: "eu-west-2",
          },
          before_sensitive: { token: true },
          after_sensitive: { token: true },
          after_unknown: { id: true },
          replace_paths: [["settings", "endpoints"]],
        },
      },
      {
        address: "aws_instance.changed",
        provider_name: "registry.terraform.io/hashicorp/aws",
        type: "aws_instance",
        change: {
          actions: ["update"],
          before: { instance_type: "t3.micro" },
          after: { instance_type: "t3.small" },
        },
      },
    ],
  });

  const view = render(<PlanOutput runId="run-detail" status="planned" />);
  await waitFor((): void => {
    expect(view.getByText("module.app.secret_resource.replaced")).toBeTruthy();
  });

  expect(view.getByLabelText("1 to create")).toBeTruthy();
  expect(view.getByLabelText("1 to change")).toBeTruthy();
  expect(view.getByLabelText("1 to destroy")).toBeTruthy();
  expect(view.getByText("1 replacement")).toBeTruthy();
  // The collapsed row names the operation and address. Its explanation belongs in the diff.
  fireEvent.click(view.getByRole("button", { name: /^replace\s*module\.app\.secret_resource\.replaced$/ }));
  await waitFor((): void => {
    expect(view.getAllByText("Sensitive value").length).toBeGreaterThan(0);
    expect(view.getByText("Known after apply")).toBeTruthy();
    expect(view.getByText(JSON.stringify("https://old.example"))).toBeTruthy();
    expect(view.getByText(JSON.stringify("https://new.example"))).toBeTruthy();
    expect(view.getByText(JSON.stringify("stable-resource"))).toBeTruthy();
    expect(view.getAllByText("Forces replacement").length).toBeGreaterThan(0);
    expect(view.getAllByText(/replace because cannot update/).length).toBeGreaterThan(0);
    expect(view.getByText(/1 unchanged attribute hidden/)).toBeTruthy();
  });
  const diff = view.getByLabelText("Attribute changes for module.app.secret_resource.replaced");
  expect(diff.textContent).not.toContain("old-super-secret");
  expect(diff.textContent).not.toContain("new-super-secret");

  changeInput(view.getByLabelText("Filter resources by address or type"), "aws_instance");
  await waitFor((): void => {
    expect(view.queryByText("module.app.secret_resource.replaced")).toBeNull();
    expect(view.getByText("aws_instance.changed")).toBeTruthy();
  });

  changeInput(view.getByLabelText("Filter resources by address or type"), "");
  await selectOperation(view, "Replace");
  await waitFor((): void => {
    expect(view.getByText("module.app.secret_resource.replaced")).toBeTruthy();
    expect(view.queryByText("aws_instance.changed")).toBeNull();
    expect(view.getByText("Showing 1 of 2")).toBeTruthy();
  });
});

// Regression: fdf88f8
test("both replacement orders appear under create and destroy, with independent accessible diffs", async () => {
  const replacement = (address: string, actions: string[]) => ({
    address,
    type: "aws_instance",
    change: { actions, before: { id: "old" }, after: { id: null }, after_unknown: { id: true } },
  });
  servePlan({
    resource_changes: [
      replacement("aws_instance.web", ["create", "delete"]),
      replacement("aws_instance.db", ["delete", "create"]),
      { address: "aws_instance.api", type: "aws_instance", change: { actions: ["create"], before: null, after: {} } },
    ],
  });
  const view = render(<PlanOutput runId="run-navigation" status="planned" />);
  fireEvent.click(await view.findByRole("button", { name: "3 to create" }));
  expect(view.getByText("aws_instance.api")).toBeTruthy();
  const web = view.getByRole("button", { name: /replace.*aws_instance\.web/ });
  const db = view.getByRole("button", { name: /replace.*aws_instance\.db/ });
  fireEvent.click(web);
  fireEvent.click(db);
  expect(web.getAttribute("aria-expanded")).toBe("true");
  expect(view.getByLabelText("Attribute changes for aws_instance.web")).toBeTruthy();
  fireEvent.click(web);
  expect(web.getAttribute("aria-expanded")).toBe("false");
  expect(view.queryByLabelText("Attribute changes for aws_instance.web")).toBeNull();
  expect(db.getAttribute("aria-expanded")).toBe("true");
  expect(view.getByLabelText("Attribute changes for aws_instance.db")).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "2 to destroy" }));
  expect(view.getByText("Showing 2 of 3")).toBeTruthy();
  expect(view.getByText("aws_instance.web")).toBeTruthy();
  expect(view.getByText("aws_instance.db")).toBeTruthy();
  expect(view.queryByText("aws_instance.api")).toBeNull();
});

// Regression: 0bf6a73
test("keeps moves, imports, drift, and output values visible", async () => {
  clearProviderIconCacheForTests();
  const onSummaryChange = mock((): void => undefined);
  servePlan({
    action_invocations: [
      {
        address: "action.aws_lambda_invoke.deploy",
        type: "aws_lambda_invoke",
        name: "deploy",
        provider_name: "registry.terraform.io/hashicorp/aws",
        lifecycle_action_trigger: {
          triggering_resource_address: "aws_instance.renamed",
          action_trigger_event: "after_update",
        },
      },
    ],
    resource_changes: [
      {
        address: "aws_instance.renamed",
        previous_address: "aws_instance.old_name",
        type: "aws_instance",
        change: { actions: ["no-op"], before: { id: "i-1" }, after: { id: "i-1" } },
      },
      {
        address: "aws_instance.imported",
        type: "aws_instance",
        change: {
          actions: ["no-op"],
          before: null,
          after: { id: "i-2" },
          importing: { unknown: true },
        },
      },
    ],
    resource_drift: [
      {
        address: "aws_instance.drifted",
        type: "aws_instance",
        change: {
          actions: ["update"],
          before: { size: "small" },
          after: { size: "large" },
        },
      },
    ],
    output_changes: {
      unchanged: { actions: ["no-op"], before: "same", after: "same" },
      endpoint: {
        actions: ["update"],
        before: "old.example",
        after: "new.example",
      },
    },
  });

  const view = render(<PlanOutput runId="run-complete" status="planned" onSummaryChange={onSummaryChange} />);
  await waitFor((): void => {
    expect(view.getAllByText("aws_instance.renamed").length).toBeGreaterThan(0);
  });

  expect(view.getByLabelText("1 to import")).toBeTruthy();
  await waitFor((): void => {
    expect(onSummaryChange).toHaveBeenLastCalledWith({ actionCount: 1, importCount: 1 });
  });
  expect(view.getByText("1 move")).toBeTruthy();
  expect(view.getByText("1 drifted resource")).toBeTruthy();
  expect(view.getByText("1 action to invoke")).toBeTruthy();
  // Closed disclosures should not mount rows or request their provider icons.
  expect(view.queryByText("action.aws_lambda_invoke.deploy")).toBeNull();
  expect(view.queryByText("aws_instance.drifted")).toBeNull();
  expect(view.queryByText("endpoint")).toBeNull();
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    fireEvent.click(view.getByText("Actions to invoke"));
  });
  expect(globalThis.fetch).toHaveBeenCalledWith(
    expect.stringContaining("/api/v2/provider-icons?provider-name=registry.terraform.io%2Fhashicorp%2Faws"),
    expect.anything(),
  );
  expect(view.getByText("action.aws_lambda_invoke.deploy")).toBeTruthy();
  expect(view.getByText("after update")).toBeTruthy();
  expect(view.getByText(/Triggered by/).textContent).toContain("aws_instance.renamed");
  fireEvent.click(view.getByText("Resource drift"));
  expect(view.getByText("aws_instance.drifted")).toBeTruthy();
  fireEvent.click(view.getByText("Output changes"));
  expect(view.queryByText("unchanged")).toBeNull();
  fireEvent.click(view.getByText("endpoint"));
  expect(view.getByText(JSON.stringify("old.example"))).toBeTruthy();
  expect(view.getByText(JSON.stringify("new.example"))).toBeTruthy();
  fireEvent.click(view.getByText("Output changes"));
  fireEvent.click(view.getByText("Output changes"));
  expect(view.getByLabelText("Attribute changes for output.endpoint")).toBeTruthy();
});

test("updated imports and moves can be reviewed by either operation or their previous address", async () => {
  const change = { actions: ["update"], before: { instance_type: "t3.small" }, after: { instance_type: "t3.medium" } };
  servePlan({
    public_plan_version: 1,
    resource_changes: [
      { address: "aws_instance.imported", type: "aws_instance", change: { ...change, importing: { unknown: true } } },
      { address: "aws_instance.web", previous_address: "aws_instance.legacy", type: "aws_instance", change },
    ],
  });
  const view = render(<PlanOutput runId="run-migration" status="planned" />);
  fireEvent.click(await view.findByRole("button", { name: "2 to change" }));
  expect(view.getByRole("button", { name: /update.*aws_instance\.imported.*import/ })).toBeTruthy();
  expect(view.getByRole("button", { name: /update.*aws_instance\.web.*move/ })).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "1 to import" }));
  expect(view.getByText("aws_instance.imported")).toBeTruthy();
  expect(view.queryByText("aws_instance.web")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "1 to move" }));
  expect(view.queryByText("aws_instance.imported")).toBeNull();
  expect(view.getByText("aws_instance.web")).toBeTruthy();
  changeInput(view.getByRole("searchbox"), "legacy");
  expect(view.getByText("aws_instance.web")).toBeTruthy();
});

test("keeps a ready artifact across status changes and hides it immediately for a new run", async () => {
  const { promise: nextResponse, resolve: resolveNext } = Promise.withResolvers<Response>();
  const fetchMock = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = isString(input) ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("plan-run-first")) {
      return json({
        resource_changes: [
          {
            address: "aws_instance.first",
            type: "aws_instance",
            change: { actions: ["create"], before: null, after: { name: "first" } },
          },
        ],
      });
    }
    return await nextResponse;
  });
  globalThis.fetch = Object.assign(fetchMock, originalFetch);

  const view = render(<PlanOutput runId="run-first" status="planned" />);
  await waitFor((): void => {
    expect(view.getByText("aws_instance.first")).toBeTruthy();
  });

  view.rerender(<PlanOutput runId="run-first" status="cost_estimated" />);
  expect(view.getByText("aws_instance.first")).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledTimes(1);

  view.rerender(<PlanOutput runId="run-second" status="planning" />);
  expect(view.queryByText("aws_instance.first")).toBeNull();
  expect(view.getByText("Loading structured plan output…")).toBeTruthy();
  await waitFor((): void => {
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  resolveNext(
    json({
      resource_changes: [
        {
          address: "aws_instance.second",
          type: "aws_instance",
          change: { actions: ["create"], before: null, after: { name: "second" } },
        },
      ],
    }),
  );
  await waitFor((): void => {
    expect(view.getByText("aws_instance.second")).toBeTruthy();
  });
});

test("an incomplete plan shows a retryable error and a successful retry reveals the changes", async () => {
  servePlan({ public_plan_version: 1, resource_changes: [{ type: "aws_instance", change: { actions: ["create"] } }] });
  const view = render(<PlanOutput runId="run-invalid" status="planned" planStatus="finished" />);
  expect((await view.findByRole("alert")).textContent).toContain("The structured plan response was invalid.");
  expect(view.queryByText("Plan complete. No changes proposed.")).toBeNull();
  servePlan({
    resource_changes: [
      { address: "aws_instance.web", type: "aws_instance", change: { actions: ["create"], before: null, after: {} } },
    ],
  });
  fireEvent.click(view.getByRole("button", { name: "Try again" }));
  expect(await view.findByText("aws_instance.web")).toBeTruthy();
  expect(view.queryByRole("alert")).toBeNull();
});

test("shows a neutral state when a terminal run never produced a plan artifact", async () => {
  const fetchMock = mock(async (): Promise<Response> => json({}, 404));
  globalThis.fetch = Object.assign(fetchMock, originalFetch);

  const view = render(<PlanOutput runId="run-pre-plan-canceled" status="canceled" planStatus="pending" />);

  await waitFor((): void => {
    expect(view.getByText("Plan output was not produced for this run.")).toBeTruthy();
  });
  expect(view.queryByRole("alert")).toBeNull();
  expect(view.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("renders structured terraform-style diff lines for changed list elements", async () => {
  servePlan({
    terraform_version: "1.11.0",
    format_version: "1.2",
    resource_changes: [
      {
        address: "github_repository.this",
        type: "github_repository",
        name: "this",
        change: {
          actions: ["update"],
          before: {
            id: "platform-api",
            name: "platform-api",
            topics: ["tfe-managed", "unchanged-topic"],
            visibility: "private",
          },
          after: {
            id: "platform-api",
            name: "platform-api",
            topics: ["terrence-managed", "unchanged-topic"],
            visibility: "private",
          },
        },
      },
    ],
  });

  const view = render(<PlanOutput runId="run-topics" status="planned" />);
  await waitFor((): void => {
    expect(view.getByText("github_repository.this")).toBeTruthy();
  });

  fireEvent.click(view.getByText("github_repository.this"));
  await waitFor((): void => {
    expect(view.getByText('"tfe-managed"')).toBeTruthy();
    expect(view.getByText('"terrence-managed"')).toBeTruthy();
    expect(view.getByText("~ resource")).toBeTruthy();
    expect(view.getByText('"github_repository" "this" {')).toBeTruthy();
  });

  // Unchanged list element is hidden; unchanged attributes are summarized instead.
  expect(view.queryByText('"unchanged-topic"')).toBeNull();
  expect(view.getByText(/2 unchanged attributes hidden/)).toBeTruthy();

  // The unchanged-attributes summary renders inside the resource block, before the closing brace.
  const diff = view.getByLabelText("Attribute changes for github_repository.this");
  const text = diff.textContent ?? "";
  expect(text.indexOf("2 unchanged attributes hidden")).toBeLessThan(text.lastIndexOf("}"));
});

test("the success message requires a completed plan without changes or drift", async (): Promise<void> => {
  const fetchMock = mock(async (): Promise<Response> => json({ resource_changes: [], resource_drift: [] }));
  globalThis.fetch = Object.assign(fetchMock, originalFetch);
  const view = render(<PlanOutput runId="run-quiet" status="planning" planStatus="running" />);
  await waitFor((): void => {
    expect(view.getByText("This plan has no resource changes.")).toBeTruthy();
  });
  expect(view.queryByText("Plan complete. No changes proposed.")).toBeNull();
  view.rerender(<PlanOutput runId="run-quiet" status="planned_and_finished" planStatus="finished" />);
  await waitFor((): void => {
    expect(view.getByRole("status").textContent).toContain("Plan complete. No changes proposed.");
  });
  cleanup();
  fetchMock.mockImplementation(
    async (): Promise<Response> =>
      json({
        resource_changes: [],
        resource_drift: [
          {
            address: "example.drift",
            type: "example",
            change: { actions: ["update"], before: { value: 1 }, after: { value: 2 } },
          },
        ],
      }),
  );
  const drifted = render(<PlanOutput runId="run-drift" status="planned_and_finished" planStatus="finished" />);
  await waitFor((): void => {
    expect(drifted.getByText("This plan has no resource changes.")).toBeTruthy();
  });
  expect(drifted.queryByText("Plan complete. No changes proposed.")).toBeNull();
});

test("keeps state removal and unsupported operations visible, and counts real deletion", async () => {
  servePlan({
    public_plan_version: 1,
    resource_changes: [
      { address: "test.forgotten", type: "test", change: { actions: ["forget"], before: {}, after: null } },
      { address: "test.future", type: "test", change: { actions: ["unsupported"], before: {}, after: {} } },
      {
        address: "test.deleted",
        type: "test",
        action_reason: "delete_because_no_resource_config",
        change: { actions: ["delete"], before: {}, after: null },
      },
    ],
  });
  const view = render(<PlanOutput runId="run-operation-contract" status="planned" />);
  await waitFor((): void => {
    expect(view.getByLabelText("1 to remove from state")).toBeTruthy();
    expect(view.getByLabelText("1 unsupported operations")).toBeTruthy();
    expect(view.getByLabelText("1 to destroy")).toBeTruthy();
    expect(view.getByText("test.forgotten")).toBeTruthy();
    expect(view.getByText("test.future")).toBeTruthy();
    expect(view.queryByLabelText("No resource changes")).toBeNull();
    expect(view.getByRole("alert").textContent).toContain("review the CLI plan before approval");
  });
  fireEvent.click(view.getByText("test.forgotten"));
  expect(view.getByText("Remove from state without destroying the object.")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "1 to destroy" }));
  expect(view.getByText("test.deleted")).toBeTruthy();
  expect(view.queryByText("test.forgotten")).toBeNull();
  expect(view.queryByText("test.future")).toBeNull();
});

test("sensitivity on either side hides both values in nested lists without hiding the rest of the diff", () => {
  const view = render(
    <AttributeDiff
      address="example.app"
      change={{
        actions: ["update"],
        before: { settings: [{ tokens: [null, "private-old"], computed: "private-existing", id: null, port: 80 }] },
        after: { settings: [{ tokens: ["private-new", null], computed: null, id: null, port: 443 }] },
        before_sensitive: { settings: [{ tokens: [true, false] }] },
        after_sensitive: { settings: [{ tokens: [false, true] }] },
        after_unknown: { settings: [{ computed: true, id: true }] },
      }}
    />,
  );
  expect(view.container.textContent).not.toContain("private-");
  expect(view.container.textContent).toContain("Sensitive value");
  expect(view.container.textContent).toContain("Known after apply");
  expect(view.container.textContent).toContain("80");
  expect(view.container.textContent).toContain("443");
});

test("resource pages bound the mounted rows and search all resources from page one", async () => {
  const resources = Array.from({ length: 151 }, (_, index) => ({
    address: `example.app[${index}]`,
    type: "example",
    change: { actions: ["create"], before: null, after: { id: index } },
  }));
  servePlan({ resource_changes: resources });
  const view = render(<PlanOutput runId="run-paged" status="planned" />);
  const pager = await view.findByRole("navigation", { name: "Planned resources" });
  expect(view.getByLabelText("151 to create")).toBeTruthy();
  expect(view.getAllByText(/^example\.app/)).toHaveLength(50);
  fireEvent.click(within(pager).getByRole("button", { name: "Next" }));
  expect(document.activeElement).toBe(pager);
  expect(view.getByText("example.app[50]")).toBeTruthy();
  expect(view.queryByText("example.app[0]")).toBeNull();
  const input = view.getByLabelText("Filter resources by address or type");
  changeInput(input, "[150]");
  expect(view.getByText("example.app[150]")).toBeTruthy();
  expect(view.queryByRole("navigation", { name: "Planned resources" })).toBeNull();
  changeInput(input, "");
  expect(view.getByText("example.app[0]")).toBeTruthy();
  expect(view.queryByText("example.app[50]")).toBeNull();
});

test("a summary filter on a later page starts at the first matching resource", async () => {
  const resources = Array.from({ length: 140 }, (_, index) => ({
    address: `example.app[${index}]`,
    type: "example",
    change: { actions: [index % 2 === 0 ? "update" : "create"], before: {}, after: { id: index } },
  }));
  servePlan({ resource_changes: resources });
  const view = render(<PlanOutput runId="run-operation-page" status="planned" />);
  const pager = await view.findByRole("navigation", { name: "Planned resources" });
  fireEvent.click(within(pager).getByRole("button", { name: "Next" }));
  fireEvent.click(view.getByRole("button", { name: "70 to create" }));
  expect(within(pager).getByText("1–50 of 70")).toBeTruthy();
  expect(view.getByText("example.app[1]")).toBeTruthy();
  expect(view.queryByText("example.app[0]")).toBeNull();
  expect(view.getByText("Showing 70 of 140")).toBeTruthy();
  await selectOperation(view, "Update");
  expect(view.getByText("example.app[0]")).toBeTruthy();
  expect(view.queryByText("example.app[1]")).toBeNull();
  expect(view.getByText("Showing 70 of 140")).toBeTruthy();
});

test("the operations menu keeps keyboard focus and opens on the first arrow key", async () => {
  servePlan({
    resource_changes: [
      { address: "example.app", type: "example", change: { actions: ["create"], before: null, after: {} } },
      {
        address: "data.aws_vpc.main",
        type: "aws_vpc",
        mode: "data",
        change: { actions: ["read"], before: null, after: {} },
      },
    ],
  });
  const view = render(<PlanOutput runId="run-keyboard" status="planned" />);
  const trigger = await view.findByRole("button", { name: "Filter operations, 8 of 9 selected" });
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
  act((): void => {
    trigger.focus();
  });
  const focused = view.getByRole("button", { name: "Filter operations, 8 of 9 selected" });
  expect(document.activeElement).toBe(focused);
  fireEvent.keyDown(focused, { key: "ArrowDown" });
  const menu = within(await view.findByRole("menu"));
  expect(menu.getByRole("menuitemcheckbox", { name: "Create" }).getAttribute("aria-checked")).toBe("true");
  const read = menu.getByRole("menuitemcheckbox", { name: "Read" });
  expect(read.getAttribute("aria-checked")).toBe("false");
  expect(view.queryByText("data.aws_vpc.main")).toBeNull();
  fireEvent.click(read);
  expect(view.getByText("data.aws_vpc.main")).toBeTruthy();
  fireEvent.click(menu.getByRole("menuitem", { name: "Clear" }));
  expect(view.queryByText("data.aws_vpc.main")).toBeNull();
  expect(view.queryByText("example.app")).toBeNull();
  fireEvent.click(menu.getByRole("menuitem", { name: "All" }));
  expect(view.getByText("data.aws_vpc.main")).toBeTruthy();
  expect(view.getByText("example.app")).toBeTruthy();
  fireEvent.click(menu.getByRole("menuitem", { name: "Reset" }));
  expect(view.queryByText("data.aws_vpc.main")).toBeNull();
  expect(view.getByText("example.app")).toBeTruthy();
});

test("a late pending response cannot replace the artifact announced by a ready event", async () => {
  const pending = Promise.withResolvers<Response>();
  let calls = 0;
  // SAFETY: the initial request is pending while a fresh ready request completes.
  globalThis.fetch = Object.assign(async (): Promise<Response> => {
    if (calls++ === 0) return pending.promise;
    return json({ resource_changes: [{ address: "example.ready", type: "example", change: { actions: ["create"] } }] });
  }, originalFetch);
  const stream = createFakeStream();
  const view = render(
    <EventProvider streamFactory={stream.factory}>
      <PlanOutput runId="run-race" status="planning" />
    </EventProvider>,
  );
  await act(async (): Promise<void> => {
    await Promise.resolve();
  });
  act((): void => {
    stream.emit("plan.output.ready", { "run-id": "run-race" });
  });
  expect(await view.findByText("example.ready")).toBeTruthy();
  await act(async (): Promise<void> => {
    pending.resolve(new Response(null, { status: 204 }));
    await pending.promise;
  });
  expect(view.getByText("example.ready")).toBeTruthy();
});

test("a generic response cannot imply a healthy plan", async () => {
  servePlan({ data: [] });
  const view = render(<PlanOutput runId="run-missing-artifact" status="planned" planStatus="finished" />);
  expect(await view.findByText("The structured plan response was invalid.")).toBeTruthy();
  expect(view.queryByText("Plan complete. No changes proposed.")).toBeNull();
});

test("an output-only artifact presents values without a resource filter or health claim", async () => {
  servePlan({ output_changes: { endpoint: { actions: ["create"], after: "output-value" } } });
  const view = render(<PlanOutput runId="run-outputs" status="planned" planStatus="finished" />);
  expect(await view.findByText("Output changes")).toBeTruthy();
  expect(view.queryByText("Plan complete. No changes proposed.")).toBeNull();
  expect(view.queryByRole("searchbox")).toBeNull();
  expect(view.queryByText('"output-value"')).toBeNull();
  fireEvent.click(view.getByText("Output changes"));
  fireEvent.click(view.getByText("endpoint"));
  expect(view.getByText('"output-value"')).toBeTruthy();
});
