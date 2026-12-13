import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { RunDetail } from "../src/views/RunDetail";
import type { JsonObject } from "../src/lib/json";
import { anyPhaseLog } from "./support/run-log-fixture";

const originalFetch = globalThis.fetch;

afterEach((): void => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function renderEstimate(attributes: JsonObject) {
  const read = async (input: string | URL | Request): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url === "/api/v2/runs/run-cost") {
      return Response.json({
        data: {
          id: "run-cost",
          type: "runs",
          attributes: { message: "Review web tier", status: "planned", "created-at": "2026-07-29T10:00:00.000Z" },
        },
      });
    }
    if (url === "/api/v2/runs/run-cost/cost-estimate") {
      return Response.json({ data: { id: "ce-run-cost", type: "cost-estimates", attributes } });
    }
    if (url === "/api/v2/runs/run-cost/plan") return Response.json({ data: { attributes: { status: "finished" } } });
    if (url === "/api/v2/applies/apply-run-cost") return Response.json({ data: { attributes: { status: "pending" } } });
    if (url === "/api/v2/plans/plan-run-cost/json-output") {
      return Response.json({
        resource_changes: [
          {
            address: "aws_instance.web",
            type: "aws_instance",
            change: {
              actions: ["update"],
              before: { instance_type: "t3.small" },
              after: { instance_type: "t3.medium" },
            },
          },
          {
            address: "terraform_data.spec",
            type: "terraform_data",
            change: { actions: ["create"], before: null, after: {} },
          },
        ],
      });
    }
    return anyPhaseLog(url) ?? Response.json({ data: [] });
  };
  globalThis.fetch = Object.assign(read, originalFetch);
  return render(
    <MemoryRouter initialEntries={["/app/acme/workspaces/production/runs/run-cost"]}>
      <Routes>
        <Route path="/app/:orgName/workspaces/:workspaceName/runs/:runId" element={<RunDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

test("an unavailable estimate explains missing tooling without presenting a zero cost", async () => {
  const view = renderEstimate({
    status: "unavailable",
    "prior-monthly-cost": "0.0",
    "proposed-monthly-cost": "0.0",
    "delta-monthly-cost": "0.0",
    "resources-count": 0,
    "matched-resources-count": 0,
    "unmatched-resources-count": 0,
    "error-message":
      "Cost estimation is not installed in this image (no Infracost binary override and managed install failed).",
  });
  const cost = await view.findByRole("region", { name: "Cost estimation" });
  expect(cost.textContent).toContain("Cost estimation is not installed in this image");
  expect(cost.textContent).not.toContain("$0.00");
  expect(cost.textContent).not.toContain("Proposed monthly");
});

test("a partial estimate shows the pricing gap and links the increase back to the plan", async () => {
  const view = renderEstimate({
    status: "finished",
    "prior-monthly-cost": "100",
    "proposed-monthly-cost": "140",
    "delta-monthly-cost": "40",
    "resources-count": 2,
    "matched-resources-count": 1,
    "unmatched-resources-count": 1,
    "error-message": null,
    provenance: { tool: "infracost", version: "0.2", currency: "USD", "time-basis": "monthly" },
    comparison: {
      baseline: { comparable: true, reason: null },
      warnings: ["1 resource has no supported price; totals exclude those resources."],
      "resource-changes": [
        { address: "aws_instance.web", module: "production", action: "changed", "delta-monthly-cost": "40" },
      ],
    },
  });
  const cost = within(await view.findByRole("region", { name: "Cost estimation" }));
  expect(cost.getByText(/Pricing provenance: infracost 0.2/)).toBeTruthy();
  expect(cost.getByText("1 of 2")).toBeTruthy();
  expect(cost.getByText(/\$140\.00/)).toBeTruthy();
  expect(cost.getByRole("note").textContent).toContain("no supported price");
  const plan = view.getByRole("heading", { name: "Plan Finished" }).closest("details");
  if (plan === null) throw new Error("Missing plan disclosure");
  fireEvent.click(view.getByRole("heading", { name: "Plan Finished" }));
  expect(plan.open).toBeFalse();
  fireEvent.click(cost.getByText("Largest planned cost increases"));
  const increase = cost.getByRole("link", { name: "production:aws_instance.web" });
  expect(increase.getAttribute("href")).toBe("#plan-heading");
  fireEvent.click(increase);
  expect(plan.open).toBeTrue();
  expect(await within(plan).findByText("aws_instance.web")).toBeTruthy();
});
