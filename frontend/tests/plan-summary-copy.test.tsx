import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";

import { PlanOutput } from "../src/components/PlanOutput";
const originalFetch = globalThis.fetch;
const originalClipboard = navigator.clipboard;

function planFixture() {
  return {
    terraform_version: "1.11.0",
    resource_changes: [
      {
        address: "aws_vpc.main",
        type: "aws_vpc",
        change: { actions: ["create"], before: null, after: { cidr_block: "10.0.0.0/16" } },
      },
      {
        address: "aws_instance.web",
        type: "aws_instance",
        change: { actions: ["no-op"], before: { id: "i-web" }, after: { id: "i-web" }, importing: { unknown: true } },
      },
      {
        address: "aws_instance.app",
        type: "aws_instance",
        change: { actions: ["update"], before: { instance_type: "t3.micro" }, after: { instance_type: "t3.small" } },
      },
      {
        address: "aws_db_instance.default",
        type: "aws_db_instance",
        change: {
          actions: ["delete", "create"],
          before: { storage_encrypted: false },
          after: { storage_encrypted: true },
        },
      },
    ],
  };
}

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
  Object.defineProperty(navigator, "clipboard", { value: originalClipboard, configurable: true });
});

test("copies imports and both sides of a replacement from the plan toolbar", async () => {
  const writeText = mock(async (): Promise<void> => undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  globalThis.fetch = Object.assign(async (): Promise<Response> => Response.json(planFixture()), originalFetch);

  const view = render(<PlanOutput runId="run-summary" status="planned" />);
  await waitFor((): void => {
    expect(view.getByText("aws_vpc.main")).toBeTruthy();
  });

  fireEvent.click(view.getByRole("button", { name: "Copy summary as markdown" }));

  await waitFor(() => {
    expect(writeText).toHaveBeenCalledWith(
      ["## Plan summary", "", "- 1 to import", "- 2 to create", "- 1 to change", "- 1 to destroy", ""].join("\n"),
    );
    expect(view.getByRole("button", { name: "Copied" })).toBeTruthy();
  });
});
