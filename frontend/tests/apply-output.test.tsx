import { afterEach, expect, test } from "bun:test";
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
  globalThis.fetch = Object.assign(
    async (): Promise<Response> => Response.json({ resource_changes: resources }),
    originalFetch,
  );
}

function output(applyLogs: string, status = "running", runId = "run-test"): React.JSX.Element {
  const runStatus = status === "finished" ? "applied" : status === "running" ? "applying" : status;
  return <ApplyOutput runId={runId} status={runStatus} applyStatus={status} applyLogs={applyLogs} />;
}

test("a replacement stays created when cleanup of its previous instance fails", async () => {
  const address = 'terraform_data.host["west: 1"]';
  serve([resource(address, ["create", "delete"])]);
  const created = `${address}: Creation complete after 2s [id=new]\n`;
  const cleanup = `${address} (deposed object deadbeef): Destroying... [id=old]\n`;
  const view = render(output(created + cleanup));
  const row = await view.findByLabelText(`Apply details for ${address}`);
  const previous = "Cleanup of deposed object deadbeef";
  expect(within(row).getByText("created")).toBeTruthy();
  expect(within(row).getByLabelText(previous).textContent).toContain("destroying…");

  // The periodic progress line omits the deposed key and can span two reads.
  const partial = created + cleanup + `${address}: Still destroying... [id=old, 10s`;
  view.rerender(output(partial));
  const complete = partial + " elapsed]\n";
  view.rerender(output(complete));
  expect(within(row).getByLabelText(previous).textContent).toContain("10s");
  view.rerender(output(complete + "Error: deleting old instance\n", "errored"));
  expect(within(row).getByText("created")).toBeTruthy();
  expect(within(row).getByLabelText(previous).textContent).toContain("Failed");
});

test("a split agent completion updates only the matching resource and a replaced log clears its status", async () => {
  const address = "terraform_data.host[0]";
  const other = "terraform_data.host[1]";
  serve([resource(address), resource(other)]);
  const hook = { resource: { addr: address }, action: "update" };
  const start = JSON.stringify({ type: "apply_start", hook }) + "\n";
  const complete = JSON.stringify({ type: "apply_complete", hook: { ...hook, elapsed_seconds: 5 } });
  const view = render(output(start + complete.slice(0, -1)));
  const row = await view.findByLabelText(`Apply details for ${address}`);
  expect(within(row).getByText("modifying…")).toBeTruthy();
  view.rerender(output(start + complete + "\n"));
  expect(within(row).getByText("modified")).toBeTruthy();
  expect(view.getByLabelText(`Apply details for ${other}`).textContent).toContain("Pending");
  view.rerender(output(""));
  expect(within(row).getByText("Pending")).toBeTruthy();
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

test("an unsupported operation remains unknown even when the agent reports completion", async () => {
  const address = "terraform_data.future";
  serve([resource(address, ["unsupported"])]);
  const view = render(output("", "finished"));
  const row = await view.findByLabelText(`Apply details for ${address}`);
  expect(within(row).getByText("Unknown")).toBeTruthy();
  expect(within(row).getByRole("alert").textContent).toContain("Review the raw apply log");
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
  globalThis.fetch = Object.assign(
    async (): Promise<Response> => Response.json({ resource_changes: [{}] }),
    originalFetch,
  );
  view.rerender(output("", "running", "run-next"));
  expect(view.queryByText("terraform_data.first")).toBeNull();
  expect((await view.findByRole("alert")).textContent).toContain("Could not load apply output");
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
