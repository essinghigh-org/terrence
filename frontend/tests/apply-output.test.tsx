import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { ApplyOutput } from "../src/components/ApplyOutput";

const originalFetch = globalThis.fetch;

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function resource(address: string, actions: string[] = ["update"]) {
  return { address, type: "terraform_data", change: { actions, before: { count: 1 }, after: { count: 2 } } };
}

function serve(resources: ReturnType<typeof resource>[]): void {
  globalThis.fetch = mock(
    async (): Promise<Response> => Response.json({ resource_changes: resources }),
  ) as unknown as typeof fetch;
}

function output(applyLogs: string, status = "running", runId = "run-test"): React.JSX.Element {
  return <ApplyOutput runId={runId} status="applying" applyStatus={status} applyLogs={applyLogs} />;
}

// Regression: 7349f18
test("every split of a live apply log converges to the one-shot result, including previous instances", async () => {
  const address = 'terraform_data.host["west: 1"]';
  serve([resource(address, ["create", "delete"])]);
  const logs = [
    JSON.stringify({ type: "apply_complete", hook: { resource: { addr: address }, action: "create" } }),
    `${address} (deposed object deadbeef): Destroying... [id=old]`,
    `${address}: Still destroying... [id=old, 10s elapsed]`,
  ].join("\n");
  const view = render(output(logs));
  const row = await view.findByLabelText(`Apply details for ${address}`);
  expect(within(row).getByText("created")).toBeTruthy();
  expect(within(row).getByLabelText("Cleanup of deposed object deadbeef").textContent).toContain("10s");
  const expected = row.textContent;

  for (let split = 0; split < logs.length; split++) {
    view.rerender(output(logs.slice(0, split)));
    view.rerender(output(logs));
    expect(row.textContent).toBe(expected);
  }
  view.rerender(output(`${logs}\n${address}: Error during update`));
  expect(within(row).getByText("Failed")).toBeTruthy();
  expect(within(row).getByText("destroying…")).toBeTruthy();
  view.rerender(output(`${address}: Modifying...`));
  expect(within(row).getByText("modifying…")).toBeTruthy();
  expect(within(row).queryByLabelText("Cleanup of deposed object deadbeef")).toBeNull();
});

test("a live update retains the selected page and only an opened resource renders its diff", async () => {
  const resources = Array.from({ length: 51 }, (_, i) => resource(`terraform_data.host[${i}]`));
  const last = "terraform_data.host[50]";
  serve(resources);
  const view = render(output(""));
  const pages = await view.findByRole("navigation", { name: "Apply resources" });
  expect(view.queryByText(last)).toBeNull();
  expect(view.queryByLabelText(/Attribute changes for/)).toBeNull();
  fireEvent.click(within(pages).getByRole("button", { name: "Next" }));
  const row = view.getByLabelText(`Apply details for ${last}`);
  fireEvent.click(within(row).getByRole("button", { name: /update.*host\[50\]/ }));
  expect(await view.findByLabelText(`Attribute changes for ${last}`)).toBeTruthy();
  view.rerender(output(`${last}: Modifications complete after 2s\n`));
  expect(within(row).getByText("modified")).toBeTruthy();
  expect(view.getByLabelText(`Attribute changes for ${last}`)).toBeTruthy();
  fireEvent.input(view.getByLabelText("Filter resources by address or type"), { target: { value: "host[0]" } });
  expect(view.getByText("terraform_data.host[0]")).toBeTruthy();
  expect(view.queryByText(last)).toBeNull();
});

test("future actions never imply a successful removal or creation", async () => {
  const address = "terraform_data.future";
  serve([resource(address, ["future"])]);
  const view = render(output("", "finished"));
  const row = await view.findByLabelText(`Apply details for ${address}`);
  expect(within(row).getByText("Unknown")).toBeTruthy();
  view.rerender(
    output(
      JSON.stringify({ type: "apply_complete", hook: { action: "future", resource: { addr: address } } }),
      "finished",
    ),
  );
  expect(within(row).getByText("Unknown")).toBeTruthy();
});

test("changing runs clears the previous plan before the next response and rejects malformed resource changes", async () => {
  serve([resource("terraform_data.first")]);
  const view = render(output(""));
  expect(await view.findByText("terraform_data.first")).toBeTruthy();
  globalThis.fetch = mock(
    async (): Promise<Response> => Response.json({ resource_changes: [{}] }),
  ) as unknown as typeof fetch;
  view.rerender(output("", "running", "run-next"));
  expect(view.queryByText("terraform_data.first")).toBeNull();
  expect(await view.findByRole("alert")).toBeTruthy();
});

test("a previous object listed in the plan has independent progress even after a current instance update", async () => {
  const address = "terraform_data.host";
  const old = { ...resource(address, ["delete"]), deposed: "deadbeef" };
  serve([resource(address), old]);
  const logs = [
    `${address} (deposed object deadbeef): Destroying... [id=old]`,
    `${address}: Still modifying... [id=host-path, 5s elapsed]`,
    `${address}: Still destroying... [id=old, 10s elapsed]`,
  ].join("\n");
  const view = render(output(logs));
  const current = await view.findByLabelText(`Apply details for ${address}`);
  const previous = view.getByLabelText("Cleanup of deposed object deadbeef");
  expect(current.textContent).toContain("[5s]");
  expect(current.textContent).not.toContain("destroying");
  expect(previous.textContent).toContain("[10s]");
  view.rerender(output("", "finished"));
  expect(current.textContent).toContain("modified");
  expect(view.getByLabelText("Cleanup of deposed object deadbeef").textContent).toContain("destroyed");
});
