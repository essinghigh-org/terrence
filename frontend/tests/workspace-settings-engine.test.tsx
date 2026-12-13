import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";

import { WorkspaceSettings } from "../src/components/WorkspaceSettings";
import { isString } from "../src/lib/type-guards";
import type { JsonValue } from "../src/lib/json";

const originalFetch = globalThis.fetch;

const json = (data: JsonValue, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/vnd.api+json" },
  });

const getUrl = (input: string | URL | Request): string =>
  isString(input) ? input : input instanceof URL ? input.toString() : input.url;

afterEach((): void => {
  cleanup();
  localStorage.clear();
  globalThis.fetch = originalFetch;
});

function mockOrgDefault(value: string | null): void {
  const fetchMock = mock(async (input: string | URL | Request): Promise<Response> => {
    const url = getUrl(input);
    if (url === "/api/v2/organizations/acme") {
      return json({ data: { attributes: value === null ? {} : { "default-iac-binary": value } } });
    }
    return json({ data: [] }, 404);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
}

// Issue #600. An agent with no workspace engine ignores the organization
// default, but an explicit workspace choice must always win.
// Regression: fb375b4
test.each([
  ["agent", null, "tofu", "Terraform (agent execution default)", true],
  ["agent", null, "terraform", "Terraform (agent execution default)", false],
  ["agent", "terraform", "tofu", "Terraform (this workspace)", false],
  ["agent", "tofu", "terraform", "OpenTofu (this workspace)", false],
  ["remote", null, "tofu", "OpenTofu (organization default)", false],
  ["remote", "terraform", "tofu", "Terraform (this workspace)", false],
  ["local", "tofu", "terraform", "OpenTofu (this workspace)", false],
  ["local", null, null, "Terraform (built-in default)", false],
] as const)("shows %s engine with workspace %s and organization %s", async (mode, explicit, org, expected, warning) => {
  mockOrgDefault(org);
  const workspace = {
    id: "ws-engine",
    attributes: {
      name: "engine",
      ...(explicit === null ? {} : { "iac-binary": explicit }),
      "execution-mode": mode,
      "setting-overwrites": { "execution-mode": true },
      permissions: { "can-update": false },
    },
  };
  const view = render(<WorkspaceSettings orgName="acme" workspace={workspace} onSaved={mock()} />);
  await view.findByText(`Effective engine: ${expected}.`);
  const message = "Agent runs will use Terraform.";
  if (warning) await view.findByText(message);
  else expect(view.queryByText(message)).toBeNull();
  expect((view.getByLabelText("Execution engine") as HTMLSelectElement).value).toBe(explicit ?? "");
  expect(view.queryByRole("button", { name: "Save settings" })).toBeNull();
});
