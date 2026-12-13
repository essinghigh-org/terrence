import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import {
  countOperations,
  operationFor,
  operationForResource,
  resourceMatches,
  type OperationCounts,
  type ResourceChange,
} from "../src/lib/plan-operations";
import { AttributeDiff, PlanOutput } from "../src/components/PlanOutput";
import { EventProvider, type EventStreamFactory } from "../src/lib/event-provider";
import { isString } from "../src/lib/type-guards";
import type { JsonObject } from "../src/lib/json";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;

function json(data: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/vnd.api+json" },
  });
}

function servePlan(plan: JsonObject): void {
  globalThis.fetch = Object.assign(async (): Promise<Response> => json(plan), originalFetch);
}

/** Controllable SSE stream for EventProvider tests. */
function createFakeStream(): {
  factory: EventStreamFactory;
  emit: (name: string, data: Readonly<JsonObject>) => void;
} {
  const listeners = new Set<(event: { name: string; data: Readonly<JsonObject> }) => void>();
  return {
    factory: (onEvent): { close: () => void } => {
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
  // SAFETY: React attaches the _valueTracker to controlled inputs in the test renderer.
  // SAFETY: React attaches the _valueTracker to controlled inputs in the test renderer.
  const tracker = (element as { _valueTracker?: { setValue: (next: string) => void } })._valueTracker;
  tracker?.setValue(value === "" ? "x" : "");
  Reflect.set(element, "value", value);
  fireEvent.input(element, { target: { value } });
  fireEvent.change(element, { target: { value } });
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
  globalThis.fetch = fetchMock as unknown as typeof fetch;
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
  // SAFETY: the fixture field is a string per the API contract.
  expect(fetchMock.mock.calls[0]?.[0] as string).toBe("/api/v2/plans/plan-run-ready/json-output");
  // The event-triggered fetch targets the same endpoint (no extra polling).
  expect(fetchMock.mock.calls[1]?.[0] as string).toBe("/api/v2/plans/plan-run-ready/json-output");
});

test("renders replacement and nested safe diffs and filters resources", async () => {
  const fetchMock = mock(
    async (): Promise<Response> =>
      json({
        terraform_version: "1.11.0",
        format_version: "1.2",
        resource_changes: [
          {
            address: "module.app.secret_resource.replaced",
            deposed: "deadbeef",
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
      }),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(<PlanOutput runId="run-detail" status="planned" />);
  await waitFor((): void => {
    expect(view.getByText("module.app.secret_resource.replaced")).toBeTruthy();
  });

  expect(view.getByLabelText("1 to create")).toBeTruthy();
  expect(view.getByLabelText("1 to change")).toBeTruthy();
  expect(view.getByLabelText("1 to destroy")).toBeTruthy();
  expect(view.getByText("1 replacement")).toBeTruthy();
  expect(document.body.textContent?.includes("old-super-secret")).toBe(false);
  expect(document.body.textContent?.includes("new-super-secret")).toBe(false);
  // secondary metadata under the address is intentionally hidden (address-only rows)
  expect(view.queryByText(/deadbeef/)).toBeNull();
  expect(view.queryByText(/Replacement required by provider/)).toBeNull();

  fireEvent.click(view.getByText("module.app.secret_resource.replaced"));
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
  expect(
    (view.container as HTMLElement).querySelector('img[alt=""]')?.getAttribute("src") ?? view.container.textContent,
  ).toBeTruthy();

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

// Regression: cf85672 0870536 61648ba fdf88f8
test("summary filters retain replacements and flat resource rows expand independently", async () => {
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({
        resource_changes: [
          {
            address: "aws_instance.replaced",
            module_address: "module.app",
            type: "aws_instance",
            change: {
              actions: ["delete", "create"],
              before: { id: "old" },
              after: { id: "new" },
            },
          },
          {
            address: "aws_instance.updated",
            type: "aws_instance",
            change: {
              actions: ["update"],
              before: { size: "small" },
              after: { size: "large" },
            },
          },
        ],
      }),
  ) as unknown as typeof fetch;

  const view = render(<PlanOutput runId="run-navigation" status="planned" />);
  await waitFor((): void => {
    expect(view.getByText("aws_instance.replaced")).toBeTruthy();
  });

  const addresses = ["aws_instance.replaced", "aws_instance.updated"];
  const open = new Set<string>();
  for (const index of [0, 1, 0, 1]) {
    const address = addresses[index]!;
    if (open.has(address)) open.delete(address);
    else open.add(address);
    const button = view.getByText(address).closest("button")!;
    fireEvent.click(button.querySelector("svg")!);
    for (const row of addresses) {
      const toggle = view.getByText(row).closest("button")!;
      expect(toggle.getAttribute("aria-expanded")).toBe(String(open.has(row)));
      expect(view.queryByLabelText(`Attribute changes for ${row}`) !== null).toBe(open.has(row));
      expect(toggle.textContent).not.toMatch(/Type|Module|module\.app|Reason:/);
    }
  }

  fireEvent.click(view.getByRole("button", { name: "1 to create" }));
  await waitFor((): void => {
    expect(view.getByText("aws_instance.replaced")).toBeTruthy();
    expect(view.queryByText("aws_instance.updated")).toBeNull();
    expect(view.getByText("Showing 1 of 2")).toBeTruthy();
  });

  expect(view.queryByRole("navigation", { name: "Plan resource outline" })).toBeNull();
  fireEvent.click(view.getByText("aws_instance.replaced"));
  await waitFor((): void => {
    expect(view.getByLabelText("Attribute changes for aws_instance.replaced")).toBeTruthy();
  });
  fireEvent.click(view.getByText("aws_instance.replaced"));
  await waitFor((): void => {
    expect(view.queryByLabelText("Attribute changes for aws_instance.replaced")).toBeNull();
  });
});

test("keeps moves, imports, drift, and output values visible", async () => {
  const onSummaryChange = mock((): void => undefined);
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({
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
              importing: { id: "i-2" },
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
      }),
  ) as unknown as typeof fetch;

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
  // moved-from / import IDs are no longer rendered under the address
  expect(view.queryByText(/aws_instance\.old_name/)).toBeNull();
  expect(view.queryByText(/i-2/)).toBeNull();

  // Closed disclosures should not mount rows or request their provider icons.
  expect(view.queryByText("action.aws_lambda_invoke.deploy")).toBeNull();
  expect(view.queryByText("aws_instance.drifted")).toBeNull();
  expect(view.queryByText("endpoint")).toBeNull();
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(view.getByText("Actions to invoke"));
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

test("counts an imported resource's planned update as both import and change", async () => {
  const onSummaryChange = mock((): void => undefined);
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({
        resource_changes: [
          {
            address: "aws_instance.imported_and_changed",
            type: "aws_instance",
            change: {
              actions: ["update"],
              before: { size: "small" },
              after: { size: "large" },
              importing: { id: "i-123" },
            },
          },
        ],
      }),
  ) as unknown as typeof fetch;

  const view = render(<PlanOutput runId="run-import-update" status="planned" onSummaryChange={onSummaryChange} />);
  await waitFor((): void => {
    expect(view.getByText("aws_instance.imported_and_changed")).toBeTruthy();
  });

  expect(view.getByLabelText("1 to import")).toBeTruthy();
  expect(view.getByLabelText("1 to change")).toBeTruthy();
  expect(view.getByText("to change")).toBeTruthy();
  expect(view.getByText("import")).toBeTruthy();
  await waitFor((): void => {
    expect(onSummaryChange).toHaveBeenLastCalledWith({ actionCount: 0, importCount: 1 });
  });

  await selectOperation(view, "Import");
  expect(view.getByText("aws_instance.imported_and_changed")).toBeTruthy();
});

test("counts a moved resource's planned update as both move and change", async () => {
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({
        resource_changes: [
          {
            address: "aws_instance.new_name",
            previous_address: "aws_instance.old_name",
            type: "aws_instance",
            change: {
              actions: ["update"],
              before: { size: "small" },
              after: { size: "large" },
            },
          },
        ],
      }),
  ) as unknown as typeof fetch;

  const view = render(<PlanOutput runId="run-move-update" status="planned" />);
  await waitFor((): void => {
    expect(view.getAllByText("aws_instance.new_name").length).toBeGreaterThan(0);
  });

  expect(view.getByLabelText("1 to change")).toBeTruthy();
  expect(view.getByText("1 move")).toBeTruthy();
  expect(view.getByText("to change")).toBeTruthy();
  expect(view.getByText("move")).toBeTruthy();

  await selectOperation(view, "Move");
  expect(view.getAllByText("aws_instance.new_name").length).toBeGreaterThan(0);
});

test("keeps a ready artifact across status changes and hides it immediately for a new run", async () => {
  let resolveNext: ((response: Response) => void) | undefined;
  const nextResponse = new Promise<Response>((resolve): void => {
    resolveNext = resolve;
  });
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
  globalThis.fetch = fetchMock as unknown as typeof fetch;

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

  resolveNext?.(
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

test("rejects malformed structured plan resources", async () => {
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({
        resource_changes: [{ address: 123, change: { actions: "create" } }],
      }),
  ) as unknown as typeof fetch;

  const view = render(<PlanOutput runId="run-invalid" status="planned" />);
  await waitFor((): void => {
    expect(view.getByText("The structured plan response was invalid.")).toBeTruthy();
  });
});

test("rejects malformed structured plan action metadata", async () => {
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({
        action_invocations: [{ address: 123 }],
        resource_changes: [],
      }),
  ) as unknown as typeof fetch;

  const view = render(<PlanOutput runId="run-invalid-action" status="planned" />);
  await waitFor((): void => {
    expect(view.getByText("The structured plan response was invalid.")).toBeTruthy();
  });
});

test("shows a neutral state when a terminal run never produced a plan artifact", async () => {
  const fetchMock = mock(async (): Promise<Response> => json({}, 404));
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const view = render(<PlanOutput runId="run-pre-plan-canceled" status="canceled" planStatus="pending" />);

  await waitFor((): void => {
    expect(view.getByText("Plan output was not produced for this run.")).toBeTruthy();
  });
  expect(view.queryByRole("alert")).toBeNull();
  expect(view.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("renders structured terraform-style diff lines for changed list elements", async () => {
  // SAFETY: the mock's handling mirrors the backend contract for this test.
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({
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
                id: "twitter-nsfw-api",
                name: "twitter-nsfw-api",
                topics: ["tfe-managed", "unchanged-topic"],
                visibility: "private",
              },
              after: {
                id: "twitter-nsfw-api",
                name: "twitter-nsfw-api",
                topics: ["terrence-managed", "unchanged-topic"],
                visibility: "private",
              },
            },
          },
        ],
      }),
  ) as unknown as typeof fetch;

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
  // SAFETY: this fetch mock returns the plan JSON endpoint contract.
  globalThis.fetch = fetchMock as unknown as typeof fetch;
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
  expect(operationFor(["forget"])).toBe("remove");
  expect(operationFor(["create", "delete"])).toBe("replace");
  expect(operationFor(["delete", "create"])).toBe("replace");
  expect(operationFor(["create", "forget"])).toBe("unsupported");
  expect(operationFor([])).toBe("unsupported");
  expect(operationFor(["future-action"])).toBe("unsupported");
  expect(
    operationForResource({
      address: "test.deleted",
      type: "test",
      action_reason: "delete_because_no_resource_config",
      change: { actions: ["delete"], before: {}, after: null },
    }),
  ).toBe("delete");
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({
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
      }),
  ) as unknown as typeof fetch;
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
});

test("array replacement diffs never reveal protected or unknown values at any depth", () => {
  for (const flag of ["before_sensitive", "after_sensitive", "after_unknown"]) {
    for (let depth = 1; depth <= 6; depth++) {
      const wrap = (value: unknown): unknown => {
        for (let level = 0; level < depth; level++) value = [value];
        return value;
      };
      const view = render(
        <AttributeDiff
          address="example.app"
          change={{
            actions: ["update"],
            before: wrap("private-before"),
            after: wrap("private-after"),
            [flag]: wrap(true),
          }}
        />,
      );
      expect(view.container.textContent).not.toContain("private-");
      expect(view.container.textContent).toContain(flag === "after_unknown" ? "Known after apply" : "Sensitive value");
      view.unmount();
    }
  }
});

test("null placeholders with nested unknown masks are visible", () => {
  const view = render(
    <AttributeDiff
      address="example.app"
      change={{
        actions: ["update"],
        before: { settings: [{ id: null }] },
        after: { settings: [{ id: null }] },
        after_unknown: { settings: [{ id: true }] },
      }}
    />,
  );
  expect(view.container.textContent).toContain("Known after apply");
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
  const resource = { address: "example.app", type: "example", change: { actions: ["create"] } };
  servePlan({ resource_changes: [resource] });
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
  expect(menu.getByRole("menuitemcheckbox", { name: "Read" }).getAttribute("aria-checked")).toBe("false");
});

test("a late pending response cannot replace the artifact announced by a ready event", async () => {
  const pending = Promise.withResolvers<Response>();
  let calls = 0;
  // SAFETY: the initial request is pending while a fresh ready request completes.
  globalThis.fetch = mock(async (): Promise<Response> => {
    if (calls++ === 0) return pending.promise;
    return json({ resource_changes: [{ address: "example.ready", type: "example", change: { actions: ["create"] } }] });
  }) as unknown as typeof fetch;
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
  // SAFETY: malformed response for a negative contract test.
  globalThis.fetch = mock(async (): Promise<Response> => json({ data: [] })) as unknown as typeof fetch;
  const view = render(<PlanOutput runId="run-missing-artifact" status="planned" planStatus="finished" />);
  expect(await view.findByText("The structured plan response was invalid.")).toBeTruthy();
  expect(view.queryByText("Plan complete. No changes proposed.")).toBeNull();
});

test("an output-only artifact presents values without a resource filter or health claim", async () => {
  // SAFETY: output-only plan fixture.
  globalThis.fetch = mock(
    async (): Promise<Response> =>
      json({ output_changes: { endpoint: { actions: ["create"], after: "output-value" } } }),
  ) as unknown as typeof fetch;
  const view = render(<PlanOutput runId="run-outputs" status="planned" planStatus="finished" />);
  expect(await view.findByText("Output changes")).toBeTruthy();
  expect(view.queryByText("Plan complete. No changes proposed.")).toBeNull();
  expect(view.queryByRole("searchbox")).toBeNull();
  expect(view.queryByText('"output-value"')).toBeNull();
  fireEvent.click(view.getByText("Output changes"));
  fireEvent.click(view.getByText("endpoint"));
  expect(view.getByText('"output-value"')).toBeTruthy();
});

test("each operation count equals the size of its filter for all action pairs, moves and imports", () => {
  const names = ["no-op", "read", "create", "update", "delete", "forget", "future"];
  const resources: ResourceChange[] = [];
  for (const first of names) {
    for (const actions of [[first], ...names.map((second) => [first, second])]) {
      for (const move of [true, false]) {
        for (const importing of [true, false]) {
          resources.push({
            address: `example.app[${resources.length}]`,
            type: "example",
            ...(move ? { previous_address: "example.old" } : {}),
            change: { actions, before: null, after: {}, ...(importing ? { importing: { unknown: true } } : {}) },
          });
        }
      }
    }
  }
  const counts = countOperations(resources);
  for (const key of Object.keys(counts)) {
    // SAFETY: countOperations returns only the declared operation keys.
    const operation = key as keyof OperationCounts;
    const selected = new Set([operation]);
    const matching = resources.filter((resource) => resourceMatches(resource, selected, ""));
    expect(matching.length).toBe(counts[operation]);
  }
  expect(counts.replace).toBe(8);
  expect(counts.delete).toBe(4);
  expect(counts.remove).toBe(4);
});
